import {createHash} from 'node:crypto'

import {parseQf1, shownKeysetName} from '../secrets/qf1.js'

/**
 * Shared secret-redaction helper (qfg-38lp). Every CLI path that would show a
 * secret (or `confidential`) value goes through here instead of printing the
 * plaintext. Plaintext is only ever printed by `qfg get --reveal`.
 */

const FINGERPRINT_PREFIX = '*****'

/** Plaintext shorter than this never has its tail shown. */
export const LAST4_MIN_LENGTH = 12

export type RedactedSummary = {
  /** true for `decryptWith` and qf1 values, false for confidential-only values */
  encrypted: boolean
  /** qf1 only: why this machine could not read the value (class and the plan 3.6 text). */
  error?: {code: string; message: string}
  /** `*****<first 5 hex of md5>` — absent only before the value is encrypted */
  fingerprint?: string
  /** last 4 chars of the plaintext, only when the plaintext is >= 12 chars */
  last4?: string
  /** qf1 only: the fingerprint of the public key the value is encrypted to (not the md5 `fingerprint`) */
  keyFingerprint?: string
  /** qf1 only: the keyset the value is encrypted to */
  keyset?: string
  /** plaintext length — absent only when the plaintext is not known */
  length?: number
  /** qf1 only: whether this machine could decrypt it */
  readable?: boolean
  redacted: true
}

/**
 * The SDK telemetry fingerprint: `*****` + the first 5 hex chars of the md5.
 * Identical to sdk-node resolver.ts makeConfidential (and sdk-ruby), so the
 * value the CLI shows matches what telemetry and the UI report.
 */
export const fingerprint = (value: string): string =>
  `${FINGERPRINT_PREFIX}${createHash('md5').update(value).digest('hex').slice(0, 5)}`

/**
 * The last four characters of a plaintext, by code point (an emoji is one
 * character, never half a surrogate pair), with control characters escaped
 * as \\uXXXX so a trailing newline or escape sequence cannot break or
 * restyle the line it is printed on. Never more characters than before.
 */
const lastFour = (plaintext: string): string =>
  [...plaintext]
    .slice(-4)
    .map((ch) => {
      const cp = ch.codePointAt(0)!
      return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) ? `\\u${cp.toString(16).padStart(4, '0')}` : ch
    })
    .join('')

/**
 * Build the redacted summary for a value.
 *
 * - `ciphertext` given: an encrypted value. Like the SDK resolver, the
 *   fingerprint hashes the CIPHERTEXT (that is what telemetry sees).
 * - `encrypted: true` without ciphertext: about to be encrypted (e.g. a confirm
 *   prompt before the write) — no fingerprint yet.
 * - neither: a confidential-but-unencrypted value; the fingerprint hashes the
 *   plaintext, again matching the SDK.
 *
 * `plaintext` may be omitted when it is not known (e.g. ciphertext that could
 * not be decrypted); length and last4 are then left out.
 */
export const redactedSummary = ({
  ciphertext,
  encrypted,
  plaintext,
}: {
  ciphertext?: string
  encrypted?: boolean
  plaintext?: string
}): RedactedSummary => {
  const isEncrypted = ciphertext !== undefined || encrypted === true
  const hashed = ciphertext ?? (isEncrypted ? undefined : plaintext)

  const summary: RedactedSummary = {encrypted: isEncrypted, redacted: true}

  if (hashed !== undefined) summary.fingerprint = fingerprint(hashed)
  if (plaintext !== undefined) summary.length = plaintext.length
  if (plaintext !== undefined && plaintext.length >= LAST4_MIN_LENGTH) summary.last4 = lastFour(plaintext)

  return summary
}

/**
 * One-line human display, e.g.
 *   [encrypted *****3fa9c, 51 chars, ends …a1b2]
 *   [encrypted, 10 chars]                 (before encryption, no fingerprint)
 *   [confidential *****1c2d3, 10 chars]
 */
export const redactedDisplay = (summary: RedactedSummary): string => {
  const kind = summary.encrypted ? 'encrypted' : 'confidential'
  // qf1: `[encrypted QUONFIG_KEYSET_PROD/9c1e2f3a *****3fa9c, ...]`
  const label = summary.keyset ? `${kind} ${shownKeysetName(summary.keyset)}/${summary.keyFingerprint ?? '?'}` : kind
  const head = summary.fingerprint ? `${label} ${summary.fingerprint}` : label
  const parts = [head]
  if (typeof summary.length === 'number') parts.push(`${summary.length} chars`)
  if (summary.last4) parts.push(`ends …${summary.last4}`)
  if (summary.readable === false) parts.push(`not readable here: ${summary.error?.code ?? 'unknown'}`)
  return `[${parts.join(', ')}]`
}

type Json = unknown

/** True for a string that parses as a qf1 value without a key (spec 3.5 steps 1-7). */
const isStructurallyQf1 = (value: unknown): boolean => {
  if (typeof value !== 'string' || !value.startsWith('qf1:')) return false
  try {
    parseQf1(value)
    return true
  } catch {
    return false
  }
}

/**
 * Deep-copy a stored config document, replacing the plaintext of every
 * confidential-but-UNencrypted rule value with its redacted display. Encrypted
 * values (`decryptWith`) are ciphertext and are left as they are.
 */
export const scrubConfidentialValues = <T>(doc: T): T => {
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map((item) => walk(item))
    if (node === null || typeof node !== 'object') return node

    const record = node as Record<string, Json>
    const out: Record<string, Json> = {}
    for (const [k, v] of Object.entries(record)) out[k] = walk(v)

    // A qf1 value is ciphertext, like a decryptWith value: left as it is.
    // Only one that parses as qf1 (keyless, structure only) counts: a
    // plaintext that merely starts `qf1:` is hashed like any other.
    const qf1 = isStructurallyQf1(record.value)
    if (
      record.confidential === true &&
      !record.decryptWith &&
      !qf1 &&
      record.value !== undefined &&
      record.value !== null
    ) {
      const plaintext = typeof record.value === 'string' ? record.value : JSON.stringify(record.value)
      out.value = redactedDisplay(redactedSummary({plaintext}))
    }

    return out
  }

  return walk(doc) as T
}

/**
 * Scrub anything headed for a --verbose / debug log line (qfg-38lp): objects
 * are deep-scrubbed, and a string that is itself JSON (e.g. a pre-stringified
 * request body) is parsed, scrubbed and re-serialised.
 */
export const scrubForLog = (message: unknown): unknown => {
  if (typeof message === 'string') {
    const trimmed = message.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return message
    try {
      return JSON.stringify(scrubConfidentialValues(JSON.parse(trimmed)), null, 2)
    } catch {
      return message
    }
  }

  return scrubConfidentialValues(message)
}
