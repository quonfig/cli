/**
 * qfg-verify: qf2 (X-Wing) secrets, bead qfg-71so0.9. Spec:
 * project/plans/secrets-qf2-spec.md sections 3, 4, 6.1 and 11.
 *
 * fixtures/qf2-verify-vectors.json is a public-only reduction of
 * integration-test-data tests/secrets/qf2-vectors.json at tag v2026.12.16.3
 * (TEST KEYS ONLY; every env value, so every private entry, is dropped).
 * `crossFormatCollision` holds the public keys of the negative case
 * keyset-cross-format-fingerprint-collision, derived from its env.
 */
import {expect} from 'chai'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

import {isSmallOrder, parsePublicKeyEntry, parseQf2Keyless, parseSecretValueKeyless} from '../../src/verify/secrets.js'
import {validateFileMap, validateWorkspace} from '../../src/verify/validate.js'

type Vectors = {
  crossFormatCollision: {publicKeys: string[]}
  decryptOnly: Array<{ciphertext: string; name: string}>
  keysets: Array<{keys: Array<{fingerprint: string; version: string}>; name: string; publicKeys: string[]}>
  negative: Array<{ciphertext: string; expectedError: string; mustReject: boolean; name: string}>
  positive: Array<{ciphertext: string; fingerprint: string; keyset: string; name: string}>
  publicKeyEntryCases: Array<{expectedError?: string; expectedHex?: string; input: string; name: string}>
}

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const vectors = JSON.parse(fs.readFileSync(path.join(fixtures, 'qf2-verify-vectors.json'), 'utf8')) as Vectors

const KEYLESS_CLASSES = new Set(['invalid_ephemeral_key', 'invalid_keyset_name', 'malformed', 'unsupported_version'])
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const positive = (name: string) => vectors.positive.find((p) => p.name === name)!
const negative = (name: string) => vectors.negative.find((n) => n.name === name)!
const decryptOnly = (name: string) => vectors.decryptOnly.find((n) => n.name === name)!

const VALID_KEYSETS = Object.fromEntries(vectors.keysets.map((k) => [k.name, {publicKeys: k.publicKeys}]))
const always = [{operator: 'ALWAYS_TRUE'}]
const secretValue = (value: string) => ({confidential: true, type: 'string', value})

function secretDoc(key: string, values: string[]): Record<string, unknown> {
  return {
    default: {rules: values.map((v) => ({criteria: always, value: secretValue(v)}))},
    environments: [],
    key,
    sendToClientSdk: false,
    type: 'secret',
    valueType: 'string',
    variants: [],
  }
}

function configDoc(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    default: {rules: [{criteria: always, value: {type: 'string', value: 'plain'}}]},
    environments: [],
    key,
    type: 'config',
    valueType: 'string',
    variants: [],
    ...overrides,
  }
}

const quonfigJson = (keysets: unknown = VALID_KEYSETS) => ({environments: ['production'], secrets: {keysets}})

function workspace(entries: Record<string, unknown>, manifest: unknown = quonfigJson()) {
  const map = new Map<string, string>()
  map.set('quonfig.json', JSON.stringify(manifest))
  for (const [p, content] of Object.entries(entries)) map.set(p, JSON.stringify(content))
  return map
}

/** Errors from both validate paths (hook file map and `qfg verify` disk walk), which must agree. */
function errors(map: Map<string, string>): string[] {
  const fromMap = validateFileMap(map, {validateValues: true})
    .issues.filter((i) => i.severity === 'error')
    .map((i) => `${i.file}: ${i.message}`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quonfig-verify-qf2-'))
  try {
    for (const [rel, content] of map) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), {recursive: true})
      fs.writeFileSync(path.join(dir, rel), content)
    }

    const fromDisk = validateWorkspace(dir, {validateValues: true})
      .issues.filter((i) => i.severity === 'error')
      .map((i) => `${i.file}: ${i.message}`)
    const norm = (list: string[]) => list.map((e) => e.slice(e.indexOf(': ') + 2)).sort()
    expect(norm(fromDisk), 'disk path must agree with the file-map path').to.deep.equal(norm(fromMap))
  } finally {
    fs.rmSync(dir, {force: true, recursive: true})
  }

  return fromMap
}

const expectOneMatching = (list: string[], re: RegExp) =>
  expect(
    list.some((e) => re.test(e)),
    `expected an error matching ${re}, got ${JSON.stringify(list)}`,
  ).to.be.true

const oneValue = (value: string, manifest?: unknown) =>
  errors(workspace({'secrets/a.b.json': secretDoc('a.b', [value])}, manifest))

describe('verify: qf2 keyless primitives (qfg-71so0.9)', () => {
  describe('parsePublicKeyEntry against qf2 keyEntryCases (spec 6.1)', () => {
    // public-qf1-entry-is-not-qf2 tests a qf2-only parser. quonfig.json may hold
    // both formats (spec 10.1), so here that entry is a valid qf1 key.
    it('accepts public-qf1-entry-is-not-qf2 as a qf1 key: a manifest holds both formats', () => {
      const c = vectors.publicKeyEntryCases.find((e) => e.name === 'public-qf1-entry-is-not-qf2')!
      const parsed = parsePublicKeyEntry(c.input)
      expect(parsed.ok && parsed.format).to.equal('qf1')
    })

    for (const c of vectors.publicKeyEntryCases.filter((e) => e.name !== 'public-qf1-entry-is-not-qf2')) {
      it(`${c.expectedError ? 'rejects' : 'accepts'} ${c.name}`, () => {
        const parsed = parsePublicKeyEntry(c.input)
        if (c.expectedError) {
          expect(parsed.ok, JSON.stringify(parsed).slice(0, 300)).to.be.false
        } else {
          expect(parsed.ok).to.be.true
          if (parsed.ok) {
            expect(parsed.format).to.equal('qf2')
            expect(hex(parsed.publicKey)).to.equal(c.expectedHex)
          }
        }
      })
    }

    it('derives each vector key fingerprint and format from its public entry', () => {
      for (const keyset of vectors.keysets) {
        const got = keyset.publicKeys.map((entry) => {
          const parsed = parsePublicKeyEntry(entry)
          return parsed.ok ? {fingerprint: parsed.fingerprint, version: parsed.format} : 'invalid'
        })
        expect(got).to.deep.equal(keyset.keys.map((k) => ({fingerprint: k.fingerprint, version: k.version})))
      }
    })

    it('rejects a qf2-pub- entry with a padded or one-longer body', () => {
      const good = vectors.keysets[0].publicKeys[0]
      expect(parsePublicKeyEntry(`${good}=`).ok).to.be.false
      expect(parsePublicKeyEntry(`${good}A`).ok).to.be.false
      expect(parsePublicKeyEntry(`QF2-PUB-${good.slice(8)}`).ok).to.be.false
    })
  })

  describe('parseQf2Keyless (spec 3.5, 11.3)', () => {
    for (const p of [...vectors.positive, ...vectors.decryptOnly.filter((d) => d.ciphertext.startsWith('qf2:'))]) {
      it(`accepts ${p.name}`, () => {
        const parsed = parseQf2Keyless(p.ciphertext)
        expect(parsed.ok, JSON.stringify(parsed)).to.be.true
      })
    }

    for (const n of vectors.negative.filter((v) => v.ciphertext.startsWith('qf2:'))) {
      if (KEYLESS_CLASSES.has(n.expectedError)) {
        it(`rejects ${n.name} as ${n.expectedError}`, () => {
          const parsed = parseQf2Keyless(n.ciphertext)
          expect(parsed.ok).to.be.false
          if (!parsed.ok) expect(parsed.errorClass).to.equal(n.expectedError)
        })
      } else {
        it(`parses ${n.name} (${n.expectedError} needs a key or the keyset, not decidable keylessly)`, () => {
          expect(parseQf2Keyless(n.ciphertext).ok).to.be.true
        })
      }
    }

    it('rejects qf1 and qf3 values handed to the qf2 parser as unsupported_version', () => {
      for (const v of [decryptOnly('qf1-value-in-mixed-keyset').ciphertext, negative('version-qf3').ciphertext]) {
        const parsed = parseQf2Keyless(v)
        expect(parsed.ok).to.be.false
        if (!parsed.ok) expect(parsed.errorClass).to.equal('unsupported_version')
      }
    })

    it('reports the small-order ct_X found by the membership list as invalid_ephemeral_key', () => {
      const ct = negative('kem-ct-x25519-one').ciphertext
      const ctX = Buffer.from(ct.split(':')[3], 'base64url').subarray(1088, 1120)
      expect(isSmallOrder(new Uint8Array(ctX))).to.be.true
    })
  })

  describe('parseSecretValueKeyless dispatches on the prefix (spec 8)', () => {
    it('gives the format of each value', () => {
      const qf2 = parseSecretValueKeyless(positive('short-ascii').ciphertext)
      const qf1 = parseSecretValueKeyless(decryptOnly('qf1-value-in-mixed-keyset').ciphertext)
      expect(qf2.ok && qf2.format).to.equal('qf2')
      expect(qf1.ok && qf1.format).to.equal('qf1')
    })

    it('keeps qf3 as unsupported_version and garbage as malformed', () => {
      const qf3 = parseSecretValueKeyless(negative('version-qf3').ciphertext)
      const junk = parseSecretValueKeyless('hunter2')
      expect(!qf3.ok && qf3.errorClass).to.equal('unsupported_version')
      expect(!junk.ok && junk.errorClass).to.equal('malformed')
    })
  })
})

describe('verify: qf2 in a workspace (spec 10, 11)', () => {
  it('accepts every positive vector, the qf2 decryptOnly vectors and a qf1 value in the mixed keyset', () => {
    const values = [...vectors.positive.map((p) => p.ciphertext), ...vectors.decryptOnly.map((d) => d.ciphertext)]
    expect(errors(workspace({'secrets/all.json': secretDoc('all', values)}))).to.deep.equal([])
  })

  it('accepts a keyset mid-rotation with a qf1 write key and a qf2 next key (spec 10.1)', () => {
    const mixed = vectors.keysets.find((k) => k.name === 'QUONFIG_KEYSET_TEST_MIXED')!
    const keysets = {...VALID_KEYSETS, QUONFIG_KEYSET_TEST_MIXED: {publicKeys: [...mixed.publicKeys].reverse()}}
    const values = vectors.positive.filter((p) => p.keyset === mixed.name).map((p) => p.ciphertext)
    values.push(decryptOnly('qf1-value-in-mixed-keyset').ciphertext)
    expect(errors(workspace({'secrets/a.json': secretDoc('a', values)}, quonfigJson(keysets)))).to.deep.equal([])
  })

  for (const n of vectors.negative.filter((v) => KEYLESS_CLASSES.has(v.expectedError))) {
    it(`rejects vector ${n.name} as ${n.expectedError}`, () => {
      expectOneMatching(oneValue(n.ciphertext), new RegExp(`default\\.rules\\[0\\].*${n.expectedError}`))
    })
  }

  for (const name of ['trial-decryption-fingerprint-zero', 'key-not-held']) {
    it(`rejects ${name}: its fingerprint is not a key of the keyset`, () => {
      const n = negative(name)
      expectOneMatching(
        oneValue(n.ciphertext),
        /is not in quonfig\.json secrets\.keysets\.QUONFIG_KEYSET_TEST\.publicKeys/,
      )
    })
  }

  it('rejects every mustReject negative vector', () => {
    for (const n of vectors.negative.filter((v) => v.mustReject && v.ciphertext.startsWith('qf2:'))) {
      if (n.name === 'keyset-cross-format-fingerprint-collision') continue // a manifest case, below
      if (['keyset-bad-qf2-entry-next-to-good', 'keyset-qf2-pub-entry'].includes(n.name)) continue // env-only cases
      expect(oneValue(n.ciphertext).length, n.name).to.be.greaterThan(0)
    }
  })

  it('rejects a qf2 value whose fingerprint names a qf1 key (spec 11.3)', () => {
    expectOneMatching(
      oneValue(negative('fingerprint-names-a-qf1-key').ciphertext),
      /qf2 value is encrypted to keyset QUONFIG_KEYSET_TEST_MIXED fingerprint b3f48931, which is a qf1 key/,
    )
  })

  it('rejects a qf1 value whose fingerprint names a qf2 key (spec 11.3)', () => {
    expectOneMatching(
      oneValue(negative('qf1-value-fingerprint-names-a-qf2-key').ciphertext),
      /qf1 value is encrypted to keyset QUONFIG_KEYSET_TEST_MIXED fingerprint b0e76c9b, which is a qf2 key/,
    )
  })

  it('rejects a qf1 and a qf2 key with the same fingerprint in one keyset (spec 4, 11.1)', () => {
    const keysets = {QUONFIG_KEYSET_TEST: {publicKeys: vectors.crossFormatCollision.publicKeys}}
    expectOneMatching(
      errors(workspace({}, quonfigJson(keysets))),
      /publicKeys\[1]: duplicate fingerprint c169acfd \(same as publicKeys\[0]\)/,
    )
  })

  it('still rejects a qf3 value in secrets/ as unsupported_version', () => {
    expectOneMatching(oneValue(negative('version-qf3').ciphertext), /unsupported_version/)
  })

  describe('qf2 values outside secrets/ (spec 11.4)', () => {
    const ct = positive('short-ascii').ciphertext

    it('rejects a qf2 rule value in configs/', () => {
      const doc = configDoc('a.b', {default: {rules: [{criteria: always, value: {type: 'string', value: ct}}]}})
      expectOneMatching(
        errors(workspace({'configs/a.b.json': doc})),
        /^configs\/a\.b\.json: default\.rules\[0]: .*qf2 values belong in secrets\//,
      )
    })

    it('rejects a qf2 weighted value and a qf2 top-level variant', () => {
      const weighted = {
        type: 'weighted_values',
        value: {
          weightedValues: [
            {value: {type: 'string', value: ct}, weight: 50_000},
            {value: {type: 'string', value: 'b'}, weight: 50_000},
          ],
        },
      }
      const variants = [{value: {type: 'string', value: ct}}, {value: {type: 'string', value: 'b'}}]
      const list = errors(
        workspace({
          'configs/a.b.json': configDoc('a.b', {default: {rules: [{criteria: always, value: weighted}]}, variants}),
        }),
      )
      expectOneMatching(list, /default\.rules\[0]\.weightedValues\[0]: .*qf2 values belong in secrets\//)
      expectOneMatching(list, /variants\[0]: .*qf2 values belong in secrets\//)
    })

    it('does not flag a string that merely contains qf2: later on, nor a qf3: value', () => {
      for (const value of ['x qf2:', 'qf3:anything']) {
        const doc = configDoc('a.b', {default: {rules: [{criteria: always, value: {type: 'string', value}}]}})
        expect(errors(workspace({'configs/a.b.json': doc}))).to.deep.equal([])
      }
    })
  })
})

describe('cli qf1 library vs a qf2-pub- entry (review of #149)', () => {
  it('the qf1 parsePublicKeyEntry refuses a qf2 key instead of returning 1216 bytes', async () => {
    const {Qf1Error, parsePublicKeyEntry: parseQf1Entry} = await import('../../src/secrets/qf1.js')
    expect(() => parseQf1Entry(vectors.keysets[0].publicKeys[0])).to.throw(Qf1Error, /is a qf2 key/)
  })

  it('a non-string secret value keeps its precise reason', () => {
    const parsed = parseSecretValueKeyless(123)
    expect(!parsed.ok && parsed.reason).to.equal('value is not a string')
  })
})
