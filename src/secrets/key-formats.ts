/**
 * Key entry formats, keyed by prefix (bead qfg-mol-5l7.2). Keyset code that
 * reads, mints or hands over key ENTRIES (`quonfig.json` publicKeys, the
 * private entry of `keyset create` / `keyset rotate start`) looks the format
 * up here instead of hard-coding qf1, so a later format (spec decision 51:
 * `keyset rotate start KS --alg xwing`) is one more row.
 *
 * Only qf1 exists today (spec 6.1). Every function takes and returns entry
 * TEXT; no error names the entry it rejects.
 */
import {
  PRIVATE_KEY_PREFIX,
  PUBLIC_KEY_PREFIX,
  fingerprint,
  formatPrivateKeyEntry,
  formatPublicKeyEntry,
  mintKeypair,
  parsePrivateKeyEntry,
  parsePublicKeyEntry,
  publicKeyFromPrivate,
} from './qf1.js'

/** A freshly minted keypair as entries. `privateEntry` goes to the operator once, never to a commit. */
export type MintedEntries = {fingerprint: string; privateEntry: string; publicEntry: string}

export type KeyFormat = {
  /** Fingerprint of a public entry (spec 4). Throws on an invalid entry. */
  publicFingerprint(entry: string): string
  /** The public entry matching a private entry. Throws on an invalid private entry. */
  publicEntryOf(privateEntry: string): string
  /** A new keypair whose fingerprint is not in `existing` (spec 4, decision 42). */
  mint(existing: ReadonlySet<string>): MintedEntries
  readonly privatePrefix: string
  readonly publicPrefix: string
  readonly version: string
}

const qf1: KeyFormat = {
  mint(existing) {
    const k = mintKeypair(existing)
    return {
      fingerprint: k.fingerprint,
      privateEntry: formatPrivateKeyEntry(k.privateKey),
      publicEntry: formatPublicKeyEntry(k.publicKey),
    }
  },
  privatePrefix: PRIVATE_KEY_PREFIX,
  publicEntryOf: (privateEntry) => formatPublicKeyEntry(publicKeyFromPrivate(parsePrivateKeyEntry(privateEntry))),
  publicFingerprint: (entry) => fingerprint(parsePublicKeyEntry(entry)),
  publicPrefix: PUBLIC_KEY_PREFIX,
  version: 'qf1',
}

/** Every format this qfg knows, oldest first. */
export const KEY_FORMATS: readonly KeyFormat[] = Object.freeze([qf1])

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
