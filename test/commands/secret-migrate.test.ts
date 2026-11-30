/**
 * `qfg secret migrate` end to end (bead qfg-8seuf.6), against a real file://
 * workspace repo in the OLD secret format (two old keys, generated at run
 * time) handed out by a faked `gitea/token`, with `configs.push` captured:
 *   - a dry run writes nothing;
 *   - `--apply` writes ONE commit that adds only `secrets/` files;
 *   - the result passes qfg-verify (the temporary duplicate-key exception)
 *     and the qf1 reader returns what the old reader returns on the original;
 *   - `--cleanup` deletes the old copies and the key config in ONE commit,
 *     and refuses while a twin is missing;
 *   - no plaintext and no old key in any output, error, request body, commit
 *     message or leftover temp directory.
 */
import {expect, test} from '@oclif/test'
import {HttpResponse, http} from 'msw'
import {setupServer} from 'msw/node'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {pathToFileURL} from 'node:url'

import SecretMigrate from '../../src/commands/secret/migrate.js'
import {planMigration} from '../../src/secrets/migrate-plan.js'
import {decrypt as decryptQf1} from '../../src/secrets/qf1.js'
import {decrypt as decryptOld} from '../../src/util/encryption.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {validateWorkspace} from '../../src/verify/validate.js'
import {
  KEY_CONFIG,
  MAP,
  OLD_DEV_VAR,
  OLD_ENV,
  OLD_PROD_VAR,
  SENTINELS,
  keysets,
  oldKeys,
  oldWorkspace,
} from '../secrets/migrate-fixtures.js'
import {bareWorkspaceRepo, tmpDir} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {getApiBase} from '../test-domain-helper.js'

type Recorded = {body: any; url: string}
const state: {push: {body: unknown; status: number}; repoHead: string; repoUrl: string; requests: Recorded[]} = {
  push: {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200},
  repoHead: '',
  repoUrl: '',
  requests: [],
}

let root: string | undefined
let lastFiles: Record<string, string> = {}
function workspace(files: Record<string, string>): void {
  lastFiles = files
  root ??= tmpDir('qfg-secret-migrate-')
  const repo = bareWorkspaceRepo(fs.mkdtempSync(path.join(root, 'ws-')), files)
  state.repoUrl = pathToFileURL(repo.bare).href
  state.repoHead = repo.headSha
}

const pushes = () => state.requests.filter((r) => r.url.endsWith('/api/v1/configs/push')).map((r) => r.body.json)
const api = getApiBase()
const record = async (request: Request) => {
  const text = await request.text()
  state.requests.push({body: text ? JSON.parse(text) : undefined, url: request.url})
}

const server = setupServer(
  http.post(`${api}/api/v1/gitea/token`, async ({request}) => {
    await record(request)
    return HttpResponse.json({
      json: {
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        repoUrl: state.repoUrl,
        token: 'fake-read-token',
        workspaceId: 'workspace-123',
        workspaceSlug: 'test-workspace',
      },
    })
  }),
  http.post(`${api}/api/v1/configs/push`, async ({request}) => {
    await record(request)
    return HttpResponse.json(state.push.body as never, {status: state.push.status})
  }),
  http.post(`${api}/api/v1/:family/:action`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {message: 'route not faked in secret migrate tests'}}, {status: 500})
  }),
)

const MAP_ARGS = [`--map=${OLD_DEV_VAR}=QUONFIG_KEYSET`, `--map=${OLD_PROD_VAR}=QUONFIG_KEYSET_PROD`]
const PLAIN = '--plain-keyset=QUONFIG_KEYSET_PLAIN'
const PRIVATE_ENV = {
  QUONFIG_KEYSET: keysets.dev.privateEntry,
  QUONFIG_KEYSET_PLAIN: keysets.plain.privateEntry,
  QUONFIG_KEYSET_PROD: keysets.prod.privateEntry,
}
const snapshotDirs = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((d) => d.startsWith('qfg-secret-snapshot-'))
    .sort()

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

/** The workspace as it is after the --apply commit: the pushed files added. */
function applied(): Record<string, string> {
  const files = {...lastFiles}
  for (const f of pushes()[0].files as Array<{afterJson: string; path: string}>) files[f.path] = f.afterJson
  return files
}

/**
 * No plaintext, old key or private key in the given texts or in any request.
 * A configs.push delete must carry the deleted file's stored text as
 * `beforeJson` (the server requires it); for the --cleanup deletes that is
 * the old configs/ copy as the server already stores it (a plaintext value
 * our-config keeps there included), so those fields are checked to be
 * exactly the stored text and left out of the scan.
 */
const leakCheck = (...texts: string[]) => {
  const requests = JSON.parse(JSON.stringify(state.requests), (k, v) => (k === 'beforeJson' ? '<stored>' : v))
  const all = [...texts, JSON.stringify(requests)].join('\n')
  for (const s of SENTINELS) expect(all).to.not.contain(s)
  expect(all).to.not.match(/qf1-priv-/)
}

describe('qfg secret migrate (qfg-8seuf.6)', function () {
  this.timeout(60_000)
  let dirsBefore: string[] = []
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => {
    state.requests = []
    state.push = {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200}
    workspace(oldWorkspace())
    dirsBefore = snapshotDirs()
  })
  afterEach(() => {
    expect(snapshotDirs(), 'no snapshot directory is left behind').to.deep.equal(dirsBefore)
    server.resetHandlers()
    resetClientCache()
  })
  after(() => {
    server.close()
    cleanupTestAuth()
    if (root) fs.rmSync(root, {force: true, maxRetries: 3, recursive: true})
  })

  test
    .env(OLD_ENV)
    .stdout()
    .stderr()
    .command(['secret migrate', ...MAP_ARGS, PLAIN])
    .it('a dry run shows the per-config table and writes nothing', (ctx) => {
      expect(pushes()).to.deep.equal([])
      expect(ctx.stdout).to.match(/svc\.api-key\s+default\s+0\s+QFG_TEST_OLD_KEY_DEV\s+QUONFIG_KEYSET [\da-f]{8}/)
      expect(ctx.stdout).to.match(/svc\.api-key\s+production\s+1\s+QFG_TEST_OLD_KEY_PROD\s+QUONFIG_KEYSET_PROD/)
      expect(ctx.stdout).to.match(/svc\.mirror-token\s+default\s+0\s+plaintext\s+QUONFIG_KEYSET_PLAIN/)
      expect(ctx.stdout).to.contain('Dry run: nothing was written.')
      expect(ctx.stdout).to.contain('--apply')
      leakCheck(ctx.stdout, ctx.stderr)
    })

  test
    .env(OLD_ENV)
    .stdout()
    .stderr()
    .command(['secret migrate', ...MAP_ARGS, PLAIN, '--apply'])
    .it('--apply writes one commit that only adds secrets/ files, locked to HEAD', (ctx) => {
      expect(pushes()).to.have.length(1)
      const push = pushes()[0]
      expect(push.expectedSha).to.equal(state.repoHead)
      expect(push.message).to.equal('qfg: secret migrate: add secrets/ copies of 2 old-format secrets')
      expect(push.files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
        ['add', 'secrets/svc.api-key.json'],
        ['add', 'secrets/svc.mirror-token.json'],
      ])
      expect(ctx.stdout).to.contain(`Added 2 secrets/ files (commit ${'c'.repeat(40)})`)
      expect(ctx.stdout).to.contain('qfg secret migrate --cleanup')
      leakCheck(ctx.stdout, ctx.stderr)

      // The result passes qfg-verify (the temporary duplicate-key exception) ...
      const dir = tmpDir('qfg-migrated-')
      try {
        for (const [p, text] of Object.entries(applied())) {
          fs.mkdirSync(path.dirname(path.join(dir, p)), {recursive: true})
          fs.writeFileSync(path.join(dir, p), text)
        }

        const result = validateWorkspace(dir, {validateValues: true})
        expect(result.issues.filter((i) => i.severity === 'error')).to.deep.equal([])
      } finally {
        fs.rmSync(dir, {force: true, recursive: true})
      }

      // ... and a new reader gets what an old reader got from the original.
      const env = {
        QUONFIG_KEYSET: keysets.dev.privateEntry,
        QUONFIG_KEYSET_PLAIN: keysets.plain.privateEntry,
        QUONFIG_KEYSET_PROD: keysets.prod.privateEntry,
      }
      const original = lastFiles
      for (const f of push.files as Array<{afterJson: string; path: string}>) {
        const after = JSON.parse(f.afterJson)
        const before = JSON.parse(original[f.path.replace(/^secrets\//, 'configs/')])
        const flat = (d: any) => [
          ...d.default.rules.map((r: any) => r.value),
          ...d.environments.flatMap((e: any) => e.rules.map((r: any) => r.value)),
        ]
        const oldPlain = flat(before).map((v: any) => (v.decryptWith ? openOld(v.value) : v.value))
        expect(flat(after).map((v: any) => decryptQf1(v.value, env))).to.deep.equal(oldPlain)
      }
    })

  test
    .env(OLD_ENV)
    .stdout()
    .stderr()
    .command(['secret migrate', ...MAP_ARGS, PLAIN, '--apply', '--json'])
    .it('--json lists each value with its keyset and key fingerprint, never a value', (ctx) => {
      const out = JSON.parse(ctx.stdout)
      expect(out).to.deep.include({applied: true, commitSha: 'c'.repeat(40)})
      expect(out.configs.map((c: {key: string}) => c.key)).to.deep.equal(['svc.api-key', 'svc.mirror-token'])
      expect(out.configs[0].values[0]).to.deep.equal({
        from: OLD_DEV_VAR,
        keyFingerprint: keysets.dev.fingerprint,
        keyset: 'QUONFIG_KEYSET',
        rule: 0,
        scope: 'default',
      })
      leakCheck(ctx.stdout, ctx.stderr)
    })

  test
    .env({[OLD_DEV_VAR]: oldKeys.dev, [OLD_PROD_VAR]: undefined})
    .stdout()
    .stderr()
    .command(['secret migrate', ...MAP_ARGS, PLAIN, '--apply'])
    .catch((error) => {
      expect(error.message).to.contain('Cannot migrate: nothing was written.')
      expect(error.message).to.contain('svc.api-key production rule 0: no old key on this machine opens it')
      leakCheck(error.message)
    })
    .it('refuses before writing when a held key cannot open a value', () => {
      expect(pushes()).to.deep.equal([])
    })

  test
    .env(OLD_ENV)
    .stdout()
    .stderr()
    .command(['secret migrate', PLAIN])
    .catch((error) => expect(error.message).to.contain('--map OLD_ENV_VAR=QUONFIG_KEYSET_NAME is required'))
    .it('needs --map', () => {
      expect(state.requests).to.deep.equal([])
    })

  test
    .env(OLD_ENV)
    .stdout()
    .stderr()
    .do(() => {
      state.push = {
        body: {json: {message: 'Path not allowed by push allow-list: secrets/svc.api-key.json'}},
        status: 400,
      }
    })
    .command(['secret migrate', ...MAP_ARGS, PLAIN, '--apply'])
    .catch((error) => {
      expect(error.message).to.match(/^Cannot migrate: /)
      leakCheck(error.message)
    })
    .it('a refused push is reported without a value')

  describe('--cleanup', () => {
    /** The workspace after --apply, built by the planner the command uses. */
    const migrated = () => {
      const files = oldWorkspace()
      const plan = planMigration(
        {
          documents: new Map(Object.entries(files).filter(([p]) => p !== 'quonfig.json')),
          quonfigJson: files['quonfig.json'],
        },
        {env: OLD_ENV, map: MAP, plainKeyset: 'QUONFIG_KEYSET_PLAIN'},
      )
      for (const f of plan.files) files[f.path] = f.afterJson
      return files
    }

    test
      .stdout()
      .stderr()
      .do(() => workspace(migrated()))
      .command(['secret migrate', '--cleanup'])
      .it('a dry run lists the old copies and the key config, and writes nothing', (ctx) => {
        expect(pushes()).to.deep.equal([])
        expect(ctx.stdout).to.contain('configs/svc.api-key.json')
        expect(ctx.stdout).to.contain(`configs/${KEY_CONFIG}.json`)
        expect(ctx.stdout).to.contain('Dry run: nothing was written.')
        leakCheck(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => workspace(migrated()))
      .command(['secret migrate', '--cleanup', '--apply'])
      .it('--cleanup --apply deletes them in one commit', (ctx) => {
        expect(pushes()).to.have.length(1)
        expect(pushes()[0].message).to.equal('qfg: secret migrate --cleanup: delete 3 old-format configs/ files')
        expect(pushes()[0].files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
          ['delete', 'configs/svc.api-key.json'],
          ['delete', 'configs/svc.mirror-token.json'],
          ['delete', `configs/${KEY_CONFIG}.json`],
        ])
        expect(ctx.stdout).to.contain(`Deleted 3 old-format configs/ files (commit ${'c'.repeat(40)})`)
        expect(ctx.stdout).to.match(/^Deleted:\n {2}configs\/svc\.api-key\.json /m)
        const stored = lastFiles
        for (const f of pushes()[0].files as Array<{beforeJson: string; path: string}>) {
          expect(f.beforeJson).to.equal(stored[f.path])
        }
        leakCheck(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => workspace(oldWorkspace()))
      .command(['secret migrate', '--cleanup', '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('Cannot clean up: nothing was deleted.')
        expect(error.message).to.contain(
          'configs/svc.api-key.json holds old-format values but has no secrets/svc.api-key.json',
        )
      })
      .it('refuses while a twin is missing', () => {
        expect(pushes()).to.deep.equal([])
      })

    test
      .env({...OLD_ENV, ...PRIVATE_ENV})
      .stdout()
      .stderr()
      .do(() => workspace(migrated()))
      .command(['secret migrate', '--cleanup', ...MAP_ARGS])
      .it('--cleanup with the --map old keys and the private keys compares every value', (ctx) => {
        expect(pushes()).to.deep.equal([])
        expect(ctx.stdout).to.contain('Decrypt check: 5 values match their configs/ copy.')
        expect(ctx.stdout).to.not.contain('skipped')
        leakCheck(ctx.stdout, ctx.stderr)
      })

    test
      .env({...OLD_ENV, QUONFIG_KEYSET: undefined, QUONFIG_KEYSET_PLAIN: undefined, QUONFIG_KEYSET_PROD: undefined})
      .stdout()
      .stderr()
      .do(() => workspace(migrated()))
      .command(['secret migrate', '--cleanup', ...MAP_ARGS])
      .it('--cleanup says, by keyset name, which decrypt checks it skipped', (ctx) => {
        expect(ctx.stdout).to.contain(
          'Decrypt check skipped for 1 value on QUONFIG_KEYSET: its private key is not on this machine',
        )
        expect(ctx.stdout).to.contain('QUONFIG_KEYSET_PROD: its private key is not on this machine')
        leakCheck(ctx.stdout, ctx.stderr)
      })

    test
      .env({...PRIVATE_ENV, [OLD_DEV_VAR]: undefined, [OLD_PROD_VAR]: undefined})
      .stdout()
      .stderr()
      .do(() => workspace(migrated()))
      .command(['secret migrate', '--cleanup', ...MAP_ARGS])
      .it('--cleanup names the unset --map env vars when it skips the old-copy check', (ctx) => {
        expect(ctx.stdout).to.contain(
          `Decrypt check skipped for 4 values: no --map old key on this machine opens the configs/ copy (not set: ${OLD_DEV_VAR}, ${OLD_PROD_VAR}).`,
        )
        leakCheck(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        const files = migrated()
        files['secrets/svc.api-key.json'] = JSON.stringify({
          key: 'svc.api-key',
          type: 'secret',
          valueType: 'string',
          default: {rules: []},
          environments: [],
        })
        workspace(files)
      })
      .command(['secret migrate', '--cleanup', '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('Cannot clean up: nothing was deleted.')
        expect(error.message).to.contain(
          'configs/svc.api-key.json: secrets/svc.api-key.json does not hold it: it has no qf1 value at default rule 0',
        )
      })
      .it('refuses a stub secrets/ twin', () => {
        expect(pushes()).to.deep.equal([])
      })

    test
      .stdout()
      .stderr()
      .command(['secret migrate', '--cleanup', '--plain-keyset=QUONFIG_KEYSET'])
      .catch((error) => expect(error.message).to.contain('--cleanup takes no --plain-keyset'))
      .it('--cleanup takes no --plain-keyset', () => {
        expect(state.requests).to.deep.equal([])
      })
  })
})

describe('qfg secret migrate --help (qfg-8seuf D6)', () => {
  it('says the wire serves only secrets/ and only old datadir readers still see the configs/ copy', () => {
    const text = SecretMigrate.description.replaceAll('\n', ' ')
    expect(text).to.not.include('keep reading it')
    expect(text).to.include(
      'The configs/ copy is left as it is until --cleanup. Over the wire, api-delivery serves only the secrets/ copy, ' +
        'so an SDK older than the minimum version gets the raw qf1: text as the value; only SDKs older than the ' +
        'minimum version that read a local config directory (datadir) still read the configs/ copy.',
    )
  })
})
