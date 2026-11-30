/**
 * Keyset administration in `quonfig.json` (bead qfg-mol-5l7.1): the planning
 * half of `qfg secret create-keyset`. Spec: project/plans/secrets-qf1-spec.md
 * sections 2 (keyset names), 10.1 (`secrets.keysets`) and 12.
 *
 * Only PUBLIC key entries pass through here. The private entry is minted
 * and printed by the command, after the write succeeded; it never reaches
 * this module, a file, an error or a commit.
 */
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

/**
 * The text of `quonfig.json` with `secrets.keysets.<name>` = `{publicKeys:
 * [publicEntry]}` added after any existing keyset. Every other member is
 * kept as it is; the file is written with two-space indentation, keeping
 * whether it ended in a newline. Refuses a missing or unreadable file, a
 * file not in that canonical layout (so nothing but the keyset changes), a
 * `secrets` or `secrets.keysets` that is not an object, and a keyset that
 * already exists (another key for it is `add-key`, not built yet).
 */
export function addKeysetToManifest(quonfigJsonText: string | undefined, name: string, publicEntry: string): string {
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
  // Rewriting the file must change nothing but the new keyset. A file not in
  // the layout Quonfig writes (two-space JSON.stringify, as app-quonfig and
  // qfg init write it, with or without one trailing newline) would be
  // reformatted, and a number JavaScript cannot hold exactly or a duplicate
  // member would change silently. Refuse it instead.
  const canonical = JSON.stringify(manifest, null, 2)
  if (quonfigJsonText !== canonical && quonfigJsonText !== `${canonical}\n`) {
    throw new KeysetCommandError(
      'quonfig.json is not in the layout Quonfig writes (two-space JSON, members as stored, at most one trailing newline), ' +
        'so adding a keyset would change more than the keyset. Normalize quonfig.json in its own commit first',
    )
  }

  if (manifest.secrets !== undefined && !isPlainObject(manifest.secrets)) {
    throw new KeysetCommandError('quonfig.json "secrets" is not an object; fix it first')
  }

  const secrets = (manifest.secrets ?? {}) as Record<string, unknown>
  if (secrets.keysets !== undefined && !isPlainObject(secrets.keysets)) {
    throw new KeysetCommandError('quonfig.json "secrets.keysets" is not an object; fix it first')
  }

  const keysets = (secrets.keysets ?? {}) as Record<string, unknown>
  if (Object.hasOwn(keysets, name)) {
    throw new KeysetCommandError(
      `${shownKeysetName(name)} already exists in quonfig.json (another key for an existing keyset ` +
        `will be qfg secret add-key ${shownKeysetName(name)}, not available yet)`,
    )
  }

  const after = {...manifest, secrets: {...secrets, keysets: {...keysets, [name]: {publicKeys: [publicEntry]}}}}
  const text = JSON.stringify(after, null, 2)
  return quonfigJsonText.endsWith('\n') ? `${text}\n` : text
}
