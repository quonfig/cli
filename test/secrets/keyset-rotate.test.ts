/**
 * `qfg keyset rotate start|abort` planning and commits (bead qfg-mol-5l7.2,
 * spec 12 and decision 51):
 *   - start refuses a missing keyset and a pending rotation, and appends the
 *     new PUBLIC entry to the END of publicKeys, changing nothing else;
 *   - abort needs exactly two keys and removes the second;
 *   - the writer accepts each write only under the matching message from
 *     `keysetCommitMessage`, and refuses any other delta (start: before [a],
 *     after [a, b]; abort: before [a, b], after [a]; nothing else changed).
 * Keys are minted at run time; no private entry reaches a message or a write.
 */
import {expect} from 'chai'

import type {ConfigPushInput} from '../../src/push/run-push.js'

import {
  KeysetCommandError,
  addKeysetToManifest,
  appendPendingKey,
  planRotateAbort,
  planRotateStart,
} from '../../src/secrets/keyset-admin.js'
import {SecretWriteError, keysetCommitMessage, pushWorkspaceFiles} from '../../src/secrets/write-secret.js'
import {quonfigJson, testKey} from './plumbing-fixtures.js'

const HEAD = 'a'.repeat(40)
const WS = '00000000-0000-4000-8000-000000000001'
const a = testKey()
const b = testKey()
const other = testKey()
const KS = 'QUONFIG_KEYSET_PROD'

function thrown(fn: () => unknown): Error {
  try {
    fn()
  } catch (error) {
    return error as Error
  }

  return expect.fail('expected an error')
}

async function failure(p: Promise<unknown>): Promise<SecretWriteError> {
  try {
    await p
  } catch (error) {
    if (error instanceof SecretWriteError) return error
    throw error
  }

  return expect.fail('expected a SecretWriteError')
}

const oneKey = () =>
  quonfigJson({QUONFIG_KEYSET: {publicKeys: [other.publicEntry]}, [KS]: {publicKeys: [a.publicEntry]}})
const twoKeys = () =>
  quonfigJson({QUONFIG_KEYSET: {publicKeys: [other.publicEntry]}, [KS]: {publicKeys: [a.publicEntry, b.publicEntry]}})

describe('keyset rotate planning (qfg-mol-5l7.2)', () => {
  describe('planRotateStart', () => {
    it('returns the current write key, its fingerprints and the format to mint with', () => {
      const plan = planRotateStart(oneKey(), KS)
      expect(plan.current).to.equal(a.publicEntry)
      expect(plan.currentFingerprint).to.equal(a.fingerprint)
      expect([...plan.fingerprints]).to.deep.equal([a.fingerprint])
      expect(plan.currentFormat.version).to.equal('qf1')
      expect(plan.format.version, 'the pending key is always qf2 (qf2 spec 12)').to.equal('qf2')
    })

    it('refuses a keyset that does not exist, pointing at keyset create', () => {
      const error = thrown(() => planRotateStart(oneKey(), 'QUONFIG_KEYSET_STAGING'))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('QUONFIG_KEYSET_STAGING is not in quonfig.json')
      expect(error.message).to.contain('qfg keyset create QUONFIG_KEYSET_STAGING')
    })

    it('refuses a pending rotation, naming both fingerprints and finish / abort', () => {
      const error = thrown(() => planRotateStart(twoKeys(), KS))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('a rotation of QUONFIG_KEYSET_PROD is pending')
      expect(error.message).to.contain(a.fingerprint)
      expect(error.message).to.contain(b.fingerprint)
      expect(error.message).to.contain(`qfg keyset rotate finish ${KS}`)
      expect(error.message).to.contain(`qfg keyset rotate abort ${KS}`)
    })

    it('refuses three or more keys (a hand edit): bring it back to two by hand', () => {
      const text = quonfigJson({[KS]: {publicKeys: [a.publicEntry, b.publicEntry, other.publicEntry]}})
      const error = thrown(() => planRotateStart(text, KS))
      expect(error.message).to.contain('lists 3 public keys')
      expect(error.message).to.contain('by hand')
    })

    for (const [label, keyset, why] of [
      ['an empty publicKeys', {publicKeys: []}, 'is not a non-empty list'],
      ['no publicKeys', {}, 'is not a non-empty list'],
      [
        'a write key of a format this qfg does not know',
        {publicKeys: ['qf3-pub-abc']},
        'format this qfg does not know',
      ],
      ['an invalid write key', {publicKeys: [`qf1-pub-${'A'.repeat(42)}`]}, 'publicKeys[0]'],
    ] as const) {
      it(`refuses ${label}`, () => {
        const error = thrown(() => planRotateStart(quonfigJson({[KS]: keyset}), KS))
        expect(error).to.be.instanceOf(KeysetCommandError)
        expect(error.message).to.contain(why)
      })
    }

    it('refuses a quonfig.json not in the canonical layout', () => {
      const text = JSON.stringify({secrets: {keysets: {[KS]: {publicKeys: [a.publicEntry]}}}, workspace: 'w'}, null, 4)
      expect(thrown(() => planRotateStart(text, KS)).message).to.contain('not in the layout Quonfig writes')
    })
  })

  describe('appendPendingKey', () => {
    it('appends the public entry to the END of publicKeys and changes nothing else', () => {
      const before = oneKey()
      const after = appendPendingKey(before, KS, b.publicEntry)
      const doc = JSON.parse(after)
      expect(doc.secrets.keysets[KS].publicKeys).to.deep.equal([a.publicEntry, b.publicEntry])
      doc.secrets.keysets[KS].publicKeys = [a.publicEntry]
      expect(doc).to.deep.equal(JSON.parse(before))
      // Written in the canonical layout it was read in.
      expect(after).to.equal(JSON.stringify(JSON.parse(after), null, 2))
    })

    it('keeps the trailing newline (or its absence)', () => {
      expect(appendPendingKey(oneKey(), KS, b.publicEntry).endsWith('\n')).to.equal(false)
      expect(appendPendingKey(`${oneKey()}\n`, KS, b.publicEntry).endsWith('}\n')).to.equal(true)
    })
  })

  describe('planRotateAbort', () => {
    it('removes the second (pending) key and nothing else', () => {
      const before = twoKeys()
      const plan = planRotateAbort(before, KS)
      expect(plan.current).to.equal(a.publicEntry)
      expect(plan.pending).to.equal(b.publicEntry)
      expect(plan.currentFingerprint).to.equal(a.fingerprint)
      expect(plan.pendingFingerprint).to.equal(b.fingerprint)
      const doc = JSON.parse(plan.afterJson)
      expect(doc.secrets.keysets[KS].publicKeys).to.deep.equal([a.publicEntry])
      doc.secrets.keysets[KS].publicKeys = [a.publicEntry, b.publicEntry]
      expect(doc).to.deep.equal(JSON.parse(before))
    })

    it('refuses when no rotation is pending', () => {
      const error = thrown(() => planRotateAbort(oneKey(), KS))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('no rotation of QUONFIG_KEYSET_PROD is pending')
    })

    it('refuses a missing keyset and three keys', () => {
      expect(thrown(() => planRotateAbort(twoKeys(), 'QUONFIG_KEYSET_X')).message).to.contain('is not in quonfig.json')
      const three = quonfigJson({[KS]: {publicKeys: [a.publicEntry, b.publicEntry, other.publicEntry]}})
      expect(thrown(() => planRotateAbort(three, KS)).message).to.contain('lists 3 public keys')
    })
  })
})

describe('keyset rotate commits (qfg-mol-5l7.2)', () => {
  let sent: ConfigPushInput[]
  const push = async (body: ConfigPushInput) => {
    sent.push(body)
    return {commitSha: 'c'.repeat(40), kind: 'success' as const}
  }

  const snapshotOf = (manifest: string, documents = new Map<string, string>()) => ({
    documents: () => new Map(documents),
    headSha: HEAD,
    readFile: (p: string) => (p === 'quonfig.json' ? manifest : documents.get(p)),
  })

  const startMessage = () =>
    keysetCommitMessage({current: a.publicEntry, keyset: KS, pending: b.publicEntry, verb: 'rotate-start'})
  const abortMessage = () =>
    keysetCommitMessage({current: a.publicEntry, keyset: KS, pending: b.publicEntry, verb: 'rotate-abort'})

  beforeEach(() => {
    sent = []
  })

  it('the messages name the keyset and both fingerprints, never a key', () => {
    expect(startMessage().text).to.equal(
      `qfg: keyset rotate start ${KS}: add pending key ${b.fingerprint} (write key stays ${a.fingerprint})`,
    )
    expect(abortMessage().text).to.equal(
      `qfg: keyset rotate abort ${KS}: remove pending key ${b.fingerprint} (write key stays ${a.fingerprint})`,
    )
    for (const m of [startMessage(), abortMessage()]) {
      expect(m.text).to.not.contain(a.publicEntry)
      expect(m.text).to.not.match(/qf1-p(ub|riv)-/)
    }
  })

  it('a rotate message refuses a private entry, an unknown format, one key twice and a bad name', () => {
    for (const [parts, why] of [
      [{current: a.privateEntry, pending: b.publicEntry}, /not a public key entry/],
      [{current: a.publicEntry, pending: b.privateEntry}, /not a public key entry/],
      [{current: a.publicEntry, pending: 'qf3-pub-abc'}, /not a public key entry/],
      [{current: a.publicEntry, pending: a.publicEntry}, /the same key/],
      [{current: a.publicEntry, keyset: 'HOME', pending: b.publicEntry}, /invalid keyset name/],
    ] as const) {
      for (const verb of ['rotate-start', 'rotate-abort'] as const) {
        const error = thrown(() => keysetCommitMessage({keyset: KS, ...parts, verb} as never))
        expect(error).to.be.instanceOf(SecretWriteError)
        expect(error.message).to.match(why)
        expect(error.message).to.not.contain(a.privateEntry)
        expect(error.message).to.not.contain(b.privateEntry)
      }
    }
  })

  it('rotate start: one modify of quonfig.json that appends the pending key', async () => {
    const before = oneKey()
    const afterJson = appendPendingKey(before, KS, b.publicEntry)
    await pushWorkspaceFiles(
      {
        files: [{afterJson, path: 'quonfig.json'}],
        message: startMessage(),
        orgSlug: 'acme',
        snapshot: snapshotOf(before),
        workspaceId: WS,
      },
      push,
    )
    expect(sent).to.have.length(1)
    expect(sent[0].message).to.equal(startMessage().text)
    expect(sent[0].files).to.deep.equal([{afterJson, beforeJson: before, kind: 'modify', path: 'quonfig.json'}])
    expect(JSON.stringify(sent)).to.not.match(/qf1-priv-/)
  })

  it('rotate abort: one modify of quonfig.json that drops the pending key', async () => {
    const before = twoKeys()
    const {afterJson} = planRotateAbort(before, KS)
    await pushWorkspaceFiles(
      {
        files: [{afterJson, path: 'quonfig.json'}],
        message: abortMessage(),
        orgSlug: 'acme',
        snapshot: snapshotOf(before),
        workspaceId: WS,
      },
      push,
    )
    expect(sent).to.have.length(1)
    expect(sent[0].message).to.equal(abortMessage().text)
  })

  type Mutation = (d: any) => void
  const startCases: Array<[string, string, Mutation]> = [
    [
      'the pending key first (it would become the write key)',
      oneKey(),
      (d) => {
        d.secrets.keysets[KS].publicKeys = [b.publicEntry, a.publicEntry]
      },
    ],
    [
      'another pending key than the message names',
      oneKey(),
      (d) => {
        d.secrets.keysets[KS].publicKeys = [a.publicEntry, other.publicEntry]
      },
    ],
    [
      'the write key replaced',
      oneKey(),
      (d) => {
        d.secrets.keysets[KS].publicKeys = [other.publicEntry, b.publicEntry]
      },
    ],
    ['three keys', oneKey(), (d) => d.secrets.keysets[KS].publicKeys.push(other.publicEntry)],
    [
      'no change to publicKeys',
      oneKey(),
      (d) => {
        d.secrets.keysets[KS].publicKeys = [a.publicEntry]
      },
    ],
    [
      'an extra member on the keyset',
      oneKey(),
      (d) => {
        d.secrets.keysets[KS].note = 'x'
      },
    ],
    [
      'a change to another keyset',
      oneKey(),
      (d) => {
        d.secrets.keysets.QUONFIG_KEYSET.publicKeys = [b.publicEntry]
      },
    ],
    [
      'a change outside secrets',
      oneKey(),
      (d) => {
        d.environments = ['production']
      },
    ],
    ['the keyset removed', oneKey(), (d) => delete d.secrets.keysets[KS]],
  ]
  for (const [label, before, mutate] of startCases) {
    it(`rotate start refuses a write with ${label}`, async () => {
      const doc = JSON.parse(appendPendingKey(before, KS, b.publicEntry))
      mutate(doc)
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson: JSON.stringify(doc, null, 2), path: 'quonfig.json'}],
            message: startMessage(),
            orgSlug: 'acme',
            snapshot: snapshotOf(before),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(error.code).to.equal('invalid_input')
      expect(error.message).to.contain('the commit message does not describe this write')
      expect(sent).to.deep.equal([])
    })
  }

  it('rotate start refuses when the snapshot does not hold exactly [current] (already pending)', async () => {
    const before = twoKeys()
    const doc = JSON.parse(before)
    const error = await failure(
      pushWorkspaceFiles(
        {
          files: [{afterJson: JSON.stringify(doc, null, 2), path: 'quonfig.json'}],
          message: startMessage(),
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        push,
      ),
    )
    expect(error.message).to.contain('the commit message does not describe this write')
    expect(sent).to.deep.equal([])
  })

  const abortCases: Array<[string, Mutation]> = [
    [
      'the write key removed instead',
      (d) => {
        d.secrets.keysets[KS].publicKeys = [b.publicEntry]
      },
    ],
    [
      'both keys removed',
      (d) => {
        d.secrets.keysets[KS].publicKeys = []
      },
    ],
    [
      'no change to publicKeys',
      (d) => {
        d.secrets.keysets[KS].publicKeys = [a.publicEntry, b.publicEntry]
      },
    ],
    [
      'another key put in',
      (d) => {
        d.secrets.keysets[KS].publicKeys = [other.publicEntry]
      },
    ],
    [
      'an extra member on the keyset',
      (d) => {
        d.secrets.keysets[KS].note = 'x'
      },
    ],
    ['a change to another keyset', (d) => delete d.secrets.keysets.QUONFIG_KEYSET],
    [
      'a change outside secrets',
      (d) => {
        d.workspace = 'other'
      },
    ],
  ]
  for (const [label, mutate] of abortCases) {
    it(`rotate abort refuses a write with ${label}`, async () => {
      const before = twoKeys()
      const doc = JSON.parse(planRotateAbort(before, KS).afterJson)
      mutate(doc)
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson: JSON.stringify(doc, null, 2), path: 'quonfig.json'}],
            message: abortMessage(),
            orgSlug: 'acme',
            snapshot: snapshotOf(before),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(error.code).to.be.oneOf(['invalid_input', 'refused'])
      expect(sent).to.deep.equal([])
    })
  }

  it('rotate abort refuses when the snapshot holds only [current]', async () => {
    const before = oneKey()
    const error = await failure(
      pushWorkspaceFiles(
        {
          files: [{afterJson: before, path: 'quonfig.json'}],
          message: abortMessage(),
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        push,
      ),
    )
    expect(error.message).to.contain('the commit message does not describe this write')
    expect(sent).to.deep.equal([])
  })

  it('a rotate message refuses any other file in the write', async () => {
    const before = oneKey()
    const error = await failure(
      pushWorkspaceFiles(
        {
          files: [
            {afterJson: appendPendingKey(before, KS, b.publicEntry), path: 'quonfig.json'},
            {delete: true, path: 'secrets/x.json'},
          ],
          message: startMessage(),
          orgSlug: 'acme',
          snapshot: snapshotOf(before, new Map([['secrets/x.json', '{}']])),
          workspaceId: WS,
        },
        push,
      ),
    )
    expect(error.code).to.equal('invalid_input')
    expect(sent).to.deep.equal([])
  })

  it('a create-keyset message cannot carry a rotate write, nor a rotate message a create', async () => {
    const before = oneKey()
    const createMsg = keysetCommitMessage({keyset: KS, publicKey: b.publicEntry, verb: 'create-keyset'})
    const e1 = await failure(
      pushWorkspaceFiles(
        {
          files: [{afterJson: appendPendingKey(before, KS, b.publicEntry), path: 'quonfig.json'}],
          message: createMsg,
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        push,
      ),
    )
    expect(e1.code).to.equal('invalid_input')
    expect(sent).to.deep.equal([])

    const e2 = await failure(
      pushWorkspaceFiles(
        {
          files: [{afterJson: addKeysetToManifest(before, 'QUONFIG_KEYSET_NEW', b.publicEntry), path: 'quonfig.json'}],
          message: startMessage(),
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        push,
      ),
    )
    expect(e2.code).to.equal('invalid_input')
    expect(sent).to.deep.equal([])
  })

  it('an unknown result of a rotate write points at qfg keyset status', async () => {
    const before = oneKey()
    const error = await failure(
      pushWorkspaceFiles(
        {
          files: [{afterJson: appendPendingKey(before, KS, b.publicEntry), path: 'quonfig.json'}],
          message: startMessage(),
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        async () => {
          throw new Error('fetch failed: socket hang up')
        },
      ),
    )
    expect(error.code).to.equal('unknown_result')
    expect(error.message).to.contain('qfg keyset status')
  })
})
