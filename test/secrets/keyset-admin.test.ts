/**
 * `qfg secret create-keyset` planning and its commit (bead qfg-mol-5l7.1):
 * the keyset name follows spec 2 and an invalid name is never echoed; an
 * existing keyset is refused; the new keyset is added to `quonfig.json`
 * with exactly one public key and nothing else changes; the writer accepts
 * the change only with a message from `keysetCommitMessage` that names the
 * keyset and the key's fingerprint, never a private key. Keys are minted at
 * run time.
 */
import {expect} from 'chai'

import type {ConfigPushInput} from '../../src/push/run-push.js'

import {KeysetCommandError, addKeysetToManifest, checkNewKeysetName} from '../../src/secrets/keyset-admin.js'
import {
  SecretWriteError,
  keysetCommitMessage,
  migrateCommitMessage,
  pushWorkspaceFiles,
} from '../../src/secrets/write-secret.js'
import {quonfigJson, testKey} from './plumbing-fixtures.js'

const PATTERN = '^QUONFIG_KEYSET(_[A-Z0-9]+)*$'
const HEAD = 'a'.repeat(40)
const WS = '00000000-0000-4000-8000-000000000001'
const existing = testKey()
const fresh = testKey()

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

describe('create-keyset planning (qfg-mol-5l7.1)', () => {
  describe('checkNewKeysetName', () => {
    for (const name of ['QUONFIG_KEYSET', 'QUONFIG_KEYSET_PROD', 'QUONFIG_KEYSET_CI_2']) {
      it(`accepts ${name}`, () => {
        expect(checkNewKeysetName(name)).to.equal(name)
      })
    }

    for (const name of [
      'HOME',
      'AWS_SECRET_ACCESS_KEY',
      'QUONFIG_KEYSETX',
      'QUONFIG_KEYSET_',
      'QUONFIG_KEYSET__A',
      'QUONFIG_KEYSET_prod',
      'quonfig_keyset',
      '',
      'QUONFIG_KEYSET_TEST\n',
      `qf1-priv-${'F'.repeat(43)}`, // shaped like a private entry, built at run time
    ]) {
      it(`refuses ${JSON.stringify(name)} by length and pattern only, never echoing it`, () => {
        const error = thrown(() => checkNewKeysetName(name))
        expect(error).to.be.instanceOf(KeysetCommandError)
        expect(error.message).to.equal(`keyset name (${name.length} characters) does not match ${PATTERN}`)
        if (name.length > 0) expect(error.message).to.not.contain(name.trim())
      })
    }
  })

  describe('addKeysetToManifest', () => {
    it('adds secrets.keysets.<NAME> with one public key when quonfig.json has no secrets', () => {
      const before = quonfigJson()
      const after = addKeysetToManifest(before, 'QUONFIG_KEYSET', fresh.publicEntry)
      const doc = JSON.parse(after)
      expect(doc.secrets).to.deep.equal({keysets: {QUONFIG_KEYSET: {publicKeys: [fresh.publicEntry]}}})
      delete doc.secrets
      expect(doc).to.deep.equal(JSON.parse(before))
    })

    it('appends a keyset after the existing ones and leaves them unchanged', () => {
      const before = quonfigJson({QUONFIG_KEYSET: {publicKeys: [existing.publicEntry]}})
      const after = JSON.parse(addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry))
      expect(Object.keys(after.secrets.keysets)).to.deep.equal(['QUONFIG_KEYSET', 'QUONFIG_KEYSET_PROD'])
      expect(after.secrets.keysets.QUONFIG_KEYSET).to.deep.equal({publicKeys: [existing.publicEntry]})
      expect(after.secrets.keysets.QUONFIG_KEYSET_PROD).to.deep.equal({publicKeys: [fresh.publicEntry]})
    })

    it('keeps two-space indentation and the trailing newline (or its absence)', () => {
      const plain = quonfigJson()
      expect(addKeysetToManifest(plain, 'QUONFIG_KEYSET', fresh.publicEntry)).to.match(/^{\n {2}"/)
      expect(addKeysetToManifest(plain, 'QUONFIG_KEYSET', fresh.publicEntry).endsWith('\n')).to.equal(false)
      expect(addKeysetToManifest(`${plain}\n`, 'QUONFIG_KEYSET', fresh.publicEntry).endsWith('}\n')).to.equal(true)
    })

    // Fix round item 2: never silently change anything but the added keyset.
    for (const [label, text] of [
      ['four-space indentation', JSON.stringify({environments: ['production'], workspace: 'w'}, null, 4)],
      ['compact JSON', JSON.stringify({environments: ['production'], workspace: 'w'})],
      ['a number JavaScript cannot hold exactly', '{\n  "workspace": "w",\n  "big": 12345678901234567890\n}'],
      ['a duplicate member', '{\n  "workspace": "w",\n  "workspace": "x"\n}'],
      ['two trailing newlines', `${JSON.stringify({workspace: 'w'}, null, 2)}\n\n`],
      ['CRLF line endings', JSON.stringify({workspace: 'w'}, null, 2).replaceAll('\n', '\r\n')],
    ] as const) {
      it(`refuses a quonfig.json not in the canonical layout: ${label}`, () => {
        const error = thrown(() => addKeysetToManifest(text, 'QUONFIG_KEYSET', fresh.publicEntry))
        expect(error).to.be.instanceOf(KeysetCommandError)
        expect(error.message).to.contain('quonfig.json is not in the layout Quonfig writes')
      })
    }

    it('accepts the canonical layout with and without one trailing newline', () => {
      const canonical = JSON.stringify({environments: ['development', 'production'], workspace: 'acme/app'}, null, 2)
      for (const text of [canonical, `${canonical}\n`]) {
        const after = addKeysetToManifest(text, 'QUONFIG_KEYSET', fresh.publicEntry)
        expect(after.startsWith(canonical.slice(0, -2))).to.equal(true)
      }
    })

    it('refuses a keyset that already exists, pointing at add-key', () => {
      const before = quonfigJson({QUONFIG_KEYSET_PROD: {publicKeys: [existing.publicEntry]}})
      const error = thrown(() => addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('QUONFIG_KEYSET_PROD already exists in quonfig.json')
      expect(error.message).to.contain('qfg secret add-key')
      expect(error.message).to.not.contain(fresh.publicEntry)
    })

    it('refuses a missing quonfig.json', () => {
      const error = thrown(() => addKeysetToManifest(undefined, 'QUONFIG_KEYSET', fresh.publicEntry))
      expect(error).to.be.instanceOf(KeysetCommandError)
      expect(error.message).to.contain('quonfig.json is missing')
    })

    for (const [label, text] of [
      ['not JSON', '{'],
      ['not an object', '[]'],
      ['secrets not an object', JSON.stringify({secrets: 'x', workspace: 'w'})],
      ['keysets not an object', JSON.stringify({secrets: {keysets: []}, workspace: 'w'})],
    ] as const) {
      it(`refuses quonfig.json whose ${label}`, () => {
        const error = thrown(() => addKeysetToManifest(text, 'QUONFIG_KEYSET', fresh.publicEntry))
        expect(error).to.be.instanceOf(KeysetCommandError)
        expect(error.message).to.contain('quonfig.json')
      })
    }
  })

  describe('the create-keyset commit', () => {
    let sent: ConfigPushInput[]
    const push = async (body: ConfigPushInput) => {
      sent.push(body)
      return {commitSha: 'c'.repeat(40), kind: 'success' as const}
    }

    const snapshotOf = (manifest: string) => ({
      documents: () => new Map<string, string>(),
      headSha: HEAD,
      readFile: (p: string) => (p === 'quonfig.json' ? manifest : undefined),
    })

    beforeEach(() => {
      sent = []
    })

    it('names the keyset and the public key fingerprint, nothing else', () => {
      const message = keysetCommitMessage({
        keyset: 'QUONFIG_KEYSET_PROD',
        publicKey: fresh.publicEntry,
        verb: 'create-keyset',
      })
      expect(message.text).to.equal(`qfg: secret create-keyset QUONFIG_KEYSET_PROD with key ${fresh.fingerprint}`)
    })

    it('refuses an invalid keyset name or a private key entry as the public key', () => {
      expect(() => keysetCommitMessage({keyset: 'HOME', publicKey: fresh.publicEntry, verb: 'create-keyset'})).to.throw(
        SecretWriteError,
        /invalid keyset name/,
      )
      const error = thrown(() =>
        keysetCommitMessage({keyset: 'QUONFIG_KEYSET', publicKey: fresh.privateEntry, verb: 'create-keyset'}),
      )
      expect(error.message).to.contain('not a public key entry')
      expect(error.message).to.not.contain(fresh.privateEntry)
    })

    it('writes quonfig.json as one modify, locked to HEAD', async () => {
      const before = quonfigJson({QUONFIG_KEYSET: {publicKeys: [existing.publicEntry]}})
      const afterJson = addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry)
      await pushWorkspaceFiles(
        {
          files: [{afterJson, path: 'quonfig.json'}],
          message: keysetCommitMessage({
            keyset: 'QUONFIG_KEYSET_PROD',
            publicKey: fresh.publicEntry,
            verb: 'create-keyset',
          }),
          orgSlug: 'acme',
          snapshot: snapshotOf(before),
          workspaceId: WS,
        },
        push,
      )
      expect(sent).to.have.length(1)
      expect(sent[0].expectedSha).to.equal(HEAD)
      expect(sent[0].files).to.deep.equal([{afterJson, beforeJson: before, kind: 'modify', path: 'quonfig.json'}])
      expect(JSON.stringify(sent)).to.not.contain(fresh.privateEntry)
      expect(JSON.stringify(sent)).to.not.match(/qf1-priv-/)
    })

    const message = () =>
      keysetCommitMessage({keyset: 'QUONFIG_KEYSET_PROD', publicKey: fresh.publicEntry, verb: 'create-keyset'})
    const before = quonfigJson({QUONFIG_KEYSET: {publicKeys: [existing.publicEntry]}})
    const good = () => JSON.parse(addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry))
    for (const [label, mutate] of [
      [
        'another public key than the message names',
        (d: any) => {
          d.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys = [existing.publicEntry]
        },
      ],
      ['two public keys', (d: any) => d.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys.push(existing.publicEntry)],
      [
        'an extra member on the keyset',
        (d: any) => {
          d.secrets.keysets.QUONFIG_KEYSET_PROD.note = 'x'
        },
      ],
      [
        'a change to another keyset',
        (d: any) => {
          d.secrets.keysets.QUONFIG_KEYSET.publicKeys = [fresh.publicEntry]
        },
      ],
      [
        'a change outside secrets',
        (d: any) => {
          d.environments = ['production']
        },
      ],
      ['no new keyset at all', (d: any) => delete d.secrets.keysets.QUONFIG_KEYSET_PROD],
    ] as const) {
      it(`refuses a quonfig.json write with ${label}`, async () => {
        const doc = good()
        mutate(doc)
        const error = await failure(
          pushWorkspaceFiles(
            {
              files: [{afterJson: JSON.stringify(doc, null, 2), path: 'quonfig.json'}],
              message: message(),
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

    it('refuses a keyset that already exists in the snapshot', async () => {
      const already = quonfigJson({QUONFIG_KEYSET_PROD: {publicKeys: [existing.publicEntry]}})
      const doc = JSON.parse(already)
      doc.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys = [fresh.publicEntry]
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson: JSON.stringify(doc, null, 2), path: 'quonfig.json'}],
            message: message(),
            orgSlug: 'acme',
            snapshot: snapshotOf(already),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(error.message).to.contain('already')
      expect(sent).to.deep.equal([])
    })

    it('refuses any other file with a create-keyset message', async () => {
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [
              {afterJson: addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry), path: 'quonfig.json'},
              {delete: true, path: 'secrets/x.json'},
            ],
            message: message(),
            orgSlug: 'acme',
            snapshot: snapshotOf(before),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(error.code).to.equal('invalid_input')
      expect(sent).to.deep.equal([])
    })

    it('a migrate message cannot carry a quonfig.json write', async () => {
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [
              {afterJson: addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry), path: 'quonfig.json'},
            ],
            message: migrateCommitMessage({keys: ['a'], verb: 'migrate'}),
            orgSlug: 'acme',
            snapshot: snapshotOf(before),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(error.code).to.equal('invalid_input')
      expect(sent).to.deep.equal([])
    })

    it('an unknown result points at qfg secret status', async () => {
      const afterJson = addKeysetToManifest(before, 'QUONFIG_KEYSET_PROD', fresh.publicEntry)
      const error = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson, path: 'quonfig.json'}],
            message: message(),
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
      expect(error.message).to.contain('qfg secret status')
    })
  })
})
