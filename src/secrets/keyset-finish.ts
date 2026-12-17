/**
 * The planning half of `qfg keyset rotate finish <KEYSET>` (bead
 * qfg-mol-5l7.3; spec 12 and decision 51). Everything happens in memory and
 * nothing is sent: the command pushes the returned files (or, in a dry run,
 * only reports the counts).
 *
 *   1. quonfig.json must list exactly `[current, next]` for the keyset, and
 *      the env passed in must hold the private entries of BOTH (a next key
 *      nobody holds would leave every value unreadable).
 *   2. Every rule value in secrets/ (default and environment rules, targeting
 *      and fallback: every place a value can sit, spec 10.2) whose keyset is
 *      this one and whose key is not `next` is decrypted. One that cannot be
 *      (not on current or next, malformed, authentication failure) stops the
 *      plan; the error names file, key, scope, rule and reason class.
 *   3. Each is re-encrypted to `next` with a fresh ephemeral key, in the
 *      document TEXT: only the quoted value is replaced, so every other byte
 *      of the stored document stays as it was.
 *   4. Each new value is decrypted again (its header names `next`, so the
 *      next private entry opens it) and compared to the old plaintext.
 *   5. quonfig.json's publicKeys for the keyset becomes exactly `[next]`.
 *
 * Reads the environment only through `env[<keyset>]` (the caller passes it,
 * as status does). Plaintexts live in local variables only; no error, return
 * value or file carries a plaintext, a private entry or a ciphertext.
 */
import {isDeepStrictEqual} from 'node:util'

import {type KeyFormat, formatOfValue} from './key-formats.js'
import {KeysetCommandError, planRotateFinishManifest} from './keyset-admin.js'
import {type EnvLookup, Qf1Error, parseSecretHeader, shownKeysetName} from './qf1.js'

export type RotateFinishPlan = {
  current: string
  currentFingerprint: string
  /** quonfig.json first, then each changed secrets/ document by path. */
  files: Array<{afterJson: string; path: string}>
  /** secrets/ documents changed. */
  filesChanged: number
  keyset: string
  next: string
  nextFingerprint: string
  /** The format of `next`, the format every value is in after the finish. */
  nextFormat: string
  valuesRewrapped: number
}

export type RotateFinishInput = {
  /** Workspace documents, path -> text (a snapshot's `documents()`). */
  documents: ReadonlyMap<string, string>
  quonfigJson?: string
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

type Slot = {rule: number; scope: string; value: unknown}

/** Every rule value of a parsed secret document, with its scope and index (spec 10.2). */
function slotsOf(doc: Record<string, unknown>): Slot[] {
  const scopes: Array<{rules: unknown; scope: string}> = [
    {rules: isPlainObject(doc.default) ? doc.default.rules : undefined, scope: 'default'},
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

const occurrences = (text: string, needle: string) => text.split(needle).length - 1
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** The writer's own file rule (write-secret.ts SECRET_FILE_RE). */
const SECRET_FILE_RE = /^secrets\/[^/\\]+\.json$/

/**
 * Why the old-key values in a document's text are not exactly its rule
 * values on the old key, as precisely as can be told cheaply.
 */
function textMismatch(m: {
  doc: Record<string, unknown>
  inText: number
  path: string
  slotsToRewrap: number
  where: string
}): string {
  if (m.inText < m.slotsToRewrap) {
    return `${m.path} writes a value with JSON escapes (such as \\u0071), which qfg cannot re-encrypt in place; rewrite it without escapes`
  }

  const noRules = [
    ...(isPlainObject(m.doc.default) && Array.isArray(m.doc.default.rules) ? [] : ['default']),
    ...(Array.isArray(m.doc.environments) ? m.doc.environments : [])
      .filter((e: unknown) => !(isPlainObject(e) && Array.isArray(e.rules)))
      .map((e: unknown) => (isPlainObject(e) && typeof e.id === 'string' ? e.id : '(no id)')),
  ]
  if (noRules.length > 0) {
    return `${m.path}: the ${noRules.join(', ')} scope has no rules array, so a value on ${m.where} in it cannot be re-encrypted`
  }

  return `${m.path} holds a value on ${m.where} outside its rules`
}

/** Which of the two fingerprints this machine's env var for `name` does not hold. Never its content. */
function checkHeld(name: string, env: EnvLookup, plan: ReturnType<typeof planRotateFinishManifest>): void {
  const shown = shownKeysetName(name)
  // A key this runtime cannot use is left out of heldFingerprints; say why, not "missing entry".
  for (const format of new Set([plan.currentFormat, plan.nextFormat])) {
    const refusal = format.mintRefusal(`re-encrypting to or from a ${format.version} key`)
    if (refusal !== undefined) {
      throw new KeysetCommandError(`Cannot finish ${shown}: ${refusal}`)
    }
  }

  const held = new Set<string>()
  try {
    for (const format of new Set([plan.currentFormat, plan.nextFormat])) {
      for (const fp of format.heldFingerprints(name, env[name])) held.add(fp)
    }
  } catch (error) {
    if (!(error instanceof Qf1Error)) throw error
    if (error.code === 'keyset_missing') {
      throw new KeysetCommandError(
        `${shown} is not set on this machine; finishing needs the private entries of both the current key ` +
          `${plan.currentFingerprint} and the pending key ${plan.nextFingerprint} in it`,
      )
    }

    throw new KeysetCommandError(
      `${shown} on this machine cannot be parsed (${error.entry === undefined ? 'two different keys share a fingerprint' : `entry ${error.entry}`}); fix it first`,
    )
  }

  const missing: string[] = []
  if (!held.has(plan.currentFingerprint)) {
    missing.push(`the current key ${plan.currentFingerprint} (needed to decrypt the values)`)
  }

  if (!held.has(plan.nextFingerprint)) {
    missing.push(
      `the pending key ${plan.nextFingerprint} (if nobody holds it, every value would be unreadable after the finish)`,
    )
  }

  if (missing.length > 0) {
    throw new KeysetCommandError(
      `${shown} on this machine does not hold the private entry of ${missing.join(' or of ')}. ` +
        `Put both entries in ${shown} (comma-separated) and run the command again`,
    )
  }
}

/** Plan the finish. Throws KeysetCommandError (names, fingerprints, locations and reason classes only). */
/** Test seam: replaces the encryption to the next key (the in-memory check must catch a bad one). */
export type RotateFinishSeams = {encrypt?: (keyset: string, recipient: string, plaintext: string) => string}

export function planRotateFinish(
  input: RotateFinishInput,
  name: string,
  env: EnvLookup,
  seams: RotateFinishSeams = {},
): RotateFinishPlan {
  const manifest = planRotateFinishManifest(input.quonfigJson, name)
  checkHeld(name, env, manifest)
  const shown = shownKeysetName(name)
  // A value of the keyset may be of either format (qf2 spec 10.2); old and new
  // values carry the format of their own key (qf2 spec 12: finish re-encrypts
  // across formats, a qf1 value to a qf2 next key).
  // Any format, known or not (qf<N>:), so a value of a format this qfg cannot
  // read stops the finish instead of being skipped (it would be stranded).
  const escapedName = name.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)
  const keysetValueRe = new RegExp(`^qf\\d+:${escapedName}:`)
  const mentionsKeyset = (text: string) => new RegExp(`qf\\d+:${escapedName}:`).test(text)
  const oldPrefix = `${manifest.currentFormat.valuePrefix}${name}:${manifest.currentFingerprint}:`
  const newPrefix = `${manifest.nextFormat.valuePrefix}${name}:${manifest.nextFingerprint}:`
  const encryptToNext = seams.encrypt ?? manifest.nextFormat.encrypt
  /** Values that cannot be re-encrypted (`<key> <scope> rule <n>: <reason>`), and whole files (`secrets/...`). */
  const failures: string[] = []
  const fileProblems: string[] = []
  const rewritten: Array<{afterJson: string; path: string}> = []
  let valuesRewrapped = 0

  for (const path of [...input.documents.keys()].filter((p) => p.startsWith('secrets/')).sort()) {
    const text = input.documents.get(path)!
    // Only secrets/<key>.json is a document the writer accepts; anything else
    // holding a value of the keyset cannot be rewrapped.
    if (!SECRET_FILE_RE.test(path)) {
      if (mentionsKeyset(text)) {
        fileProblems.push(`${path} is not a secret document (secrets/<key>.json), so its values cannot be re-encrypted`)
      }

      continue
    }

    const key = path.slice('secrets/'.length).replace(/\.json$/, '')
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      doc = undefined
    }

    if (!isPlainObject(doc)) {
      if (mentionsKeyset(text)) fileProblems.push(`${path} is not a JSON object, so its values cannot be read`)
      continue
    }

    /** old ciphertext -> plaintext, for the values to rewrap. */
    const plaintexts = new Map<string, string>()
    const failedBefore = failures.length
    let slotsToRewrap = 0
    for (const {rule, scope, value} of slotsOf(doc)) {
      if (typeof value !== 'string' || !keysetValueRe.test(value)) continue
      const where = `${key} ${scope} rule ${rule}`
      let fp: string
      try {
        fp = parseSecretHeader(value).fingerprint
      } catch (error) {
        if (!(error instanceof Qf1Error)) throw error
        failures.push(`${where}: ${error.format} ${error.code}`)
        continue
      }

      if (value.startsWith(newPrefix)) continue
      if (fp === manifest.nextFingerprint) {
        failures.push(
          `${where}: a ${parseSecretHeader(value).format} value on the pending key ${fp}, which is a ${manifest.nextFormat.version} key`,
        )
        continue
      }

      if (fp !== manifest.currentFingerprint) {
        failures.push(`${where}: on key ${fp}, which is neither the current nor the pending key of ${shown}`)
        continue
      }

      try {
        if (!plaintexts.has(value)) plaintexts.set(value, (formatOfValue(value) as KeyFormat).decrypt(value, env))
        slotsToRewrap++
      } catch (error) {
        if (!(error instanceof Qf1Error)) throw error
        failures.push(`${where}: ${error.format} ${error.code}`)
      }
    }

    // Every old-key value in the text must be one of the rule values found
    // above, quoted exactly as JSON writes it; otherwise the text replacement
    // below could miss one or change something that is not a value.
    if (failures.length > failedBefore) continue
    const inText = occurrences(text, `"${oldPrefix}`)
    if (inText !== slotsToRewrap) {
      fileProblems.push(
        textMismatch({doc, inText, path, slotsToRewrap, where: `${shown} ${manifest.currentFingerprint}`}),
      )
      continue
    }

    if (slotsToRewrap === 0) continue
    let after = text
    for (const [old, plaintext] of plaintexts) {
      // A fresh ciphertext (fresh ephemeral key) for every occurrence.
      after = after
        .split(`"${old}"`)
        .map((part, i, parts) =>
          i === parts.length - 1 ? part : `${part}"${encryptToNext(name, manifest.next, plaintext)}"`,
        )
        .join('')
    }

    verifyRewrap({after, before: doc, env, newPrefix, path, plaintexts})
    rewritten.push({afterJson: after, path})
    valuesRewrapped += slotsToRewrap
  }

  const problems = failures.length + fileProblems.length
  if (problems > 0) {
    const advice = [
      ...(failures.length > 0 ? ['set each value listed by key again (qfg set-default <key> --secret)'] : []),
      ...(fileProblems.length > 0 ? ['fix each file listed by path'] : []),
    ]
    throw new KeysetCommandError(
      `${problems === 1 ? '1 problem' : `${problems} problems`} on ${shown} stop the finish, so nothing was written:\n` +
        `${[...failures, ...fileProblems].map((f) => `  ${f}`).join('\n')}\n` +
        `${sentence(advice.join('; '))}, then run the command again`,
    )
  }

  return {
    current: manifest.current,
    currentFingerprint: manifest.currentFingerprint,
    files: [{afterJson: manifest.afterJson, path: 'quonfig.json'}, ...rewritten],
    filesChanged: rewritten.length,
    keyset: name,
    next: manifest.next,
    nextFingerprint: manifest.nextFingerprint,
    nextFormat: manifest.nextFormat.version,
    valuesRewrapped,
  }
}

/**
 * The rewritten document must be the old one with only the old-key values
 * replaced, each by a value on `next` that decrypts to the same plaintext.
 * Compared in memory; nothing is logged. Throws before anything is sent.
 */
function verifyRewrap(input: {
  after: string
  before: Record<string, unknown>
  env: EnvLookup
  newPrefix: string
  path: string
  plaintexts: ReadonlyMap<string, string>
}): void {
  const fail = () => {
    throw new KeysetCommandError(
      `the re-encrypted ${input.path} did not check out (a value did not decrypt to the same plaintext with the ` +
        'pending key, or the document changed elsewhere); nothing was written',
    )
  }

  let after: Record<string, unknown>
  try {
    after = JSON.parse(input.after) as Record<string, unknown>
  } catch {
    return fail()
  }

  const restored = structuredClone(after)
  const oldSlots = slotsOf(input.before)
  const newSlots = slotsOf(restored)
  if (oldSlots.length !== newSlots.length) fail()
  for (const [i, slot] of newSlots.entries()) {
    const old = oldSlots[i].value
    if (typeof old !== 'string' || !input.plaintexts.has(old)) continue
    const value = slot.value
    if (typeof value !== 'string' || !value.startsWith(input.newPrefix)) fail()
    let plaintext: string | undefined
    try {
      plaintext = formatOfValue(value)?.decrypt(value as string, input.env)
    } catch {
      plaintext = undefined
    }

    if (plaintext === undefined || plaintext !== input.plaintexts.get(old)) fail()
    // Put the old value back: what is left must be the old document.
    setSlot(restored, i, old)
  }

  if (!isDeepStrictEqual(restored, input.before)) fail()
}

/** Set the `index`-th rule value (in `slotsOf` order) of a parsed document. */
function setSlot(doc: Record<string, unknown>, index: number, value: string): void {
  const scopes = [doc.default, ...(Array.isArray(doc.environments) ? doc.environments : [])] as Array<{
    rules?: Array<{value: {value: string}}>
  }>
  let n = index
  for (const scope of scopes) {
    const rules = Array.isArray(scope?.rules) ? scope.rules : []
    if (n < rules.length) {
      rules[n].value.value = value
      return
    }

    n -= rules.length
  }
}
