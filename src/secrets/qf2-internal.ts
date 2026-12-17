/**
 * INTERNAL qf2 implementation (bead qfg-71so0.9). Commands MUST NOT import
 * this module: they import src/secrets/qf1.ts, the curated public API (which
 * covers both formats).
 *
 * Normative spec: project/plans/secrets-qf2-spec.md, a delta on the qf1 spec.
 *
 *   qf2:<KEYSET>:<FINGERPRINT>:<base64url-no-pad(CT || C || T)>
 *
 * qf1 with the X25519 agreement swapped for the X-Wing KEM (./xwing.ts): the
 * 32-byte X-Wing shared secret goes through the same HKDF-SHA256 and
 * AES-256-GCM as qf1, with this format's INFO, salt and AAD. Errors,
 * base64url, HKDF, AES-GCM and the keyset env var are the qf1 machinery in
 * ./qf1-internal.ts, shared, not copied (qf2 spec 14: an SDK's qf2 path MUST
 * share that code with its qf1 path).
 *
 * Like qf1-internal, this module holds the deterministic seams (the X25519
 * half of the encapsulation, the seed of a minted key). Only ./qf1.ts and
 * tests reach them; it passes node:crypto randomness.
 *
 * A runtime without X-Wing (Node before 24.7) fails each qf2 value, write and
 * mint with `unsupported_runtime` (spec 9.4) and keeps doing qf1.
 */

/* eslint-disable no-bitwise -- byte tests are bitwise by definition */
import {createCipheriv} from 'node:crypto'

import {
  QF2_PUBLIC_KEY_PREFIX,
  fingerprintOf,
  parsePublicKeyEntry as parsePublicKeyEntryKeyless,
  parseQf2Structure,
  shownKeysetName,
} from '../verify/secrets.js'
import {
  type DerivedKey,
  type EnvLookup,
  QF2_PRIVATE_KEY_PREFIX,
  TAG_LENGTH,
  OKM_LENGTH,
  checkWriterKeysetName,
  failQf2,
  hkdfExpand,
  hkdfExtract,
  isWellFormedUtf16,
  keyNotHeld,
  openSealed,
  readKeysetForValue,
} from './qf1-internal.js'
import {
  NODE_WITH_XWING,
  XWING_CIPHERTEXT_LENGTH,
  XWING_PUBLIC_KEY_LENGTH,
  isAllZero,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeyFromSeed,
  xwingMissing,
} from './xwing.js'

export {QF2_PUBLIC_KEY_PREFIX} from '../verify/secrets.js'
export {QF2_PRIVATE_KEY_PREFIX, parseQf2PrivateKeyEntry} from './qf1-internal.js'

// ── Constants (qf2 spec 5.1) ────────────────────────────────────────────

/** HKDF info: the 22 ASCII bytes `quonfig.com/qf2/X-Wing`. */
const HKDF_INFO = new Uint8Array(Buffer.from('quonfig.com/qf2/X-Wing', 'ascii'))

// ── Capability (qf2 spec 9.4) ───────────────────────────────────────────

/** The text of an unsupported_runtime error: what is missing, which Node has it, which Node this is. */
function runtimeDetail(missing: string): string {
  return `this needs ${NODE_WITH_XWING} or later (running Node ${process.versions.node}, which has no ${missing})`
}

/** Throw unsupported_runtime when this runtime cannot perform X-Wing. */
function requireXwing(what: string, fields: {fingerprint?: string; keyset?: string} = {}): void {
  const missing = xwingMissing()
  if (missing !== undefined) failQf2('unsupported_runtime', `${what}; ${runtimeDetail(missing)}`, fields)
}

/** Whether this qfg can read, write and mint qf2 on this runtime (probed once). */
export const qf2Supported = (): boolean => xwingMissing() === undefined

/** Why this runtime cannot mint a qf2 key, as unsupported_runtime text; undefined when it can. */
export function qf2MintRefusal(action = 'minting an X-Wing key'): string | undefined {
  const missing = xwingMissing()
  return missing === undefined ? undefined : `qf2 unsupported_runtime: ${action}; ${runtimeDetail(missing)}`
}

// ── The ciphertext string (qf2 spec 3) ──────────────────────────────────

export type Qf2Parsed = {
  aad: Uint8Array
  ciphertextAndTag: Uint8Array
  fingerprint: string
  /** CT = ct_M (1088) || ct_X (32), as transmitted. */
  kemCiphertext: Uint8Array
  keyset: string
}

/** qf2 spec 3.5, in order; the first failing step decides the class. The push hook's parser. */
export function parseQf2(value: string): Qf2Parsed {
  const parsed = parseQf2Structure(value)
  if (!parsed.ok) return failQf2(parsed.errorClass, parsed.reason)
  const {aad, ciphertextAndTag, fingerprint, kemCiphertext, keyset} = parsed
  return {aad, ciphertextAndTag, fingerprint, kemCiphertext, keyset}
}

// ── Derivation (qf2 spec 5.3, 5.4) ──────────────────────────────────────

/** salt = CT || pub (2336 bytes, CT as transmitted); PRK = HMAC(salt, ss); K = OKM[0:32], N = OKM[32:44]. */
export function deriveQf2KeyAndNonce(
  sharedSecret: Uint8Array,
  kemCiphertext: Uint8Array,
  recipientPublicKey: Uint8Array,
): DerivedKey {
  const hkdfSalt = new Uint8Array(Buffer.concat([kemCiphertext, recipientPublicKey]))
  const prk = hkdfExtract(hkdfSalt, sharedSecret)
  const okm = hkdfExpand(prk, HKDF_INFO, OKM_LENGTH)
  return {aesKey: okm.subarray(0, 32), hkdfSalt, nonce: okm.subarray(32, 44), okm, prk}
}

/** AAD = ASCII `qf2:<KEYSET>:<FINGERPRINT>:` (qf2 spec 5.4). */
export const buildQf2Aad = (keyset: string, fp: string): Uint8Array =>
  new Uint8Array(Buffer.from(`qf2:${keyset}:${fp}:`, 'latin1'))

// ── Decrypt (qf2 spec 8) ────────────────────────────────────────────────

/**
 * Decrypt a qf2 value with the private keys in `env`. Reads ONLY the variable
 * the value's keyset names, and only after the value parsed and this runtime
 * passed the X-Wing probe. Lookup by keyset, format and fingerprint. Throws
 * Qf1Error (format qf2).
 */
export function decryptQf2(value: string, env: EnvLookup): string {
  // 1. parse
  const parsed = parseQf2(value)
  const {aad, ciphertextAndTag, kemCiphertext, keyset} = parsed
  const fp = parsed.fingerprint
  const shown = shownKeysetName(keyset)
  // 2. capability, before any env var is read (decision 10)
  requireXwing(`value is encrypted to ${shown} fingerprint ${fp} with a post-quantum key`, {fingerprint: fp, keyset})
  // 3, 4. the shared env parse; never a key of the other format
  const held = readKeysetForValue(keyset, fp, env, 'qf2')
  const key = held.get(fp)
  if (!key || key.format !== 'qf2') throw keyNotHeld(keyset, fp, held, 'qf2')
  // 5. decapsulate; an all-zero ss_X is the small-order ct_X rule
  const {ss, ssX} = xwingDecapsulate(key.xwing, kemCiphertext)
  if (isAllZero(ssX)) {
    return failQf2(
      'invalid_ephemeral_key',
      `the X25519 part of a ${shown} fingerprint ${fp} value's KEM ciphertext is of small order`,
      {fingerprint: fp, keyset},
    )
  }

  // 6, 7. derive, open, strict UTF-8
  const {aesKey, nonce} = deriveQf2KeyAndNonce(ss, kemCiphertext, key.publicKey)
  return openSealed({aad, aesKey, ciphertextAndTag, fp, keyset, nonce}, 'qf2')
}

// ── Encrypt (qf2 spec 7) ────────────────────────────────────────────────

/**
 * The 1216 bytes of a `qf2-pub-` write key with every keyless check of qf2
 * spec 6.1 (length, canonical base64url, ML-KEM modulus check, pk_X rules,
 * small order). Every failure is `invalid_public_key` (spec 7 step 1).
 */
export function decodeQf2PublicKeyForWriter(entry: unknown, keyset: string): Uint8Array {
  if (typeof entry !== 'string' || !entry.startsWith(QF2_PUBLIC_KEY_PREFIX)) {
    return failQf2('invalid_public_key', `recipient is not a "${QF2_PUBLIC_KEY_PREFIX}" public key entry`, {keyset})
  }

  const parsed = parsePublicKeyEntryKeyless(entry)
  if (!parsed.ok || parsed.format !== 'qf2') {
    return failQf2('invalid_public_key', `recipient public key entry ${parsed.ok ? 'is not qf2' : parsed.reason}`, {
      keyset,
    })
  }

  return parsed.publicKey
}

/**
 * THE DETERMINISTIC SEAM for qf2 encryption (spec 7 with a caller-chosen
 * X25519 ephemeral scalar; ML-KEM always draws its own randomness). Holds all
 * writer checks in the spec 7 step 1 order: keyset name, recipient key,
 * plaintext, then capability. Only the public encrypt (fresh randomBytes per
 * call) and tests call it.
 */
export function sealQf2WithEphemeral(
  input: {keyset: string; plaintext: string; recipient: string},
  ephemeralX25519: Uint8Array,
): string {
  const {keyset, plaintext, recipient} = input
  checkWriterKeysetName(keyset)
  const publicKey = decodeQf2PublicKeyForWriter(recipient, keyset)
  if (typeof plaintext !== 'string' || !isWellFormedUtf16(plaintext)) {
    return failQf2('invalid_plaintext', 'plaintext is not a well-formed Unicode string', {keyset})
  }

  const fp = fingerprintOf(publicKey)
  requireXwing(`${shownKeysetName(keyset)} fingerprint ${fp} is a post-quantum key`, {fingerprint: fp, keyset})
  if (!(ephemeralX25519 instanceof Uint8Array) || ephemeralX25519.length !== 32) {
    throw new Error('qf2 seal: the X25519 ephemeral scalar must be 32 bytes')
  }

  let kem: {ciphertext: Buffer; ss: Buffer; ssX: Buffer}
  try {
    kem = xwingEncapsulate(publicKey, ephemeralX25519)
  } catch {
    return failQf2('invalid_public_key', 'the recipient public key was refused by ML-KEM-768 encapsulation', {
      fingerprint: fp,
      keyset,
    })
  }

  if (isAllZero(kem.ssX)) {
    return failQf2('invalid_public_key', 'recipient public key has an X25519 part of small order', {
      fingerprint: fp,
      keyset,
    })
  }

  if (kem.ciphertext.length !== XWING_CIPHERTEXT_LENGTH) throw new Error('X-Wing ciphertext has an unexpected length')
  const {aesKey, nonce} = deriveQf2KeyAndNonce(kem.ss, kem.ciphertext, publicKey)
  const cipher = createCipheriv('aes-256-gcm', aesKey, nonce, {authTagLength: TAG_LENGTH})
  cipher.setAAD(buildQf2Aad(keyset, fp))
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return `qf2:${keyset}:${fp}:${Buffer.concat([kem.ciphertext, sealed]).toString('base64url')}`
}

// ── Keys (qf2 spec 4, 6.1) ──────────────────────────────────────────────

export function formatQf2PrivateKeyEntry(seed: Uint8Array): string {
  if (seed.length !== 32) throw new Error('a qf2 private key (X-Wing seed) is 32 bytes')
  return QF2_PRIVATE_KEY_PREFIX + Buffer.from(seed).toString('base64url')
}

export function formatQf2PublicKeyEntry(publicKey: Uint8Array): string {
  if (publicKey.length !== XWING_PUBLIC_KEY_LENGTH) throw new Error('a qf2 public key is 1216 bytes')
  return QF2_PUBLIC_KEY_PREFIX + Buffer.from(publicKey).toString('base64url')
}

/** The 1216-byte X-Wing public key of a 32-byte seed. unsupported_runtime without X-Wing. */
export function qf2PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  requireXwing('deriving a post-quantum (qf2) public key')
  return new Uint8Array(xwingKeyFromSeed(seed).publicKey)
}

export type Qf2Keypair = {fingerprint: string; publicKey: Uint8Array; seed: Uint8Array}

/**
 * DETERMINISTIC SEAM for qf2 key minting: draw a seed from `random` until the
 * fingerprint is not in `existingFingerprints` (spec 4: a collision with a key
 * of either format is redrawn). unsupported_runtime without X-Wing.
 */
export function mintQf2KeypairWith(
  existingFingerprints: ReadonlySet<string>,
  random: (size: number) => Uint8Array,
): Qf2Keypair {
  requireXwing('minting a post-quantum (qf2) key')
  for (;;) {
    const seed = new Uint8Array(random(32))
    const publicKey = new Uint8Array(xwingKeyFromSeed(seed).publicKey)
    const fp = fingerprintOf(publicKey)
    if (!existingFingerprints.has(fp)) return {fingerprint: fp, publicKey, seed}
  }
}

/** True when the top bit of ct_X is clear (a writer self-check; spec 3.5 step 6). */
export const qf2CtXTopBitClear = (kemCiphertext: Uint8Array): boolean =>
  (kemCiphertext[XWING_CIPHERTEXT_LENGTH - 1] & 0x80) === 0
