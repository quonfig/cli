/**
 * qf1: the CLI's secret value format, PUBLIC API (bead qfg-mol-hle). This is
 * the only qf1 module commands may import. Normative spec:
 * project/plans/secrets-qf1-spec.md (APPROVED 2026-11-24, Gate A).
 *
 *   qf1:<KEYSET>:<FINGERPRINT>:<base64url(E || C || T)>
 *
 * Nothing here can produce a deterministic ciphertext or key: `encrypt` draws a
 * fresh ephemeral key from node:crypto for every value and `mintKeypair`
 * draws from node:crypto only. The deterministic seams and the raw KDF/X25519
 * primitives the known-answer tests need live in ./qf1-internal.ts, which this
 * module does not re-export.
 */
import {randomBytes} from 'node:crypto'

import {type SecretFormat} from '../verify/secrets.js'
import {
  type Keypair,
  Qf1Error,
  checkWriterKeysetName,
  decodePublicKeyEntryForWriter,
  decrypt as decryptQf1,
  mintKeypairWith,
  parseKeysetEnvDetailed,
  parseQf1,
  sealWithEphemeralKey,
} from './qf1-internal.js'
import {
  QF2_PUBLIC_KEY_PREFIX,
  type Qf2Keypair,
  decryptQf2,
  mintQf2KeypairWith,
  parseQf2,
  sealQf2WithEphemeral,
} from './qf2-internal.js'

export {type SecretFormat} from '../verify/secrets.js'
export {
  type EnvLookup,
  FINGERPRINT_RE,
  type HeldKey,
  KEYSET_NAME_PATTERN_TEXT,
  KEYSET_NAME_RE,
  type Keypair,
  PRIVATE_KEY_PREFIX,
  PUBLIC_KEY_PREFIX,
  type ParsedKeysetEnv,
  Qf1Error,
  type Qf1ErrorCode,
  type Qf1ErrorFields,
  type Qf1Parsed,
  type SkippedKeyEntry,
  fingerprint,
  formatPrivateKeyEntry,
  formatPublicKeyEntry,
  invalidKeysetNameText,
  isQf1String,
  parseKeysetEnv,
  parsePrivateKeyEntry,
  parsePublicKeyEntry,
  parseQf1,
  publicKeyFromPrivate,
  setKeysetWarningSink,
  shownKeysetName,
} from './qf1-internal.js'

export {
  QF2_PRIVATE_KEY_PREFIX,
  QF2_PUBLIC_KEY_PREFIX,
  type Qf2Keypair,
  formatQf2PrivateKeyEntry,
  formatQf2PublicKeyEntry,
  parseQf2PrivateKeyEntry,
  qf2MintRefusal,
  qf2PublicKeyFromSeed,
} from './qf2-internal.js'

export type EncryptInput = {
  /** Keyset name (spec 2), for example QUONFIG_KEYSET_PROD. */
  keyset: string
  plaintext: string
  /**
   * The recipient as a public key ENTRY (`qf1-pub-` or `qf2-pub-`), normally
   * `quonfig.json` `secrets.keysets.<keyset>.publicKeys[0]`. Taking the entry
   * (not raw bytes) means a private key cannot be passed by mistake.
   */
  recipient: string
}

/**
 * Encrypt a plaintext string to one public key of a keyset (spec 7). Needs no
 * private key. The format written is the recipient key's format (qf2 spec 7:
 * a `qf1-pub-` key writes qf1, a `qf2-pub-` key writes qf2; there is no flag).
 * Fresh randomness for every call. Throws Qf1Error: invalid_keyset_name,
 * invalid_public_key, invalid_plaintext, and for a qf2 key
 * unsupported_runtime when this Node cannot perform X-Wing.
 */
export function encrypt(input: EncryptInput): string {
  if (typeof input !== 'object' || input === null) {
    // spec 7 step 1 starts with the keyset name, and there is none. The argument is never echoed.
    throw new Qf1Error('invalid_keyset_name', 'encrypt needs {keyset, plaintext, recipient}; no keyset name was given')
  }

  const {keyset, plaintext, recipient} = input
  checkWriterKeysetName(keyset) // spec 7 step 1 starts with the name, before the recipient is read
  if (typeof recipient === 'string' && recipient.startsWith(QF2_PUBLIC_KEY_PREFIX)) {
    return sealQf2WithEphemeral({keyset, plaintext, recipient}, new Uint8Array(randomBytes(32)))
  }

  const publicKey = decodePublicKeyEntryForWriter(recipient)
  return sealWithEphemeralKey({keyset, plaintext, publicKey}, new Uint8Array(randomBytes(32)))
}

/**
 * A new random keypair for a keyset whose current fingerprints are
 * `existingFingerprints`: redrawn on a fingerprint collision (decision 42).
 */
export function mintKeypair(existingFingerprints: ReadonlySet<string>): Keypair {
  return mintKeypairWith(existingFingerprints, (size) => randomBytes(size))
}

/**
 * A new random qf2 (X-Wing) keypair for a keyset whose current fingerprints,
 * of either format, are `existingFingerprints`: redrawn on a collision (qf2
 * spec 4). Throws Qf1Error unsupported_runtime without X-Wing.
 */
export function mintQf2Keypair(existingFingerprints: ReadonlySet<string>): Qf2Keypair {
  return mintQf2KeypairWith(existingFingerprints, (size) => randomBytes(size))
}

/**
 * Decrypt a stored secret value of either format, dispatching on its prefix
 * (qf2 spec 8): `qf2:` to the qf2 path, anything else to the qf1 path (which
 * reads `qf1:`, reports any other `qf<N>:` as unsupported_version and the rest
 * as malformed). Both share one parse of the keyset env var. Reads ONLY the
 * variable the value's keyset names. Throws Qf1Error.
 */
export function decrypt(value: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (typeof value === 'string' && value.startsWith('qf2:')) return decryptQf2(value, env)
  return decryptQf1(value, env)
}

/** True for any string that starts `qf1:` or `qf2:`: the predicate display, redaction and run paths use (fail closed). */
export function isSecretString(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('qf1:') || value.startsWith('qf2:'))
}

/** The header of a stored secret value of either format. Throws Qf1Error (malformed, unsupported_version, ...). */
export function parseSecretHeader(value: string): {fingerprint: string; format: SecretFormat; keyset: string} {
  if (typeof value === 'string' && value.startsWith('qf2:')) {
    const {fingerprint, keyset} = parseQf2(value)
    return {fingerprint, format: 'qf2', keyset}
  }

  const {fingerprint, keyset} = parseQf1(value)
  return {fingerprint, format: 'qf1', keyset}
}

/**
 * The fingerprints a keyset env var value holds, sorted (spec 6.2). For
 * callers that need only which keys are present (status displays): no key
 * material leaves this function. Throws Qf1Error keyset_missing / keyset_invalid.
 * Skipped future-version entries are not warned about here; a display that
 * wants them uses keysetEnvSummary.
 */
export function keysetFingerprints(keyset: string, value: string | undefined): string[] {
  return keysetEnvSummary(keyset, value).held
}

/** keysetFingerprints plus the skipped future-version entries (position and version only). */
export function keysetEnvSummary(
  keyset: string,
  value: string | undefined,
): {
  /** fingerprint -> format of each held, usable key. */
  formats: Map<string, SecretFormat>
  held: string[]
  skipped: Array<{entry: number; version: string}>
  /** Positions of qf2 entries this Node cannot use (no X-Wing). */
  unusable: number[]
} {
  const {held, skipped, unusable} = parseKeysetEnvDetailed(keyset, value)
  const formats = new Map([...held].map(([fp, key]) => [fp, key.format]))
  return {formats, held: [...held.keys()].sort(), skipped, unusable}
}
