/**
 * Keyset administration in `quonfig.json` (beads qfg-mol-5l7.1, .2): the
 * planning half of `qfg keyset create` and `qfg keyset rotate start|abort`.
 * Spec: project/plans/secrets-qf1-spec.md sections 2 (keyset names), 10.1
 * (`secrets.keysets`) and 12.
 *
 * Only PUBLIC key entries pass through here. The private entry is minted
 * and printed by the command, after the write succeeded; it never reaches
 * this module, a file, an error or a commit.
 */
import {type KeyFormat, MINT_FORMAT, formatOfPublicEntry} from './key-formats.js'
import {KEYSET_NAME_RE, invalidKeysetNameText, shownKeysetName} from './qf1.js'

/** A refusal before anything was written, with the text to show (names only, never a key). */
export class KeysetCommandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeysetCommandError'
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The keyset name for a new keyset, checked against spec 2. An invalid name
 * is described by its length and the pattern only, never quoted (spec 9.2):
 * it may be an unrelated env var's name or a pasted secret.
 */
export function checkNewKeysetName(name: unknown): string {
  if (typeof name !== 'string' || !KEYSET_NAME_RE.test(name)) {
    throw new KeysetCommandError(typeof name === 'string' ? invalidKeysetNameText(name) : 'the keyset name is missing')
  }

  return name
}

type Manifest = Record<string, unknown>

/**
 * `quonfig.json` parsed, refusing a missing or unreadable file and a file
 * not in the layout Quonfig writes, so a rewrite changes only what the
 * caller changes. `action` completes "so <action> would change more than
 * the keyset".
 */
function readCanonicalManifest(quonfigJsonText: string | undefined, action: string): Manifest {
  if (quonfigJsonText === undefined) {
    throw new KeysetCommandError('quonfig.json is missing from the workspace')
  }

  let manifest: unknown
  try {
    manifest = JSON.parse(quonfigJsonText)
  } catch {
    throw new KeysetCommandError('quonfig.json is not valid JSON; fix it first')
  }

  if (!isPlainObject(manifest)) throw new KeysetCommandError('quonfig.json is not a JSON object; fix it first')
  // Rewriting the file must change nothing but the keyset. A file not in
  // the layout Quonfig writes (two-space JSON.stringify, as app-quonfig and
  // qfg init write it, with or without one trailing newline) would be
  // reformatted, and a number JavaScript cannot hold exactly or a duplicate
  // member would change silently. Refuse it instead.
  const canonical = JSON.stringify(manifest, null, 2)
  if (quonfigJsonText !== canonical && quonfigJsonText !== `${canonical}\n`) {
    throw new KeysetCommandError(
      'quonfig.json is not in the layout Quonfig writes (two-space JSON, members as stored, at most one trailing newline), ' +
        `so ${action} would change more than the keyset. Normalize quonfig.json in its own commit first`,
    )
  }

  if (manifest.secrets !== undefined && !isPlainObject(manifest.secrets)) {
    throw new KeysetCommandError('quonfig.json "secrets" is not an object; fix it first')
  }

  const secrets = (manifest.secrets ?? {}) as Record<string, unknown>
  if (secrets.keysets !== undefined && !isPlainObject(secrets.keysets)) {
    throw new KeysetCommandError('quonfig.json "secrets.keysets" is not an object; fix it first')
  }

  return manifest
}

/** The manifest written back as it was read: two-space JSON, keeping whether it ended in a newline. */
const writeManifest = (manifest: Manifest, readFrom: string) => {
  const text = JSON.stringify(manifest, null, 2)
  return readFrom.endsWith('\n') ? `${text}\n` : text
}

const keysetsOf = (manifest: Manifest) =>
  ((manifest.secrets as Record<string, unknown> | undefined)?.keysets ?? {}) as Record<string, unknown>

/**
 * The text of `quonfig.json` with `secrets.keysets.<name>` = `{publicKeys:
 * [publicEntry]}` added after any existing keyset. Every other member is
 * kept as it is; the file is written with two-space indentation, keeping
 * whether it ended in a newline. Refuses a missing or unreadable file, a
 * file not in that canonical layout (so nothing but the keyset changes), a
 * `secrets` or `secrets.keysets` that is not an object, and a keyset that
 * already exists (its key is replaced with `keyset rotate start`).
 */
export function addKeysetToManifest(quonfigJsonText: string | undefined, name: string, publicEntry: string): string {
  const manifest = readCanonicalManifest(quonfigJsonText, 'adding a keyset')
  const secrets = (manifest.secrets ?? {}) as Record<string, unknown>
  const keysets = keysetsOf(manifest)
  if (Object.hasOwn(keysets, name)) {
    throw new KeysetCommandError(
      `${shownKeysetName(name)} already exists in quonfig.json (to replace its key, run ` +
        `qfg keyset rotate start ${shownKeysetName(name)})`,
    )
  }

  const after = {...manifest, secrets: {...secrets, keysets: {...keysets, [name]: {publicKeys: [publicEntry]}}}}
  return writeManifest(after, quonfigJsonText!)
}

/**
 * The CLI holds a keyset to one key, or two during a rotation (spec 12);
 * the stored format allows more, which only a hand edit produces.
 */
const MAX_KEYS = 2

/** An existing keyset's public entries, refusing a missing keyset, an empty list and a hand-edited long one. */
function existingPublicKeys(manifest: Manifest, name: string): string[] {
  const shown = shownKeysetName(name)
  const keyset = keysetsOf(manifest)[name]
  if (!Object.hasOwn(keysetsOf(manifest), name)) {
    throw new KeysetCommandError(`${shown} is not in quonfig.json; create it with qfg keyset create ${shown}`)
  }

  const publicKeys = isPlainObject(keyset) ? keyset.publicKeys : undefined
  if (!Array.isArray(publicKeys) || publicKeys.length === 0) {
    throw new KeysetCommandError(
      `quonfig.json secrets.keysets.${shown}.publicKeys is not a non-empty list; fix it first`,
    )
  }

  if (publicKeys.length > MAX_KEYS) {
    throw new KeysetCommandError(
      `${shown} lists ${publicKeys.length} public keys; qfg rotates a keyset with one key, or two during a rotation. ` +
        'Bring publicKeys back to at most two by hand first',
    )
  }

  return publicKeys as string[]
}

/** The fingerprint of `publicKeys[index]` through the key format table. Names the place, never the entry. */
function entryFingerprint(name: string, entry: unknown, index: number): {fingerprint: string; format: KeyFormat} {
  const where = `quonfig.json secrets.keysets.${shownKeysetName(name)}.publicKeys[${index}]`
  const format = formatOfPublicEntry(entry)
  if (!format) throw new KeysetCommandError(`${where} is a public key of a format this qfg does not know; update qfg`)
  try {
    return {fingerprint: format.publicFingerprint(entry as string), format}
  } catch {
    throw new KeysetCommandError(`${where} is not a valid public key entry; fix it first`)
  }
}

export type RotateStartPlan = {
  /** `publicKeys[0]`, the write key, which stays the write key. */
  current: string
  currentFingerprint: string
  /** The write key's format. */
  currentFormat: KeyFormat
  /** Every fingerprint in the keyset now: the new key must not collide with one (spec 4). */
  fingerprints: ReadonlySet<string>
  /** The format to mint the pending key in: always MINT_FORMAT, qf2 (qf2 spec 12, no flag). */
  format: KeyFormat
}

/**
 * What `keyset rotate start <name>` builds on (spec 12): refuses a keyset
 * that does not exist and a pending rotation (more than one public key), and
 * a quonfig.json it could not rewrite exactly.
 */
export function planRotateStart(quonfigJsonText: string | undefined, name: string): RotateStartPlan {
  const manifest = readCanonicalManifest(quonfigJsonText, 'adding a key')
  const publicKeys = existingPublicKeys(manifest, name)
  const first = entryFingerprint(name, publicKeys[0], 0)
  if (publicKeys.length > 1) {
    const second = entryFingerprint(name, publicKeys[1], 1)
    const shown = shownKeysetName(name)
    throw new KeysetCommandError(
      `a rotation of ${shown} is pending (write key ${first.fingerprint}, pending key ${second.fingerprint}): ` +
        `finish it with qfg keyset rotate finish ${shown}, or back out with qfg keyset rotate abort ${shown}`,
    )
  }

  return {
    current: publicKeys[0],
    currentFingerprint: first.fingerprint,
    currentFormat: first.format,
    fingerprints: new Set([first.fingerprint]),
    format: MINT_FORMAT,
  }
}

/**
 * The text of `quonfig.json` with `publicEntry` appended to the END of
 * `secrets.keysets.<name>.publicKeys`, so writers keep using `publicKeys[0]`
 * (spec 12). Nothing else changes. Call after `planRotateStart` on the same text.
 */
export function appendPendingKey(quonfigJsonText: string | undefined, name: string, publicEntry: string): string {
  const manifest = readCanonicalManifest(quonfigJsonText, 'adding a key')
  const publicKeys = existingPublicKeys(manifest, name)
  if (publicKeys.length !== 1) throw new KeysetCommandError(`a rotation of ${shownKeysetName(name)} is pending`)
  const after = structuredClone(manifest)
  ;(keysetsOf(after)[name] as {publicKeys: string[]}).publicKeys = [...publicKeys, publicEntry]
  return writeManifest(after, quonfigJsonText!)
}

export type RotateAbortPlan = {
  afterJson: string
  current: string
  currentFingerprint: string
  /** The second entry, removed by the abort. */
  pending: string
  pendingFingerprint: string
}

/**
 * `keyset rotate abort <name>` (spec 12): needs exactly two public keys and
 * removes the second. Whether a value still uses it is the caller's check
 * (it needs the secrets/ documents).
 */
export function planRotateAbort(quonfigJsonText: string | undefined, name: string): RotateAbortPlan {
  const manifest = readCanonicalManifest(quonfigJsonText, 'removing a key')
  const publicKeys = existingPublicKeys(manifest, name)
  const first = entryFingerprint(name, publicKeys[0], 0)
  if (publicKeys.length !== 2) {
    throw new KeysetCommandError(
      `no rotation of ${shownKeysetName(name)} is pending (it has one key, ${first.fingerprint}); nothing to abort`,
    )
  }

  const second = entryFingerprint(name, publicKeys[1], 1)
  const after = structuredClone(manifest)
  ;(keysetsOf(after)[name] as {publicKeys: string[]}).publicKeys = [publicKeys[0]]
  return {
    afterJson: writeManifest(after, quonfigJsonText!),
    current: publicKeys[0],
    currentFingerprint: first.fingerprint,
    pending: publicKeys[1],
    pendingFingerprint: second.fingerprint,
  }
}

export type RotateFinishManifestPlan = {
  /** quonfig.json with the keyset's publicKeys set to exactly `[next]`. */
  afterJson: string
  /** `publicKeys[0]`, the write key until the finish lands. */
  current: string
  currentFingerprint: string
  /** `publicKeys[1]`, the pending key, which becomes the only key. */
  next: string
  nextFingerprint: string
  /** The formats of the two keys (to read the held entries and to encrypt to `next`). */
  currentFormat: KeyFormat
  nextFormat: KeyFormat
}

/**
 * The quonfig.json half of `keyset rotate finish <name>` (spec 12): needs
 * exactly two public keys, `[current, next]`, and leaves exactly `[next]`.
 * Refuses one key (nothing to finish) and a hand-edited longer list.
 */
export function planRotateFinishManifest(quonfigJsonText: string | undefined, name: string): RotateFinishManifestPlan {
  const manifest = readCanonicalManifest(quonfigJsonText, 'finishing the rotation')
  const publicKeys = existingPublicKeys(manifest, name)
  const first = entryFingerprint(name, publicKeys[0], 0)
  if (publicKeys.length !== 2) {
    const shown = shownKeysetName(name)
    throw new KeysetCommandError(
      `no rotation of ${shown} is pending (it has one key, ${first.fingerprint}); nothing to finish. ` +
        `To rotate it, run qfg keyset rotate start ${shown} first`,
    )
  }

  const second = entryFingerprint(name, publicKeys[1], 1)
  const after = structuredClone(manifest)
  ;(keysetsOf(after)[name] as {publicKeys: string[]}).publicKeys = [publicKeys[1]]
  return {
    afterJson: writeManifest(after, quonfigJsonText!),
    current: publicKeys[0],
    currentFingerprint: first.fingerprint,
    currentFormat: first.format,
    next: publicKeys[1],
    nextFingerprint: second.fingerprint,
    nextFormat: second.format,
  }
}
