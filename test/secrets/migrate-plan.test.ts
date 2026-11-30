/**
 * The planner of `qfg secret migrate` (bead qfg-8seuf.6): old-format secret
 * configs in, `secrets/<key>.json` documents out, nothing written. The round
 * trip is checked with the CLI's own readers: the old-format reader on the
 * original and the qf1 reader on the result give the same plaintexts.
 */
import {expect} from 'chai'

import {MigrationRefusal, parseMapFlags, planCleanup, planMigration} from '../../src/secrets/migrate-plan.js'
import {decrypt as decryptQf1, encrypt} from '../../src/secrets/qf1.js'
import {assertWritableSecretDocument} from '../../src/secrets/secret-doc.js'
import {decrypt as decryptOld} from '../../src/util/encryption.js'
import {
  KEY_CONFIG,
  MAP,
  OLD_DEV_VAR,
  OLD_ENV,
  OLD_PROD_VAR,
  SENTINELS,
  apiKeyDoc,
  keysets,
  mirrorDoc,
  oldKeys,
  oldWorkspace,
  plainConfigDoc,
} from './migrate-fixtures.js'

type Doc = {
  default: {rules: Array<{criteria: unknown; value: {decryptWith?: string; type: string; value: string}}>}
  environments: Array<{id: string; rules: Array<{criteria: unknown; value: {decryptWith?: string; value: string}}>}>
  [member: string]: unknown
}

const input = (files: Record<string, string>) => {
  const documents = new Map(Object.entries(files).filter(([p]) => p !== 'quonfig.json'))
  return {documents, quonfigJson: files['quonfig.json']}
}

const privateEnv = {
  QUONFIG_KEYSET: keysets.dev.privateEntry,
  QUONFIG_KEYSET_PLAIN: keysets.plain.privateEntry,
  QUONFIG_KEYSET_PROD: keysets.prod.privateEntry,
}

function refusal(fn: () => unknown): MigrationRefusal {
  try {
    fn()
  } catch (error) {
    if (error instanceof MigrationRefusal) return error
    throw error
  }

  return expect.fail('expected a MigrationRefusal')
}

const noSentinels = (text: string) => {
  for (const s of SENTINELS) expect(text).to.not.contain(s)
}

/** The old reader: whichever old key opens the value. */
function openOld(ciphertext: string): string | undefined {
  for (const k of [oldKeys.dev, oldKeys.prod]) {
    try {
      return decryptOld(ciphertext, k)
    } catch {
      // the other key
    }
  }

  return undefined
}

/** Every value of a document as [scope, rule index, value]. */
function values(doc: Doc): Array<[string, number, {decryptWith?: string; value: string}]> {
  const out: Array<[string, number, {decryptWith?: string; value: string}]> = []
  for (const [i, r] of doc.default.rules.entries()) out.push(['default', i, r.value])
  for (const env of doc.environments) for (const [i, r] of env.rules.entries()) out.push([env.id, i, r.value])
  return out
}

describe('secret migrate planner (qfg-8seuf.6)', () => {
  describe('planMigration', () => {
    const plan = () =>
      planMigration(input(oldWorkspace()), {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'})

    it('writes secrets/<same key>.json for every config holding a decryptWith value, and nothing else', () => {
      const p = plan()
      expect(p.files.map((f) => f.path).sort()).to.deep.equal([
        'secrets/svc.api-key.json',
        'secrets/svc.mirror-token.json',
      ])
      expect(p.files.every((f) => !f.path.startsWith('configs/'))).to.equal(true)
    })

    it('round trip: the qf1 reader on the result gives what the old reader gives on the original', () => {
      const original = input(oldWorkspace()).documents
      for (const f of plan().files) {
        const after = JSON.parse(f.afterJson) as Doc
        assertWritableSecretDocument(after)
        const before = JSON.parse(original.get(f.path.replace(/^secrets\//, 'configs/'))!) as Doc
        const oldValues = values(before)
        const newValues = values(after)
        expect(newValues.map(([s, i]) => `${s}#${i}`)).to.deep.equal(oldValues.map(([s, i]) => `${s}#${i}`))
        for (const [n, entry] of oldValues.entries()) {
          const oldV = entry[2]
          const was = oldV.decryptWith ? openOld(oldV.value) : oldV.value
          expect(decryptQf1(newValues[n][2].value, privateEnv)).to.equal(was)
        }
      }
    })

    it('preserves rules, criteria, environments and every other member; only values and type change', () => {
      const after = JSON.parse(plan().files.find((f) => f.path === 'secrets/svc.api-key.json')!.afterJson) as Doc
      const before = apiKeyDoc() as Doc
      const strip = (d: Doc) =>
        JSON.parse(
          JSON.stringify(d, (k, v) => (k === 'value' && typeof v === 'object' && v && 'type' in v ? '<value>' : v)),
        )
      expect(strip(after)).to.deep.equal(strip({...before, type: 'secret'}))
      expect(Object.keys(after)).to.deep.equal(Object.keys(before))
      for (const entry of values(after)) {
        const v = entry[2]
        expect(v).to.deep.equal({confidential: true, type: 'string', value: v.value})
        expect(v.value).to.match(/^qf1:/)
      }
    })

    it('maps each value to the keyset of the old key that opened it; plaintext goes to --plain-keyset', () => {
      const p = plan()
      const api = p.configs.find((c) => c.key === 'svc.api-key')!
      expect(api.values).to.deep.equal([
        {
          from: OLD_DEV_VAR,
          keyFingerprint: keysets.dev.fingerprint,
          keyset: 'QUONFIG_KEYSET',
          rule: 0,
          scope: 'default',
        },
        {
          from: OLD_PROD_VAR,
          keyFingerprint: keysets.prod.fingerprint,
          keyset: 'QUONFIG_KEYSET_PROD',
          rule: 0,
          scope: 'production',
        },
        {
          from: OLD_PROD_VAR,
          keyFingerprint: keysets.prod.fingerprint,
          keyset: 'QUONFIG_KEYSET_PROD',
          rule: 1,
          scope: 'production',
        },
      ])
      const mirror = p.configs.find((c) => c.key === 'svc.mirror-token')!
      expect(mirror.values[0]).to.deep.equal({
        from: 'plaintext',
        keyFingerprint: keysets.plain.fingerprint,
        keyset: 'QUONFIG_KEYSET_PLAIN',
        rule: 0,
        scope: 'default',
      })
    })

    it('tries every mapped old key: a value the key config would not pick still opens', () => {
      // The default scope names the dev key, but this value is on the prod key.
      const doc = apiKeyDoc() as Doc
      const prodOnDefault = mirrorDoc() as Doc
      doc.default.rules[0].value = prodOnDefault.environments[0].rules[0].value as never
      const p = planMigration(input(oldWorkspace({'configs/svc.api-key.json': doc})), {
        env: OLD_ENV,
        map: MAP,
        plainKeyset: 'QUONFIG_KEYSET_PLAIN',
      })
      expect(p.configs.find((c) => c.key === 'svc.api-key')!.values[0]).to.include({from: OLD_PROD_VAR})
    })

    it('a decryptWith naming a missing key config still opens with a mapped key', () => {
      const p = planMigration(input(oldWorkspace({[`configs/${KEY_CONFIG}.json`]: undefined})), {
        env: OLD_ENV,
        map: MAP,
        plainKeyset: 'QUONFIG_KEYSET_PLAIN',
      })
      expect(p.files).to.have.length(2)
    })

    it('reads no env var that --map does not name', () => {
      const read: string[] = []
      const env = new Proxy(OLD_ENV as Record<string, string>, {
        get(target, name: string) {
          read.push(name)
          return target[name]
        },
        getOwnPropertyDescriptor(target, name: string) {
          read.push(name)
          return Object.getOwnPropertyDescriptor(target, name)
        },
        has(target, name: string) {
          read.push(name)
          return name in target
        },
      })
      planMigration(input(oldWorkspace()), {env, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'})
      expect([...new Set(read)].sort()).to.deep.equal([OLD_DEV_VAR, OLD_PROD_VAR].sort())
    })

    it('skips a config that already has a secrets/ copy (a re-run)', () => {
      const first = plan()
      const twin = first.files.find((f) => f.path === 'secrets/svc.api-key.json')!
      const p = planMigration(input(oldWorkspace({[twin.path]: twin.afterJson})), {
        env: OLD_ENV,
        map: MAP,
        plainKeyset: 'QUONFIG_KEYSET_PLAIN',
      })
      expect(p.files.map((f) => f.path)).to.deep.equal(['secrets/svc.mirror-token.json'])
      expect(p.skipped).to.deep.equal([{key: 'svc.api-key', reason: 'secrets/svc.api-key.json already exists'}])
    })

    for (const [label, files, options, wanted] of [
      [
        'a value no held old key opens',
        oldWorkspace(),
        {env: {[OLD_DEV_VAR]: oldKeys.dev}, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /svc\.api-key production rule 0: no old key on this machine opens it \(tried QFG_TEST_OLD_KEY_DEV; not set: QFG_TEST_OLD_KEY_PROD\)/,
      ],
      [
        'a value opened by an env var --map does not name',
        oldWorkspace(),
        {env: OLD_ENV, map: {[OLD_DEV_VAR]: 'QUONFIG_KEYSET'}, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /svc\.api-key production rule 0: no old key on this machine opens it/,
      ],
      [
        'a plaintext value without --plain-keyset',
        oldWorkspace(),
        {env: OLD_ENV, map: MAP},
        /svc\.mirror-token default rule 0: a plaintext value needs --plain-keyset/,
      ],
      [
        'a --map keyset that quonfig.json does not declare',
        oldWorkspace(),
        {env: OLD_ENV, map: {...MAP, [OLD_PROD_VAR]: 'QUONFIG_KEYSET_GONE'}, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /QUONFIG_KEYSET_GONE is not a keyset in quonfig\.json/,
      ],
      [
        'a provided value in a secret config',
        oldWorkspace({
          'configs/svc.api-key.json': {
            ...apiKeyDoc(),
            environments: [
              {
                id: 'staging',
                rules: [{criteria: [], value: {type: 'provided', value: {lookup: 'X', source: 'ENV_VAR'}}}],
              },
            ],
          },
        }),
        {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /svc\.api-key staging rule 0: a provided value cannot move to secrets\//,
      ],
      [
        'weighted values in a secret config',
        oldWorkspace({
          'configs/svc.api-key.json': {
            ...apiKeyDoc(),
            environments: [{id: 'staging', rules: [{criteria: [], value: {type: 'weighted_values', value: {}}}]}],
          },
        }),
        {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /svc\.api-key staging rule 0: weighted values cannot move to secrets\//,
      ],
      [
        'variants in a secret config',
        oldWorkspace({'configs/svc.api-key.json': {...apiKeyDoc(), variants: [{value: {type: 'string', value: 'x'}}]}}),
        {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
        /svc\.api-key: variants cannot move to secrets\//,
      ],
    ] as const) {
      it(`refuses, writing nothing, on ${label}`, () => {
        const error = refusal(() => planMigration(input(files as Record<string, string>), options as never))
        expect(error.problems.join('\n')).to.match(wanted)
        noSentinels(error.message + JSON.stringify(error))
      })
    }

    it('refuses a decrypted value holding U+FFFD (it cannot be stored)', () => {
      const doc = mirrorDoc() as Doc
      doc.default.rules[0].value.value = 'FAKE_bad_�_value'
      const error = refusal(() =>
        planMigration(input(oldWorkspace({'configs/svc.mirror-token.json': doc})), {
          env: OLD_ENV,
          map: MAP,
          plainKeyset: 'QUONFIG_KEYSET_PLAIN',
        }),
      )
      expect(error.problems.join('\n')).to.match(/svc\.mirror-token default rule 0: .*U\+FFFD/)
      expect(error.message).to.not.contain('FAKE_bad_')
    })

    it('lists every problem at once', () => {
      const error = refusal(() => planMigration(input(oldWorkspace()), {env: {}, map: MAP}))
      expect(error.problems.length).to.be.greaterThan(3)
    })

    it('nothing in the plan carries a plaintext or an old key, except as ciphertext in the files', () => {
      const p = plan()
      noSentinels(JSON.stringify({...p, files: p.files.map((f) => f.path)}))
      noSentinels(p.files.map((f) => f.afterJson).join('\n'))
    })
  })

  describe('planCleanup', () => {
    const migrated = () => {
      const p = planMigration(input(oldWorkspace()), {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'})
      return oldWorkspace(Object.fromEntries(p.files.map((f) => [f.path, f.afterJson])))
    }

    it('deletes every old copy that has a secrets/ twin, and the key config', () => {
      expect(planCleanup(input(migrated()), {env: {...OLD_ENV, ...privateEnv}, map: MAP}).deletes).to.deep.equal([
        {path: 'configs/svc.api-key.json', reason: 'old-format copy of secrets/svc.api-key.json'},
        {path: 'configs/svc.mirror-token.json', reason: 'old-format copy of secrets/svc.mirror-token.json'},
        {path: `configs/${KEY_CONFIG}.json`, reason: 'old encryption key config'},
      ])
    })

    it('refuses when an old copy has no secrets/ twin', () => {
      const files = migrated()
      delete files['secrets/svc.mirror-token.json']
      const error = refusal(() => planCleanup(input(files), {env: {...OLD_ENV, ...privateEnv}, map: MAP}))
      expect(error.problems).to.deep.equal([
        'configs/svc.mirror-token.json holds old-format values but has no secrets/svc.mirror-token.json; run qfg secret migrate --apply first',
      ])
    })

    it('has nothing to do once the old copies are gone', () => {
      const files = migrated()
      for (const p of ['configs/svc.api-key.json', 'configs/svc.mirror-token.json', `configs/${KEY_CONFIG}.json`]) {
        delete files[p]
      }

      expect(planCleanup(input(files), {env: {}, map: {}}).deletes).to.deep.equal([])
    })
  })

  describe('review fixes (validator findings on cli#124)', () => {
    const PLAIN_OPTS = {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'}
    const allPrivate = {...OLD_ENV, ...privateEnv}
    const migratedFiles = () => {
      const p = planMigration(input(oldWorkspace()), PLAIN_OPTS)
      return oldWorkspace(Object.fromEntries(p.files.map((f) => [f.path, f.afterJson])))
    }

    const stub = (key: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        key,
        type: 'secret',
        valueType: 'string',
        sendToClientSdk: false,
        default: {rules: []},
        environments: [],
        variants: [],
        ...extra,
      })

    // 1. A stub secret must not be trusted as the migrated copy.
    it('migrate refuses (does not skip) a key whose secrets/ doc is a stub, naming what is missing', () => {
      const error = refusal(() =>
        planMigration(input(oldWorkspace({'secrets/svc.api-key.json': stub('svc.api-key')})), PLAIN_OPTS),
      )
      expect(error.problems).to.deep.equal([
        'svc.api-key: secrets/svc.api-key.json already exists but does not hold the configs/ copy: it has no qf1 value at default rule 0, production rule 0, production rule 1',
      ])
    })

    it('cleanup refuses a stub secrets/ twin (it would delete the only copy of the values)', () => {
      const files = migratedFiles()
      files['secrets/svc.api-key.json'] = stub('svc.api-key')
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems.join('\n')).to.contain(
        'configs/svc.api-key.json: secrets/svc.api-key.json does not hold it: it has no qf1 value at default rule 0, production rule 0, production rule 1',
      )
    })

    it('cleanup refuses a twin that is not type "secret"', () => {
      const files = migratedFiles()
      files['secrets/svc.api-key.json'] = JSON.stringify({
        ...JSON.parse(files['secrets/svc.api-key.json']),
        type: 'config',
      })
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems.join('\n')).to.match(/configs\/svc\.api-key\.json: .*not "secret"/)
    })

    it('cleanup decrypt-checks each value when it holds the keys, and refuses a mismatch', () => {
      const files = migratedFiles()
      const doc = JSON.parse(files['secrets/svc.api-key.json'])
      doc.environments[0].rules[1].value.value = encrypt({
        keyset: 'QUONFIG_KEYSET_PROD',
        plaintext: 'FAKE_MIGRATE_some_other_value',
        recipient: keysets.prod.publicEntry,
      })
      files['secrets/svc.api-key.json'] = JSON.stringify(doc)
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems).to.deep.equal([
        'configs/svc.api-key.json: production rule 1: the secrets/ value does not match the configs/ copy',
      ])
      noSentinels(error.message)
      expect(error.message).to.not.contain('FAKE_MIGRATE_some_other_value')
    })

    it('cleanup counts every matched value when it holds every key', () => {
      const p = planCleanup(input(migratedFiles()), {env: allPrivate, map: MAP})
      expect(p.checks).to.deep.equal({matched: 5, skipped: []})
    })

    it('cleanup says, by keyset name, when it skipped the decrypt check', () => {
      const p = planCleanup(input(migratedFiles()), {
        env: {...OLD_ENV, QUONFIG_KEYSET: keysets.dev.privateEntry},
        map: MAP,
      })
      expect(p.checks.matched).to.equal(1)
      expect(p.checks.skipped).to.deep.equal([
        'decrypt check skipped for 1 value on QUONFIG_KEYSET_PLAIN: its private key is not on this machine',
        'decrypt check skipped for 3 values on QUONFIG_KEYSET_PROD: its private key is not on this machine',
      ])
      expect(p.deletes).to.have.length(3)
    })

    it('cleanup without the old keys skips the check of encrypted values and says so', () => {
      const p = planCleanup(input(migratedFiles()), {env: privateEnv, map: {}})
      expect(p.checks).to.deep.equal({
        matched: 1,
        skipped: ['decrypt check skipped for 4 values: no --map old key on this machine opens the configs/ copy'],
      })
    })

    // 2. An undeclared target keyset: one clear problem, no follow-on noise.
    it('an undeclared --map keyset gives one problem (a long name truncated), no follow-on errors', () => {
      const long = `QUONFIG_KEYSET_${'A'.repeat(80)}`
      const error = refusal(() =>
        planMigration(input(oldWorkspace()), {...PLAIN_OPTS, map: {...MAP, [OLD_PROD_VAR]: long}}),
      )
      expect(error.problems).to.deep.equal([`${long.slice(0, 64)}... is not a keyset in quonfig.json`])
    })

    it('an invalid --plain-keyset gives one problem and never quotes the name', () => {
      const error = refusal(() => planMigration(input(oldWorkspace()), {...PLAIN_OPTS, plainKeyset: 'sk_live_x'}))
      expect(error.problems).to.have.length(1)
      expect(error.problems[0]).to.match(/--plain-keyset/)
      expect(error.message).to.not.contain('sk_live_x')
    })

    // 3. decryptWith inside weighted values or variants.
    const weighted = (inner: unknown) => ({
      type: 'weighted_values',
      value: {weightedValues: [{value: inner, weight: 1}]},
    })
    const nested = () => {
      const old = (apiKeyDoc() as Doc).environments[0].rules[1].value
      return {
        ...mirrorDoc(),
        key: 'svc.nested',
        default: {rules: [{criteria: [], value: {type: 'string', value: 'x', confidential: true}}]},
        environments: [{id: 'production', rules: [{criteria: [], value: weighted(old)}]}],
      }
    }

    it('migrate refuses decryptWith inside weighted values, naming the key and the place', () => {
      const error = refusal(() => planMigration(input(oldWorkspace({'configs/svc.nested.json': nested()})), PLAIN_OPTS))
      expect(error.problems).to.deep.equal([
        'svc.nested: old-format values inside weighted values or variants cannot move to secrets/ (production rule 0 weighted value 0)',
      ])
    })

    it('migrate refuses decryptWith inside a variant', () => {
      const old = (apiKeyDoc() as Doc).default.rules[0].value
      const doc = {...plainConfigDoc(), key: 'svc.variant', variants: [{value: old}]}
      const error = refusal(() => planMigration(input(oldWorkspace({'configs/svc.variant.json': doc})), PLAIN_OPTS))
      expect(error.problems).to.deep.equal([
        'svc.variant: old-format values inside weighted values or variants cannot move to secrets/ (variant 0)',
      ])
    })

    it('cleanup refuses while a config holds decryptWith inside weighted values', () => {
      const files = migratedFiles()
      files['configs/svc.nested.json'] = JSON.stringify(nested())
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems.join('\n')).to.contain(
        'configs/svc.nested.json: old-format values inside weighted values or variants cannot be checked against secrets/ (production rule 0 weighted value 0)',
      )
    })

    it('cleanup keeps a key config that a remaining decryptWith still references', () => {
      const files = migratedFiles()
      const old = (apiKeyDoc() as Doc).default.rules[0].value
      files['feature-flags/ff.legacy.json'] = JSON.stringify({
        key: 'ff.legacy',
        type: 'feature_flag',
        variants: [{value: old}],
      })
      const p = planCleanup(input(files), {env: allPrivate, map: MAP})
      expect(p.deletes.map((d) => d.path)).to.not.include(`configs/${KEY_CONFIG}.json`)
      expect(p.kept).to.deep.equal([
        {path: `configs/${KEY_CONFIG}.json`, reason: 'still named by decryptWith in feature-flags/ff.legacy.json'},
      ])
    })

    // 5. The verify-exception conditions, checked up front; unset and malformed mapped keys.
    it('migrate refuses a configs/ doc that is not type "config"', () => {
      const error = refusal(() =>
        planMigration(
          input(oldWorkspace({'configs/svc.api-key.json': {...apiKeyDoc(), type: 'feature_flag'}})),
          PLAIN_OPTS,
        ),
      )
      expect(error.problems).to.deep.equal([
        'svc.api-key: configs/svc.api-key.json is not type "config"; qfg-verify keeps an old copy beside secrets/ only for a config',
      ])
    })

    it('migrate refuses a decryptWith value without confidential: true', () => {
      const doc = apiKeyDoc() as Doc
      delete (doc.default.rules[0].value as {confidential?: boolean}).confidential
      const error = refusal(() => planMigration(input(oldWorkspace({'configs/svc.api-key.json': doc})), PLAIN_OPTS))
      expect(error.problems).to.deep.equal([
        'svc.api-key default rule 0: an old-format value must set confidential: true (qfg-verify keeps an old copy beside secrets/ only then)',
      ])
    })

    it('names a --map env var that is not set when no held key opens a value', () => {
      const error = refusal(() =>
        planMigration(input(oldWorkspace()), {...PLAIN_OPTS, env: {[OLD_DEV_VAR]: oldKeys.dev}}),
      )
      expect(error.problems[0]).to.equal(
        `svc.api-key production rule 0: no old key on this machine opens it (tried ${OLD_DEV_VAR}; not set: ${OLD_PROD_VAR})`,
      )
    })

    for (const [label, bad, wanted] of [
      [
        'a non-hex',
        'z'.repeat(64),
        `${OLD_DEV_VAR} is set but is not an old encryption key: it holds characters that are not hex`,
      ],
      [
        'a wrong-length',
        'abc123',
        `${OLD_DEV_VAR} is set but is not an old encryption key: it is not 64 hex characters long`,
      ],
    ] as const) {
      it(`says so for ${label} mapped key, without echoing it`, () => {
        const error = refusal(() =>
          planMigration(input(oldWorkspace()), {...PLAIN_OPTS, env: {...OLD_ENV, [OLD_DEV_VAR]: bad}}),
        )
        expect(error.problems).to.include(wanted)
        expect(error.message).to.not.contain(bad)
      })
    }
  })

  describe('review fixes, round 2 (validator findings on cli#124)', () => {
    const PLAIN_OPTS = {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'}
    const allPrivate = {...OLD_ENV, ...privateEnv}
    const migratedFiles = () => {
      const p = planMigration(input(oldWorkspace()), PLAIN_OPTS)
      return oldWorkspace(Object.fromEntries(p.files.map((f) => [f.path, f.afterJson])))
    }

    /** `doc` with a second `production` entry (holding `rules`) put BEFORE the first: readers use it. */
    const withLeadingProduction = (doc: Doc, rules: unknown[]): Doc => ({
      ...doc,
      environments: [{id: 'production', rules: rules as never}, ...doc.environments],
    })

    const wrongQf1 = () =>
      encrypt({
        keyset: 'QUONFIG_KEYSET_PROD',
        plaintext: 'FAKE_MIGRATE_wrong_0006',
        recipient: keysets.prod.publicEntry,
      })

    // 1. Duplicate environment ids: readers use the FIRST entry with the id.
    it('cleanup refuses a secrets/ twin that lists an environment id twice (readers use the first)', () => {
      const files = migratedFiles()
      const doc = JSON.parse(files['secrets/svc.api-key.json']) as Doc
      const wrong = doc.environments[0].rules.map((r) => ({...r, value: {...r.value, value: wrongQf1()}}))
      files['secrets/svc.api-key.json'] = JSON.stringify(withLeadingProduction(doc, wrong))
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems).to.deep.equal([
        'configs/svc.api-key.json: secrets/svc.api-key.json does not hold it: it lists environment "production" more than once (readers use only the first)',
      ])
      expect(error.message).to.not.contain('FAKE_MIGRATE_wrong_0006')
      noSentinels(error.message)
    })

    it('cleanup refuses a configs/ copy that lists an environment id twice', () => {
      const files = migratedFiles()
      const doc = JSON.parse(files['configs/svc.api-key.json']) as Doc
      files['configs/svc.api-key.json'] = JSON.stringify(withLeadingProduction(doc, doc.environments[0].rules))
      const error = refusal(() => planCleanup(input(files), {env: allPrivate, map: MAP}))
      expect(error.problems).to.deep.equal([
        'configs/svc.api-key.json lists environment "production" more than once (readers use only the first); fix it before cleaning up',
      ])
    })

    it('migrate refuses (does not skip) a secrets/ doc that lists an environment id twice', () => {
      const files = migratedFiles()
      const doc = JSON.parse(files['secrets/svc.api-key.json']) as Doc
      files['secrets/svc.api-key.json'] = JSON.stringify(withLeadingProduction(doc, doc.environments[0].rules))
      const error = refusal(() => planMigration(input(files), PLAIN_OPTS))
      expect(error.problems).to.deep.equal([
        'svc.api-key: secrets/svc.api-key.json already exists but does not hold the configs/ copy: it lists environment "production" more than once (readers use only the first)',
      ])
    })

    it('migrate refuses a configs/ doc that lists an environment id twice', () => {
      const doc = apiKeyDoc() as Doc
      const files = oldWorkspace({'configs/svc.api-key.json': withLeadingProduction(doc, doc.environments[0].rules)})
      const error = refusal(() => planMigration(input(files), PLAIN_OPTS))
      expect(error.problems).to.deep.equal([
        'svc.api-key: configs/svc.api-key.json lists environment "production" more than once (readers use only the first); fix it before migrating',
      ])
    })

    it('compares environment ids exactly, as the readers do ("Production" is not "production")', () => {
      const doc = apiKeyDoc() as Doc
      const files = oldWorkspace({
        'configs/svc.api-key.json': {...doc, environments: [...doc.environments, {id: 'Production', rules: []}]},
      })
      expect(planMigration(input(files), PLAIN_OPTS).files).to.have.length(2)
    })

    // 2. No --map old key set at all: name the variables (never their values).
    it('migrate names the --map env vars when none of them is set', () => {
      const error = refusal(() => planMigration(input(oldWorkspace()), {...PLAIN_OPTS, env: {}}))
      expect(error.problems[0]).to.equal(
        `svc.api-key default rule 0: no old key on this machine opens it (no --map old key is set on this machine; not set: ${OLD_DEV_VAR}, ${OLD_PROD_VAR})`,
      )
    })

    // 3. Cleanup's skip note names the unset --map env vars too.
    it('cleanup names the unset --map env vars when it skips the check of encrypted values', () => {
      const p = planCleanup(input(migratedFiles()), {env: privateEnv, map: MAP})
      expect(p.checks).to.deep.equal({
        matched: 1,
        skipped: [
          `decrypt check skipped for 4 values: no --map old key on this machine opens the configs/ copy (not set: ${OLD_DEV_VAR}, ${OLD_PROD_VAR})`,
        ],
      })
    })
  })

  describe('parseMapFlags', () => {
    it('parses OLD_VAR=KEYSET pairs', () => {
      expect(parseMapFlags(['OLD_A=QUONFIG_KEYSET', 'OLD_B=QUONFIG_KEYSET_PROD'])).to.deep.equal({
        OLD_A: 'QUONFIG_KEYSET',
        OLD_B: 'QUONFIG_KEYSET_PROD',
      })
    })

    for (const bad of ['OLD_A', '=QUONFIG_KEYSET', 'OLD_A=HOME', 'a b=QUONFIG_KEYSET', 'OLD_A=QUONFIG_KEYSET=X']) {
      it(`refuses ${JSON.stringify(bad)}`, () => {
        expect(() => parseMapFlags([bad])).to.throw(MigrationRefusal)
      })
    }

    it('refuses one old env var mapped twice', () => {
      expect(() => parseMapFlags(['OLD_A=QUONFIG_KEYSET', 'OLD_A=QUONFIG_KEYSET_PROD'])).to.throw(MigrationRefusal)
    })
  })
})
