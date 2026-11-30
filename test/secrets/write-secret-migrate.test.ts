/**
 * The two multi-file writes of `qfg secret migrate` (bead qfg-8seuf.6): one
 * commit adding the `secrets/` copies, and one `--cleanup` commit deleting
 * the old `configs/` copies and the key config. The writer accepts each only
 * with a message from `migrateCommitMessage` that lists exactly the files
 * written, with the right kind; the push hook's validator runs on the tree
 * each commit would create (the temporary duplicate-key exception applies).
 */
import {expect} from 'chai'

import type {ConfigPushInput} from '../../src/push/run-push.js'

import {planCleanup, planMigration} from '../../src/secrets/migrate-plan.js'
import {
  SecretWriteError,
  migrateCommitMessage,
  pushWorkspaceFiles,
  secretCommitMessage,
} from '../../src/secrets/write-secret.js'
import {KEY_CONFIG, MAP, OLD_ENV, SENTINELS, oldWorkspace} from './migrate-fixtures.js'

const HEAD = 'a'.repeat(40)
const WS = '00000000-0000-4000-8000-000000000001'

function snapshotOf(files: Record<string, string>) {
  const map = new Map(Object.entries(files))
  return {
    documents: () => new Map([...map].filter(([p]) => p !== 'quonfig.json')),
    headSha: HEAD,
    readFile: (p: string) => map.get(p),
  }
}

const plannedFiles = () =>
  planMigration(
    {
      documents: new Map(Object.entries(oldWorkspace()).filter(([p]) => p !== 'quonfig.json')),
      quonfigJson: oldWorkspace()['quonfig.json'],
    },
    {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
  ).files

async function failure(p: Promise<unknown>): Promise<SecretWriteError> {
  try {
    await p
  } catch (error) {
    if (error instanceof SecretWriteError) return error
    throw error
  }

  return expect.fail('expected a SecretWriteError')
}

describe('migrate writes (qfg-8seuf.6)', () => {
  let sent: ConfigPushInput[]
  const push = async (body: ConfigPushInput) => {
    sent.push(body)
    return {commitSha: 'c'.repeat(40), kind: 'success' as const}
  }

  beforeEach(() => {
    sent = []
  })

  describe('--apply: one commit adding the secrets/ copies', () => {
    it('adds every planned file in one push, locked to HEAD, with the migrate message', async () => {
      const files = plannedFiles()
      const keys = files.map((f) => f.path.slice('secrets/'.length, -'.json'.length))
      const {commitSha} = await pushWorkspaceFiles(
        {
          files,
          message: migrateCommitMessage({keys, verb: 'migrate'}),
          orgSlug: 'acme',
          snapshot: snapshotOf(oldWorkspace()),
          workspaceId: WS,
        },
        push,
      )
      expect(commitSha).to.equal('c'.repeat(40))
      expect(sent).to.have.length(1)
      expect(sent[0].expectedSha).to.equal(HEAD)
      expect(sent[0].message).to.equal('qfg: secret migrate: add secrets/ copies of 2 old-format secrets')
      expect(sent[0].files.map((f) => [f.kind, f.path])).to.deep.equal([
        ['add', 'secrets/svc.api-key.json'],
        ['add', 'secrets/svc.mirror-token.json'],
      ])
      for (const s of SENTINELS) expect(JSON.stringify(sent)).to.not.contain(s)
    })

    for (const [label, mutate] of [
      ['a file the message does not list', (keys: string[]) => keys.slice(1)],
      ['a key the write does not add', (keys: string[]) => [...keys, 'svc.other']],
    ] as const) {
      it(`refuses ${label}`, async () => {
        const files = plannedFiles()
        const keys = mutate(files.map((f) => f.path.slice('secrets/'.length, -'.json'.length)))
        const error = await failure(
          pushWorkspaceFiles(
            {
              files,
              message: migrateCommitMessage({keys, verb: 'migrate'}),
              orgSlug: 'acme',
              snapshot: snapshotOf(oldWorkspace()),
              workspaceId: WS,
            },
            push,
          ),
        )
        expect(error.code).to.equal('invalid_input')
        expect(sent).to.deep.equal([])
      })
    }

    it('refuses to modify an existing secrets/ file or to write configs/ under the migrate message', async () => {
      const files = plannedFiles()
      const existing = oldWorkspace({[files[0].path]: files[0].afterJson})
      const keys = files.map((f) => f.path.slice('secrets/'.length, -'.json'.length))
      const modify = await failure(
        pushWorkspaceFiles(
          {
            files,
            message: migrateCommitMessage({keys, verb: 'migrate'}),
            orgSlug: 'acme',
            snapshot: snapshotOf(existing),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(modify.message).to.match(/changes as modify/)
      const configs = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson: '{}', path: 'configs/svc.api-key.json'}],
            message: migrateCommitMessage({keys: ['svc.api-key'], verb: 'migrate'}),
            orgSlug: 'acme',
            snapshot: snapshotOf(oldWorkspace()),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(configs.message).to.match(/is not secrets\/<key>\.json or quonfig\.json/)
      expect(sent).to.deep.equal([])
    })
  })

  describe('--cleanup: one commit deleting the old copies and the key config', () => {
    const migrated = () => oldWorkspace(Object.fromEntries(plannedFiles().map((f) => [f.path, f.afterJson])))

    it('deletes exactly the planned files in one push', async () => {
      const files = migrated()
      const {deletes} = planCleanup({documents: snapshotOf(files).documents()}, {env: OLD_ENV, map: MAP})
      await pushWorkspaceFiles(
        {
          files: deletes.map((d) => ({delete: true as const, path: d.path})),
          message: migrateCommitMessage({paths: deletes.map((d) => d.path), verb: 'cleanup'}),
          orgSlug: 'acme',
          snapshot: snapshotOf(files),
          workspaceId: WS,
        },
        push,
      )
      expect(sent).to.have.length(1)
      expect(sent[0].message).to.equal('qfg: secret migrate --cleanup: delete 3 old-format configs/ files')
      expect(sent[0].files.map((f) => [f.kind, f.path])).to.deep.equal([
        ['delete', 'configs/svc.api-key.json'],
        ['delete', 'configs/svc.mirror-token.json'],
        ['delete', `configs/${KEY_CONFIG}.json`],
      ])
    })

    it('refuses a configs/ delete under any other message, and a non-delete under the cleanup message', async () => {
      const files = migrated()
      const other = await failure(
        pushWorkspaceFiles(
          {
            files: [{delete: true, path: 'configs/svc.api-key.json'}],
            message: secretCommitMessage({key: 'svc.api-key', verb: 'delete'}),
            orgSlug: 'acme',
            snapshot: snapshotOf(files),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(other.message).to.match(/is not secrets\/<key>\.json or quonfig\.json/)
      const notDelete = await failure(
        pushWorkspaceFiles(
          {
            files: [{afterJson: '{}', path: 'configs/svc.api-key.json'}],
            message: migrateCommitMessage({paths: ['configs/svc.api-key.json'], verb: 'cleanup'}),
            orgSlug: 'acme',
            snapshot: snapshotOf(files),
            workspaceId: WS,
          },
          push,
        ),
      )
      expect(notDelete.message).to.match(/cleanup only deletes/)
      expect(sent).to.deep.equal([])
    })

    it('migrateCommitMessage validates its parts', () => {
      expect(() => migrateCommitMessage({keys: [], verb: 'migrate'})).to.throw(SecretWriteError)
      expect(() => migrateCommitMessage({keys: ['bad key'], verb: 'migrate'})).to.throw(SecretWriteError)
      expect(() => migrateCommitMessage({paths: ['configs/../x.json'], verb: 'cleanup'})).to.throw(SecretWriteError)
      expect(() => migrateCommitMessage({paths: ['secrets/x.json'], verb: 'cleanup'})).to.throw(SecretWriteError)
      expect(() => migrateCommitMessage({verb: 'other'} as never)).to.throw(SecretWriteError)
    })
  })
})
