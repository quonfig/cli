/**
 * The X-Wing KEM for qf2 secrets (bead qfg-71so0.9): ML-KEM-768 (FIPS 203)
 * and X25519, combined with SHA3-256, as restated in
 * project/plans/secrets-qf2-spec.md section 5.2
 * (draft-connolly-cfrg-xwing-kem-11). Ported from sdk-node src/xwing.ts, plus
 * encapsulation (the cli is the one writer).
 *
 * `node:crypto` only. ML-KEM arrived in Node 24.7 and qfg supports older Node
 * (engines >= 20.9), so whether this runtime can do X-Wing is PROBED once
 * (spec 9.4), never decided by comparing versions. Every ML-KEM call goes
 * through the `crypto` namespace object, never a named import, because a
 * named import of an export an older Node lacks fails at load.
 *
 * This module holds no secret-format rules and raises no format errors: a
 * library failure propagates for the qf2 code to classify. Never log or
 * return key material from here except to the qf2 module.
 */

import type {KeyObject} from 'node:crypto'

import * as nodeCrypto from 'node:crypto'

// ── X25519 (RFC 7748) ───────────────────────────────────────────────────

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const BASE_POINT = Buffer.concat([Buffer.of(9), Buffer.alloc(31)])

/**
 * X25519(scalar, u): OpenSSL clamps the scalar, masks the top bit of u and
 * reduces a non-canonical u. Its refusal of an all-zero result
 * (ERR_OSSL_FAILED_DURING_DERIVATION) is returned as 32 zero bytes, so the
 * caller's all-zero check covers both behaviours; any other error propagates.
 */
export function x25519Raw(scalar: Uint8Array, u: Uint8Array): Buffer {
  try {
    const privateKey = nodeCrypto.createPrivateKey({
      format: 'der',
      key: Buffer.concat([PKCS8_X25519_PREFIX, scalar]),
      type: 'pkcs8',
    })
    const publicKey = nodeCrypto.createPublicKey({
      format: 'der',
      key: Buffer.concat([SPKI_X25519_PREFIX, u]),
      type: 'spki',
    })
    return nodeCrypto.diffieHellman({privateKey, publicKey})
  } catch (error) {
    if ((error as {code?: unknown})?.code === 'ERR_OSSL_FAILED_DURING_DERIVATION') return Buffer.alloc(32)
    throw error
  }
}

export const isAllZero = (b: Uint8Array): boolean => b.every((x) => x === 0)

// ── X-Wing (qf2 spec 5.1, 5.2) ──────────────────────────────────────────

export const XWING_PUBLIC_KEY_LENGTH = 1216
export const XWING_CIPHERTEXT_LENGTH = 1120
export const XWING_SEED_LENGTH = 32
const MLKEM_PUBLIC_KEY_LENGTH = 1184
const MLKEM_CIPHERTEXT_LENGTH = 1088
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex') // ASCII \.//^\

/** A seed-only ML-KEM-768 PKCS#8 (RFC 9935 "seed" choice), then the 64 bytes d || z. */
const MLKEM768_PKCS8_SEED_PREFIX = Buffer.from('3054020100300b060960864801650304040204428040', 'hex')
/** The SPKI DER header in front of the 1184-byte ML-KEM-768 public key. */
const MLKEM768_SPKI_HEADER = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex')

type Decapsulate = (key: KeyObject, ciphertext: Uint8Array) => Buffer
type Encapsulate = (key: KeyObject) => {ciphertext: Buffer; sharedKey: Buffer}

function decapsulateFn(): Decapsulate | undefined {
  const fn = (nodeCrypto as unknown as {decapsulate?: unknown}).decapsulate
  return typeof fn === 'function' ? (fn as Decapsulate) : undefined
}

function encapsulateFn(): Encapsulate | undefined {
  const fn = (nodeCrypto as unknown as {encapsulate?: unknown}).encapsulate
  return typeof fn === 'function' ? (fn as Encapsulate) : undefined
}

const unavailable = (what: string): Error =>
  Object.assign(new Error(`crypto.${what} is not available`), {code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'})

function shake256(data: Uint8Array, length: number): Buffer {
  return nodeCrypto.createHash('shake256', {outputLength: length}).update(data).digest()
}

/** An expanded X-Wing private key (spec 5.2). */
export type XwingKey = {
  mlkemPrivateKey: KeyObject
  /** pk_M || pk_X, 1216 bytes: what the fingerprint and HKDF salt use. */
  publicKey: Buffer
  /** sk_X, unclamped as stored (clamped at use). */
  x25519PrivateKey: Buffer
  x25519PublicKey: Buffer
}

/** Key expansion from the 32-byte seed. Call only when xwingMissing() is undefined. */
export function xwingKeyFromSeed(seed: Uint8Array): XwingKey {
  const expanded = shake256(seed, 96)
  const mlkemPrivateKey = nodeCrypto.createPrivateKey({
    format: 'der',
    key: Buffer.concat([MLKEM768_PKCS8_SEED_PREFIX, expanded.subarray(0, 64)]),
    type: 'pkcs8',
  })
  const spki = nodeCrypto.createPublicKey(mlkemPrivateKey).export({format: 'der', type: 'spki'}) as Buffer
  const mlkemPublicKey = spki.subarray(MLKEM768_SPKI_HEADER.length)
  if (!spki.subarray(0, MLKEM768_SPKI_HEADER.length).equals(MLKEM768_SPKI_HEADER)) {
    throw new Error('ML-KEM-768 public key has an unexpected encoding')
  }

  if (mlkemPublicKey.length !== MLKEM_PUBLIC_KEY_LENGTH)
    throw new Error('ML-KEM-768 public key has an unexpected length')
  const x25519PrivateKey = Buffer.from(expanded.subarray(64, 96))
  expanded.fill(0)
  const x25519PublicKey = x25519Raw(x25519PrivateKey, BASE_POINT)
  return {
    mlkemPrivateKey,
    publicKey: Buffer.concat([mlkemPublicKey, x25519PublicKey]),
    x25519PrivateKey,
    x25519PublicKey,
  }
}

export type XwingSharedSecret = {
  /** The combined 32-byte shared secret. */
  ss: Buffer
  /** All zero when ct_X is a small-order point; the caller must check. */
  ssX: Buffer
}

const combine = (ssM: Uint8Array, ssX: Uint8Array, ctX: Uint8Array, pkX: Uint8Array): Buffer =>
  nodeCrypto
    .createHash('sha3-256')
    .update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL]))
    .digest()

/**
 * Decapsulate the 1120-byte ciphertext as transmitted. ML-KEM never fails for
 * a 1088-byte input (implicit rejection); the GCM tag catches a wrong one.
 */
export function xwingDecapsulate(key: XwingKey, ciphertext: Uint8Array): XwingSharedSecret {
  const decapsulate = decapsulateFn()
  if (decapsulate === undefined) throw unavailable('decapsulate')
  const ctM = ciphertext.subarray(0, MLKEM_CIPHERTEXT_LENGTH)
  const ctX = ciphertext.subarray(MLKEM_CIPHERTEXT_LENGTH, XWING_CIPHERTEXT_LENGTH)
  const ssM = Buffer.from(decapsulate(key.mlkemPrivateKey, ctM))
  const ssX = x25519Raw(key.x25519PrivateKey, ctX)
  return {ss: combine(ssM, ssX, ctX, key.x25519PublicKey), ssX}
}

/**
 * Encapsulate to a 1216-byte X-Wing public key (spec 5.2, writer). ML-KEM
 * draws its own randomness; `ephemeralX25519` is the 32-byte ek_X (the caller
 * draws it from a CSPRNG). The caller has already run every keyless check of
 * spec 6.1 on `publicKey`; OpenSSL refuses an out-of-range pk_M at import too.
 */
export function xwingEncapsulate(
  publicKey: Uint8Array,
  ephemeralX25519: Uint8Array,
): {ciphertext: Buffer; ss: Buffer; ssX: Buffer} {
  const encapsulate = encapsulateFn()
  if (encapsulate === undefined) throw unavailable('encapsulate')
  const pkM = publicKey.subarray(0, MLKEM_PUBLIC_KEY_LENGTH)
  const pkX = publicKey.subarray(MLKEM_PUBLIC_KEY_LENGTH, XWING_PUBLIC_KEY_LENGTH)
  const mlkemPublicKey = nodeCrypto.createPublicKey({
    format: 'der',
    key: Buffer.concat([MLKEM768_SPKI_HEADER, pkM]),
    type: 'spki',
  })
  const {ciphertext: ctM, sharedKey: ssM} = encapsulate(mlkemPublicKey)
  const ctX = x25519Raw(ephemeralX25519, BASE_POINT)
  const ssX = x25519Raw(ephemeralX25519, pkX)
  return {ciphertext: Buffer.concat([ctM, ctX]), ss: combine(ssM, ssX, ctX, pkX), ssX}
}

// ── Capability probe (qf2 spec 9.4) ─────────────────────────────────────

/** What this runtime lacks for X-Wing (read and write), or undefined when it has everything. */
function probe(): string | undefined {
  try {
    if (nodeCrypto.createHash('sha3-256').update('').digest().length !== 32) return 'SHA3-256'
  } catch {
    return 'SHA3-256'
  }

  try {
    if (shake256(Buffer.alloc(0), 96).length !== 96) return 'SHAKE256'
  } catch {
    return 'SHAKE256'
  }

  const decapsulate = decapsulateFn()
  const encapsulate = encapsulateFn()
  if (decapsulate === undefined || encapsulate === undefined) return 'ML-KEM-768'
  try {
    // The exact calls a read and a write make: import a fixed seed, export its
    // public key, encapsulate to it and decapsulate the result.
    const key = nodeCrypto.createPrivateKey({
      format: 'der',
      key: Buffer.concat([MLKEM768_PKCS8_SEED_PREFIX, Buffer.alloc(64)]),
      type: 'pkcs8',
    })
    const pub = nodeCrypto.createPublicKey(key)
    const spki = pub.export({format: 'der', type: 'spki'}) as Buffer
    if (spki.length !== MLKEM768_SPKI_HEADER.length + MLKEM_PUBLIC_KEY_LENGTH) return 'ML-KEM-768'
    const {ciphertext, sharedKey} = encapsulate(pub)
    if (ciphertext.length !== MLKEM_CIPHERTEXT_LENGTH || !decapsulate(key, ciphertext).equals(sharedKey)) {
      return 'ML-KEM-768'
    }
  } catch {
    return 'ML-KEM-768'
  }

  return undefined
}

let probed: undefined | {missing: string | undefined}
let forced: boolean | undefined

/** What is missing for X-Wing in this runtime (probed once), or undefined. */
export function xwingMissing(): string | undefined {
  if (forced !== undefined) return forced ? undefined : 'ML-KEM-768'
  if (probed === undefined) probed = {missing: probe()}
  return probed.missing
}

/** TEST ONLY: force the probe's answer (`undefined` restores the real one). */
export function setXwingProbeForTesting(value: boolean | undefined): void {
  forced = value
}

/** The release that has every X-Wing primitive qfg probes for (spec 5.2 table). */
export const NODE_WITH_XWING = 'Node 24.7'
