/**
 * What `qfg create --secret` and `qfg set-default` (on a secret) write: the
 * decisions of plan 3.1 and 3.2 made against a workspace snapshot, with no
 * I/O of their own. The commands do the prompting, the network and the
 * printing. Bead qfg-mol-hle PR 3.
 *
 * The plaintext enters here once, is encrypted to the chosen keyset's write
 * key (`publicKeys[0]`, spec 7) and is used for nothing else but the redacted
 * summary (length and, for 12+ characters, the last four, as every other
 * redacted CLI display shows). No private key is read or needed.
 */
import {type RedactedSummary, redactedSummary} from '../util/redact.js'
import {type KeysetChoice, type KeysetPromptOption, chooseKeyset, movedKeysetNotice} from './choose-keyset.js'
import {encrypt} from './qf1.js'
import {
  inheritedKeyset,
  newSecretDocument,
  parseSecretDocument,
  secretPath,
  secretValue,
  serializeSecretDocument,
  setSecretScopeValue,
} from './secret-doc.js'
import {readWorkspaceKeysets} from './workspace-keysets.js'
import type {WorkspaceSnapshot} from './workspace-snapshot.js'
import {type SecretCommitMessage, type WorkspaceFileChange, secretCommitMessage} from './write-secret.js'

/**
 * The newest released qfg that still writes old-format (decryptWith) values
 * (checked with `npm view @quonfig/cli version` and the v* tags, 2026-11-24).
 */
export const LAST_OLD_FORMAT_WRITER = '0.13.0'

/**
 * Why a key holding old-format values cannot be changed, and what to do
 * instead. One place, so the `qfg secret migrate` PR (qfg-8seuf.6) changes it once.
 */
export const oldFormatRefusal = (key: string): string =>
  `${key} holds old-format encrypted values, which this version of qfg cannot change. ` +
  '`qfg secret migrate` (in a later release) will move them to secrets/; until then, change the value once with ' +
  `qfg ${LAST_OLD_FORMAT_WRITER}: \`npx @quonfig/cli@${LAST_OLD_FORMAT_WRITER} set-default ${key} ...\`.`

/**
 * The old-format refusal when the snapshot could not be read: a secrets/
 * copy may exist, in which case an old qfg would only change the configs/
 * copy current SDKs ignore, so no old qfg is suggested (validator D3).
 */
export const oldFormatUncheckedRefusal = (key: string): string =>
  `${key} holds old-format encrypted values in configs/ (secrets/ could not be checked: qfg could not read the workspace repo), ` +
  'so this qfg cannot tell whether a secrets/ copy exists; nothing was written. Fix access to the workspace repo and run the command again.'

export type SecretRefusalCode = 'exists' | 'is_config' | 'keysets_invalid' | 'not_found' | 'old_format' | 'other_family'

/** A write the commands refuse, with the exact text to show. Never carries a value. */
export class SecretRefusal extends Error {
  readonly code: SecretRefusalCode

  constructor(code: SecretRefusalCode, message: string) {
    super(message)
    this.name = 'SecretRefusal'
    this.code = code
  }
}

export type SecretWritePlan = {
  choice: KeysetChoice
  files: WorkspaceFileChange[]
  /** True when the workspace had no document in secrets/ before this write (spec 13.4). */
  firstSecret: boolean
  keptTargeting: number
  message: SecretCommitMessage
  /** The stderr / confirm notice when --keyset moves the value to another keyset. */
  movedNotice?: string
  path: string
  /** For display: md5 of the ciphertext, plaintext length and (12+ chars) last four. */
  redacted: RedactedSummary
  replacedTargeting: number
  /** `default` or the environment id. */
  scope: string
  seeded: boolean
  /** `configs/<key>.json` when an old-format copy of the key still exists there (plan Q9). */
  twin?: string
}

type SnapshotView = Pick<WorkspaceSnapshot, 'findKey' | 'hasSecrets' | 'readFile'>

export type PlanInput = {
  env?: Readonly<Record<string, string | undefined>>
  flagKeyset?: string
  interactive: boolean
  key: string
  plaintext: string
  prompt?: (options: KeysetPromptOption[]) => Promise<string>
  snapshot: SnapshotView
}

const FAMILY: Record<string, string> = {
  configs: 'config',
  'feature-flags': 'flag',
  'log-levels': 'log level',
  schemas: 'schema',
  'schemas-protected': 'schema',
  secrets: 'secret',
  segments: 'segment',
}

const familyOf = (dir: string) => FAMILY[dir] ?? dir

/** quonfig.json `environments`, when it is a list of strings. */
function workspaceEnvironments(snapshot: SnapshotView): string[] | undefined {
  try {
    const manifest = JSON.parse(snapshot.readFile('quonfig.json') ?? 'null') as {environments?: unknown}
    const envs = manifest?.environments
    return Array.isArray(envs) && envs.every((e) => typeof e === 'string') ? envs : undefined
  } catch {
    return undefined
  }
}

/** True when any rule value of a stored config document carries `decryptWith` (the old format). */
function hasOldFormatValue(text: string): boolean {
  let doc: {default?: {rules?: Array<{value?: unknown}>}; environments?: Array<{rules?: Array<{value?: unknown}>}>}
  try {
    doc = JSON.parse(text)
  } catch {
    return false
  }

  const rules = [...(doc?.default?.rules ?? []), ...(doc?.environments ?? []).flatMap((e) => e?.rules ?? [])]
  return rules.some((r) => {
    const v = r?.value as {decryptWith?: unknown} | undefined
    return typeof v?.decryptWith === 'string' && v.decryptWith.length > 0
  })
}

/** The workspace's keysets; refuses a quonfig.json the push hook would reject (unparseable, duplicates, unknown members). */
function usableKeysets(snapshot: SnapshotView) {
  const manifest = snapshot.readFile('quonfig.json')
  const {keysets, problems} = readWorkspaceKeysets(manifest)
  if (manifest !== undefined && problems.length > 0) {
    throw new SecretRefusal(
      'keysets_invalid',
      `quonfig.json secrets cannot be used, so no secret can be written:\n${problems.map((p) => `  ${p}`).join('\n')}`,
    )
  }

  return keysets
}

async function encryptTo(input: PlanInput, inherited?: string) {
  const keysets = usableKeysets(input.snapshot)
  const choice = await chooseKeyset({
    env: input.env,
    flagKeyset: input.flagKeyset,
    inherited,
    interactive: input.interactive,
    keysets,
    prompt: input.prompt,
  })
  const ciphertext = encrypt({keyset: choice.keyset, plaintext: input.plaintext, recipient: choice.recipient})
  return {
    choice,
    redacted: redactedSummary({ciphertext, plaintext: input.plaintext}),
    value: secretValue(ciphertext),
  }
}

/** `qfg create <key> --secret`: a new `secrets/<key>.json` with the value as its default fallback. */
export async function planSecretCreate(input: {access: string} & PlanInput): Promise<SecretWritePlan> {
  const {key, snapshot} = input
  const path = secretPath(key)
  const existing = snapshot.findKey(key)[0]
  if (existing) {
    const named = existing.key === key ? '' : ` named ${existing.key}; keys are case-insensitive`
    throw new SecretRefusal('exists', `${key} already exists (as a ${familyOf(existing.dir)}${named})`)
  }

  const firstSecret = !snapshot.hasSecrets()
  const {choice, redacted, value} = await encryptTo(input)
  const result = setSecretScopeValue(newSecretDocument(key, {access: input.access}), {value})
  return {
    choice,
    files: [{afterJson: serializeSecretDocument(result.document), path}],
    firstSecret,
    keptTargeting: 0,
    message: secretCommitMessage({fingerprint: choice.fingerprint, key, keyset: choice.keyset, verb: 'create'}),
    path,
    redacted,
    replacedTargeting: 0,
    scope: 'default',
    seeded: false,
  }
}

/** The text of `secrets/<key>.json`, or the refusal that says why the key cannot take a secret write. */
function existingSecretText(snapshot: SnapshotView, key: string): string {
  const text = snapshot.readFile(secretPath(key))
  if (text === undefined) {
    const configCopy = `configs/${key}.json`
    const config = snapshot.readFile(configCopy)
    if (config !== undefined && hasOldFormatValue(config)) {
      throw new SecretRefusal('old_format', oldFormatRefusal(key))
    }

    if (config !== undefined) {
      throw new SecretRefusal(
        'is_config',
        `${key} is a config; secrets live in secrets/. Create a new key with \`qfg create <new-key> --secret\`.`,
      )
    }

    const other = snapshot.findKey(key)[0]
    if (other?.dir === 'secrets') {
      throw new SecretRefusal('not_found', `Could not find a secret named ${key}; did you mean ${other.key}?`)
    }

    if (other) {
      const named = other.key === key ? '' : ` named ${other.key}`
      throw new SecretRefusal('other_family', `${key} is not a secret: it exists as a ${familyOf(other.dir)}${named}`)
    }

    throw new SecretRefusal('not_found', `Could not find a secret named ${key}`)
  }

  return text
}

/**
 * Everything `create --secret` can refuse before it asks for the value: the
 * key is free in every family, quonfig.json is usable and has a keyset, and a
 * --keyset names a declared, writable keyset (validator D6).
 */
export async function checkSecretCreatable(input: {
  flagKeyset?: string
  key: string
  snapshot: SnapshotView
}): Promise<void> {
  const existing = input.snapshot.findKey(input.key)[0]
  if (existing) {
    const named = existing.key === input.key ? '' : ` named ${existing.key}; keys are case-insensitive`
    throw new SecretRefusal('exists', `${input.key} already exists (as a ${familyOf(existing.dir)}${named})`)
  }

  const keysets = usableKeysets(input.snapshot)
  if (keysets.length === 0 || input.flagKeyset !== undefined) {
    await chooseKeyset({flagKeyset: input.flagKeyset, interactive: false, keysets})
  }
}

/**
 * Everything a set-default on a secret can refuse before it knows the
 * environment or the value (validator N7): the key is a secret, quonfig.json
 * is usable, and a --keyset names a declared, writable keyset. Run before any
 * prompt, so a doomed write never asks for input first.
 */
export async function checkSecretUpdatable(input: {
  flagKeyset?: string
  key: string
  snapshot: SnapshotView
}): Promise<void> {
  existingSecretText(input.snapshot, input.key)
  const keysets = usableKeysets(input.snapshot)
  if (input.flagKeyset !== undefined) await chooseKeyset({flagKeyset: input.flagKeyset, interactive: false, keysets})
}

/**
 * `qfg set-default <key>` on a secret: one scope's fallback (or, with
 * `replaceTargeting`, the whole scope) gets the new value. The keyset is
 * inherited from the value being replaced unless `flagKeyset` names another
 * (then `movedNotice` says so). The document's access tier is never changed.
 */
export async function planSecretUpdate(
  input: {envName?: string; replaceTargeting: boolean} & PlanInput,
): Promise<SecretWritePlan> {
  const {envName, key, snapshot} = input
  const path = secretPath(key)
  const configCopy = `configs/${key}.json`
  const text = existingSecretText(snapshot, key)
  const doc = parseSecretDocument(text, key)
  const scope = envName ?? 'default'
  const {choice, redacted, value} = await encryptTo(input, inheritedKeyset(doc, envName))
  const result = setSecretScopeValue(doc, {
    envName,
    environments: workspaceEnvironments(snapshot),
    replaceTargeting: input.replaceTargeting,
    value,
  })
  return {
    choice,
    files: [{afterJson: serializeSecretDocument(result.document), path}],
    firstSecret: false,
    keptTargeting: result.keptTargeting,
    message: secretCommitMessage({fingerprint: choice.fingerprint, key, keyset: choice.keyset, scope, verb: 'set'}),
    movedNotice: choice.movedFrom ? movedKeysetNotice(key, scope, choice.movedFrom, choice.keyset) : undefined,
    path,
    redacted,
    replacedTargeting: result.replacedTargeting,
    scope,
    seeded: result.seeded,
    twin: snapshot.readFile(configCopy) === undefined ? undefined : configCopy,
  }
}
