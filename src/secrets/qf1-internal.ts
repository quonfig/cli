/**
 * INTERNAL qf1 implementation (bead qfg-mol-hle). Commands MUST NOT import
 * this module: they import src/secrets/qf1.ts, the curated public API. Only
 * that module and tests import this one (test/secrets/dependency-direction
 * and an eslint no-restricted-imports rule enforce it).
 *
 * Why the split: this module holds the deterministic seams the known-answer
 * vectors need (sealWithEphemeralKey, mintKeypairWith) and the raw KDF and
 * X25519 primitives. A reused ephemeral key to one recipient repeats the AES
 * key and nonce, so no production code path may reach a seam; no environment
 * switch guards them, the module boundary does.
 *
 * Normative spec: project/plans/secrets-qf1-spec.md (APPROVED 2026-11-24).
 *   qf1:<KEYSET>:<FINGERPRINT>:<base64url(E || C || T)>
 *   X25519 (RFC 7748) + HKDF-SHA256 (RFC 5869, written out from HMAC) + AES-256-GCM
 * `node:crypto` only. The keyless pieces come from src/verify/secrets.ts
 * (compiled alone into the pre-receive hook); nothing there imports from here.
 * Error text follows spec 9.2: keysets and fingerprints, never key material,
 * env values or plaintext.
 */

/* eslint-disable no-bitwise -- X25519 encodings and bit tests are bitwise by definition */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
} from 'node:crypto'

import {
  KEYSET_NAME_RE,
  PUBLIC_KEY_PREFIX,
  type SecretFormat,
  decodeBase64UrlStrict,
  fingerprintOf,
  invalidKeysetNameText,
  parsePublicKeyEntry as parsePublicKeyEntryKeyless,
  parseQf1Structure,
  shownKeysetName,
} from '../verify/secrets.js'
import {type XwingKey, xwingKeyFromSeed, xwingMissing} from './xwing.js'

// The keyset-name text helpers live with the push hook's parser, so the hook
// and the CLI word an invalid or long name the same way (cross-SDK rule).
export {
  FINGERPRINT_RE,
  KEYSET_NAME_PATTERN_TEXT,
  KEYSET_NAME_RE,
  PUBLIC_KEY_PREFIX,
  invalidKeysetNameText,
  shownKeysetName,
} from '../verify/secrets.js'

// ── Constants (spec 5.1, 6.1) ────────────────────────────────────────────

/** HKDF info: the 22 ASCII bytes `quonfig.com/qf1/X25519`. Private: never hand out the live buffer. */
const HKDF_INFO: Uint8Array = new Uint8Array(Buffer.from('quonfig.com/qf1/X25519', 'ascii'))

/** A fresh copy of the HKDF info bytes (for tests); mutating it cannot affect encryption. */
export function hkdfInfo(): Uint8Array {
  return Uint8Array.from(HKDF_INFO)
}

/** HKDF output length: 32-byte AES-256 key || 12-byte GCM nonce. */
export const OKM_LENGTH = 44
export const TAG_LENGTH = 16
/** Payload minimum: 32-byte E + 16-byte tag (empty plaintext). */
export const MIN_PAYLOAD = 48
/** Text prefix of a private key entry (spec 6.1, decision 23). The prefix alone: no key body appears in this repo. */
export const PRIVATE_KEY_PREFIX = 'qf1-priv-'
const ENTRY_BODY_CHARS = 43
/** qf2 spec 6.1: `qf2-priv-` + 43 canonical base64url characters (the 32-byte X-Wing seed). */
export const QF2_PRIVATE_KEY_PREFIX = 'qf2-priv-'

// ── Errors (spec 9) ──────────────────────────────────────────────────────

export type Qf1ErrorCode =
  | 'decrypt_failed'
  | 'invalid_ephemeral_key'
  | 'invalid_key_entry'
  | 'invalid_keyset_name'
  | 'invalid_plaintext'
  | 'invalid_public_key'
  | 'key_not_held'
  | 'keyset_invalid'
  | 'keyset_missing'
  | 'malformed'
  | 'unsupported_runtime'
  | 'unsupported_version'

/** Public facts an error may carry (spec 9.2). Never key material, env values or plaintext. */
export type Qf1ErrorFields = {
  /** keyset_invalid: 1-based position of the bad entry in the keyset env var. */
  entry?: number
  fingerprint?: string
  /** key_not_held: the fingerprints this machine holds for the keyset, sorted. */
  held?: string[]
  keyset?: string
}

/**
 * A secret-format error of either format (the class keeps its qf1 name; qf2
 * spec 9: every qf1 class applies to qf2). The message starts with the
 * format of the value or key it is about: `qf1 <class>:` or `qf2 <class>:`.
 */
export class Qf1Error extends Error {
  readonly code: Qf1ErrorCode
  entry?: number
  fingerprint?: string
  /** The format the error is about. */
  readonly format: SecretFormat
  held?: string[]
  keyset?: string

  /** `detail` must be built from public facts only (names, fingerprints, positions, lengths). */
  constructor(code: Qf1ErrorCode, detail: string, fields: Qf1ErrorFields = {}, format: SecretFormat = 'qf1') {
    super(`${format} ${code}: ${detail}`)
    this.name = 'Qf1Error'
    this.code = code
    this.format = format
    if (fields.entry !== undefined) this.entry = fields.entry
    if (fields.fingerprint !== undefined) this.fingerprint = fields.fingerprint
    if (fields.held !== undefined) this.held = fields.held
    if (fields.keyset !== undefined) this.keyset = fields.keyset
  }
}

const fail = (code: Qf1ErrorCode, detail: string, fields?: Qf1ErrorFields): never => {
  throw new Qf1Error(code, detail, fields)
}

/** `fail` for an error about a qf2 value or key. */
export const failQf2 = (code: Qf1ErrorCode, detail: string, fields?: Qf1ErrorFields): never => {
  throw new Qf1Error(code, detail, fields, 'qf2')
}

// ── HKDF-SHA256 from HMAC (RFC 5869; spec 5.3) ──────────────────────────

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', key).update(data).digest())
}

/** RFC 5869 2.2 Extract. An empty salt is HashLen zero bytes (HMAC zero-pads the key, so it is the same PRK). */
export function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  return hmacSha256(salt.length === 0 ? new Uint8Array(32) : salt, ikm)
}

/** RFC 5869 2.3 Expand: T(i) = HMAC(PRK, T(i-1) || info || i), OKM = first `length` bytes. */
export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 255 * 32) throw new RangeError('HKDF length out of range')
  const okm = new Uint8Array(length)
  let t: Uint8Array = new Uint8Array(0)
  for (let i = 1, filled = 0; filled < length; i++) {
    t = hmacSha256(prk, Buffer.concat([t, info, Uint8Array.of(i)]))
    okm.set(t.subarray(0, Math.min(t.length, length - filled)), filled)
    filled += t.length
  }

  return okm
}

export function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return hkdfExpand(hkdfExtract(salt, ikm), info, length)
}

// ── X25519 (RFC 7748; spec 5.2) ─────────────────────────────────────────

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const BASE_POINT = (() => {
  const u = new Uint8Array(32)
  u[0] = 9
  return u
})()

const isAllZero = (b: Uint8Array): boolean => b.every((x) => x === 0)

/**
 * X25519(scalar, u) per RFC 7748 section 5: the scalar is clamped, the top bit
 * of u masked and a non-canonical u reduced mod p (OpenSSL does all three).
 * OpenSSL refuses an all-zero result with ERR_OSSL_FAILED_DURING_DERIVATION;
 * ONLY that refusal becomes 32 zero bytes, so callers' all-zero checks cover
 * both behaviours. Any other error propagates.
 */
export function x25519(
  scalar: Uint8Array,
  u: Uint8Array,
  /** Injectable for tests of the error mapping only; production always uses node:crypto. */
  dh: typeof diffieHellman = diffieHellman,
): Uint8Array {
  if (scalar.length !== 32 || u.length !== 32) throw new Error('x25519 needs 32-byte inputs')
  const privateKey = createPrivateKey({format: 'der', key: Buffer.concat([PKCS8_X25519_PREFIX, scalar]), type: 'pkcs8'})
  const publicKey = createPublicKey({format: 'der', key: Buffer.concat([SPKI_X25519_PREFIX, u]), type: 'spki'})
  try {
    return new Uint8Array(dh({privateKey, publicKey}))
  } catch (error) {
    if ((error as {code?: unknown})?.code === 'ERR_OSSL_FAILED_DURING_DERIVATION') return new Uint8Array(32)
    throw error
  }
}

/** The public key of a private key (spec 5.2): X25519(priv, 9). */
export function publicKeyFromPrivate(privateKey: Uint8Array): Uint8Array {
  return x25519(privateKey, BASE_POINT)
}

const P25519 = 2n ** 255n - 19n

function littleEndian(bytes: Uint8Array): bigint {
  let n = 0n
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i])
  return n
}

// ── Fingerprint and key entries (spec 4, 6.1) ───────────────────────────

/** Spec 4: lowercase hex of SHA-256(pub)[0:4]. */
export function fingerprint(publicKey: Uint8Array): string {
  return fingerprintOf(publicKey)
}

/**
 * Parse a private key entry: `qf1-priv-` + exactly 43 canonical base64url
 * characters (32 bytes). Any 32 bytes are valid (stored unclamped, spec 5.2).
 */
export function parsePrivateKeyEntry(entry: string): Uint8Array {
  if (typeof entry !== 'string' || !entry.startsWith(PRIVATE_KEY_PREFIX)) {
    return fail('invalid_key_entry', `private key entry does not start with "${PRIVATE_KEY_PREFIX}"`)
  }

  const body = entry.slice(PRIVATE_KEY_PREFIX.length)
  const bytes = body.length === ENTRY_BODY_CHARS ? decodeBase64UrlStrict(body) : undefined
  if (!bytes || bytes.length !== 32) {
    return fail(
      'invalid_key_entry',
      `private key entry is not "${PRIVATE_KEY_PREFIX}" followed by ${ENTRY_BODY_CHARS} canonical base64url characters (32 bytes)`,
    )
  }

  return bytes
}

/**
 * Parse a qf2 private key entry (qf2 spec 6.1): `qf2-priv-` + exactly 43
 * canonical base64url characters, the 32-byte X-Wing seed. Any 32 bytes are
 * a valid seed. Form only: needs no X-Wing support.
 */
export function parseQf2PrivateKeyEntry(entry: string): Uint8Array {
  if (typeof entry !== 'string' || !entry.startsWith(QF2_PRIVATE_KEY_PREFIX)) {
    return failQf2('invalid_key_entry', `private key entry does not start with "${QF2_PRIVATE_KEY_PREFIX}"`)
  }

  const body = entry.slice(QF2_PRIVATE_KEY_PREFIX.length)
  const bytes = body.length === ENTRY_BODY_CHARS ? decodeBase64UrlStrict(body) : undefined
  if (!bytes || bytes.length !== 32) {
    return failQf2(
      'invalid_key_entry',
      `private key entry is not "${QF2_PRIVATE_KEY_PREFIX}" followed by ${ENTRY_BODY_CHARS} canonical base64url characters (32 bytes)`,
    )
  }

  return bytes
}

/**
 * Parse a public key entry (`quonfig.json` `publicKeys`): the qfg-verify parser,
 * so writer and hook agree. Rejects top bit set, u >= p and small order.
 */
export function parsePublicKeyEntry(entry: string): Uint8Array {
  const parsed = parsePublicKeyEntryKeyless(entry)
  if (!parsed.ok) return fail('invalid_key_entry', `public key entry ${parsed.reason}`)
  // The hook's parser also accepts qf2-pub- entries (qf2 spec 6.1); this one is the qf1 key's (32 bytes).
  if (parsed.format !== 'qf1') {
    return fail('invalid_key_entry', `public key entry is a ${parsed.format} key; this qfg reads only qf1 keys`)
  }

  return parsed.publicKey
}

export function formatPrivateKeyEntry(privateKey: Uint8Array): string {
  if (privateKey.length !== 32) throw new Error('a private key is 32 bytes')
  return PRIVATE_KEY_PREFIX + Buffer.from(privateKey).toString('base64url')
}

export function formatPublicKeyEntry(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error('a public key is 32 bytes')
  return PUBLIC_KEY_PREFIX + Buffer.from(publicKey).toString('base64url')
}

// ── The keyset env var (spec 6.2) ───────────────────────────────────────

/** A private key this machine holds, by format (qf2 spec 6.2 step 5). */
export type HeldKey =
  | {format: 'qf1'; privateKey: Uint8Array; publicKey: Uint8Array}
  | {format: 'qf2'; publicKey: Uint8Array; xwing: XwingKey}

/** Spec 6.2 step 2: ONLY space, tab, CR and LF; never the platform trim (it also strips VT, FF, NBSP, U+2028, ...). */
const ENV_STRIP_RE = /^[\t\n\r ]+|[\t\n\r ]+$/g

/**
 * qf2 spec 6.2 step 4: a private entry of a FUTURE qf version (qf3, ...,
 * qf10, ...). Such an entry is skipped, not parsed and not counted, so a
 * keyset can hold a later key before this version of qfg reads it. `qf2` is
 * no longer future: a `qf2-priv-` entry is parsed, and a malformed one fails
 * the keyset. Anything else that is not a qf1 or qf2 private key (qf0, upper
 * case, a public entry, a bad character, whitespace inside) is
 * keyset_invalid. Trade-off accepted in the spec: a typo in the version digit
 * gives a warning and key_not_held instead of failing the whole keyset.
 */
const FUTURE_PRIVATE_ENTRY_RE = /^(qf(?:[3-9]|[1-9]\d+))-priv-[\w-]+$/

/** A skipped future-version entry: its 1-based position and version prefix (`qf2`). Never its body. */
export type SkippedKeyEntry = {entry: number; version: string}

export type ParsedKeysetEnv = {
  held: Map<string, HeldKey>
  skipped: SkippedKeyEntry[]
  /**
   * 1-based positions of well-formed `qf2-priv-` entries this runtime cannot
   * use (no X-Wing, qf2 spec 6.2): held, not usable, left out of the collision
   * check. No warning; the first qf2 value says what is missing.
   */
  unusable: number[]
}

/**
 * Where the warning about skipped entries goes. The library itself never
 * writes output (qf1-leaks.test.ts), so the default drops it; the command base
 * class (src/index.ts) installs a sink that prints it to stderr.
 */
let keysetWarningSink: (message: string) => void = () => {}

/** Replace the warning sink; returns a function that restores the previous one (tests, commands with --json). */
export function setKeysetWarningSink(sink: (message: string) => void): () => void {
  const previous = keysetWarningSink
  keysetWarningSink = sink
  return () => {
    keysetWarningSink = previous
  }
}

/** The one warning for a parse that skipped entries. Names the keyset, positions and versions only. */
export function skippedEntriesWarning(keyset: string, skipped: readonly SkippedKeyEntry[]): string {
  const where = skipped.map((s) => `entry ${s.entry} (${s.version})`).join(', ')
  const one = skipped.length === 1
  return (
    `Warning: ${shownKeysetName(keyset)} ${where} ${one ? 'is a private key' : 'are private keys'} of a newer ` +
    `secret format than this version of qfg reads; ${one ? 'it is' : 'they are'} ignored.`
  )
}

/**
 * Parse a keyset env var value into fingerprint -> key. `value` undefined means
 * the variable is unset. Entries with the same public key collapse; two
 * different public keys with one fingerprint make the keyset invalid. A
 * future-version entry is skipped with one warning (spec 6.2 step 4).
 */
export function parseKeysetEnv(
  keyset: string,
  value: string | undefined,
  errorFormat: SecretFormat = 'qf1',
): Map<string, HeldKey> {
  const {held, skipped} = parseKeysetEnvWith(parsePrivateKeyEntry, keyset, value, errorFormat)
  if (skipped.length > 0) keysetWarningSink(skippedEntriesWarning(keyset, skipped))
  return held
}

/** parseKeysetEnv without the warning: the held keys plus the skipped future-version entries. */
export function parseKeysetEnvDetailed(keyset: string, value: string | undefined): ParsedKeysetEnv {
  return parseKeysetEnvWith(parsePrivateKeyEntry, keyset, value)
}

/**
 * The keyset env var for a reader of a `format` value: only the variable the
 * value's keyset names, own property only, keyset_missing worded for a value
 * (spec 8 step 2). Warns about skipped future entries through the sink.
 */
export function readKeysetForValue(
  keyset: string,
  fp: string,
  env: EnvLookup,
  format: SecretFormat,
): Map<string, HeldKey> {
  const shown = shownKeysetName(keyset)
  const raw = Object.hasOwn(env, keyset) ? env[keyset] : undefined
  try {
    return parseKeysetEnv(keyset, raw, format)
  } catch (error) {
    if (error instanceof Qf1Error && error.code === 'keyset_missing') {
      throw new Qf1Error(
        'keyset_missing',
        `value is encrypted to ${shown} fingerprint ${fp}; this machine has no ${shown}`,
        {fingerprint: fp, keyset},
        format,
      )
    }

    throw error
  }
}

/**
 * parseKeysetEnvDetailed with the entry parser injectable (tests only). Only a
 * Qf1Error `invalid_key_entry` from the parser becomes `keyset_invalid`; any
 * other error is a bug and propagates.
 */
export function parseKeysetEnvWith(
  parseEntry: (entry: string) => Uint8Array,
  keyset: string,
  value: string | undefined,
  /** The format of the value being read, for the error prefix only. */
  errorFormat: SecretFormat = 'qf1',
): ParsedKeysetEnv {
  const shown = shownKeysetName(keyset)
  const failHere = (code: Qf1ErrorCode, detail: string, fields?: Qf1ErrorFields): never => {
    throw new Qf1Error(code, detail, fields, errorFormat)
  }

  if (value === undefined || value === null) {
    return failHere('keyset_missing', `this machine has no ${shown}`, {keyset})
  }

  const entries = String(value)
    .split(',')
    .map((piece) => piece.replaceAll(ENV_STRIP_RE, ''))
    .filter((piece) => piece.length > 0)
  if (entries.length === 0) return failHere('keyset_missing', `${shown} is set but holds no keys`, {keyset})

  const held = new Map<string, HeldKey>()
  const skipped: SkippedKeyEntry[] = []
  const unusable: number[] = []
  for (const [index, entry] of entries.entries()) {
    const future = FUTURE_PRIVATE_ENTRY_RE.exec(entry)
    if (future) {
      skipped.push({entry: index + 1, version: future[1]})
      continue
    }

    let key: HeldKey
    if (entry.startsWith(QF2_PRIVATE_KEY_PREFIX)) {
      let seed: Uint8Array
      try {
        seed = parseQf2PrivateKeyEntry(entry)
      } catch (error) {
        if (!(error instanceof Qf1Error) || error.code !== 'invalid_key_entry') throw error
        return failHere('keyset_invalid', `${shown} entry ${index + 1} is not a qf2 private key`, {
          entry: index + 1,
          keyset,
        })
      }

      if (xwingMissing() !== undefined) {
        unusable.push(index + 1)
        continue
      }

      const xwing = xwingKeyFromSeed(seed)
      seed.fill(0)
      key = {format: 'qf2', publicKey: new Uint8Array(xwing.publicKey), xwing}
    } else {
      let privateKey: Uint8Array
      try {
        privateKey = parseEntry(entry)
      } catch (error) {
        if (!(error instanceof Qf1Error) || error.code !== 'invalid_key_entry') throw error
        return failHere('keyset_invalid', `${shown} entry ${index + 1} is not a qf1 private key`, {
          entry: index + 1,
          keyset,
        })
      }

      key = {format: 'qf1', privateKey, publicKey: publicKeyFromPrivate(privateKey)}
    }

    // qf2 spec 4: a collision is checked across both formats.
    const fp = fingerprint(key.publicKey)
    const existing = held.get(fp)
    if (existing) {
      // one key, written twice or clamp-equivalent; a qf1 and a qf2 key never compare equal (lengths differ)
      if (Buffer.from(existing.publicKey).equals(key.publicKey)) continue
      return failHere('keyset_invalid', `${shown} holds two different keys with fingerprint ${fp}`, {
        fingerprint: fp,
        keyset,
      })
    }

    held.set(fp, key)
  }

  return {held, skipped, unusable}
}

/**
 * The key_not_held error for a `format` value whose fingerprint `fp` is not a
 * `format` key of the keyset (qf2 spec 8 step 4: lookup is by keyset, format
 * and fingerprint). Lists every held fingerprint, sorted; one of the other
 * format is marked with its format (qf2 spec 9.2).
 */
export function keyNotHeld(
  keyset: string,
  fp: string,
  held: ReadonlyMap<string, HeldKey>,
  format: SecretFormat,
): Qf1Error {
  const shown = shownKeysetName(keyset)
  const heldFps = [...held.keys()].sort()
  const listed = heldFps.map((f) => {
    const other = held.get(f)!.format
    return other === format ? f : `${f} (${other})`
  })
  return new Qf1Error(
    'key_not_held',
    `value is encrypted to ${shown} fingerprint ${fp}; this machine holds ${shown} fingerprints [${listed.join(', ')}]`,
    {fingerprint: fp, held: heldFps, keyset},
    format,
  )
}

// ── Ciphertext string (spec 3) ──────────────────────────────────────────

export type Qf1Parsed = {
  aad: Uint8Array
  ciphertextAndTag: Uint8Array
  ephemeralPublicKey: Uint8Array
  fingerprint: string
  keyset: string
}

/**
 * Spec 3.5 parse, in order. Does NOT reject a small-order E: a reader must
 * first look up the key (spec 8 steps 2-3), and decrypt checks S instead.
 */
export function parseQf1(value: string): Qf1Parsed {
  const parsed = parseQf1Structure(value)
  // The structure parser is shared with the push hook, so an invalid keyset
  // name is already worded by the cross-SDK rule (its length, never the name).
  if (!parsed.ok) return fail(parsed.errorClass, parsed.reason)

  const {aad, ciphertextAndTag, ephemeralPublicKey, fingerprint, keyset} = parsed
  return {aad, ciphertextAndTag, ephemeralPublicKey, fingerprint, keyset}
}

/** True for any string that starts `qf1:`: the one predicate display and redaction paths use (fail closed). */
export function isQf1String(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('qf1:')
}

// ── Derivation (spec 5.3, 5.4) ──────────────────────────────────────────

export type DerivedKey = {aesKey: Uint8Array; hkdfSalt: Uint8Array; nonce: Uint8Array; okm: Uint8Array; prk: Uint8Array}

/** salt = E || pub_r (E as transmitted); PRK = HMAC(salt, S); OKM = Expand(PRK, INFO, 44); K = OKM[0:32], N = OKM[32:44]. */
export function deriveKeyAndNonce(
  sharedSecret: Uint8Array,
  ephemeralPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array,
): DerivedKey {
  const hkdfSalt = new Uint8Array(Buffer.concat([ephemeralPublicKey, recipientPublicKey]))
  const prk = hkdfExtract(hkdfSalt, sharedSecret)
  const okm = hkdfExpand(prk, HKDF_INFO, OKM_LENGTH)
  return {aesKey: okm.subarray(0, 32), hkdfSalt, nonce: okm.subarray(32, 44), okm, prk}
}

/** AAD = ASCII `qf1:<KEYSET>:<FINGERPRINT>:` (spec 5.4). */
export function buildAad(keyset: string, fp: string): Uint8Array {
  return new Uint8Array(Buffer.from(`qf1:${keyset}:${fp}:`, 'latin1'))
}

// ── Encrypt (spec 7) ────────────────────────────────────────────────────

/** True when the UTF-16 string has no unpaired surrogate (spec 3.3); an own scan, not String.prototype.isWellFormed. */
export function isWellFormedUtf16(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) // eslint-disable-line unicorn/prefer-code-point -- UTF-16 code units are the point
    if (c >= 0xd8_00 && c <= 0xdb_ff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : -1 // eslint-disable-line unicorn/prefer-code-point
      if (next < 0xdc_00 || next > 0xdf_ff) return false
      i++ // a valid pair
    } else if (c >= 0xdc_00 && c <= 0xdf_ff) {
      return false
    }
  }

  return true
}

export type SealInput = {
  keyset: string
  plaintext: string
  /** The recipient public key as 32 raw bytes. */
  publicKey: Uint8Array
}

/** Spec 2 keyset-name check, as the writer's first step (spec 7 step 1). */
export function checkWriterKeysetName(keyset: unknown): asserts keyset is string {
  if (typeof keyset !== 'string') {
    // Never String() an arbitrary value into the message: it may be anything.
    throw new Qf1Error(
      'invalid_keyset_name',
      `keyset name is not a string (got ${keyset === null ? 'null' : typeof keyset})`,
    )
  }

  if (!KEYSET_NAME_RE.test(keyset)) {
    throw new Qf1Error('invalid_keyset_name', invalidKeysetNameText(keyset))
  }
}

/**
 * THE DETERMINISTIC SEAM (spec 7 with a caller-chosen priv_e). Holds ALL writer
 * checks, in the decision-47 order: keyset name, recipient key (length, top
 * bit, canonical), plaintext well-formedness, then the small-order check on S.
 * Only the public `encrypt` (fresh randomBytes(32) per call) and the vector
 * tests call it; reusing an ephemeral key repeats the AES key and nonce.
 */
export function sealWithEphemeralKey(
  {keyset, plaintext, publicKey}: SealInput,
  ephemeralPrivateKey: Uint8Array,
): string {
  // Step 1, in this order (decision 47).
  checkWriterKeysetName(keyset)
  if (
    !(publicKey instanceof Uint8Array) ||
    publicKey.length !== 32 ||
    (publicKey[31] & 0x80) !== 0 ||
    littleEndian(publicKey) >= P25519
  ) {
    return fail('invalid_public_key', 'recipient public key must be 32 canonical bytes with the top bit clear', {
      keyset,
    })
  }

  if (typeof plaintext !== 'string' || !isWellFormedUtf16(plaintext)) {
    return fail('invalid_plaintext', 'plaintext is not a well-formed Unicode string', {keyset})
  }

  // Step 2 is the caller's: priv_e.
  if (!(ephemeralPrivateKey instanceof Uint8Array) || ephemeralPrivateKey.length !== 32) {
    throw new Error('qf1 seal: the ephemeral private key must be 32 bytes')
  }

  // Step 3.
  const ephemeralPublicKey = publicKeyFromPrivate(ephemeralPrivateKey)
  const sharedSecret = x25519(ephemeralPrivateKey, publicKey)
  if (isAllZero(sharedSecret)) {
    return fail('invalid_public_key', 'recipient public key is a point of small order', {keyset})
  }

  // Steps 4-6.
  const fp = fingerprint(publicKey)
  const {aesKey, nonce} = deriveKeyAndNonce(sharedSecret, ephemeralPublicKey, publicKey)
  const cipher = createCipheriv('aes-256-gcm', aesKey, nonce, {authTagLength: TAG_LENGTH})
  cipher.setAAD(buildAad(keyset, fp))
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return `qf1:${keyset}:${fp}:${Buffer.concat([ephemeralPublicKey, sealed]).toString('base64url')}`
}

/**
 * The 32 bytes of a `qf1-pub-` entry, structure only (prefix, 43 canonical
 * base64url characters). Canonical-u, top-bit and small-order checks are left
 * to sealWithEphemeralKey so the writer keeps the decision-47 order.
 */
export function decodePublicKeyEntryForWriter(entry: unknown): Uint8Array {
  if (typeof entry !== 'string' || !entry.startsWith(PUBLIC_KEY_PREFIX)) {
    return fail('invalid_public_key', `recipient is not a "${PUBLIC_KEY_PREFIX}" public key entry`)
  }

  const body = entry.slice(PUBLIC_KEY_PREFIX.length)
  const bytes = body.length === ENTRY_BODY_CHARS ? decodeBase64UrlStrict(body) : undefined
  if (!bytes || bytes.length !== 32) {
    return fail(
      'invalid_public_key',
      `recipient is not "${PUBLIC_KEY_PREFIX}" followed by ${ENTRY_BODY_CHARS} canonical base64url characters (32 bytes)`,
    )
  }

  return bytes
}

// ── Decrypt (spec 8) ────────────────────────────────────────────────────

export type EnvLookup = Readonly<Record<string, string | undefined>>

/**
 * Decrypt a qf1 value with the private keys in `env` (default: this program's environment).
 * Reads ONLY the variable named by the value's keyset, and only after that name
 * passed spec 2; looks the key up by (keyset, fingerprint), never by trying
 * keys. Throws Qf1Error.
 */
export function decrypt(value: string, env: EnvLookup): string {
  // 1. parse (malformed, unsupported_version, invalid_keyset_name)
  const parsed = parseQf1(value)
  const {aad, ciphertextAndTag, ephemeralPublicKey, keyset} = parsed
  const fp = parsed.fingerprint
  const shown = shownKeysetName(keyset)
  // 2. the one env var (own property only), parsed per 6.2 (keyset_missing, keyset_invalid)
  const held = readKeysetForValue(keyset, fp, env, 'qf1')
  // 3. lookup by keyset, format and fingerprint (key_not_held); never a key of the other format
  const key = held.get(fp)
  if (!key || key.format !== 'qf1') throw keyNotHeld(keyset, fp, held, 'qf1')

  // 4. shared secret (invalid_ephemeral_key)
  const sharedSecret = x25519(key.privateKey, ephemeralPublicKey)
  if (isAllZero(sharedSecret)) {
    return fail('invalid_ephemeral_key', `the ephemeral key of a ${shown} fingerprint ${fp} value is of small order`, {
      fingerprint: fp,
      keyset,
    })
  }

  // 5-6. derive, then GCM with the header as AAD (decrypt_failed)
  const {aesKey, nonce} = deriveKeyAndNonce(sharedSecret, ephemeralPublicKey, key.publicKey)
  return openSealed({aad, aesKey, ciphertextAndTag, fp, keyset, nonce}, 'qf1')
}

/**
 * Spec 8 steps 6-7, shared by both formats: AES-256-GCM-Decrypt with the
 * header as AAD, then strict UTF-8 (a leading U+FEFF is part of the value).
 * Both failures are decrypt_failed.
 */
export function openSealed(
  input: {
    aad: Uint8Array
    aesKey: Uint8Array
    ciphertextAndTag: Uint8Array
    fp: string
    keyset: string
    nonce: Uint8Array
  },
  format: SecretFormat,
): string {
  const {aad, aesKey, ciphertextAndTag, fp, keyset, nonce} = input
  const shown = shownKeysetName(keyset)
  const failHere = (detail: string): never => {
    throw new Qf1Error('decrypt_failed', detail, {fingerprint: fp, keyset}, format)
  }

  const tagStart = ciphertextAndTag.length - TAG_LENGTH
  const decipher = createDecipheriv('aes-256-gcm', aesKey, nonce, {authTagLength: TAG_LENGTH})
  decipher.setAAD(aad)
  decipher.setAuthTag(ciphertextAndTag.subarray(tagStart))
  let plaintextBytes: Buffer
  try {
    plaintextBytes = Buffer.concat([decipher.update(ciphertextAndTag.subarray(0, tagStart)), decipher.final()])
  } catch {
    return failHere(`authentication failed for ${shown} fingerprint ${fp}`)
  }

  try {
    return new TextDecoder('utf8', {fatal: true, ignoreBOM: true}).decode(plaintextBytes)
  } catch {
    return failHere(`the ${shown} fingerprint ${fp} plaintext is not valid UTF-8`)
  } finally {
    plaintextBytes.fill(0)
  }
}

// ── Minting (spec 4, decision 42) ───────────────────────────────────────

export type Keypair = {fingerprint: string; privateKey: Uint8Array; publicKey: Uint8Array}

/**
 * DETERMINISTIC SEAM for key minting: draw from `random` until the
 * fingerprint is not in `existingFingerprints` (decision 42). The public
 * `mintKeypair` passes node:crypto randomBytes; tests inject a sequence.
 */
export function mintKeypairWith(
  existingFingerprints: ReadonlySet<string>,
  random: (size: number) => Uint8Array,
): Keypair {
  for (;;) {
    const privateKey = new Uint8Array(random(32))
    const publicKey = publicKeyFromPrivate(privateKey)
    const fp = fingerprint(publicKey)
    if (!existingFingerprints.has(fp)) return {fingerprint: fp, privateKey, publicKey}
  }
}
