/**
 * The report behind `qfg keyset status` (bead qfg-mol-5l7.1; plan Round 3
 * "CLI UX"): per keyset declared in `quonfig.json`, its public keys in order
 * (the first is the write key), what THIS machine's env var for the keyset
 * holds, and how many `secrets/` values sit on each key, with each key's
 * format (qf1 X25519 or qf2 X-Wing). Values are counted from their header
 * (keyset and fingerprint, spec 3); nothing is decrypted.
 *
 * What this module reads from the environment: only `env[<name>]` for each
 * keyset `quonfig.json` declares with a valid name (spec 2), parsed to
 * fingerprints by `keysetEnvSummary`. The report holds fingerprints and an
 * entry position, never any part of the variable's value, a private key or
 * a plaintext.
 */
import {type EnvLookup, Qf1Error, isSecretString, keysetEnvSummary, parseSecretHeader, shownKeysetName} from './qf1.js'
import {readWorkspaceKeysets} from './workspace-keysets.js'

/** Where a value sits: its file, its key, the scope (`default` or an environment id) and the rule index. */
export type ValueLocation = {file: string; key: string; rule: number; scope: string}

export type KeyStatus = {
  fingerprint: string
  /** The key's format: `qf1` (X25519) or `qf2` (X-Wing, post-quantum). */
  format: string
  /** This machine's env var for the keyset holds this key. */
  held: boolean
  /** `secrets/` values encrypted to this key. */
  values: number
  /** `publicKeys[0]`: new values are encrypted to it. */
  writeKey: boolean
}

/** What this machine's env var for a keyset holds: fingerprints, or why there are none. Never its content. */
export type LocalState =
  | {entry?: number; state: 'unparseable'}
  /**
   * `skipped`: future-version entries (qf3, ...) the env var also holds, ignored by this qfg (spec 6.2).
   * `unusable`: positions of qf2 entries this Node cannot use (no ML-KEM; qf2 spec 9.4).
   */
  | {held: string[]; skipped?: Array<{entry: number; version: string}>; state: 'holds'; unusable?: number[]}
  | {state: 'unset'}

export type KeysetStatus = {
  /** Keys the env var holds that `publicKeys` does not list. */
  heldUndeclared: string[]
  /** Every valid public key, in `publicKeys` order. */
  keys: KeyStatus[]
  local: LocalState
  name: string
  /** Values on a listed key other than the write key. */
  offWriteKey: Array<{fingerprint: string} & ValueLocation>
  /**
   * A rotation in progress (spec 12): more than one valid public key. The
   * write key and the keys after it; `null` when the keyset has one key.
   */
  rotation: {current: string; pending: string[]} | null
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
    const {held, skipped, unusable} = keysetEnvSummary(name, env[name])
    return {
      held,
      ...(skipped.length > 0 ? {skipped} : {}),
      state: 'holds',
      ...(unusable.length > 0 ? {unusable} : {}),
    }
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

  for (const [file, text] of input.documents) {
    if (!file.startsWith('secrets/')) continue
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      problems.push(`${file} is not valid JSON`)
      continue
    }

    if (!isPlainObject(doc)) {
      problems.push(`${file} is not a JSON object`)
      continue
    }

    const key = file.slice('secrets/'.length).replace(/\.json$/, '')
    // Spec 10.2: `variants` is empty or absent in secrets/. Each entry is flagged, not counted on a key.
    for (const [index] of (Array.isArray(doc.variants) ? doc.variants : []).entries()) {
      invalidValues.push({file, problem: 'variants are not allowed in secrets/', rule: index, scope: 'variants'})
    }

    for (const {rule, scope, value} of ruleValues(doc)) {
      totalValues++
      if (!isSecretString(value)) {
        invalidValues.push({file, problem: 'not a qf1 or qf2 value', rule, scope})
        continue
      }

      let header: {fingerprint: string; keyset: string}
      try {
        header = parseSecretHeader(value)
      } catch (error) {
        if (!(error instanceof Qf1Error)) throw error
        invalidValues.push({file, problem: `${error.format} ${error.code}`, rule, scope})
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
        format: ks.formats[fp] ?? 'qf1',
        held: held.includes(fp),
        values: onKeyset.get(fp)?.length ?? 0,
        writeKey: fp === writeKey,
      })),
      local,
      name: ks.name,
      offWriteKey,
      rotation:
        writeKey !== null && ks.fingerprints.length > 1
          ? {current: writeKey, pending: ks.fingerprints.filter((fp) => fp !== writeKey)}
          : null,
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
      // Spec 6.2: future-version entries (qf3, ...) are ignored by this qfg; say so, by position only.
      const future = [
        ...(ks.local.skipped ?? []).map((s) => `; entry ${s.entry} is a future-version key (${s.version}), ignored`),
        // qf2 spec 9.4: a qf2 entry this Node cannot use; its fingerprint needs ML-KEM to compute.
        ...(ks.local.unusable ?? []).map(
          (e) => `; entry ${e} is a qf2 key this Node ${process.versions.node} cannot use (needs Node 24.7 or later)`,
        ),
      ]
      if (ks.heldUndeclared.length === 0) return head + future.join('')
      // A key this keyset does not list may still be listed under another one; say which.
      const shown = ks.heldUndeclared.map((fp) => {
        const owner = all.find((other) => other !== ks && other.keys.some((k) => k.fingerprint === fp))
        return owner === undefined ? fp : `${fp} (a key of ${shownKeysetName(owner.name)})`
      })
      return `${head}; also ${shown.join(', ')}, ${ks.heldUndeclared.length === 1 ? 'not a key' : 'not keys'} of ${name}${future.join('')}`
    }
  }
}

/**
 * "rotation in progress" (spec 12) and what to do next. The keyset name in
 * the commands is the full one: these are instructions to copy.
 */
function rotationLines(ks: KeysetStatus, rotation: NonNullable<KeysetStatus['rotation']>): string[] {
  if (rotation.pending.length > 1) {
    return [
      `  rotation in progress: write key ${rotation.current}, pending keys ${rotation.pending.join(', ')}`,
      `  publicKeys lists ${rotation.pending.length + 1} public keys; qfg keyset rotate works on one key, or two during a rotation.`,
      '  Bring the list back to two by hand (no value may use a key you remove) before running it.',
    ]
  }

  return [
    `  rotation in progress: write key ${rotation.current}, pending key ${rotation.pending[0]}`,
    `  Next: put the pending key's private entry in ${ks.name} beside the current one (comma-separated)`,
    `  on every runtime that reads it and deploy, then run qfg keyset rotate finish ${ks.name}.`,
    `  To back out: qfg keyset rotate abort ${ks.name}`,
  ]
}

/** The human text of a status report. Names, fingerprints, counts and locations only. */
export function formatSecretStatus(report: SecretStatusReport): string {
  const blocks: string[] = []
  if (report.keysets.length === 0) {
    blocks.push('No keysets in quonfig.json. Create one with: qfg keyset create QUONFIG_KEYSET')
  }

  for (const ks of report.keysets) {
    const lines = [shownKeysetName(ks.name), localLine(ks, report.keysets)]
    if (ks.keys.length === 0) lines.push('  no valid public key')
    for (const k of ks.keys) {
      lines.push(
        `  ${k.fingerprint}  ${k.format}  ${(k.writeKey ? 'write key' : '').padEnd(9)}  ${(k.held ? 'held here' : 'not held here').padEnd(13)}  ${plural(k.values, 'value')}`,
      )
    }

    if (ks.rotation !== null) lines.push(...rotationLines(ks, ks.rotation))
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
        'Values in secrets/ that are not valid qf1 or qf2:',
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

  return blocks.join('\n\n')
}
