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
 * A `secrets/` twin counts as the migrated copy only when it is a secret
 * with a qf1 value at every rule position of the `configs/` copy (the shape
 * migrate writes). `--cleanup` also decrypts both copies where this machine
 * holds the keys and refuses any value that differs. Either copy listing
 * one environment id twice is refused: readers use only the first entry.
 *
 * Any problem refuses the whole run before anything is written (as `qfg
 * secret rotate` aborts when a value cannot be decrypted, spec 12): every
 * problem is listed at once.
 */
import {OldFormatDecryptError, decrypt as decryptOldFormat} from '../util/encryption.js'
import {type DecryptWithSite, decryptWithSites} from '../verify/validate.js'
import {type EnvLookup, KEYSET_NAME_RE, Qf1Error, encrypt, shownKeysetName} from './qf1.js'
import {readQf1} from './read-secret.js'
import {
  SecretDocumentError,
  type SecretDocument,
  assertWritableSecretDocument,
  parseSecretDocument,
  secretPath,
  secretValue,
  secretValuesOf,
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

/** `--cleanup` reads the old keys of the same `--map` (only the env var half is used) to compare values. */
export type CleanupOptions = {env: EnvLookup; map: Readonly<Record<string, string>>}

export type CleanupPlan = {
  /** Values whose two copies decrypt to the same plaintext, and why the rest were not compared. */
  checks: {matched: number; skipped: string[]}
  deletes: Array<{path: string; reason: string}>
  /** Key configs left in place because a remaining value still names them. */
  kept: Array<{path: string; reason: string}>
}

type Value = {[member: string]: unknown; decryptWith?: unknown; type?: unknown; value?: unknown}
type Rule = {[member: string]: unknown; value?: Value}
type OldDoc = {
  [member: string]: unknown
  default?: {rules?: Rule[]}
  environments?: Array<{id?: unknown; rules?: Rule[]}>
  key?: unknown
}

type OldSecretConfig = {doc: OldDoc; key: string; path: string; sites: DecryptWithSite[]}

const CONFIG_FILE_RE = /^configs\/([^/\\]+)\.json$/
/** U+FFFD: a value holding it cannot be stored (as for every secret write). */
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xff_fd)
const ENV_VAR_RE = /^[A-Z_a-z]\w*$/
const OLD_KEY_HEX_LENGTH = 64
const HEX_RE = /^[\dA-Fa-f]*$/

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Every scope of a document with its rules: default first, then each environment in order. */
function scopes(doc: OldDoc): Array<{rules: Rule[]; scope: string}> {
  const out = [{rules: Array.isArray(doc.default?.rules) ? doc.default.rules : [], scope: 'default'}]
  for (const env of Array.isArray(doc.environments) ? doc.environments : []) {
    out.push({rules: Array.isArray(env?.rules) ? env.rules : [], scope: String(env?.id)})
  }

  return out
}

/**
 * Why a document's environments cannot be trusted, or undefined: an
 * environment id listed more than once. Readers take the FIRST entry with an
 * id (`environments.find((e) => e.id === id)`, sdk-node datadir and
 * write-secret), so the ids are compared exactly as they compare them, and
 * only string ids can ever be matched. Environment ids are not secret.
 */
function repeatedEnvironments(doc: {environments?: unknown}): string | undefined {
  if (!Array.isArray(doc.environments)) return undefined
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const env of doc.environments as unknown[]) {
    const id = isObject(env) ? env.id : undefined
    if (typeof id !== 'string') continue
    if (seen.has(id)) repeated.add(id)
    seen.add(id)
  }

  if (repeated.size === 0) return undefined
  const ids = [...repeated].map((id) => JSON.stringify(id)).join(', ')
  return `lists environment ${ids} more than once (readers use only the first)`
}

const hasDecryptWith = (v: unknown): boolean =>
  isObject(v) && typeof v.decryptWith === 'string' && v.decryptWith.length > 0

/** Parse a document, or undefined for one that is not a JSON object (the push hook reports those). */
function parseObject(text: string): OldDoc | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }

  return isObject(doc) ? doc : undefined
}

/**
 * The old-format secret configs: `configs/` documents with at least one
 * non-empty `decryptWith`, wherever qfg-verify looks for one (rules,
 * weighted values, variants), by key.
 */
function oldSecretConfigs(documents: ReadonlyMap<string, string>): OldSecretConfig[] {
  const out: OldSecretConfig[] = []
  for (const [path, text] of [...documents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const match = CONFIG_FILE_RE.exec(path)
    if (!match) continue
    const doc = parseObject(text)
    if (!doc) continue
    const sites = decryptWithSites(doc).filter((s) => s.decryptWith.length > 0)
    if (sites.length > 0) out.push({doc, key: match[1], path, sites})
  }

  return out
}

/** Old-format values migrate cannot move (lean v1: only plain rule values move), or undefined. */
function unsupportedSites(sites: DecryptWithSite[]): string | undefined {
  const where = sites.filter((s) => s.kind !== 'rule').map((s) => s.where)
  return where.length > 0 ? where.join(', ') : undefined
}

/** The env vars a key config names for `scope` (its environment's rules if it has them, else default). */
function namedVars(documents: ReadonlyMap<string, string>, keyConfig: string, scope: string): string[] {
  const text = documents.get(`configs/${keyConfig}.json`)
  const doc = text === undefined ? undefined : parseObject(text)
  if (!doc) return []
  const all = scopes(doc)
  const rules = (all.find((s) => s.scope === scope && s.scope !== 'default') ?? all[0]).rules
  return rules
    .map((r) => (isObject(r?.value?.value) ? (r.value.value as {lookup?: unknown}).lookup : undefined))
    .filter((v): v is string => typeof v === 'string')
}

type OldKeys = {
  /** --map env var -> its old key, for each one set and well-formed, in --map order. */
  held: Map<string, string>
  /** --map env vars not set on this machine. */
  unset: string[]
}

/** Read the `--map` env vars (and no other). A malformed one is a problem that names it, never its value. */
function readOldKeys(env: EnvLookup, map: Readonly<Record<string, string>>, problems: string[]): OldKeys {
  const keys: OldKeys = {held: new Map(), unset: []}
  for (const name of Object.keys(map)) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined
    if (typeof value !== 'string' || value.length === 0) {
      keys.unset.push(name)
      continue
    }

    if (!HEX_RE.test(value)) {
      problems.push(`${name} is set but is not an old encryption key: it holds characters that are not hex`)
    } else if (value.length === OLD_KEY_HEX_LENGTH) {
      keys.held.set(name, value)
    } else {
      problems.push(`${name} is set but is not an old encryption key: it is not 64 hex characters long`)
    }
  }

  return keys
}

type Opened = {from: string; ok: true; plaintext: string} | {ok: false; problem: string; reason: 'format' | 'unopened'}

/** Open an old-format value with the held keys, `first` tried first. */
function openOld(ciphertext: string, keys: OldKeys, first: string[]): Opened {
  const order = [...new Set([...first.filter((n) => keys.held.has(n)), ...keys.held.keys()])]
  for (const name of order) {
    try {
      return {from: name, ok: true, plaintext: decryptOldFormat(ciphertext, keys.held.get(name)!)}
    } catch (error) {
      if (!(error instanceof OldFormatDecryptError)) throw error
      if (error.reason === 'format')
        return {ok: false, problem: 'the value is not old-format ciphertext', reason: 'format'}
      if (error.reason === 'key') throw error // keys are checked in readOldKeys; this is a bug
      // 'auth': this key does not open it; try the next
    }
  }

  const tried = order.length > 0 ? `tried ${order.join(', ')}` : 'no --map old key is set on this machine'
  const unset = keys.unset.length > 0 ? `; not set: ${keys.unset.join(', ')}` : ''
  return {ok: false, problem: `no old key on this machine opens it (${tried}${unset})`, reason: 'unopened'}
}

/**
 * Why `secrets/<key>.json` (text) is not the migrated copy of `twin`, or
 * undefined when it is: a `type: "secret"` document for this key with a qf1
 * value at every rule position (scope and index) of the `configs/` copy.
 */
function coverageProblem(key: string, twin: OldDoc, text: string): string | undefined {
  let secret: SecretDocument
  try {
    secret = parseSecretDocument(text, key)
  } catch (error) {
    if (!(error instanceof SecretDocumentError)) throw error
    return error.message
  }

  const file = secretPath(key)
  const envs: unknown = secret.environments ?? []
  if (
    !isObject(secret.default) ||
    !Array.isArray(secret.default.rules) ||
    !Array.isArray(envs) ||
    !envs.every((e) => isObject(e) && (e.rules === undefined || Array.isArray(e.rules)))
  ) {
    return `${file} is not a well-formed secret document`
  }

  const repeated = repeatedEnvironments(secret)
  if (repeated) return `it ${repeated}`

  const held = new Set(secretValuesOf(secret).map((v) => `${v.scope}#${v.ruleIndex}`))
  const missing: string[] = []
  for (const {rules, scope} of scopes(twin)) {
    for (const i of rules.keys()) if (!held.has(`${scope}#${i}`)) missing.push(`${scope} rule ${i}`)
  }

  return missing.length > 0 ? `it has no qf1 value at ${missing.join(', ')}` : undefined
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
  if (options.plainKeyset !== undefined && !KEYSET_NAME_RE.test(options.plainKeyset)) {
    problems.push(`--plain-keyset is not a keyset name (${shownKeysetName(options.plainKeyset)})`)
  }

  const targets = [...new Set([...Object.values(options.map), ...(options.plainKeyset ? [options.plainKeyset] : [])])]
  for (const name of targets.filter((n) => KEYSET_NAME_RE.test(n))) {
    const keyset = keysets.find((k) => k.name === name)
    if (!keyset) problems.push(`${shownKeysetName(name)} is not a keyset in quonfig.json`)
    else if (keyset.writeKey.ok)
      recipients.set(name, {fingerprint: keyset.writeKey.fingerprint, recipient: keyset.writeKey.entry})
    else problems.push(`${shownKeysetName(name)} cannot be written: ${keyset.writeKey.problem}`)
  }

  // Only --map env vars, in --map order; each read once.
  const keys = readOldKeys(options.env, options.map, problems)

  const plan: MigrationPlan = {configs: [], files: [], skipped: []}
  for (const {doc, key, path, sites} of oldSecretConfigs(input.documents)) {
    let target: string
    try {
      target = secretPath(key)
    } catch (error) {
      if (!(error instanceof SecretDocumentError)) throw error
      problems.push(`${path}: ${error.message}`)
      continue
    }

    const unsupported = unsupportedSites(sites)
    if (unsupported) {
      problems.push(
        `${key}: old-format values inside weighted values or variants cannot move to secrets/ (${unsupported})`,
      )
      continue
    }

    const repeated = repeatedEnvironments(doc)
    if (repeated) {
      problems.push(`${key}: ${path} ${repeated}; fix it before migrating`)
      continue
    }

    const existing = input.documents.get(target)
    if (existing !== undefined) {
      const missing = coverageProblem(key, doc, existing)
      if (missing) problems.push(`${key}: ${target} already exists but does not hold the configs/ copy: ${missing}`)
      else plan.skipped.push({key, reason: `${target} already exists`})
      continue
    }

    // The conditions of qfg-verify's temporary duplicate-key exception (spec
    // decision 29): without them the push would fail on the duplicate key.
    const before = problems.length
    if (doc.type !== 'config') {
      problems.push(
        `${key}: ${path} is not type "config"; qfg-verify keeps an old copy beside secrets/ only for a config`,
      )
    }

    for (const site of sites.filter((s) => !s.confidential)) {
      problems.push(
        `${key} ${site.where}: an old-format value must set confidential: true (qfg-verify keeps an old copy beside secrets/ only then)`,
      )
    }

    if (problems.length > before) continue
    if (Array.isArray(doc.variants) && doc.variants.length > 0)
      problems.push(`${key}: variants cannot move to secrets/`)
    if (doc.valueType !== 'string') problems.push(`${key}: valueType must be "string" for a secret`)
    if (doc.sendToClientSdk === true)
      problems.push(`${key}: sendToClientSdk is true; a secret is never sent to client SDKs`)

    const after = structuredClone(doc) as OldDoc
    after.type = 'secret'
    const values: MigratedValue[] = []
    let stopped = false
    for (const {rules, scope} of scopes(after)) {
      for (const [i, rule] of rules.entries()) {
        const value = rule?.value
        const moved = migrateValue(`${key} ${scope} rule ${i}`, value, {
          keys,
          map: options.map,
          named: hasDecryptWith(value) ? namedVars(input.documents, String(value!.decryptWith), scope) : [],
          plainKeyset: options.plainKeyset,
          problems,
          recipients,
        })
        if (moved === 'stop') {
          stopped = true
          break
        }

        if (!moved) continue
        rule.value = secretValue(moved.qf1) as unknown as Value
        values.push({from: moved.from, keyFingerprint: moved.fingerprint, keyset: moved.keyset, rule: i, scope})
      }

      if (stopped) break
    }

    if (stopped || problems.length > before) continue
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
  keys: OldKeys
  map: Readonly<Record<string, string>>
  /** Env vars the value's key config names for its scope (tried first). */
  named: string[]
  plainKeyset?: string
  problems: string[]
  recipients: ReadonlyMap<string, {fingerprint: string; recipient: string}>
}

/**
 * One value as qf1; undefined after recording why not; or 'stop' when its
 * target keyset cannot be written (that keyset's problem is already listed
 * once, and the rest of the document is not processed).
 */
function migrateValue(
  where: string,
  value: undefined | Value,
  ctx: ValueContext,
): 'stop' | undefined | {fingerprint: string; from: string; keyset: string; qf1: string} {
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

  let plaintext: string
  let from: string
  let keyset: string
  if (hasDecryptWith(value)) {
    const opened = openOld(value.value, ctx.keys, ctx.named)
    if (!opened.ok) return refuse(`${where}: ${opened.problem}`)
    plaintext = opened.plaintext
    from = opened.from
    keyset = ctx.map[opened.from]
  } else {
    if (!ctx.plainKeyset) return refuse(`${where}: a plaintext value needs --plain-keyset`)
    plaintext = value.value
    from = 'plaintext'
    keyset = ctx.plainKeyset
  }

  const recipient = ctx.recipients.get(keyset)
  if (!recipient) return 'stop'
  if (plaintext.includes(REPLACEMENT_CHARACTER)) {
    return refuse(`${where}: the value holds U+FFFD (the replacement character), which cannot be stored`)
  }

  try {
    const qf1 = encrypt({keyset, plaintext, recipient: recipient.recipient})
    return {fingerprint: recipient.fingerprint, from, keyset, qf1}
  } catch (error) {
    if (!(error instanceof Qf1Error)) throw error
    return refuse(`${where}: qf1 ${error.code}`)
  }
}

/** Counts of values whose decrypt check was skipped, by reason. */
class SkippedChecks {
  private readonly byReason = new Map<string, number>()

  add(reason: string): void {
    this.byReason.set(reason, (this.byReason.get(reason) ?? 0) + 1)
  }

  list(): string[] {
    return [...this.byReason]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([reason, n]) => reason.replace('{n}', plural(n, 'value')))
  }
}

/**
 * Compare each rule value of the `configs/` copy with the `secrets/` value at
 * the same position, where this machine holds both keys. Mismatches and
 * unreadable values are problems; a missing key is a skip, named by keyset.
 */
function decryptCheck(
  path: string,
  key: string,
  twin: OldDoc,
  secretText: string,
  ctx: {env: EnvLookup; keys: OldKeys; problems: string[]; skipped: SkippedChecks},
): number {
  const secret = parseSecretDocument(secretText, key) // shape already checked by coverageProblem
  const byPosition = new Map(secretValuesOf(secret).map((v) => [`${v.scope}#${v.ruleIndex}`, v.value]))
  let matched = 0
  for (const {rules, scope} of scopes(twin)) {
    for (const [i, rule] of rules.entries()) {
      const where = `${path}: ${scope} rule ${i}`
      const old = rule?.value
      if (!isObject(old) || typeof old.value !== 'string') {
        ctx.problems.push(`${where}: the configs/ value is not a string value`)
        continue
      }

      let was: string
      if (hasDecryptWith(old)) {
        const opened = openOld(old.value, ctx.keys, [])
        if (!opened.ok && opened.reason === 'unopened') {
          const unset = ctx.keys.unset.length > 0 ? ` (not set: ${ctx.keys.unset.join(', ')})` : ''
          ctx.skipped.add(
            `decrypt check skipped for {n}: no --map old key on this machine opens the configs/ copy${unset}`,
          )
          continue
        }

        if (!opened.ok) {
          ctx.problems.push(`${where}: the configs/ value: ${opened.problem}`)
          continue
        }

        was = opened.plaintext
      } else {
        was = old.value
      }

      const read = readQf1(key, byPosition.get(`${scope}#${i}`), ctx.env)
      if (read.ok) {
        if (read.plaintext === was) matched++
        else ctx.problems.push(`${where}: the secrets/ value does not match the configs/ copy`)
      } else if ((read.code === 'keyset_missing' || read.code === 'key_not_held') && read.keyset !== undefined) {
        ctx.skipped.add(
          `decrypt check skipped for {n} on ${shownKeysetName(read.keyset)}: its private key is not on this machine`,
        )
      } else {
        ctx.problems.push(`${where}: the secrets/ value: ${read.detail}`)
      }
    }
  }

  return matched
}

/**
 * The old copies whose `secrets/` twin holds them, and the key configs they
 * name. Throws MigrationRefusal if a twin is missing, does not cover its
 * `configs/` copy, or (where this machine holds the keys) differs from it.
 */
export function planCleanup(input: Pick<MigrationInput, 'documents'>, options: CleanupOptions): CleanupPlan {
  const problems: string[] = []
  const deletes: CleanupPlan['deletes'] = []
  const keyConfigs = new Set<string>()
  const keys = readOldKeys(options.env, options.map, problems)
  const skipped = new SkippedChecks()
  let matched = 0
  for (const {doc, key, path, sites} of oldSecretConfigs(input.documents)) {
    const twin = `secrets/${key}.json`
    const unsupported = unsupportedSites(sites)
    if (unsupported) {
      problems.push(
        `${path}: old-format values inside weighted values or variants cannot be checked against secrets/ (${unsupported})`,
      )
      continue
    }

    const repeated = repeatedEnvironments(doc)
    if (repeated) {
      problems.push(`${path} ${repeated}; fix it before cleaning up`)
      continue
    }

    const secretText = input.documents.get(twin)
    if (secretText === undefined) {
      problems.push(`${path} holds old-format values but has no ${twin}; run qfg secret migrate --apply first`)
      continue
    }

    const missing = coverageProblem(key, doc, secretText)
    if (missing) {
      problems.push(`${path}: ${twin} does not hold it: ${missing}`)
      continue
    }

    matched += decryptCheck(path, key, doc, secretText, {env: options.env, keys, problems, skipped})
    deletes.push({path, reason: `old-format copy of ${twin}`})
    for (const site of sites) keyConfigs.add(site.decryptWith)
  }

  if (problems.length > 0) throw new MigrationRefusal(problems)

  // A key config stays while any document not deleted here still names it.
  const deleted = new Set(deletes.map((d) => d.path))
  const stillNamed = new Map<string, string[]>()
  for (const [path, text] of input.documents) {
    if (deleted.has(path)) continue
    const doc = parseObject(text)
    if (!doc) continue
    for (const site of decryptWithSites(doc)) {
      stillNamed.set(site.decryptWith, [...(stillNamed.get(site.decryptWith) ?? []), path])
    }
  }

  const kept: CleanupPlan['kept'] = []
  for (const name of [...keyConfigs].sort()) {
    const path = `configs/${name}.json`
    if (!input.documents.has(path) || deleted.has(path)) continue
    const users = stillNamed.get(name)
    if (users) kept.push({path, reason: `still named by decryptWith in ${[...new Set(users)].sort().join(', ')}`})
    else deletes.push({path, reason: 'old encryption key config'})
  }

  return {checks: {matched, skipped: skipped.list()}, deletes, kept}
}
