/**
 * `qfg keyset rotate finish` planning and its commit (bead qfg-mol-5l7.3,
 * spec 12 and decision 51):
 *   - every value on the keyset that is not on the next key, wherever it sits
 *     (default and environment rules, targeting and fallback), is decrypted
 *     and re-encrypted to the next key with a fresh ephemeral key; values on
 *     other keysets and values already on next are left byte-for-byte;
 *   - publicKeys becomes exactly [next]; the document text changes only in
 *     the rewrapped values;
 *   - it refuses unless the env var holds both private entries, and refuses
 *     (naming key, scope and reason class only) if any value cannot be read;
 *   - the writer accepts the write only under the matching rotate-finish
 *     message and refuses any other delta.
 * Keys are minted at run time.
 */
import {expect} from 'chai'

import type {ConfigPushInput} from '../../src/push/run-push.js'

import {KeysetCommandError} from '../../src/secrets/keyset-admin.js'
import {keyFormat} from '../../src/secrets/key-formats.js'
import {planRotateFinish} from '../../src/secrets/keyset-finish.js'
import {qf2ReaderRequirements} from '../../src/secrets/qf2-readers.js'
import {setXwingProbeForTesting, xwingMissing} from '../../src/secrets/xwing.js'
import {decrypt, encrypt} from '../../src/secrets/qf1.js'
import {keysetWriteFailure} from '../../src/secrets/secret-command.js'
import {
  SecretWriteError,
  type SecretWriteErrorCode,
  keysetCommitMessage,
  pushWorkspaceFiles,
} from '../../src/secrets/write-secret.js'
import {quonfigJson, testKey} from './plumbing-fixtures.js'

const HEAD = 'a'.repeat(40)
const WS = '00000000-0000-4000-8000-000000000001'
const KS = 'QUONFIG_KEYSET_PROD'
const cur = testKey()
const next = testKey()
const dev = testKey()
const stranger = testKey()
const PLAIN = ['FAKE_FINISH_plain_default_target', 'FAKE_FINISH_plain_default', 'FAKE_FINISH_plain_prod_target']
const BOTH = {QUONFIG_KEYSET: dev.privateEntry, [KS]: `${cur.privateEntry}, ${next.privateEntry}`}

const manifest = (keys = [cur.publicEntry, next.publicEntry]) =>
  quonfigJson({QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]}, [KS]: {publicKeys: keys}})
const enc = (plaintext: string, key = cur, keyset = KS) => encrypt({keyset, plaintext, recipient: key.publicEntry})
const rule = (value: string, criteria: unknown[] = [{operator: 'ALWAYS_TRUE'}]) => ({
  criteria,
  value: {confidential: true, type: 'string', value},
})
const target = [
  {operator: 'PROP_IS_ONE_OF', propertyName: 'user.key', valueToMatch: {type: 'string_list', value: ['u1']}},
]

function doc(key: string, defaults: unknown[], environments: Array<{id: string; rules: unknown[]}>, indent = 2) {
  return JSON.stringify(
    {
      key,
      type: 'secret',
      valueType: 'string',
      access: 'standard',
      default: {rules: defaults},
      environments,
      variants: [],
    },
    null,
    indent,
  )
}

const onNext = enc('FAKE_FINISH_plain_on_next', next)
const onDev = enc('FAKE_FINISH_plain_dev', dev, 'QUONFIG_KEYSET')
const shared = enc('FAKE_FINISH_plain_shared')
/** Every placement: default targeting + fallback, an environment's targeting, plus untouched neighbours. */
const mixed = () =>
  doc(
    'mixed',
    [rule(enc(PLAIN[0]), target), rule(enc(PLAIN[1]))],
    [
      {id: 'production', rules: [rule(enc(PLAIN[2]), target), rule(onNext)]},
      {id: 'staging', rules: [rule(onDev)]},
    ],
  )
/** The same ciphertext in two scopes (an environment seeded from default). */
const seeded = () => doc('seeded', [rule(shared)], [{id: 'production', rules: [rule(shared)]}])
const untouched = () => doc('untouched', [rule(onDev)], [{id: 'production', rules: [rule(onNext)]}])

const workspace = (docs: Record<string, string>, quonfig = manifest()) => ({
  documents: new Map(Object.entries(docs).map(([k, v]) => [`secrets/${k}.json`, v])),
  quonfigJson: quonfig,
})

function thrown(fn: () => unknown): Error {
  try {
    fn()
  } catch (error) {
    return error as Error
  }

  return expect.fail('expected an error')
}

/** Every rule value of a document text, in order. */
const valuesOf = (text: string): string[] => {
  const d = JSON.parse(text)
  return [d.default, ...d.environments].flatMap((s: {rules: Array<{value: {value: string}}>}) =>
    s.rules.map((r) => r.value.value),
  )
}

describe('keyset rotate finish planning (qfg-mol-5l7.3)', () => {
  it('rewraps every placement on the old key, leaves other keysets and next untouched, and sets publicKeys to [next]', () => {
    const before = {mixed: mixed(), seeded: seeded(), untouched: untouched()}
    const plan = planRotateFinish(workspace(before), KS, BOTH)
    expect(plan.valuesRewrapped).to.equal(5)
    expect(plan.filesChanged).to.equal(2)
    expect(plan.currentFingerprint).to.equal(cur.fingerprint)
    expect(plan.nextFingerprint).to.equal(next.fingerprint)
    expect(plan.files.map((f) => f.path)).to.deep.equal(['quonfig.json', 'secrets/mixed.json', 'secrets/seeded.json'])
    expect(JSON.parse(plan.files[0].afterJson).secrets.keysets[KS].publicKeys).to.deep.equal([next.publicEntry])
    expect(JSON.parse(plan.files[0].afterJson).secrets.keysets.QUONFIG_KEYSET.publicKeys).to.deep.equal([
      dev.publicEntry,
    ])

    const nextOnly = {[KS]: next.privateEntry}
    const curOnly = {[KS]: cur.privateEntry}
    for (const [i, path] of [
      [0, 'secrets/mixed.json'],
      [1, 'secrets/seeded.json'],
    ] as const) {
      const old = valuesOf(before[path === 'secrets/mixed.json' ? 'mixed' : 'seeded'])
      const now = valuesOf(plan.files[i + 1].afterJson)
      expect(now).to.have.length(old.length)
      let text = plan.files[i + 1].afterJson
      for (const [j, value] of now.entries()) {
        if (old[j].startsWith(`qf1:${KS}:${cur.fingerprint}:`)) {
          expect(value.startsWith(`qf1:${KS}:${next.fingerprint}:`), `${path} value ${j}`).to.equal(true)
          expect(decrypt(value, nextOnly)).to.equal(decrypt(old[j], curOnly))
          expect(() => decrypt(value, curOnly)).to.throw(/key_not_held|not held/)
          text = text.replace(value, old[j])
        } else {
          expect(value, `${path} value ${j} untouched`).to.equal(old[j])
        }
      }

      // Byte-for-byte the stored document apart from the rewrapped values.
      expect(text).to.equal(before[path === 'secrets/mixed.json' ? 'mixed' : 'seeded'])
    }

    // The same old ciphertext in two scopes gets two fresh ciphertexts.
    const [d, p] = valuesOf(plan.files[2].afterJson)
    expect(d).to.not.equal(p)
  })

  it('keeps a stored layout other than the writers’ (indent, trailing newline) byte-for-byte', () => {
    const text = `${doc('wide', [rule(enc(PLAIN[0]))], [], 4)}\n`
    const plan = planRotateFinish(workspace({wide: text}), KS, BOTH)
    const after = plan.files[1].afterJson
    expect(after.endsWith('}\n')).to.equal(true)
    expect(after.replace(valuesOf(after)[0], valuesOf(text)[0])).to.equal(text)
  })

  it('a keyset with no values to rewrap still finishes: only quonfig.json changes', () => {
    const plan = planRotateFinish(workspace({untouched: untouched()}), KS, BOTH)
    expect(plan.valuesRewrapped).to.equal(0)
    expect(plan.filesChanged).to.equal(0)
    expect(plan.files.map((f) => f.path)).to.deep.equal(['quonfig.json'])
  })

  const refusals: Array<[string, () => ReturnType<typeof workspace>, Record<string, string | undefined>, RegExp[]]> = [
    [
      'one key',
      () => workspace({}, manifest([cur.publicEntry])),
      BOTH,
      [/no rotation of .* is pending/, /rotate start/],
    ],
    [
      'three keys',
      () => workspace({}, manifest([cur.publicEntry, next.publicEntry, stranger.publicEntry])),
      BOTH,
      [/lists 3 public keys/, /by hand/],
    ],
    ['the env var unset', () => workspace({}), {[KS]: undefined}, [/is not set on this machine/]],
    [
      'the current private entry missing',
      () => workspace({}),
      {[KS]: next.privateEntry},
      [new RegExp(`does not hold the private entry of the current key ${cur.fingerprint}`)],
    ],
    [
      'the next private entry missing',
      () => workspace({}),
      {[KS]: `${cur.privateEntry},${stranger.privateEntry}`},
      [new RegExp(`does not hold the private entry of the pending key ${next.fingerprint}`), /unreadable/],
    ],
    [
      'an unparseable env var',
      () => workspace({}),
      {[KS]: `${cur.privateEntry},nope`},
      [/cannot be parsed \(entry 2\)/],
    ],
  ]
  for (const [label, ws, env, why] of refusals) {
    it(`refuses ${label}, naming fingerprints only`, () => {
      const error = thrown(() => planRotateFinish(ws(), KS, env))
      expect(error).to.be.instanceOf(KeysetCommandError)
      for (const re of why) expect(error.message).to.match(re)
      expect(error.message).to.not.match(/qf1-p(riv|ub)-|nope/)
    })
  }

  it('refuses when any value on the keyset cannot be decrypted, naming key, scope, rule and reason class only', () => {
    const good = enc(PLAIN[0])
    const tampered = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BA' : 'AA'}`
    const docs = {
      a: doc('a', [rule(good)], [{id: 'production', rules: [rule(tampered)]}]),
      b: doc('b', [rule(enc(PLAIN[1], stranger))], []),
      c: doc('c', [rule(`qf1:${KS}:${cur.fingerprint}:@@`)], []),
    }
    const error = thrown(() => planRotateFinish(workspace(docs), KS, BOTH))
    expect(error).to.be.instanceOf(KeysetCommandError)
    expect(error.message).to.contain('a production rule 0: qf1 decrypt_failed')
    expect(error.message).to.contain(`b default rule 0: on key ${stranger.fingerprint}, which is neither`)
    expect(error.message).to.contain('c default rule 0: qf1 malformed')
    expect(error.message).to.contain('nothing was written')
    expect(error.message).to.not.contain('qf1:')
    for (const p of PLAIN) expect(error.message).to.not.contain(p)
  })

  it('refuses a document holding an old-key value outside its rules', () => {
    const value = enc(PLAIN[0])
    const text = JSON.stringify({...JSON.parse(doc('x', [rule(value)], [])), tags: [value]}, null, 2)
    const error = thrown(() => planRotateFinish(workspace({x: text}), KS, BOTH))
    expect(error.message).to.contain('secrets/x.json')
    expect(error.message).to.contain('outside its rules')
    expect(error.message).to.not.contain('qf1:')
  })

  it('counts whole-file problems as problems, apart from values, and says to fix the file', () => {
    const value = enc(PLAIN[0])
    const docs = new Map([
      ['secrets/a.json', doc('a', [rule(enc(PLAIN[1], stranger))], [])],
      ['secrets/broken.json', `{"key": "broken", "default": {"rules": [${JSON.stringify(rule(value))}]`],
    ])
    const error = thrown(() => planRotateFinish({documents: docs, quonfigJson: manifest()}, KS, BOTH))
    expect(error.message).to.match(new RegExp(`^2 problems on ${KS} stop the finish, so nothing was written`))
    expect(error.message).to.contain('secrets/broken.json is not a JSON object')
    expect(error.message).to.contain('qfg set-default <key> --secret')
    expect(error.message).to.contain('fix each file listed by path')
    expect(error.message).to.not.contain('qf1:')
  })

  it('a value written with JSON escapes gets its own reason, not "outside its rules"', () => {
    const text = doc('esc', [rule(enc(PLAIN[0]))], []).replace('"qf1:', String.raw`"\u0071f1:`)
    expect(JSON.parse(text).default.rules[0].value.value.startsWith(`qf1:${KS}:`)).to.equal(true)
    const error = thrown(() => planRotateFinish(workspace({esc: text}), KS, BOTH))
    expect(error.message).to.match(/^1 problem on /)
    expect(error.message).to.contain('secrets/esc.json writes a value with JSON escapes')
    expect(error.message).to.not.contain('outside its rules')
  })

  it('a scope without a rules array gets its own reason', () => {
    const text = JSON.stringify(
      {...JSON.parse(doc('norules', [], [])), environments: [{id: 'production', rule: [rule(enc(PLAIN[0]))]}]},
      null,
      2,
    )
    const error = thrown(() => planRotateFinish(workspace({norules: text}), KS, BOTH))
    expect(error.message).to.contain('secrets/norules.json: the production scope has no rules array')
    expect(error.message).to.not.contain('outside its rules')
  })

  for (const path of ['secrets/readme.txt', 'secrets/nested/x.json']) {
    it(`reports ${path} holding a value on the keyset, which cannot be rewrapped`, () => {
      const docs = new Map([[path, doc('x', [rule(enc(PLAIN[0]))], [])]])
      const error = thrown(() => planRotateFinish({documents: docs, quonfigJson: manifest()}, KS, BOTH))
      expect(error.message).to.contain(`${path} is not a secret document (secrets/<key>.json)`)
      expect(error.message).to.not.contain('qf1:')
    })
  }

  it('ignores a file under secrets/ that is not a document and holds nothing of the keyset', () => {
    const docs = new Map([['secrets/readme.txt', 'notes']])
    expect(planRotateFinish({documents: docs, quonfigJson: manifest()}, KS, BOTH).files).to.have.length(1)
  })
})

describe('keyset rotate finish: the in-memory check of every new value (qfg-mol-5l7.3)', () => {
  let sent: ConfigPushInput[]
  const push = async (body: ConfigPushInput) => {
    sent.push(body)
    return {commitSha: 'c'.repeat(40), kind: 'success' as const}
  }

  const WRONG = 'FAKE_FINISH_plain_wrong'
  const forged = (fp: string, value: string) => value.replace(/^(qf1:[^:]+:)[^:]+:/, `$1${fp}:`)
  const badEncrypts: Array<[string, (keyset: string, recipient: string, plaintext: string) => string]> = [
    ['a ciphertext of another plaintext', (keyset, recipient) => encrypt({keyset, plaintext: WRONG, recipient})],
    [
      'a ciphertext to another key, labelled as the next key',
      (keyset, _r, plaintext) =>
        forged(next.fingerprint, encrypt({keyset, plaintext, recipient: stranger.publicEntry})),
    ],
    [
      'a ciphertext to the old key',
      (keyset, _r, plaintext) => encrypt({keyset, plaintext, recipient: cur.publicEntry}),
    ],
    [
      'a value that also changes the document elsewhere',
      (keyset, recipient, plaintext) => `${encrypt({keyset, plaintext, recipient})}", "injected": "x`,
    ],
  ]
  for (const [label, encryptWith] of badEncrypts) {
    it(`refuses ${label}: nothing is pushed and the error carries no value`, async () => {
      sent = []
      const ws = workspace({mixed: mixed()})
      let error: unknown
      try {
        const plan = planRotateFinish(ws, KS, BOTH, {encrypt: encryptWith})
        await pushWorkspaceFiles(
          {
            files: plan.files,
            message: keysetCommitMessage({
              current: cur.publicEntry,
              keyset: KS,
              next: next.publicEntry,
              valuesRewrapped: plan.valuesRewrapped,
              verb: 'rotate-finish',
            }),
            orgSlug: 'acme',
            snapshot: {
              documents: () => new Map(ws.documents),
              headSha: HEAD,
              readFile: (p: string) => (p === 'quonfig.json' ? ws.quonfigJson : ws.documents.get(p)),
            },
            workspaceId: WS,
          },
          push,
        )
      } catch (error_) {
        error = error_
      }

      expect(error, 'the planner itself refuses').to.be.instanceOf(KeysetCommandError)
      expect((error as Error).message).to.contain('did not check out')
      expect((error as Error).message).to.contain('nothing was written')
      expect((error as Error).message).to.not.match(/qf1:|FAKE_FINISH/)
      expect(sent).to.deep.equal([])
    })
  }
})

describe('keyset command failures say when nothing was written (qfg-mol-5l7.3)', () => {
  const codes: Array<[SecretWriteErrorCode, boolean]> = [
    ['bad_request', true],
    ['conflict', true],
    ['denied', true],
    ['hook_rejected', true],
    ['invalid_input', true],
    ['not_sent', true],
    ['refused', true],
    ['unauthorized', true],
    ['server_error', false],
    ['unknown_result', false],
  ]
  for (const [code, proven] of codes) {
    it(`${code}: ${proven ? 'says' : 'does not say'} nothing was written`, () => {
      const text = keysetWriteFailure(new SecretWriteError(code, `server said no (${code})`))
      expect(text).to.contain(`server said no (${code})`)
      if (proven) expect(text).to.contain('nothing was written')
      else expect(text).to.not.contain('nothing was written')
    })
  }

  it('does not say it twice', () => {
    const text = keysetWriteFailure(new SecretWriteError('refused', 'no; nothing was written'))
    expect(text.split('nothing was written')).to.have.length(2)
  })
})

describe('keyset rotate finish commit (qfg-mol-5l7.3)', () => {
  let sent: ConfigPushInput[]
  const push = async (body: ConfigPushInput) => {
    sent.push(body)
    return {commitSha: 'c'.repeat(40), kind: 'success' as const}
  }

  const snapshotOf = (ws: ReturnType<typeof workspace>) => ({
    documents: () => new Map(ws.documents),
    headSha: HEAD,
    readFile: (p: string) => (p === 'quonfig.json' ? ws.quonfigJson : ws.documents.get(p)),
  })
  const message = (valuesRewrapped: number) =>
    keysetCommitMessage({
      current: cur.publicEntry,
      keyset: KS,
      next: next.publicEntry,
      valuesRewrapped,
      verb: 'rotate-finish',
    })

  beforeEach(() => {
    sent = []
  })

  it('names the keyset, both fingerprints and the count, never a key', () => {
    expect(message(5).text).to.equal(
      `qfg: keyset rotate finish ${KS}: re-encrypt 5 values from key ${cur.fingerprint} to ${next.fingerprint}, now the only key`,
    )
    expect(message(1).text).to.contain('re-encrypt 1 value from')
    expect(message(5).text).to.not.match(/qf1-p(ub|riv)-/)
    for (const [parts, why] of [
      [{valuesRewrapped: -1}, /count/],
      [{valuesRewrapped: 1.5}, /count/],
      [{valuesRewrapped: '3'}, /count/],
      [{next: cur.publicEntry}, /the same key/],
      [{next: next.privateEntry}, /not a public key entry/],
    ] as const) {
      const base = {
        current: cur.publicEntry,
        keyset: KS,
        next: next.publicEntry,
        valuesRewrapped: 1,
        verb: 'rotate-finish',
      }
      const error = thrown(() => keysetCommitMessage({...base, ...parts} as never))
      expect(error).to.be.instanceOf(SecretWriteError)
      expect(error.message).to.match(why)
      expect(error.message).to.not.contain(next.privateEntry)
    }
  })

  it('pushes the plan: quonfig.json plus the rewrapped documents, in one request', async () => {
    const ws = workspace({mixed: mixed(), seeded: seeded(), untouched: untouched()})
    const plan = planRotateFinish(ws, KS, BOTH)
    await pushWorkspaceFiles(
      {
        files: plan.files,
        message: message(plan.valuesRewrapped),
        orgSlug: 'acme',
        snapshot: snapshotOf(ws),
        workspaceId: WS,
      },
      push,
    )
    expect(sent).to.have.length(1)
    expect(sent[0].files.map((f) => [f.kind, f.path])).to.deep.equal([
      ['modify', 'quonfig.json'],
      ['modify', 'secrets/mixed.json'],
      ['modify', 'secrets/seeded.json'],
    ])
    expect(JSON.stringify(sent)).to.not.match(/qf1-priv-|FAKE_FINISH/)
  })

  it('a finish of a keyset with no values pushes quonfig.json alone under a count of 0', async () => {
    const ws = workspace({untouched: untouched()})
    const plan = planRotateFinish(ws, KS, BOTH)
    await pushWorkspaceFiles(
      {files: plan.files, message: message(0), orgSlug: 'acme', snapshot: snapshotOf(ws), workspaceId: WS},
      push,
    )
    expect(sent).to.have.length(1)
  })

  const MIXED = mixed()
  type Files = Array<{afterJson: string; path: string}>
  const swap = (files: Files, path: string, edit: (d: any) => void): Files =>
    files.map((f) => {
      if (f.path !== path) return f
      const d = JSON.parse(f.afterJson)
      edit(d)
      return {...f, afterJson: JSON.stringify(d, null, 2)}
    })
  /** Set one rule value of a pushed document. */
  const setValue = (path: string, pick: (d: any) => {value: {value: string}}, value: () => string) => (files: Files) =>
    swap(files, path, (d) => {
      pick(d).value.value = value()
    })
  const deltaCases: Array<[string, (files: Files) => Files, number?]> = [
    ['no quonfig.json change', (files) => files.slice(1)],
    ['quonfig.json left with [current, next]', (files) => [{...files[0], afterJson: manifest()}, ...files.slice(1)]],
    [
      'quonfig.json left with [current]',
      (files) => [{...files[0], afterJson: manifest([cur.publicEntry])}, ...files.slice(1)],
    ],
    [
      'quonfig.json changed elsewhere',
      (files) =>
        swap(files, 'quonfig.json', (d) => {
          d.environments = ['production']
        }),
    ],
    [
      'an extra file',
      (files) => [
        ...files,
        {afterJson: untouched().replace('"standard"', '"restricted"'), path: 'secrets/untouched.json'},
      ],
    ],
    [
      'a non-value change in a secret document',
      (files) =>
        swap(files, 'secrets/mixed.json', (d) => {
          d.tags = ['x']
        }),
    ],
    [
      'a criteria change',
      (files) =>
        swap(files, 'secrets/mixed.json', (d) => {
          d.default.rules[0].criteria = []
        }),
    ],
    ['a rule dropped', (files) => swap(files, 'secrets/seeded.json', (d) => d.environments[0].rules.pop())],
    [
      'a value left on the old key, as stored',
      setValue(
        'secrets/mixed.json',
        (d) => d.default.rules[1],
        () => valuesOf(MIXED)[1],
      ),
      4,
    ],
    [
      'a value re-encrypted to the old key',
      setValue(
        'secrets/mixed.json',
        (d) => d.default.rules[1],
        () => enc(PLAIN[1]),
      ),
      4,
    ],
    ['the wrong count', (files) => files, 4],
    [
      'a value moved to another keyset',
      setValue(
        'secrets/mixed.json',
        (d) => d.default.rules[1],
        () => enc(PLAIN[1], dev, 'QUONFIG_KEYSET'),
      ),
    ],
    [
      'a value already on next re-encrypted',
      setValue(
        'secrets/mixed.json',
        (d) => d.environments[0].rules[1],
        () => enc('FAKE_FINISH_x', next),
      ),
    ],
    [
      'a value on another keyset changed',
      setValue(
        'secrets/mixed.json',
        (d) => d.environments[1].rules[0],
        () => enc('y', dev, 'QUONFIG_KEYSET'),
      ),
    ],
  ]
  for (const [label, mutate, count] of deltaCases) {
    it(`refuses a write with ${label}`, async () => {
      const ws = workspace({mixed: MIXED, seeded: seeded(), untouched: untouched()})
      const plan = planRotateFinish(ws, KS, BOTH)
      // Built outside the try: only the write itself may be what is refused.
      const msg = message(count ?? plan.valuesRewrapped)
      let error: unknown
      try {
        await pushWorkspaceFiles(
          {
            files: mutate(plan.files),
            message: msg,
            orgSlug: 'acme',
            snapshot: snapshotOf(ws),
            workspaceId: WS,
          },
          push,
        )
      } catch (error_) {
        error = error_
      }

      expect(error).to.be.instanceOf(SecretWriteError)
      expect((error as SecretWriteError).code).to.be.oneOf(['invalid_input', 'refused'])
      expect(sent).to.deep.equal([])
    })
  }

  it('refuses when a value on the old key would remain in a document the write does not touch', async () => {
    const ws = workspace({mixed: mixed(), seeded: seeded()})
    const plan = planRotateFinish(ws, KS, BOTH)
    const files = plan.files.filter((f) => f.path !== 'secrets/seeded.json')
    const error = await pushWorkspaceFiles(
      {files, message: message(3), orgSlug: 'acme', snapshot: snapshotOf(ws), workspaceId: WS},
      push,
    ).catch((error_) => error_)
    expect(error).to.be.instanceOf(SecretWriteError)
    expect(error.message).to.contain(`still on ${KS} ${cur.fingerprint}`)
    expect(sent).to.deep.equal([])
  })

  it('refuses when an old-key value written with JSON escapes would remain', async () => {
    const escaped = doc('esc', [rule(enc(PLAIN[0]))], []).replace('"qf1:', String.raw`"\u0071f1:`)
    const ws = workspace({mixed: mixed()})
    const plan = planRotateFinish(ws, KS, BOTH)
    const withEscaped = workspace({esc: escaped, mixed: ws.documents.get('secrets/mixed.json')!})
    const error = await pushWorkspaceFiles(
      {
        files: plan.files,
        message: message(plan.valuesRewrapped),
        orgSlug: 'acme',
        snapshot: snapshotOf(withEscaped),
        workspaceId: WS,
      },
      push,
    ).catch((error_) => error_)
    expect(error).to.be.instanceOf(SecretWriteError)
    expect(error.message).to.contain(`secrets/esc.json are still on ${KS} ${cur.fingerprint}`)
    expect(sent).to.deep.equal([])
  })

  it('a rotate-finish message cannot carry a start or abort write', async () => {
    const ws = workspace({})
    const error = await pushWorkspaceFiles(
      {
        files: [{afterJson: manifest([cur.publicEntry]), path: 'quonfig.json'}],
        message: message(0),
        orgSlug: 'acme',
        snapshot: snapshotOf(ws),
        workspaceId: WS,
      },
      push,
    ).catch((error_) => error_)
    expect(error.message).to.contain('the commit message does not describe this write')
  })
})

describe('keyset rotate finish from a qf1 key to a qf2 key (qfg-71so0.9)', () => {
  // keyset rotate start always mints qf2, so a qf1 keyset finishes onto a qf2 key.
  before(function () {
    if (xwingMissing() !== undefined) this.skip()
  })

  it('re-encrypts every qf1 value on the old key as qf2 to the new key, and says the next format is qf2', () => {
    const qf2 = keyFormat('qf2')
    const minted = qf2.mint(new Set([cur.fingerprint, dev.fingerprint]))
    const env = {QUONFIG_KEYSET: dev.privateEntry, [KS]: `${cur.privateEntry},${minted.privateEntry}`}
    // Old-key values in default (targeting and fallback) and production, plus another keyset's value.
    const before = {
      mixed: doc(
        'mixed',
        [rule(enc(PLAIN[0]), target), rule(enc(PLAIN[1]))],
        [
          {id: 'production', rules: [rule(enc(PLAIN[2]))]},
          {id: 'staging', rules: [rule(onDev)]},
        ],
      ),
    }
    const quonfig = manifest([cur.publicEntry, minted.publicEntry])
    const plan = planRotateFinish(workspace({mixed: before.mixed}, quonfig), KS, env)
    expect(plan.nextFormat).to.equal('qf2')
    expect(plan.nextFingerprint).to.equal(minted.fingerprint)
    expect(JSON.parse(plan.files[0].afterJson).secrets.keysets[KS].publicKeys).to.deep.equal([minted.publicEntry])
    const old = valuesOf(before.mixed)
    const now = valuesOf(plan.files[1].afterJson)
    for (const [j, value] of now.entries()) {
      if (old[j].startsWith(`qf1:${KS}:${cur.fingerprint}:`)) {
        expect(value.startsWith(`qf2:${KS}:${minted.fingerprint}:`), `value ${j}`).to.equal(true)
        expect(decrypt(value, {[KS]: minted.privateEntry})).to.equal(decrypt(old[j], {[KS]: cur.privateEntry}))
      } else {
        expect(value, `value ${j} untouched`).to.equal(old[j])
      }
    }
  })

  it('on a Node without ML-KEM it refuses with unsupported_runtime, not "missing entry", before anything is written', () => {
    const minted = keyFormat('qf2').mint(new Set([cur.fingerprint, dev.fingerprint]))
    const env = {QUONFIG_KEYSET: dev.privateEntry, [KS]: `${cur.privateEntry},${minted.privateEntry}`}
    const quonfig = manifest([cur.publicEntry, minted.publicEntry])
    setXwingProbeForTesting(false)
    try {
      const error = thrown(() => planRotateFinish(workspace({mixed: untouched()}, quonfig), KS, env))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('unsupported_runtime')
      expect(error.message).to.contain('Node 24.7')
      expect(error.message).to.not.contain('does not hold')
      expect(error.message).to.not.contain(minted.privateEntry.slice(9))
    } finally {
      setXwingProbeForTesting()
    }
  })

  it('a value of a format this qfg cannot read (qf3:) on the keyset stops the finish instead of being skipped', () => {
    const qf3 = `qf3:${KS}:${cur.fingerprint}:${'A'.repeat(1600)}`
    const text = doc('future', [rule(qf3)], [])
    const error = thrown(() => planRotateFinish(workspace({future: text}), KS, BOTH))
    expect(error).to.be.instanceOf(KeysetCommandError)
    expect(error.message).to.match(/future default rule 0: \S+ unsupported_version/)
  })

  it('a qf1 value carrying the qf2 pending key fingerprint is reported, not skipped as already moved', () => {
    const minted = keyFormat('qf2').mint(new Set([cur.fingerprint, dev.fingerprint]))
    const env = {QUONFIG_KEYSET: dev.privateEntry, [KS]: `${cur.privateEntry},${minted.privateEntry}`}
    const quonfig = manifest([cur.publicEntry, minted.publicEntry])
    const forged = enc(PLAIN[0]).replace(`:${cur.fingerprint}:`, `:${minted.fingerprint}:`)
    const error = thrown(() =>
      planRotateFinish(workspace({forged: doc('forged', [rule(forged)], [])}, quonfig), KS, env),
    )
    expect(error.message).to.contain(
      `forged default rule 0: a qf1 value on the pending key ${minted.fingerprint}, which is a qf2 key`,
    )
  })

  it('lists the minimum qf2 readers, one line per SDK plus qfg itself', () => {
    const lines = qf2ReaderRequirements(KS, '0.9.0')
    expect(lines[0]).to.contain(`every value on ${KS} is qf2`)
    for (const sdk of [
      '@quonfig/node 3.1.0',
      'sdk-go/v3 v3.1.0',
      'quonfig (PyPI) 4.1.0',
      'quonfig (RubyGems) 3.1.0',
      'Quonfig.Sdk 3.1.0',
      'com.quonfig:sdk-java 3.1.0',
    ]) {
      expect(lines.join('\n'), sdk).to.contain(sdk)
    }

    expect(lines.at(-1)).to.contain('qfg 0.9.0 or later')
    expect(lines.at(-1)).to.contain('Node 24.7')
  })
})
