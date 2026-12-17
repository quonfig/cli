/**
 * `qfg secret status` report (bead qfg-mol-5l7.1): per keyset in
 * `quonfig.json`, its keys in order (the first is the write key), what this
 * machine's env var for it holds (fingerprints only: held, missing, unset,
 * unparseable), and how many `secrets/` values sit on each key, read from
 * the qf1 header without decrypting. Values on a keyset or key that
 * `quonfig.json` does not declare are flagged. No private key, env
 * content or plaintext ever reaches the report or its text. Keys are minted
 * at run time.
 */
import {expect} from 'chai'

import {keyFormat} from '../../src/secrets/key-formats.js'
import {encrypt} from '../../src/secrets/qf1.js'
import {setXwingProbeForTesting, xwingMissing} from '../../src/secrets/xwing.js'
import {formatSecretStatus, secretStatus} from '../../src/secrets/keyset-status.js'
import {quonfigJson, testKey} from './plumbing-fixtures.js'

const dev = testKey()
const prodOld = testKey()
const prodNew = testKey()
const stray = testKey()
const ghost = testKey()

const PLAIN = 'FAKE_STATUS_plaintext_0001'
const qf1 = (keyset: string, recipient: string) => encrypt({keyset, plaintext: PLAIN, recipient})
const always = [{operator: 'ALWAYS_TRUE'}]
const value = (v: string) => ({confidential: true, type: 'string', value: v})

function secretDoc(key: string, defaults: string[], envs: Record<string, string[]> = {}): string {
  return JSON.stringify({
    key,
    type: 'secret',
    valueType: 'string',
    default: {rules: defaults.map((v) => ({criteria: always, value: value(v)}))},
    environments: Object.entries(envs).map(([id, vs]) => ({
      id,
      rules: vs.map((v) => ({criteria: always, value: value(v)})),
    })),
    variants: [],
  })
}

const MANIFEST = quonfigJson({
  QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]},
  QUONFIG_KEYSET_PROD: {publicKeys: [prodNew.publicEntry, prodOld.publicEntry]},
})

function documents(): Map<string, string> {
  return new Map([
    // A configs/ document: not counted.
    [
      'configs/plain.json',
      JSON.stringify({
        key: 'plain',
        type: 'config',
        valueType: 'string',
        default: {rules: []},
        environments: [],
        variants: [],
      }),
    ],
    [
      'secrets/a.json',
      secretDoc('a', [qf1('QUONFIG_KEYSET', dev.publicEntry)], {
        production: [qf1('QUONFIG_KEYSET_PROD', prodNew.publicEntry)],
      }),
    ],
    [
      'secrets/b.json',
      secretDoc('b', [qf1('QUONFIG_KEYSET', dev.publicEntry)], {
        production: [qf1('QUONFIG_KEYSET_PROD', prodOld.publicEntry), qf1('QUONFIG_KEYSET_PROD', prodOld.publicEntry)],
      }),
    ],
    // A keyset quonfig.json does not declare, and a key its keyset does not list.
    [
      'secrets/c.json',
      secretDoc('c', [qf1('QUONFIG_KEYSET_GHOST', ghost.publicEntry)], {
        production: [qf1('QUONFIG_KEYSET_PROD', stray.publicEntry)],
      }),
    ],
    // Not qf1 at all, and a qf1 string that does not parse.
    ['secrets/d.json', secretDoc('d', ['plain text', 'qf1:QUONFIG_KEYSET:zz:@@'])],
  ])
}

const ENV_ALL = {
  QUONFIG_KEYSET: dev.privateEntry,
  QUONFIG_KEYSET_PROD: `${prodNew.privateEntry}, ${prodOld.privateEntry}`,
}

function noLeaks(text: string): void {
  for (const k of [dev, prodOld, prodNew, stray, ghost]) expect(text).to.not.contain(k.privateEntry)
  expect(text).to.not.match(/qf1-priv-/)
  expect(text).to.not.contain(PLAIN)
}

describe('qfg secret status report (qfg-mol-5l7.1)', () => {
  it('counts values per key, in publicKeys order, marking the write key', () => {
    const report = secretStatus({documents: documents(), quonfigJson: MANIFEST}, ENV_ALL)
    expect(report.keysets.map((k) => k.name)).to.deep.equal(['QUONFIG_KEYSET', 'QUONFIG_KEYSET_PROD'])
    expect(report.keysets[0].keys).to.deep.equal([
      {fingerprint: dev.fingerprint, format: 'qf1', held: true, values: 2, writeKey: true},
    ])
    expect(report.keysets[1].keys).to.deep.equal([
      {fingerprint: prodNew.fingerprint, format: 'qf1', held: true, values: 1, writeKey: true},
      {fingerprint: prodOld.fingerprint, format: 'qf1', held: true, values: 2, writeKey: false},
    ])
    expect(report.keysets[1].writeKey).to.equal(prodNew.fingerprint)
    expect(report.keysets[1].valuesOffWriteKey).to.equal(2)
    expect(report.keysets[1].offWriteKey).to.deep.equal([
      {file: 'secrets/b.json', fingerprint: prodOld.fingerprint, key: 'b', rule: 0, scope: 'production'},
      {file: 'secrets/b.json', fingerprint: prodOld.fingerprint, key: 'b', rule: 1, scope: 'production'},
    ])
    expect(report.keysets[0].valuesOffWriteKey).to.equal(0)
    noLeaks(JSON.stringify(report))
  })

  describe("this machine's env var", () => {
    const local = (env: Record<string, string | undefined>) =>
      secretStatus({documents: documents(), quonfigJson: MANIFEST}, env).keysets[1]

    it('holds: lists the declared fingerprints held and missing', () => {
      const ks = local({QUONFIG_KEYSET_PROD: prodOld.privateEntry})
      expect(ks.local).to.deep.equal({held: [prodOld.fingerprint], state: 'holds'})
      expect(ks.keys.map((k) => k.held)).to.deep.equal([false, true])
      expect(ks.heldUndeclared).to.deep.equal([])
    })

    it('holds: names held keys that quonfig.json does not list', () => {
      const ks = local({QUONFIG_KEYSET_PROD: `${prodNew.privateEntry},${stray.privateEntry}`})
      expect(ks.keys.map((k) => k.held)).to.deep.equal([true, false])
      expect(ks.heldUndeclared).to.deep.equal([stray.fingerprint])
    })

    for (const [label, raw] of [
      ['unset', undefined],
      ['empty', ''],
      ['only separators', ' , ,'],
    ] as const) {
      it(`${label}: unset`, () => {
        const ks = local({QUONFIG_KEYSET_PROD: raw})
        expect(ks.local).to.deep.equal({state: 'unset'})
        expect(ks.keys.map((k) => k.held)).to.deep.equal([false, false])
      })
    }

    it('unparseable: the bad entry by position only, never its content', () => {
      const bad = 'not-a-key-FAKE_STATUS_env_content'
      const ks = local({QUONFIG_KEYSET_PROD: `${prodNew.privateEntry},${bad}`})
      expect(ks.local).to.deep.equal({entry: 2, state: 'unparseable'})
      expect(ks.keys.map((k) => k.held)).to.deep.equal([false, false])
      const text = formatSecretStatus(
        secretStatus(
          {documents: documents(), quonfigJson: MANIFEST},
          {QUONFIG_KEYSET_PROD: `${prodNew.privateEntry},${bad}`},
        ),
      )
      expect(text).to.contain('QUONFIG_KEYSET_PROD on this machine cannot be parsed (entry 2)')
      expect(text).to.not.contain(bad)
      noLeaks(text)
    })

    it('reads only the env vars of declared keysets', () => {
      const read: string[] = []
      const env = new Proxy({...ENV_ALL, QUONFIG_KEYSET_GHOST: ghost.privateEntry} as Record<string, string>, {
        get(target, name) {
          read.push(String(name))
          return target[name as string]
        },
      })
      secretStatus({documents: documents(), quonfigJson: MANIFEST}, env)
      expect([...new Set(read)].filter((n) => n.startsWith('QUONFIG') || n === 'HOME').sort()).to.deep.equal([
        'QUONFIG_KEYSET',
        'QUONFIG_KEYSET_PROD',
      ])
    })
  })

  it('flags values on undeclared keysets and keys, and values that are not valid qf1', () => {
    const report = secretStatus({documents: documents(), quonfigJson: MANIFEST}, ENV_ALL)
    expect(report.undeclared).to.deep.equal([
      {
        fingerprint: ghost.fingerprint,
        keyset: 'QUONFIG_KEYSET_GHOST',
        keysetDeclared: false,
        locations: [{file: 'secrets/c.json', key: 'c', rule: 0, scope: 'default'}],
        values: 1,
      },
      {
        fingerprint: stray.fingerprint,
        keyset: 'QUONFIG_KEYSET_PROD',
        keysetDeclared: true,
        locations: [{file: 'secrets/c.json', key: 'c', rule: 0, scope: 'production'}],
        values: 1,
      },
    ])
    expect(report.valuesOnUndeclaredKeysets).to.equal(1)
    expect(report.valuesOnUndeclaredKeys).to.equal(1)
    expect(report.invalidValues).to.deep.equal([
      {file: 'secrets/d.json', problem: 'not a qf1 or qf2 value', rule: 0, scope: 'default'},
      {file: 'secrets/d.json', problem: 'qf1 malformed', rule: 1, scope: 'default'},
    ])
    expect(report.totalValues).to.equal(9)
  })

  it('flags a non-empty variants list in a secrets/ document (not allowed in secrets/)', () => {
    const docs = new Map([
      [
        'secrets/v.json',
        JSON.stringify({
          key: 'v',
          type: 'secret',
          valueType: 'string',
          default: {rules: [{criteria: always, value: value(qf1('QUONFIG_KEYSET', dev.publicEntry))}]},
          environments: [],
          variants: [{value: value(qf1('QUONFIG_KEYSET', dev.publicEntry))}, {value: 'x'}],
        }),
      ],
    ])
    const report = secretStatus({documents: docs, quonfigJson: MANIFEST}, {})
    expect(report.invalidValues).to.deep.equal([
      {file: 'secrets/v.json', problem: 'variants are not allowed in secrets/', rule: 0, scope: 'variants'},
      {file: 'secrets/v.json', problem: 'variants are not allowed in secrets/', rule: 1, scope: 'variants'},
    ])
    expect(report.keysets[0].keys[0].values).to.equal(1)
    expect(formatSecretStatus(report)).to.contain('secrets/v.json variant 0: variants are not allowed in secrets/')
  })

  it('text: one block per keyset, the suggestion and the flags', () => {
    const text = formatSecretStatus(
      secretStatus({documents: documents(), quonfigJson: MANIFEST}, {QUONFIG_KEYSET: dev.privateEntry}),
    )
    expect(text).to.contain('QUONFIG_KEYSET\n')
    expect(text).to.match(new RegExp(`${dev.fingerprint}\\s+qf1\\s+write key\\s+held here\\s+2 values`))
    expect(text).to.contain('QUONFIG_KEYSET_PROD is not set on this machine')
    expect(text).to.match(new RegExp(`${prodOld.fingerprint}\\s+qf1\\s+not held here\\s+2 values`))
    expect(text).to.contain(`2 values are not on the write key ${prodNew.fingerprint} (b)`)
    expect(text).to.contain('qfg set-default <key> --secret')
    expect(text).to.contain(
      `QUONFIG_KEYSET_GHOST ${ghost.fingerprint}: 1 value, keyset not in quonfig.json (c default rule 0)`,
    )
    expect(text).to.contain(
      `QUONFIG_KEYSET_PROD ${stray.fingerprint}: 1 value, key not in its publicKeys (c production rule 0)`,
    )
    expect(text).to.contain('1 value on keysets not declared in quonfig.json')
    expect(text).to.contain('secrets/d.json default rule 0: not a qf1 or qf2 value')
    noLeaks(text)
  })

  describe('staging message fixes before 0.14.0 (qfg-8seuf)', () => {
    const statusText = (env: Record<string, string | undefined>, docs = documents()) =>
      formatSecretStatus(secretStatus({documents: docs, quonfigJson: MANIFEST}, env))

    it('D4: a held key no keyset lists is "not a key of" this keyset, not claimed to be absent elsewhere', () => {
      const text = statusText({QUONFIG_KEYSET_PROD: `${prodNew.privateEntry},${stray.privateEntry}`})
      expect(text).to.contain(
        `QUONFIG_KEYSET_PROD on this machine holds ${prodNew.fingerprint}; also ${stray.fingerprint}, not a key of QUONFIG_KEYSET_PROD`,
      )
      expect(text).to.not.contain(`${stray.fingerprint}, not in quonfig.json`)
      noLeaks(text)
    })

    it('D4: a held key listed under ANOTHER keyset names that keyset', () => {
      const text = statusText({QUONFIG_KEYSET_PROD: `${prodNew.privateEntry},${dev.privateEntry}`})
      expect(text).to.contain(
        `QUONFIG_KEYSET_PROD on this machine holds ${prodNew.fingerprint}; also ${dev.fingerprint} (a key of QUONFIG_KEYSET), not a key of QUONFIG_KEYSET_PROD`,
      )
      expect(text).to.not.contain(`${dev.fingerprint}, not in quonfig.json`)
      noLeaks(text)
    })

    it('D4: two held keys that are not this keyset\'s are "not keys of" it', () => {
      const text = statusText({QUONFIG_KEYSET_PROD: `${stray.privateEntry},${dev.privateEntry}`})
      const [first, second] = [stray.fingerprint, dev.fingerprint].sort()
      const shown = (fp: string) => (fp === dev.fingerprint ? `${fp} (a key of QUONFIG_KEYSET)` : fp)
      expect(text).to.contain(
        `QUONFIG_KEYSET_PROD on this machine holds none of these keys; also ${shown(first)}, ${shown(second)}, not keys of QUONFIG_KEYSET_PROD`,
      )
    })
  })

  it('a long valid keyset name is cut to 64 characters in the text, kept whole in the report', () => {
    const LONG = `QUONFIG_KEYSET_${'A'.repeat(100)}`
    const manifest = quonfigJson({[LONG]: {publicKeys: [dev.publicEntry]}})
    const report = secretStatus({documents: new Map(), quonfigJson: manifest}, {})
    expect(report.keysets[0].name).to.equal(LONG)
    const text = formatSecretStatus(report)
    expect(text).to.contain(`${LONG.slice(0, 64)}...`)
    expect(text).to.not.contain(LONG)
  })

  it('no keysets: says how to create one', () => {
    const text = formatSecretStatus(secretStatus({documents: new Map(), quonfigJson: quonfigJson()}, {}))
    expect(text).to.contain('No keysets in quonfig.json')
    expect(text).to.contain('qfg keyset create QUONFIG_KEYSET')
    expect(text).to.not.contain('create-keyset')
  })

  describe('rotation in progress (qfg-mol-5l7.2)', () => {
    it('a keyset with two public keys reports the current and pending fingerprints (JSON additive)', () => {
      const report = secretStatus({documents: documents(), quonfigJson: MANIFEST}, ENV_ALL)
      expect(report.keysets[0].rotation).to.equal(null)
      expect(report.keysets[1].rotation).to.deep.equal({current: prodNew.fingerprint, pending: [prodOld.fingerprint]})
    })

    it('text: "rotation in progress", both fingerprints and the exact next steps', () => {
      const text = formatSecretStatus(secretStatus({documents: documents(), quonfigJson: MANIFEST}, ENV_ALL))
      expect(text).to.contain(
        `rotation in progress: write key ${prodNew.fingerprint}, pending key ${prodOld.fingerprint}`,
      )
      expect(text).to.contain('beside the current one')
      expect(text).to.contain('qfg keyset rotate finish QUONFIG_KEYSET_PROD')
      expect(text).to.contain('qfg keyset rotate abort QUONFIG_KEYSET_PROD')
      // One block per keyset: QUONFIG_KEYSET has one key and no rotation.
      const devBlock = text.split('\n\n')[0]
      expect(devBlock).to.not.contain('rotation')
      noLeaks(text)
    })

    it('three or more keys (a hand edit) say to bring the list back to two by hand', () => {
      const manifest = quonfigJson({
        QUONFIG_KEYSET_PROD: {publicKeys: [prodNew.publicEntry, prodOld.publicEntry, stray.publicEntry]},
      })
      const report = secretStatus({documents: new Map(), quonfigJson: manifest}, {})
      expect(report.keysets[0].rotation).to.deep.equal({
        current: prodNew.fingerprint,
        pending: [prodOld.fingerprint, stray.fingerprint],
      })
      const text = formatSecretStatus(report)
      expect(text).to.contain('rotation in progress')
      expect(text).to.contain('3 public keys')
      expect(text).to.contain('by hand')
    })
  })

  it('reports quonfig.json problems the push hook would report', () => {
    const manifest = JSON.stringify({secrets: {keysets: {QUONFIG_KEYSET: {publicKeys: []}}}, workspace: 'w'})
    const report = secretStatus({documents: new Map(), quonfigJson: manifest}, {})
    expect(report.problems.length).to.be.greaterThan(0)
    expect(formatSecretStatus(report)).to.contain('quonfig.json')
  })
})

describe('qfg keyset status with a qf2 key (qfg-71so0.9)', () => {
  const runs = xwingMissing() === undefined
  afterEach(() => setXwingProbeForTesting())

  it('shows each key with its format, and counts qf2 values on the qf2 key', function () {
    if (!runs) this.skip()
    const minted = keyFormat('qf2').mint(new Set([prodOld.fingerprint]))
    const manifest = quonfigJson({QUONFIG_KEYSET_PROD: {publicKeys: [minted.publicEntry, prodOld.publicEntry]}})
    const v = encrypt({keyset: 'QUONFIG_KEYSET_PROD', plaintext: PLAIN, recipient: minted.publicEntry})
    const docs = new Map([
      ['secrets/a.json', JSON.stringify({default: {rules: [{criteria: always, value: value(v)}]}, environments: []})],
    ])
    const report = secretStatus(
      {documents: docs, quonfigJson: manifest},
      {QUONFIG_KEYSET_PROD: `${prodOld.privateEntry},${minted.privateEntry}`},
    )
    expect(report.keysets[0].keys).to.deep.equal([
      {fingerprint: minted.fingerprint, format: 'qf2', held: true, values: 1, writeKey: true},
      {fingerprint: prodOld.fingerprint, format: 'qf1', held: true, values: 0, writeKey: false},
    ])
    const text = formatSecretStatus(report)
    expect(text).to.match(new RegExp(`${minted.fingerprint}\\s+qf2\\s+write key\\s+held here\\s+1 value`))
    expect(text).to.not.contain(minted.privateEntry.slice(9))
  })

  it('on a Node without ML-KEM, a qf2 entry in the env var is named by position as not usable', function () {
    if (!runs) this.skip()
    const minted = keyFormat('qf2').mint(new Set([prodOld.fingerprint]))
    const manifest = quonfigJson({QUONFIG_KEYSET_PROD: {publicKeys: [prodOld.publicEntry]}})
    setXwingProbeForTesting(false)
    const report = secretStatus(
      {documents: new Map(), quonfigJson: manifest},
      {QUONFIG_KEYSET_PROD: `${prodOld.privateEntry},${minted.privateEntry}`},
    )
    expect(report.keysets[0].local).to.deep.include({held: [prodOld.fingerprint], state: 'holds', unusable: [2]})
    expect(formatSecretStatus(report)).to.contain('entry 2 is a qf2 key this Node')
  })
})
