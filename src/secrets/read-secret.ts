/**
 * Reading qf1 values in the CLI: which rows are secrets, decrypting them with
 * the machine's QUONFIG_KEYSET* private keys, and how they are shown without
 * their plaintext. Bead qfg-mol-hle PR 4, plan 3.5 and 3.6.
 *
 * The caller passes the environment to read keys from (the commands pass
 * their own); only the variable the value's keyset names is read, after
 * the name passed spec 2 (qf1.decrypt). Error texts carry keyset names,
 * fingerprints and entry positions only, never a key or the plaintext.
 */
import {type RedactedSummary, redactedSummary} from '../util/redact.js'
import {type EnvLookup, Qf1Error, decrypt, isSecretString, parseSecretHeader} from './qf1.js'

/** The parts of an evaluated row (app-quonfig evaluate, sdk-node raw match) that classify it. */
export type ClassifiableRow = {key?: string; metadata?: {type?: string}; type?: string; value?: unknown}

/**
 * True when a row holds a qf1 secret: its family is `secret` (spec 13.6 rule
 * 1), or its value is a string starting `qf1:`. The prefix test fails closed:
 * qfg-verify rejects `qf1:` outside secrets/ (spec 11.4), so such a value can
 * only be a secret, and ciphertext must never be handed on as the value.
 */
export function isQf1Row(row: ClassifiableRow): boolean {
  return row.type === 'secret' || row.metadata?.type === 'secret' || isSecretString(row.value)
}

export type Qf1Read =
  | {
      code: string
      /** The reason alone, `qf1 <class>: ...`, for callers that name the key themselves. */
      detail: string
      keyFingerprint?: string
      keyset?: string
      /** `<key>: ` + detail (plan 3.6). */
      message: string
      ok: false
    }
  | {keyFingerprint: string; keyset: string; ok: true; plaintext: string}

/** Where a qf1 string says it is encrypted to, or nothing for a value that does not parse. */
function target(value: string): {keyFingerprint?: string; keyset?: string} {
  try {
    const {fingerprint, keyset} = parseSecretHeader(value)
    return {keyFingerprint: fingerprint, keyset}
  } catch {
    return {}
  }
}

/**
 * Decrypt the qf1 value of `key` with the private keys in `env`. A failure is
 * returned, not thrown, with the plan 3.6 text: `<key>: qf1 <class>: ...`.
 */
export function readQf1(key: string, value: unknown, env: EnvLookup): Qf1Read {
  if (typeof value !== 'string') {
    const detail = 'qf1 malformed: the secret value is not a string'
    return {code: 'malformed', detail, message: `${key}: ${detail}`, ok: false}
  }

  try {
    const plaintext = decrypt(value, env)
    const {keyFingerprint, keyset} = target(value)
    return {keyFingerprint: keyFingerprint!, keyset: keyset!, ok: true, plaintext}
  } catch (error) {
    if (!(error instanceof Qf1Error)) throw error
    return {...target(value), code: error.code, detail: error.message, message: `${key}: ${error.message}`, ok: false}
  }
}

/** The redacted summary of a qf1 value: md5 of the ciphertext; length and tail only when this machine read it. */
export function qf1Summary(ciphertext: string, read: Qf1Read): RedactedSummary {
  const base = redactedSummary({ciphertext, plaintext: read.ok ? read.plaintext : undefined})
  const where = {
    ...(read.keyset === undefined ? {} : {keyset: read.keyset}),
    ...(read.keyFingerprint === undefined ? {} : {keyFingerprint: read.keyFingerprint}),
  }
  return read.ok
    ? {...base, ...where, readable: true}
    : {...base, ...where, error: {code: read.code, message: read.message}, readable: false}
}
