/**
 * The plan of `qfg secret migrate` (bead qfg-8seuf.6, plan Round 5 decision
 * 2): from a workspace snapshot, build a `secrets/<key>.json` copy of every
 * old-format secret config (values with `decryptWith`), side by side with
 * the `configs/` copy, which is left untouched; and, for `--cleanup`, the
 * list of old copies and key configs to delete. Nothing here writes, and no
 * result carries a plaintext or an old key: values leave this module only
 * as qf1 ciphertext.
 *
 * Which old key opens a value: every `--map` env var the machine holds is
 * tried, the one the value's key config names for its scope first (bead:
 * "try each old key the machine holds and use whichever opens it"). No env
 * var outside `--map` is ever read, even one a key config names (spec 8 step
 * 2: a reader reads only the env var the operator controls). The value goes
 * to the keyset `--map` pairs with the env var that opened it, encrypted to
 * that keyset's FIRST public key (spec 7). A plaintext value beside
 * encrypted ones goes to `--plain-keyset`.
 *
 * Any problem refuses the whole run before anything is written (as `qfg
 * secret rotate` aborts when a value cannot be decrypted, spec 12): every
 * problem is listed at once.
 */
import {decrypt as decryptOldFormat} from '../util/encryption.js'
import {type EnvLookup, KEYSET_NAME_RE, Qf1Error, encrypt, shownKeysetName} from './qf1.js'
import {
  SecretDocumentError,
  type SecretDocument,
  assertWritableSecretDocument,
  secretPath,
  secretValue,
  serializeSecretDocument,
} from './secret-doc.js'
import {readWorkspaceKeysets} from './workspace-keysets.js'

/** A refusal: every problem found, none carrying a value or a key. */
export class MigrationRefusal extends Error {
  readonly problems: string[]

  constructor(problems: string[]) {
    super(problems.join('\n'))
    this.name = 'MigrationRefusal'
    this.problems = problems
  }
}

export type MigrationInput = {
  /** Every document under the validated directories, path -> text (the snapshot's `documents()`). */
  documents: ReadonlyMap<string, string>
  quonfigJson: string | undefined
}

export type MigrationOptions = {
  env: EnvLookup
  /** Old env var -> target keyset (`--map OLD=KEYSET`), in the order given. */
  map: Readonly<Record<string, string>>
  /** Keyset for plaintext values beside encrypted ones (`--plain-keyset`). */
  plainKeyset?: string
}

export type MigratedValue = {
  /** The old env var whose key opened the value, or "plaintext". */
  from: string
  keyFingerprint: string
  keyset: string
  rule: number
  scope: string
}

export type MigrationPlan = {
  configs: Array<{key: string; path: string; values: MigratedValue[]}>
  files: Array<{afterJson: string; path: string}>
  skipped: Array<{key: string; reason: string}>
}

export type CleanupPlan = {deletes: Array<{path: string; reason: string}>}

type Value = {[member: string]: unknown; decryptWith?: unknown; type?: unknown; value?: unknown}
type Rule = {[member: string]: unknown; value?: Value}
type OldDoc = {
  [member: string]: unknown
  default?: {rules?: Rule[]}
  environments?: Array<{id?: unknown; rules?: Rule[]}>
  key?: unknown
}

const CONFIG_FILE_RE = /^configs\/([^/\\]+)\.json$/
/** U+FFFD: a value holding it cannot be stored (as for every secret write). */
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xff_fd)
const ENV_VAR_RE = /^[A-Z_a-z]\w*$/

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Every scope of a document with its rules: default first, then each environment in order. */
function scopes(doc: OldDoc): Array<{rules: Rule[]; scope: string}> {
  const out = [{rules: Array.isArray(doc.default?.rules) ? doc.default.rules : [], scope: 'default'}]
  for (const env of Array.isArray(doc.environments) ? doc.environments : []) {
    out.push({rules: Array.isArray(env?.rules) ? env.rules : [], scope: String(env?.id)})
  }

  return out
}

const hasDecryptWith = (v: unknown): boolean =>
  isObject(v) && typeof v.decryptWith === 'string' && v.decryptWith.length > 0

/** The old-format secret configs: `configs/` documents with at least one `decryptWith` value, by key. */
function oldSecretConfigs(documents: ReadonlyMap<string, string>): Array<{doc: OldDoc; key: string; path: string}> {
  const out: Array<{doc: OldDoc; key: string; path: string}> = []
  for (const [path, text] of [...documents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const match = CONFIG_FILE_RE.exec(path)
    if (!match) continue
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      continue // the push hook reports it
    }

    if (!isObject(doc)) continue
    if (scopes(doc).some(({rules}) => rules.some((r) => hasDecryptWith(r?.value)))) {
      out.push({doc, key: match[1], path})
    }
  }

  return out
}

/** The env vars a key config names for `scope` (its environment's rules if it has them, else default). */
function namedVars(documents: ReadonlyMap<string, string>, keyConfig: string, scope: string): string[] {
  const text = documents.get(`configs/${keyConfig}.json`)
  if (text === undefined) return []
  let doc: OldDoc
  try {
    doc = JSON.parse(text) as OldDoc
  } catch {
    return []
  }

  const all = scopes(doc)
  const rules = (all.find((s) => s.scope === scope && s.scope !== 'default') ?? all[0]).rules
  return rules
    .map((r) => (isObject(r?.value?.value) ? (r.value.value as {lookup?: unknown}).lookup : undefined))
    .filter((v): v is string => typeof v === 'string')
}

/** Validate `--map OLD_ENV_VAR=KEYSET` entries. Messages name positions only. */
export function parseMapFlags(entries: readonly string[]): Record<string, string> {
  const map: Record<string, string> = {}
  const problems: string[] = []
  for (const [i, entry] of entries.entries()) {
    const parts = entry.split('=')
    const where = `--map entry ${i + 1}`
    if (parts.length !== 2 || !ENV_VAR_RE.test(parts[0]) || !KEYSET_NAME_RE.test(parts[1])) {
      problems.push(`${where} is not OLD_ENV_VAR=QUONFIG_KEYSET_NAME`)
      continue
    }

    if (Object.hasOwn(map, parts[0])) {
      problems.push(`${where} maps ${parts[0]} a second time`)
      continue
    }

    map[parts[0]] = parts[1]
  }

  if (problems.length > 0) throw new MigrationRefusal(problems)
  return map
}

/** Build the `secrets/` copies. Throws MigrationRefusal listing every problem; writes nothing. */
export function planMigration(input: MigrationInput, options: MigrationOptions): MigrationPlan {
  const problems: string[] = []
  const {keysets} = readWorkspaceKeysets(input.quonfigJson)
  const recipients = new Map<string, {fingerprint: string; recipient: string}>()
  const targets = [...new Set([...Object.values(options.map), ...(options.plainKeyset ? [options.plainKeyset] : [])])]
  for (const name of targets) {
    const keyset = keysets.find((k) => k.name === name)
    if (!keyset) problems.push(`${shownKeysetName(name)} is not a keyset in quonfig.json`)
    else if (keyset.writeKey.ok)
      recipients.set(name, {fingerprint: keyset.writeKey.fingerprint, recipient: keyset.writeKey.entry})
    else problems.push(`${shownKeysetName(name)} cannot be written: ${keyset.writeKey.problem}`)
  }

  // Only --map env vars, in --map order; each read once.
  const held = new Map<string, string>()
  for (const name of Object.keys(options.map)) {
    if (!Object.hasOwn(options.env, name)) continue
    const value = options.env[name]
    if (typeof value === 'string' && value.length > 0) held.set(name, value)
  }

  const plan: MigrationPlan = {configs: [], files: [], skipped: []}
  for (const {doc, key, path} of oldSecretConfigs(input.documents)) {
    let target: string
    try {
      target = secretPath(key)
    } catch (error) {
      if (!(error instanceof SecretDocumentError)) throw error
      problems.push(`${path}: ${error.message}`)
      continue
    }

    if (input.documents.has(target)) {
      plan.skipped.push({key, reason: `${target} already exists`})
      continue
    }

    const before = problems.length
    if (Array.isArray(doc.variants) && doc.variants.length > 0)
      problems.push(`${key}: variants cannot move to secrets/`)
    if (doc.valueType !== 'string') problems.push(`${key}: valueType must be "string" for a secret`)
    if (doc.sendToClientSdk === true)
      problems.push(`${key}: sendToClientSdk is true; a secret is never sent to client SDKs`)

    const after = structuredClone(doc) as OldDoc
    after.type = 'secret'
    const values: MigratedValue[] = []
    for (const {rules, scope} of scopes(after)) {
      for (const [i, rule] of rules.entries()) {
        const where = `${key} ${scope} rule ${i}`
        const value = rule?.value
        const moved = migrateValue(where, value, {
          held,
          map: options.map,
          named: hasDecryptWith(value) ? namedVars(input.documents, String(value!.decryptWith), scope) : [],
          plainKeyset: options.plainKeyset,
          problems,
          recipients,
        })
        if (!moved) continue
        rule.value = secretValue(moved.qf1) as unknown as Value
        values.push({from: moved.from, keyFingerprint: moved.fingerprint, keyset: moved.keyset, rule: i, scope})
      }
    }

    if (problems.length > before) continue
    try {
      assertWritableSecretDocument(after)
    } catch (error) {
      if (!(error instanceof SecretDocumentError)) throw error
      problems.push(`${key}: ${error.message}`)
      continue
    }

    plan.configs.push({key, path: target, values})
    plan.files.push({afterJson: serializeSecretDocument(after as SecretDocument), path: target})
  }

  if (problems.length > 0) throw new MigrationRefusal(problems)
  return plan
}

type ValueContext = {
  held: ReadonlyMap<string, string>
  map: Readonly<Record<string, string>>
  /** Env vars the value's key config names for its scope (tried first). */
  named: string[]
  plainKeyset?: string
  problems: string[]
  recipients: ReadonlyMap<string, {fingerprint: string; recipient: string}>
}

/** One value as qf1, or undefined after recording why not. */
function migrateValue(
  where: string,
  value: Value | undefined,
  ctx: ValueContext,
): undefined | {fingerprint: string; from: string; keyset: string; qf1: string} {
  const refuse = (problem: string): undefined => {
    ctx.problems.push(problem)
    return undefined
  }

  if (!isObject(value)) return refuse(`${where}: no value object`)
  if (value.type === 'weighted_values') return refuse(`${where}: weighted values cannot move to secrets/`)
  if (value.type === 'provided') return refuse(`${where}: a provided value cannot move to secrets/`)
  if (value.type !== 'string' || typeof value.value !== 'string') {
    return refuse(`${where}: only string values can move to secrets/`)
  }

  let plaintext: string | undefined
  let from: string
  let keyset: string | undefined
  if (hasDecryptWith(value)) {
    const order = [...new Set([...ctx.named.filter((n) => ctx.held.has(n)), ...ctx.held.keys()])]
    const opened = order.find((name) => {
      try {
        plaintext = decryptOldFormat(value.value as string, ctx.held.get(name)!)
        return true
      } catch {
        return false
      }
    })
    if (opened === undefined) {
      const tried = order.length > 0 ? `tried ${order.join(', ')}` : 'no --map old key is set on this machine'
      return refuse(`${where}: no old key on this machine opens it (${tried})`)
    }

    from = opened
    keyset = ctx.map[opened]
  } else {
    if (!ctx.plainKeyset) return refuse(`${where}: a plaintext value needs --plain-keyset`)
    plaintext = value.value
    from = 'plaintext'
    keyset = ctx.plainKeyset
  }

  if (plaintext!.includes(REPLACEMENT_CHARACTER)) {
    return refuse(`${where}: the value holds U+FFFD (the replacement character), which cannot be stored`)
  }

  const recipient = ctx.recipients.get(keyset)
  if (!recipient) return undefined // the keyset problem is already listed
  try {
    const qf1 = encrypt({keyset, plaintext: plaintext!, recipient: recipient.recipient})
    return {fingerprint: recipient.fingerprint, from, keyset, qf1}
  } catch (error) {
    if (!(error instanceof Qf1Error)) throw error
    return refuse(`${where}: qf1 ${error.code}`)
  }
}

/** The old copies with a `secrets/` twin, and the key configs they name. Throws MigrationRefusal if a twin is missing. */
export function planCleanup(input: Pick<MigrationInput, 'documents'>): CleanupPlan {
  const problems: string[] = []
  const deletes: CleanupPlan['deletes'] = []
  const keyConfigs = new Set<string>()
  for (const {doc, key, path} of oldSecretConfigs(input.documents)) {
    const twin = `secrets/${key}.json`
    if (!input.documents.has(twin)) {
      problems.push(`${path} holds old-format values but has no ${twin}; run qfg secret migrate --apply first`)
      continue
    }

    deletes.push({path, reason: `old-format copy of ${twin}`})
    for (const {rules} of scopes(doc)) {
      for (const r of rules) if (hasDecryptWith(r?.value)) keyConfigs.add(String(r.value!.decryptWith))
    }
  }

  if (problems.length > 0) throw new MigrationRefusal(problems)
  for (const name of [...keyConfigs].sort()) {
    const path = `configs/${name}.json`
    if (input.documents.has(path) && !deletes.some((d) => d.path === path)) {
      deletes.push({path, reason: 'old encryption key config'})
    }
  }

  return {deletes}
}
