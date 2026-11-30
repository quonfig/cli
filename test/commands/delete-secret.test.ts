/**
 * `qfg delete <secret>` (bead qfg-mol-hle PR 5, plan M2 / Q8): a secret is
 * deleted by one `configs.push` delete delta of `secrets/<key>.json`, locked
 * to the snapshot HEAD, after the same type-the-key-back confirmation as any
 * delete. `--propose` / `--cr` are refused (Q7: change requests cannot carry
 * secrets yet). The workspace repo is a real file:// bare repo handed out by
 * a faked `gitea/token`; every request is recorded. Keys are minted at run
 * time; no key literal is committed.
 */
import {expect, test} from '@oclif/test'
import {HttpResponse, http} from 'msw'
import {setupServer} from 'msw/node'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {PassThrough} from 'node:stream'
import {pathToFileURL} from 'node:url'

import {encrypt} from '../../src/secrets/qf1.js'
import {
  newSecretDocument,
  secretValue,
  serializeSecretDocument,
  setSecretScopeValue,
} from '../../src/secrets/secret-doc.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {bareWorkspaceRepo, configDoc, quonfigJson, testKey, tmpDir} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {getApiBase} from '../test-domain-helper.js'

const KEY = 'db.password'
const SECRET_FILE = `secrets/${KEY}.json`
const STORED_PLAINTEXT = 'FAKE_STORED_VALUE_DELETE_0001'
const key = testKey()

type Recorded = {body: any; url: string}
const state: {
  listed: Array<{key: string; type: string; valueType: string; version?: string}>
  /** gitea/token: a status to fail with, else a token for repoUrl. */
  tokenStatus?: number
  push: {body: unknown; status: number}
  repoHead: string
  repoUrl: string
  requests: Recorded[]
} = {
  listed: [],
  push: {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200},
  repoHead: '',
  repoUrl: '',
  requests: [],
}

let root: string | undefined

function storedSecret(k: string): string {
  const qf1 = encrypt({keyset: 'QUONFIG_KEYSET', plaintext: STORED_PLAINTEXT, recipient: key.publicEntry})
  return serializeSecretDocument(setSecretScopeValue(newSecretDocument(k), {value: secretValue(qf1)}).document)
}

/** Make `files` the workspace's main branch for the next command. */
function workspace(files: Record<string, string>): void {
  root ??= tmpDir('qfg-delete-secret-')
  const repo = bareWorkspaceRepo(fs.mkdtempSync(path.join(root, 'ws-')), files)
  state.repoUrl = pathToFileURL(repo.bare).href
  state.repoHead = repo.headSha
}

const MANIFEST = quonfigJson({QUONFIG_KEYSET: {publicKeys: [key.publicEntry]}})

function reset(): void {
  state.listed = [{key: KEY, type: 'secret', valueType: 'string', version: 'd'.repeat(40)}]
  state.push = {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200}
  state.requests = []
  state.tokenStatus = undefined
  workspace({'quonfig.json': MANIFEST, [SECRET_FILE]: storedSecret(KEY)})
}

const pushes = () => state.requests.filter((r) => r.url.endsWith('/api/v1/configs/push')).map((r) => r.body.json)
const urls = () => state.requests.map((r) => new URL(r.url).pathname)
/** Every route that writes or proposes: none may be called for a refused delete. */
const writes = () =>
  urls().filter((u) => /\/(configs\/(push|delete)|flags\/delete|logLevels\/delete|changeRequests\/.*)$/.test(u))

const api = getApiBase()
const record = async (request: Request) => {
  const text = await request.text()
  state.requests.push({body: text ? JSON.parse(text) : undefined, url: request.url})
}

const server = setupServer(
  http.post(`${api}/api/v1/metadata/list`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {configs: state.listed}})
  }),
  http.post(`${api}/api/v1/gitea/token`, async ({request}) => {
    await record(request)
    if (state.tokenStatus) return HttpResponse.json({json: {message: 'no token'}}, {status: state.tokenStatus})
    // Already expired, so every command mints again and never reuses an
    // earlier test's repo URL from the token store.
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
  http.post(`${api}/api/v1/configs/delete`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {commitSha: 'e'.repeat(40)}})
  }),
  http.post(`${api}/api/v1/:family/:action`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {message: 'route not faked in delete-secret tests'}}, {status: 500})
  }),
)

// An interactive terminal that types `keys` after a short delay.
let savedStdin: PropertyDescriptor | undefined
let savedStdoutTty: PropertyDescriptor | undefined
const fakeTty = (keys: string): void => {
  savedStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  const input = new PassThrough() as {isTTY?: boolean; setRawMode?: () => void} & PassThrough
  input.isTTY = true
  input.setRawMode = () => {}
  Object.defineProperty(process, 'stdin', {configurable: true, value: input})
  savedStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdout, 'isTTY', {configurable: true, value: true, writable: true})
  setTimeout(() => input.write(keys), 300)
}

const restoreTty = (): void => {
  if (savedStdin) Object.defineProperty(process, 'stdin', savedStdin)
  savedStdin = undefined
  if (savedStdoutTty) Object.defineProperty(process.stdout, 'isTTY', savedStdoutTty)
  else delete (process.stdout as {isTTY?: boolean}).isTTY
  savedStdoutTty = undefined
}

const noPlaintext = (...texts: string[]) => {
  for (const text of texts) expect(text).to.not.contain(STORED_PLAINTEXT)
}

describe('delete a secret (qfg-mol-hle PR 5, M2)', () => {
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => reset())
  afterEach(() => {
    restoreTty()
    server.resetHandlers()
    resetClientCache()
  })
  after(() => {
    server.close()
    cleanupTestAuth()
    if (root) fs.rmSync(root, {force: true, maxRetries: 3, recursive: true})
    root = undefined
  })

  test
    .stdout()
    .stderr()
    .do(() => fakeTty(`${KEY}\n`))
    .command(['delete', KEY])
    .it('deletes a secret via configs.push delete delta after typing the key back', (ctx) => {
      expect(ctx.stdout).to.contain(`Type "${KEY}" to confirm`)
      expect(pushes()).to.have.length(1)
      const body = pushes()[0]
      expect(body.expectedSha).to.equal(state.repoHead)
      expect(body.message).to.equal(`qfg: delete secret ${KEY}`)
      expect(body.files).to.have.length(1)
      expect(body.files[0]).to.include({kind: 'delete', path: SECRET_FILE})
      expect(body.workspaceId).to.equal('workspace-123')
      expect(ctx.stdout).to.contain(`Deleted secret: ${KEY} (commit ${'c'.repeat(40)})`)
      // Never the per-family delete routes.
      expect(urls().filter((u) => /\/(configs|flags|logLevels)\/delete$/.test(u))).to.deep.equal([])
      noPlaintext(ctx.stdout, ctx.stderr)
    })

  test
    .stdout()
    .stderr()
    .do(() => fakeTty('db.passwor\n'))
    .command(['delete', KEY])
    .catch((error) => {
      expect(error.message).to.contain(`Aborted: ${KEY} was not typed back exactly. No changes made.`)
    })
    .it('a key typed back wrong pushes nothing', () => {
      expect(writes()).to.deep.equal([])
    })

  test
    .stdout()
    .stderr()
    .command(['delete', KEY, '--no-interactive'])
    .catch((error) => {
      expect(error.message).to.contain(`Refusing to delete ${KEY} without confirmation`)
    })
    .it('refuses without --yes when it cannot prompt, before any snapshot or push', () => {
      expect(writes()).to.deep.equal([])
      expect(urls()).to.not.include('/api/v1/gitea/token')
    })

  test
    .stdout()
    .stderr()
    .command(['delete', KEY, '--yes', '--json'])
    .it('--yes --json reports key, type and commit, never a value', (ctx) => {
      expect(pushes()).to.have.length(1)
      const out = JSON.parse(ctx.stdout)
      expect(out).to.deep.include({commitSha: 'c'.repeat(40), key: KEY, type: 'secret'})
      expect(ctx.stdout).to.not.contain('qf1:')
      noPlaintext(ctx.stdout, ctx.stderr)
    })

  for (const argv of [['--propose'], ['--cr', '7']]) {
    test
      .stdout()
      .stderr()
      .command(['delete', KEY, ...argv])
      .catch((error) => {
        expect(error.message).to.equal(
          `Cannot delete ${KEY}: Change requests cannot carry secrets yet; delete it directly with qfg delete ${KEY} (without --propose / --cr).`,
        )
        expect(error.message).to.not.contain('set-default')
      })
      .it(`delete ${argv[0]} on a secret refused, nothing proposed or written`, () => {
        expect(writes()).to.deep.equal([])
        expect(urls()).to.not.include('/api/v1/gitea/token')
      })
  }

  test
    .stdout()
    .stderr()
    .do(() => workspace({'quonfig.json': MANIFEST}))
    .command(['delete', KEY, '--yes'])
    .catch((error) => {
      expect(error.message).to.contain(`${SECRET_FILE} is not in the workspace`)
      expect(error.message).to.contain('nothing was deleted')
    })
    .it('refuses when the snapshot has no secrets/<key>.json, pushing nothing', () => {
      expect(pushes()).to.deep.equal([])
    })

  test
    .stdout()
    .stderr()
    .do(() => {
      state.push = {body: {json: {code: 'CONFLICT', message: 'workspace HEAD moved'}}, status: 409}
    })
    .command(['delete', KEY, '--yes'])
    .catch((error) => {
      expect(error.message).to.contain(`Cannot delete ${KEY}: the workspace changed while writing; nothing was written`)
    })
    .it('a moved HEAD is reported as nothing written, not retried', () => {
      expect(pushes()).to.have.length(1)
    })

  test
    .stdout()
    .stderr()
    .do(() =>
      workspace({
        'configs/db.password.json': configDoc(KEY),
        'quonfig.json': MANIFEST,
        [SECRET_FILE]: storedSecret(KEY),
      }),
    )
    .command(['delete', KEY, '--yes'])
    .it('a transition twin in configs/ is left alone, and says so', (ctx) => {
      expect(pushes()).to.have.length(1)
      expect(pushes()[0].files.map((f: {path: string}) => f.path)).to.deep.equal([SECRET_FILE])
      // L1 (#122 validation): the key is still live as an old-format config.
      expect(ctx.stderr).to.contain(
        `Note: ${KEY} still exists in configs/${KEY}.json (old format), so the key is still live, and new SDKs will now fail to read it. Run \`qfg delete ${KEY}\` again to remove it.`,
      )
    })

  // M10 (#122 validation): the snapshot is removed after a delete, on success and on failure.
  const snapshotDirs = () =>
    fs
      .readdirSync(os.tmpdir())
      .filter((d) => d.startsWith('qfg-secret-snapshot-'))
      .sort()
  let dirsBefore: string[] = []
  test
    .stdout()
    .stderr()
    .do(() => {
      dirsBefore = snapshotDirs()
    })
    .command(['delete', KEY, '--yes'])
    .it('leaves no snapshot directory after a successful delete', () => {
      expect(pushes()).to.have.length(1)
      expect(snapshotDirs()).to.deep.equal(dirsBefore)
    })

  for (const [label, setup] of [
    [
      'a refused delete',
      () => {
        state.push = {body: {json: {code: 'CONFLICT', message: 'workspace HEAD moved'}}, status: 409}
      },
    ],
    ['a delete of a file the snapshot lacks', () => workspace({'quonfig.json': MANIFEST})],
  ] as const) {
    test
      .stdout()
      .stderr()
      .do(() => {
        dirsBefore = snapshotDirs()
        setup()
      })
      .command(['delete', KEY, '--yes'])
      .catch((error) => expect(error.message).to.match(/^Cannot delete /))
      .it(`leaves no snapshot directory after ${label}`, () => {
        expect(snapshotDirs()).to.deep.equal(dirsBefore)
      })
  }

  // M12 (#122 validation): a snapshot that cannot be opened is reported, with nothing pushed.
  test
    .stdout()
    .stderr()
    .do(() => {
      state.tokenStatus = 500
    })
    .command(['delete', KEY, '--yes'])
    .catch((error) => {
      expect(error.message).to.equal(
        `Cannot delete ${KEY}: the workspace snapshot could not be opened; nothing was deleted (run with --verbose for the cause)`,
      )
      expect(error.message).to.not.match(/https?:|file:|token/i)
    })
    .it('a snapshot that cannot be opened is reported as nothing deleted', () => {
      expect(pushes()).to.deep.equal([])
    })

  // The twin note's advice: once secrets/<key>.json is gone the server lists
  // the key as a config, so the second run deletes configs/<key>.json.
  test
    .stdout()
    .stderr()
    .do(() => {
      state.listed = [{key: KEY, type: 'config', valueType: 'string', version: 'f'.repeat(40)}]
      workspace({'configs/db.password.json': configDoc(KEY), 'quonfig.json': MANIFEST})
    })
    .command(['delete', KEY, '--yes'])
    .it('running qfg delete again removes the configs/ twin through configs/delete', (ctx) => {
      expect(urls()).to.include('/api/v1/configs/delete')
      expect(pushes()).to.deep.equal([])
      const body = state.requests.find((r) => r.url.endsWith('/api/v1/configs/delete'))?.body.json
      expect(body).to.include({configKey: KEY, expectedCommitSha: 'f'.repeat(40)})
      expect(ctx.stdout).to.contain(`Deleted config: ${KEY}`)
    })
})
