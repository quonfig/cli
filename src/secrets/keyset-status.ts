/**
 * The report behind `qfg secret status` (bead qfg-mol-5l7.1; plan Round 3
 * "CLI UX"): per keyset declared in `quonfig.json`, its public keys in order
 * (the first is the write key), what THIS machine's env var for the keyset
 * holds, and how many `secrets/` values sit on each key. Values are counted
 * from their qf1 header (keyset and fingerprint, spec 3); nothing is
 * decrypted.
 *
 * What this module reads from the environment: only `env[<name>]` for each
 * keyset `quonfig.json` declares with a valid name (spec 2), parsed to
 * fingerprints by `keysetFingerprints`. The report holds fingerprints and an
 * entry position, never any part of the variable's value, a private key or
 * a plaintext.
 */
import {decryptWithSites} from '../verify/validate.js'
import {type EnvLookup, Qf1Error, isQf1String, keysetFingerprints, parseQf1, shownKeysetName} from './qf1.js'
import {readWorkspaceKeysets} from './workspace-keysets.js'

/** Where a value sits: its file, its key, the scope (`default` or an environment id) and the rule index. */
export type ValueLocation = {file: string; key: string; rule: number; scope: string}

export type KeyStatus = {
  fingerprint: string
  /** This machine's env var for the keyset holds this key. */
  held: boolean
  /** `secrets/` values encrypted to this key. */
  values: number
  /** `publicKeys[0]`: new values are encrypted to it. */
  writeKey: boolean
}

/** What this machine's env var for a keyset holds: fingerprints, or why there are none. Never its content. */
export type LocalState = {entry?: number; state: 'unparseable'} | {held: string[]; state: 'holds'} | {state: 'unset'}

export type KeysetStatus = {
  /** Keys the env var holds that `publicKeys` does not list. */
  heldUndeclared: string[]
  /** Every valid public key, in `publicKeys` order. */
  keys: KeyStatus[]
  local: LocalState
  name: string
  /** Values on a listed key other than the write key. */
  offWriteKey: Array<{fingerprint: string} & ValueLocation>
  valuesOffWriteKey: number
  /** Fingerprint of `publicKeys[0]`, or null when it is not a valid public key. */
  writeKey: null | string
}

/** Values on a keyset `quonfig.json` does not declare, or on a key its keyset does not list. */
export type UndeclaredKey = {
  fingerprint: string
  keyset: string
  /** True: the keyset is declared but this key is not in its `publicKeys`. */
  keysetDeclared: boolean
  locations: ValueLocation[]
  values: number
}

/**
 * A `secrets/` rule value that is not a well-formed qf1 string (`problem`
 * names the class only), or a `variants` entry (scope `variants`, `rule` is
 * its index), which secrets/ does not allow.
 */
export type InvalidValue = {file: string; problem: string; rule: number; scope: string}

export type SecretStatusReport = {
  invalidValues: InvalidValue[]
  keysets: KeysetStatus[]
  /** Old-format values (non-empty `decryptWith`) still in `configs/`, and how many configs hold them. */
  oldFormat: {configs: number; values: number}
  /** What the push hook would report about `quonfig.json` `secrets`, and unreadable `secrets/` documents. */
  problems: string[]
  /** Every rule value in `secrets/`, valid or not. */
  totalValues: number
  undeclared: UndeclaredKey[]
  valuesOnUndeclaredKeys: number
  valuesOnUndeclaredKeysets: number
}

export type SecretStatusInput = {
  /** Workspace documents, path -> text (a snapshot's `documents()`). */
  documents: ReadonlyMap<string, string>
  quonfigJson?: string
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

type RawRules = {rules?: unknown}

/** Every rule value of a document, with its scope and index. */
function ruleValues(doc: Record<string, unknown>): Array<{rule: number; scope: string; value: unknown}> {
  const scopes: Array<{rules: unknown; scope: string}> = [
    {rules: (doc.default as RawRules | undefined)?.rules, scope: 'default'},
    ...(Array.isArray(doc.environments) ? doc.environments : []).map((e: unknown) => ({
      rules: isPlainObject(e) ? e.rules : undefined,
      scope: isPlainObject(e) && typeof e.id === 'string' ? e.id : '(no id)',
    })),
  ]
  return scopes.flatMap(({rules, scope}) =>
    (Array.isArray(rules) ? rules : []).map((r: unknown, rule) => ({
      rule,
      scope,
      value: isPlainObject(r) && isPlainObject(r.value) ? r.value.value : undefined,
    })),
  )
}

function localState(name: string, env: EnvLookup): LocalState {
  try {
    return {held: keysetFingerprints(name, env[name]), state: 'holds'}
  } catch (error) {
    if (!(error instanceof Qf1Error)) throw error
    if (error.code === 'keyset_missing') return {state: 'unset'}
    return error.entry === undefined ? {state: 'unparseable'} : {entry: error.entry, state: 'unparseable'}
  }
}

/** Build the status report. Reads only the env vars of declared keysets; never decrypts. */
export function secretStatus(input: SecretStatusInput, env: EnvLookup): SecretStatusReport {
  const declared = readWorkspaceKeysets(input.quonfigJson)
  const problems = [...declared.problems]
  const invalidValues: InvalidValue[] = []
  /** keyset -> fingerprint -> locations, in the order values are met. */
  const found = new Map<string, Map<string, ValueLocation[]>>()
  let totalValues = 0
  let oldValues = 0
  let oldConfigs = 0

  for (const [file, text] of input.documents) {
    const inSecrets = file.startsWith('secrets/')
    if (!inSecrets && !file.startsWith('configs/')) continue
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      if (inSecrets) problems.push(`${file} is not valid JSON`)
      continue
    }

    if (!isPlainObject(doc)) {
      if (inSecrets) problems.push(`${file} is not a JSON object`)
      continue
    }

    if (!inSecrets) {
      const sites = decryptWithSites(doc).filter((s) => s.decryptWith.length > 0)
      oldValues += sites.length
      if (sites.length > 0) oldConfigs++
      continue
    }

    const key = file.slice('secrets/'.length).replace(/\.json$/, '')
    // Spec 10.2: `variants` is empty or absent in secrets/. Each entry is flagged, not counted on a key.
    for (const [index] of (Array.isArray(doc.variants) ? doc.variants : []).entries()) {
      invalidValues.push({file, problem: 'variants are not allowed in secrets/', rule: index, scope: 'variants'})
    }

    for (const {rule, scope, value} of ruleValues(doc)) {
      totalValues++
      if (!isQf1String(value)) {
        invalidValues.push({file, problem: 'not a qf1 value', rule, scope})
        continue
      }

      let header: {fingerprint: string; keyset: string}
      try {
        header = parseQf1(value)
      } catch (error) {
        if (!(error instanceof Qf1Error)) throw error
        invalidValues.push({file, problem: `qf1 ${error.code}`, rule, scope})
        continue
      }

      const byKey = found.get(header.keyset) ?? new Map<string, ValueLocation[]>()
      found.set(header.keyset, byKey)
      byKey.set(header.fingerprint, [...(byKey.get(header.fingerprint) ?? []), {file, key, rule, scope}])
    }
  }

  const keysets: KeysetStatus[] = declared.keysets.map((ks) => {
    const writeKey = ks.writeKey.ok ? ks.writeKey.fingerprint : null
    const local = localState(ks.name, env)
    const held = local.state === 'holds' ? local.held : []
    const onKeyset = found.get(ks.name) ?? new Map<string, ValueLocation[]>()
    const offWriteKey =
      writeKey === null
        ? []
        : ks.fingerprints
            .filter((fp) => fp !== writeKey)
            .flatMap((fp) => (onKeyset.get(fp) ?? []).map((loc) => ({...loc, fingerprint: fp})))
    return {
      heldUndeclared: held.filter((fp) => !ks.fingerprints.includes(fp)),
      keys: ks.fingerprints.map((fp) => ({
        fingerprint: fp,
        held: held.includes(fp),
        values: onKeyset.get(fp)?.length ?? 0,
        writeKey: fp === writeKey,
      })),
      local,
      name: ks.name,
      offWriteKey,
      valuesOffWriteKey: offWriteKey.length,
      writeKey,
    }
  })

  const fingerprintsOf = new Map(declared.keysets.map((ks) => [ks.name, ks.fingerprints]))
  const undeclared: UndeclaredKey[] = []
  for (const [keyset, byKey] of found) {
    const listed = fingerprintsOf.get(keyset)
    for (const [fp, locations] of byKey) {
      if (listed?.includes(fp)) continue
      undeclared.push({
        fingerprint: fp,
        keyset,
        keysetDeclared: listed !== undefined,
        locations,
        values: locations.length,
      })
    }
  }

  undeclared.sort((a, b) => a.keyset.localeCompare(b.keyset) || a.fingerprint.localeCompare(b.fingerprint))
  const sum = (keysetDeclared: boolean) =>
    undeclared.filter((u) => u.keysetDeclared === keysetDeclared).reduce((n, u) => n + u.values, 0)
  return {
    invalidValues,
    keysets,
    oldFormat: {configs: oldConfigs, values: oldValues},
    problems,
    totalValues,
    undeclared,
    valuesOnUndeclaredKeys: sum(true),
    valuesOnUndeclaredKeysets: sum(false),
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const where = (loc: ValueLocation) => `${loc.key} ${loc.scope} rule ${loc.rule}`

/** Up to `max` items, then `and N more`. */
function listed(items: string[], max = 10): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`
}

function localLine(ks: KeysetStatus, all: KeysetStatus[]): string {
  const name = shownKeysetName(ks.name)
  switch (ks.local.state) {
    case 'unset':
      return `  ${name} is not set on this machine`
    case 'unparseable':
      return `  ${name} on this machine cannot be parsed (${ks.local.entry === undefined ? 'two different keys share a fingerprint' : `entry ${ks.local.entry}`}); fix or remove it`
    default: {
      const declared = ks.keys.filter((k) => k.held).map((k) => k.fingerprint)
      const head =
        declared.length === 0
          ? `  ${name} on this machine holds none of these keys`
          : `  ${name} on this machine holds ${declared.join(', ')}`
      if (ks.heldUndeclared.length === 0) return head
      // A key this keyset does not list may still be listed under another one; say which.
      const shown = ks.heldUndeclared.map((fp) => {
        const owner = all.find((other) => other !== ks && other.keys.some((k) => k.fingerprint === fp))
        return owner === undefined ? fp : `${fp} (a key of ${shownKeysetName(owner.name)})`
      })
      return `${head}; also ${shown.join(', ')}, ${ks.heldUndeclared.length === 1 ? 'not a key' : 'not keys'} of ${name}`
    }
  }
}

/**
 * True when configs/ holds old-format (decryptWith) values and every config
 * holding them already has its secrets/ copy, as after qfg 0.14's `qfg secret
 * migrate --apply`. Only picks the status hint; it is not part of the report.
 */
export function oldFormatAllCopied(documents: ReadonlyMap<string, string>): boolean {
  let any = false
  for (const [file, text] of documents) {
    if (!file.startsWith('configs/')) continue
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      continue
    }

    if (!isPlainObject(doc) || !decryptWithSites(doc).some((s) => s.decryptWith.length > 0)) continue
    any = true
    if (!documents.has(`secrets/${file.slice('configs/'.length)}`)) return false
  }

  return any
}

export type FormatSecretStatusOptions = {
  /** `oldFormatAllCopied` of the same documents: the old-format hint is the cleanup, not migrate. */
  oldFormatCopied?: boolean
}

/** The human text of a status report. Names, fingerprints, counts and locations only. */
export function formatSecretStatus(report: SecretStatusReport, options: FormatSecretStatusOptions = {}): string {
  const blocks: string[] = []
  if (report.keysets.length === 0) {
    blocks.push('No keysets in quonfig.json. Create one with: qfg secret create-keyset QUONFIG_KEYSET')
  }

  for (const ks of report.keysets) {
    const lines = [shownKeysetName(ks.name), localLine(ks, report.keysets)]
    if (ks.keys.length === 0) lines.push('  no valid public key')
    for (const k of ks.keys) {
      lines.push(
        `  ${k.fingerprint}  ${(k.writeKey ? 'write key' : '').padEnd(9)}  ${(k.held ? 'held here' : 'not held here').padEnd(13)}  ${plural(k.values, 'value')}`,
      )
    }

    if (ks.writeKey === null) {
      lines.push('  publicKeys[0] is not a valid public key, so nothing can be written to this keyset')
    } else if (ks.valuesOffWriteKey > 0) {
      const keys = [...new Set(ks.offWriteKey.map((o) => o.key))].sort()
      lines.push(
        `  ${ks.valuesOffWriteKey === 1 ? '1 value is' : `${ks.valuesOffWriteKey} values are`} not on the write key ${ks.writeKey} (${listed(keys)}).`,
        '  To move one, set it again with qfg set-default <key> --secret (it encrypts to the write key).',
        '  Keep the older keys in publicKeys, and on every runtime that reads them, until no value uses them.',
      )
    }

    blocks.push(lines.join('\n'))
  }

  if (report.undeclared.length > 0) {
    const lines = ['Not in quonfig.json (the push hook rejects these values; set them again on a listed key):']
    for (const u of report.undeclared) {
      const why = u.keysetDeclared ? 'key not in its publicKeys' : 'keyset not in quonfig.json'
      lines.push(
        `  ${shownKeysetName(u.keyset)} ${u.fingerprint}: ${plural(u.values, 'value')}, ${why} (${listed(u.locations.map((l) => where(l)))})`,
      )
    }

    if (report.valuesOnUndeclaredKeysets > 0) {
      lines.push(`  ${plural(report.valuesOnUndeclaredKeysets, 'value')} on keysets not declared in quonfig.json`)
    }

    if (report.valuesOnUndeclaredKeys > 0) {
      lines.push(`  ${plural(report.valuesOnUndeclaredKeys, 'value')} on keys not listed in their keyset's publicKeys`)
    }

    blocks.push(lines.join('\n'))
  }

  if (report.invalidValues.length > 0) {
    blocks.push(
      [
        'Values in secrets/ that are not valid qf1:',
        ...report.invalidValues.map((v) =>
          v.scope === 'variants'
            ? `  ${v.file} variant ${v.rule}: ${v.problem}`
            : `  ${v.file} ${v.scope} rule ${v.rule}: ${v.problem}`,
        ),
      ].join('\n'),
    )
  }

  if (report.problems.length > 0) {
    blocks.push(['Problems:', ...report.problems.map((p) => `  ${p}`)].join('\n'))
  }

  if (report.oldFormat.values > 0) {
    const next = options.oldFormatCopied
      ? 'Each has its secrets/ copy; once every service reads secrets/, `qfg secret migrate --cleanup` (qfg 0.14) deletes the configs/ copies.'
      : '`qfg secret migrate` (qfg 0.14) copies them to secrets/.'
    blocks.push(
      `Old-format values (decryptWith) still in configs/: ${report.oldFormat.values} in ${plural(report.oldFormat.configs, 'config')}. ${next}`,
    )
  }

  return blocks.join('\n\n')
}
