/**
 * Key entry formats, keyed by prefix (bead qfg-mol-5l7.2). Keyset code that
 * reads, mints or hands over key ENTRIES (`quonfig.json` publicKeys, the
 * private entry of `keyset create` / `keyset rotate start`) looks the format
 * up here instead of hard-coding qf1, so a later format (spec decision 51:
 * `keyset rotate start KS --alg xwing`) is one more row.
 *
 * qf1 (X25519) and qf2 (X-Wing, post-quantum; bead qfg-71so0.9) exist.
 * New keys are always minted in MINT_FORMAT, qf2 (qf2 spec 12: no flag).
 * Every function takes and returns entry TEXT; no error names the entry it
 * rejects.
 */
import {fingerprintOf, parsePublicKeyEntry as parsePublicKeyEntryKeyless} from '../verify/secrets.js'
import {
  type EnvLookup,
  PRIVATE_KEY_PREFIX,
  PUBLIC_KEY_PREFIX,
  decrypt,
  encrypt,
  fingerprint,
  QF2_PRIVATE_KEY_PREFIX,
  QF2_PUBLIC_KEY_PREFIX,
  formatPrivateKeyEntry,
  formatPublicKeyEntry,
  formatQf2PrivateKeyEntry,
  formatQf2PublicKeyEntry,
  keysetEnvSummary,
  mintKeypair,
  mintQf2Keypair,
  parsePrivateKeyEntry,
  parsePublicKeyEntry,
  parseQf2PrivateKeyEntry,
  publicKeyFromPrivate,
  qf2MintRefusal,
  qf2PublicKeyFromSeed,
} from './qf1.js'

/** A freshly minted keypair as entries. `privateEntry` goes to the operator once, never to a commit. */
export type MintedEntries = {fingerprint: string; privateEntry: string; publicEntry: string}

export type KeyFormat = {
  /** Decrypt a value of this format with the keyset's entries in `env` (spec 8). Throws Qf1Error. */
  decrypt(value: string, env: EnvLookup): string
  /** Encrypt `plaintext` to a public entry of this format, with a fresh ephemeral key (spec 7). */
  encrypt(keyset: string, publicEntry: string, plaintext: string): string
  /** The fingerprints of this format's private entries in a keyset env var value (spec 6.2). Throws Qf1Error. */
  heldFingerprints(keyset: string, envValue: string | undefined): string[]
  /** Fingerprint of a public entry (spec 4). Throws on an invalid entry. */
  publicFingerprint(entry: string): string
  /** The public entry matching a private entry. Throws on an invalid private entry. */
  publicEntryOf(privateEntry: string): string
  /** A new keypair whose fingerprint is not in `existing` (spec 4, decision 42). */
  mint(existing: ReadonlySet<string>): MintedEntries
  /** Why this runtime cannot mint this format (unsupported_runtime text), or undefined. Checked before anything is written. */
  mintRefusal(action?: string): string | undefined
  /** How status output names the format. */
  readonly label: string
  readonly privatePrefix: string
  readonly publicPrefix: string
  /** What every stored value of this format starts with (`qf1:`). */
  readonly valuePrefix: string
  readonly version: string
}

const qf1: KeyFormat = {
  decrypt: (value, env) => decrypt(value, env),
  encrypt: (keyset, recipient, plaintext) => encrypt({keyset, plaintext, recipient}),
  heldFingerprints: (keyset, envValue) => heldOfFormat(keyset, envValue, 'qf1'),
  label: 'qf1 (X25519)',
  mint(existing) {
    const k = mintKeypair(existing)
    return {
      fingerprint: k.fingerprint,
      privateEntry: formatPrivateKeyEntry(k.privateKey),
      publicEntry: formatPublicKeyEntry(k.publicKey),
    }
  },
  // qf1 needs nothing a supported Node lacks.
  // eslint-disable-next-line unicorn/no-useless-undefined
  mintRefusal: () => undefined,
  privatePrefix: PRIVATE_KEY_PREFIX,
  publicEntryOf: (privateEntry) => formatPublicKeyEntry(publicKeyFromPrivate(parsePrivateKeyEntry(privateEntry))),
  publicFingerprint: (entry) => fingerprint(parsePublicKeyEntry(entry)),
  publicPrefix: PUBLIC_KEY_PREFIX,
  valuePrefix: 'qf1:',
  version: 'qf1',
}

/** The fingerprints of `format`'s usable private entries in a keyset env var value, sorted. */
function heldOfFormat(keyset: string, envValue: string | undefined, format: string): string[] {
  const {formats, held} = keysetEnvSummary(keyset, envValue)
  return held.filter((fp) => formats.get(fp) === format)
}

/** The 1216 bytes of a valid qf2-pub- entry (qf2 spec 6.1, the hook's checks). Throws on anything else. */
function qf2PublicKey(entry: string): Uint8Array {
  const parsed = parsePublicKeyEntryKeyless(entry)
  if (!parsed.ok || parsed.format !== 'qf2') throw new Error('not a valid qf2 public key entry')
  return parsed.publicKey
}

const qf2: KeyFormat = {
  decrypt: (value, env) => decrypt(value, env),
  encrypt: (keyset, recipient, plaintext) => encrypt({keyset, plaintext, recipient}),
  heldFingerprints: (keyset, envValue) => heldOfFormat(keyset, envValue, 'qf2'),
  label: 'qf2 (X-Wing, post-quantum)',
  mint(existing) {
    const k = mintQf2Keypair(existing)
    return {
      fingerprint: k.fingerprint,
      privateEntry: formatQf2PrivateKeyEntry(k.seed),
      publicEntry: formatQf2PublicKeyEntry(k.publicKey),
    }
  },
  mintRefusal: (action) => qf2MintRefusal(action),
  privatePrefix: QF2_PRIVATE_KEY_PREFIX,
  publicEntryOf: (privateEntry) => formatQf2PublicKeyEntry(qf2PublicKeyFromSeed(parseQf2PrivateKeyEntry(privateEntry))),
  publicFingerprint: (entry) => fingerprintOf(qf2PublicKey(entry)),
  publicPrefix: QF2_PUBLIC_KEY_PREFIX,
  valuePrefix: 'qf2:',
  version: 'qf2',
}

/** Every format this qfg knows, oldest first. */
export const KEY_FORMATS: readonly KeyFormat[] = Object.freeze([qf1, qf2])

/**
 * The format `keyset create` and `keyset rotate start` mint (qf2 spec 12,
 * Jeff 2026-12-16): always X-Wing, no flag. qf1 keys are still read, and
 * re-encrypted to the new key at `keyset rotate finish`.
 */
export const MINT_FORMAT: KeyFormat = qf2

/** The format named `version`; throws for one this qfg does not know. */
export function keyFormat(version: string): KeyFormat {
  const found = KEY_FORMATS.find((f) => f.version === version)
  if (!found) throw new Error(`this qfg does not know the key format ${JSON.stringify(version.slice(0, 16))}`)
  return found
}

/** The format whose public prefix starts `entry`, or undefined (also for a private entry). */
export function formatOfPublicEntry(entry: unknown): KeyFormat | undefined {
  if (typeof entry !== 'string') return undefined
  return KEY_FORMATS.find((f) => entry.startsWith(f.publicPrefix))
}

/** The format whose private prefix starts `entry`, or undefined (also for a public entry). */
export function formatOfPrivateEntry(entry: unknown): KeyFormat | undefined {
  if (typeof entry !== 'string') return undefined
  return KEY_FORMATS.find((f) => entry.startsWith(f.privatePrefix))
}

/** The format of a stored value, by its prefix (`qf1:`), or undefined. */
export function formatOfValue(value: unknown): KeyFormat | undefined {
  if (typeof value !== 'string') return undefined
  return KEY_FORMATS.find((f) => value.startsWith(f.valuePrefix))
}
