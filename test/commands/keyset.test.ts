/**
 * The `qfg keyset` group end to end (bead qfg-mol-5l7.2, spec 12 and
 * decision 51), against a real file:// workspace repo handed out by a faked
 * `gitea/token`, with `configs.push` captured. Every key is minted at run
 * time; no request leaves the test process (msw errors on anything
 * unhandled).
 *
 *   - `keyset create` / `keyset status` are the old `secret create-keyset` /
 *     `secret status`; the old names still run, with a one-line deprecation
 *     note on stderr (also under --json);
 *   - private entry output: printed to a terminal; refused before any request
 *     to a stdout that is not a terminal unless --print-private-key; with
 *     --private-key-file the entry is in that file (0600) and nowhere else,
 *     and the file is removed when the command fails before the commit;
 *   - `keyset rotate start` appends a pending key in one commit; `keyset
 *     rotate abort` removes it in one commit, refusing while values use it;
 *   - `keyset rotate finish` (bead qfg-mol-5l7.3) is a dry run by default and,
 *     with --apply, rewraps every value on the old key to the pending key and
 *     drops the old key in one commit.
 */
import {expect, test} from '@oclif/test'
import {HttpResponse, http} from 'msw'
import {setupServer} from 'msw/node'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

import {formatOfPrivateEntry, keyFormat} from '../../src/secrets/key-formats.js'
import {setXwingProbeForTesting, xwingMissing} from '../../src/secrets/xwing.js'
import {decrypt, encrypt} from '../../src/secrets/qf1.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {bareWorkspaceRepo, quonfigJson, testKey, tmpDir} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {getApiBase} from '../test-domain-helper.js'

/** Windows has no owner-only file mode: stat reports 0666 there. */
const POSIX_MODES = process.platform !== 'win32'

type Recorded = {body: any; url: string}
const state: {
  push: {body: unknown; status: number}
  pushedAt?: string
  repoUrl: string
  requests: Recorded[]
  stdoutSoFar: string[]
} = {
  push: {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200},
  repoUrl: '',
  requests: [],
  stdoutSoFar: [],
}

let root: string | undefined
let repoHead = ''
function workspace(files: Record<string, string>): void {
  root ??= tmpDir('qfg-keyset-cmd-')
  const repo = bareWorkspaceRepo(fs.mkdtempSync(path.join(root, 'ws-')), files)
  state.repoUrl = pathToFileURL(repo.bare).href
  repoHead = repo.headSha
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
    state.pushedAt = state.stdoutSoFar.join('')
    return HttpResponse.json(state.push.body as never, {status: state.push.status})
  }),
  http.post(`${api}/api/v1/:family/:action`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {message: 'route not faked in keyset tests'}}, {status: 500})
  }),
)

const PRIV_RE = /qf[12]-priv-[\w-]{43}/g
const snapshotDirs = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((d) => d.startsWith('qfg-secret-snapshot-'))
    .sort()

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, {recursive: true, withFileTypes: true}).flatMap((e) => {
    const p = path.join(e.parentPath ?? (e as unknown as {path: string}).path, e.name)
    return e.isFile() ? [p] : []
  })
}

/**
 * Directory for --private-key-file targets, emptied before each test. Fixed
 * (not per test) because `.command()` arguments are built when a test is
 * declared, before beforeEach runs.
 */
const keyDir = path.join(os.tmpdir(), `qfg-keyset-keys-${process.pid}`)
const keyPath = (name: string) => path.join(keyDir, name)

/** No private entry in any request, the config home, the key dir (except `allowed`), or the given texts. */
function noPrivateEntryOutside(texts: string[], allowed?: string): void {
  expect(JSON.stringify(state.requests)).to.not.match(/qf[12]-priv-/)
  for (const t of texts) expect(t).to.not.match(/qf[12]-priv-/)
  for (const f of [...filesUnder(process.env.QUONFIG_CONFIG_HOME!), ...filesUnder(keyDir)]) {
    if (f === allowed) continue
    expect(fs.readFileSync(f, 'utf8'), f).to.not.match(/qf[12]-priv-/)
  }
}

function spyStdout(): () => void {
  state.stdoutSoFar = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    state.stdoutSoFar.push(String(chunk))
    return (original as (...a: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stdout.write
  return () => {
    process.stdout.write = original
  }
}

/** Make stdout look like a terminal (or not) for one test; returns the restore. */
function stdoutIsTerminal(value: boolean): () => void {
  const had = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdout, 'isTTY', {configurable: true, value, writable: true})
  return () => {
    if (had) Object.defineProperty(process.stdout, 'isTTY', had)
    else delete (process.stdout as {isTTY?: boolean}).isTTY
  }
}

/** The public entry of a minted private entry, in its own format (new keys are qf2). */
const pubEntryOf = (entry: string) => formatOfPrivateEntry(entry)!.publicEntryOf(entry)
const fpOfPriv = (entry: string) => formatOfPrivateEntry(entry)!.publicFingerprint(pubEntryOf(entry))

const dev = testKey()
const current = testKey()
const pending = testKey()
const PLAIN = 'FAKE_KEYSET_CMD_plaintext_0001'
const KS = 'QUONFIG_KEYSET_PROD'
const ADMIN_DENIAL = {
  body: {
    json: {
      denials: [
        {
          path: 'quonfig.json',
          reason: 'Missing required permission to edit quonfig.json: workspace.environments.manage',
          requiredPermission: 'workspace.environments.manage',
        },
      ],
    },
  },
  status: 403,
}

const oneKey = () => ({
  'quonfig.json': quonfigJson({
    QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]},
    [KS]: {publicKeys: [current.publicEntry]},
  }),
})
const twoKeys = (extra: Record<string, string> = {}) => ({
  'quonfig.json': quonfigJson({
    QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]},
    [KS]: {publicKeys: [current.publicEntry, pending.publicEntry]},
  }),
  ...extra,
})

const always = [{operator: 'ALWAYS_TRUE'}]
const secretDoc = (key: string, recipient: string) =>
  JSON.stringify({
    key,
    type: 'secret',
    valueType: 'string',
    default: {rules: []},
    environments: [
      {
        id: 'production',
        rules: [
          {
            criteria: always,
            value: {confidential: true, type: 'string', value: encrypt({keyset: KS, plaintext: PLAIN, recipient})},
          },
        ],
      },
    ],
    variants: [],
  })

/**
 * keyset create and rotate start mint qf2 (X-Wing; qfg-71so0.9). A Node
 * below 24.7 has no ML-KEM and refuses before anything else: the tests that
 * mint skip there, and 'on a Node without ML-KEM' tests the refusal on every
 * Node by forcing the built module's probe.
 */
const MINTS = xwingMissing() === undefined
function needsMinting(this: Mocha.Context): void {
  if (!MINTS) this.skip()
}

describe('qfg keyset (qfg-mol-5l7.2)', function () {
  this.timeout(60_000)
  let dirsBefore: string[] = []
  let restores: Array<() => void> = []
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => {
    state.requests = []
    state.pushedAt = undefined
    state.push = {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200}
    workspace(oneKey())
    fs.rmSync(keyDir, {force: true, recursive: true})
    fs.mkdirSync(keyDir)
    dirsBefore = snapshotDirs()
    // Under mocha stdout is not a terminal; each test says what it wants.
    restores = [stdoutIsTerminal(false)]
  })
  afterEach(() => {
    for (const r of restores.reverse()) r()
    restores = []
    expect(snapshotDirs(), 'no snapshot directory is left behind').to.deep.equal(dirsBefore)
    fs.rmSync(keyDir, {force: true, recursive: true})
    server.resetHandlers()
    resetClientCache()
  })
  after(() => {
    server.close()
    cleanupTestAuth()
    if (root) fs.rmSync(root, {force: true, maxRetries: 3, recursive: true})
  })

  const terminal = () => restores.push(stdoutIsTerminal(true))
  const spy = () => restores.push(spyStdout())

  describe('keyset create', () => {
    before(needsMinting)
    test
      .stdout()
      .stderr()
      .do(() => {
        terminal()
        spy()
      })
      .command(['keyset create', 'QUONFIG_KEYSET_STAGING'])
      .it('to a terminal: one commit, then the private entry once, without the pipe warning', (ctx) => {
        expect(pushes()).to.have.length(1)
        const after = JSON.parse(pushes()[0].files[0].afterJson)
        const printed: string[] = [...(ctx.stdout.match(PRIV_RE) ?? [])]
        expect(printed).to.have.length(1)
        expect(after.secrets.keysets.QUONFIG_KEYSET_STAGING.publicKeys).to.deep.equal([pubEntryOf(printed[0])])
        expect(state.pushedAt).to.not.match(/qf[12]-priv-/)
        expect(ctx.stdout).to.contain('Created keyset QUONFIG_KEYSET_STAGING')
        expect(ctx.stderr).to.not.contain('not a terminal')
        expect(ctx.stderr).to.not.contain('deprecated')
        noPrivateEntryOutside([ctx.stderr, pushes()[0].message])
      })

    for (const json of [false, true]) {
      test
        .stdout()
        .stderr()
        .command(['keyset create', 'QUONFIG_KEYSET_STAGING', ...(json ? ['--json'] : [])])
        .catch((error) => {
          expect(error.message).to.contain('stdout is not a terminal')
          expect(error.message).to.contain('--private-key-file')
          expect(error.message).to.contain('--print-private-key')
          expect(error.message).to.contain('nothing was minted or written')
        })
        .it(`refuses a stdout that is not a terminal before any request${json ? ' (--json)' : ''}`, (ctx) => {
          expect(state.requests).to.deep.equal([])
          noPrivateEntryOutside([ctx.stdout, ctx.stderr])
        })
    }

    test
      .stdout()
      .stderr()
      .do(() => terminal())
      .command(['keyset create', 'QUONFIG_KEYSET_STAGING', '--private-key-file', 'k.txt', '--print-private-key'])
      .catch((error) => {
        expect(error.message).to.match(/--print-private-key|--private-key-file/)
        expect(error.message).to.match(/cannot also be provided|exclusive/i)
      })
      .it('--private-key-file and --print-private-key are mutually exclusive', () => {
        expect(state.requests).to.deep.equal([])
      })

    const keyFile = keyPath('staging.key')
    for (const json of [false, true]) {
      test
        .stdout()
        .stderr()
        .command([
          'keyset create',
          'QUONFIG_KEYSET_STAGING',
          '--private-key-file',
          keyFile,
          ...(json ? ['--json'] : []),
        ])
        .it(`--private-key-file: the entry is in the file (0600) and nowhere else${json ? ' (--json)' : ''}`, (ctx) => {
          expect(pushes()).to.have.length(1)
          const content = fs.readFileSync(keyFile, 'utf8')
          expect(content).to.match(/^qf2-priv-[\w-]{43}\n$/)
          if (POSIX_MODES) expect(fs.statSync(keyFile).mode & 0o777).to.equal(0o600)
          const entry = content.trim()
          const after = JSON.parse(pushes()[0].files[0].afterJson)
          expect(after.secrets.keysets.QUONFIG_KEYSET_STAGING.publicKeys).to.deep.equal([pubEntryOf(entry)])
          if (json) {
            const out = JSON.parse(ctx.stdout)
            expect(Object.keys(out).sort()).to.deep.equal([
              'commitSha',
              'fingerprint',
              'format',
              'keyset',
              'privateKeyFile',
              'publicKey',
            ])
            expect(out.privateKeyFile).to.equal(keyFile)
            expect(out.fingerprint).to.equal(fpOfPriv(entry))
          } else {
            expect(ctx.stdout).to.contain(`Private key entry for QUONFIG_KEYSET_STAGING written to ${keyFile}`)
            expect(ctx.stdout).to.contain('env var QUONFIG_KEYSET_STAGING')
            expect(ctx.stdout).to.contain('delete')
          }

          expect(ctx.stderr).to.not.contain('not a terminal')
          noPrivateEntryOutside([ctx.stdout, ctx.stderr, pushes()[0].message], keyFile)
        })
    }

    test
      .stdout()
      .stderr()
      .do(() => fs.writeFileSync(path.join(keyDir, 'taken.key'), 'keep me'))
      .command(['keyset create', 'QUONFIG_KEYSET_STAGING', '--private-key-file', keyPath('taken.key')])
      .catch((error) => {
        expect(error.message).to.contain('already exists')
        expect(error.message).to.contain('nothing was minted or written')
      })
      .it('--private-key-file refuses an existing file before any request and leaves it as it was', (ctx) => {
        expect(state.requests).to.deep.equal([])
        expect(fs.readFileSync(path.join(keyDir, 'taken.key'), 'utf8')).to.equal('keep me')
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .stdout()
      .stderr()
      .command(['keyset create', 'QUONFIG_KEYSET_STAGING', '--private-key-file', keyPath('no/such/dir/k.key')])
      .catch((error) => {
        expect(error.message).to.contain('does not exist')
      })
      .it('--private-key-file in a missing directory fails before any request', () => {
        expect(state.requests).to.deep.equal([])
      })

    for (const [label, setup, args] of [
      [
        'a failed push',
        () => {
          state.push = {body: {json: {message: 'boom'}}, status: 500}
        },
        ['QUONFIG_KEYSET_STAGING'],
      ],
      [
        'an admin denial',
        () => {
          state.push = ADMIN_DENIAL
        },
        ['QUONFIG_KEYSET_STAGING'],
      ],
      ['an existing keyset', () => {}, [KS]],
      [
        'a workspace snapshot that cannot be opened',
        () => {
          state.repoUrl = pathToFileURL(path.join(os.tmpdir(), `qfg-no-such-repo-${process.pid}`)).href
        },
        ['QUONFIG_KEYSET_STAGING'],
      ],
    ] as const) {
      test
        .stdout()
        .stderr()
        .do(() => setup())
        .command(['keyset create', ...args, '--private-key-file', keyPath('fail.key')])
        .catch((error) => {
          expect(error.message).to.match(/^Cannot create keyset: /)
          noPrivateEntryOutside([error.message])
        })
        .it(`--private-key-file: ${label} removes the empty file and shows no key`, (ctx) => {
          expect(fs.existsSync(path.join(keyDir, 'fail.key'))).to.equal(false)
          noPrivateEntryOutside([ctx.stdout, ctx.stderr])
        })
    }
  })

  describe('deprecated aliases', () => {
    before(needsMinting)
    for (const json of [false, true]) {
      test
        .stdout()
        .stderr()
        .command(['secret create-keyset', 'QUONFIG_KEYSET_STAGING', '--print-private-key', ...(json ? ['--json'] : [])])
        .it(
          `secret create-keyset still works, with one deprecation line on stderr${json ? ' (--json)' : ''}`,
          (ctx) => {
            expect(pushes()).to.have.length(1)
            const lines = ctx.stderr.split('\n').filter((l) => /deprecated/i.test(l))
            expect(lines).to.deep.equal([
              'Warning: "qfg secret create-keyset" is deprecated; use "qfg keyset create" instead.',
            ])
            if (json) expect(JSON.parse(ctx.stdout).keyset).to.equal('QUONFIG_KEYSET_STAGING')
          },
        )

      test
        .stdout()
        .stderr()
        .command(['secret status', ...(json ? ['--json'] : [])])
        .it(`secret status still works, with one deprecation line on stderr${json ? ' (--json)' : ''}`, (ctx) => {
          const lines = ctx.stderr.split('\n').filter((l) => /deprecated/i.test(l))
          expect(lines).to.deep.equal(['Warning: "qfg secret status" is deprecated; use "qfg keyset status" instead.'])
          if (json) expect(JSON.parse(ctx.stdout).headSha).to.equal(repoHead)
          else expect(ctx.stdout).to.contain(KS)
        })
    }

    test
      .stdout()
      .stderr()
      .command(['secret create-keyset', 'QUONFIG_KEYSET_STAGING'])
      .catch((error) => {
        expect(error.message).to.contain('stdout is not a terminal')
      })
      .it('the alias refuses a stdout that is not a terminal too', () => {
        expect(state.requests).to.deep.equal([])
      })
  })

  describe('keyset rotate start', () => {
    before(needsMinting)
    test
      .stdout()
      .stderr()
      .do(() => {
        terminal()
        spy()
      })
      .command(['keyset rotate start', KS])
      .it('to a terminal: appends a pending key in one commit, then prints its private entry once', (ctx) => {
        expect(pushes()).to.have.length(1)
        const push = pushes()[0]
        expect(push.expectedSha).to.equal(repoHead)
        expect(push.files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
          ['modify', 'quonfig.json'],
        ])
        const after = JSON.parse(push.files[0].afterJson)
        const printed: string[] = [...(ctx.stdout.match(PRIV_RE) ?? [])]
        expect(printed).to.have.length(1)
        const newPub = pubEntryOf(printed[0])
        expect(after.secrets.keysets[KS].publicKeys).to.deep.equal([current.publicEntry, newPub])
        expect(after.secrets.keysets.QUONFIG_KEYSET).to.deep.equal({publicKeys: [dev.publicEntry]})
        const fp = fpOfPriv(printed[0])
        expect(push.message).to.equal(
          `qfg: keyset rotate start ${KS}: add pending key ${fp} (write key stays ${current.fingerprint})`,
        )
        expect(state.pushedAt).to.not.match(/qf[12]-priv-/)
        expect(ctx.stdout).to.contain(`Started rotating ${KS}`)
        expect(ctx.stdout).to.contain(fp)
        expect(ctx.stdout).to.contain('beside the current one')
        expect(ctx.stdout).to.contain(`qfg keyset rotate finish ${KS}`)
        expect(ctx.stdout).to.contain(`qfg keyset rotate abort ${KS}`)
        noPrivateEntryOutside([ctx.stderr, push.message])
      })

    test
      .stdout()
      .stderr()
      .command(['keyset rotate start', KS, '--private-key-file', keyPath('next.key'), '--json'])
      .it('--private-key-file --json: the entry is only in the file; the JSON names the file', (ctx) => {
        const file = path.join(keyDir, 'next.key')
        const entry = fs.readFileSync(file, 'utf8').trim()
        if (POSIX_MODES) expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
        const out = JSON.parse(ctx.stdout)
        expect(Object.keys(out).sort()).to.deep.equal([
          'commitSha',
          'currentFingerprint',
          'fingerprint',
          'format',
          'keyset',
          'privateKeyFile',
          'publicKey',
        ])
        expect(out).to.deep.include({
          currentFingerprint: current.fingerprint,
          fingerprint: fpOfPriv(entry),
          keyset: KS,
          privateKeyFile: file,
          publicKey: pubEntryOf(entry),
        })
        const after = JSON.parse(pushes()[0].files[0].afterJson)
        expect(after.secrets.keysets[KS].publicKeys).to.deep.equal([current.publicEntry, pubEntryOf(entry)])
        noPrivateEntryOutside([ctx.stdout, ctx.stderr, pushes()[0].message], file)
      })

    test
      .stdout()
      .stderr()
      .command(['keyset rotate start', KS, '--print-private-key', '--json'])
      .it('--print-private-key --json to a pipe: the entry is in the JSON, with the pipe warning on stderr', (ctx) => {
        const out = JSON.parse(ctx.stdout)
        expect(out.privateKey).to.match(/^qf2-priv-[\w-]{43}$/)
        expect(pubEntryOf(out.privateKey)).to.equal(out.publicKey)
        expect(ctx.stdout.match(PRIV_RE)).to.have.length(1)
        expect(ctx.stderr).to.contain('stdout is not a terminal')
        noPrivateEntryOutside([ctx.stderr, pushes()[0].message])
      })

    test
      .stdout()
      .stderr()
      .command(['keyset rotate start', KS])
      .catch((error) => {
        expect(error.message).to.contain('stdout is not a terminal')
        expect(error.message).to.contain('--private-key-file')
      })
      .it('refuses a stdout that is not a terminal before any request', () => {
        expect(state.requests).to.deep.equal([])
      })

    test
      .stdout()
      .stderr()
      .do(() => terminal())
      .do(() => {
        state.repoUrl = pathToFileURL(path.join(os.tmpdir(), `qfg-no-such-repo-${process.pid}`)).href
      })
      .command(['keyset rotate start', KS, '--private-key-file', keyPath('nosnap.key')])
      .catch((error) => {
        expect(error.message).to.match(/^Cannot start rotating /)
        noPrivateEntryOutside([error.message])
      })
      .it('--private-key-file: a workspace snapshot that cannot be opened removes the empty file', (ctx) => {
        expect(fs.existsSync(keyPath('nosnap.key'))).to.equal(false)
        expect(pushes()).to.deep.equal([])
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .stdout()
      .stderr()
      .command(['keyset rotate start', 'QUONFIG_KEYSET_STAGING', '--private-key-file', keyPath('x.key')])
      .catch((error) => {
        expect(error.message).to.match(/^Cannot start rotating QUONFIG_KEYSET_STAGING: /)
        expect(error.message).to.contain('is not in quonfig.json')
        expect(error.message).to.contain('qfg keyset create QUONFIG_KEYSET_STAGING')
        expect(error.message).to.contain('nothing was written')
      })
      .it('refuses a keyset that does not exist: no push, the empty file removed', (ctx) => {
        expect(pushes()).to.deep.equal([])
        expect(fs.existsSync(path.join(keyDir, 'x.key'))).to.equal(false)
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        terminal()
        workspace(twoKeys())
      })
      .command(['keyset rotate start', KS])
      .catch((error) => {
        expect(error.message).to.contain(`a rotation of ${KS} is pending`)
        expect(error.message).to.contain(`qfg keyset rotate finish ${KS}`)
        expect(error.message).to.contain(`qfg keyset rotate abort ${KS}`)
      })
      .it('refuses while a rotation is pending: no push, no key', (ctx) => {
        expect(pushes()).to.deep.equal([])
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        terminal()
        state.push = ADMIN_DENIAL
      })
      .command(['keyset rotate start', KS])
      .catch((error) => {
        expect(error.message).to.contain('admin')
        expect(error.message).to.contain('workspace.environments.manage')
        expect(error.message).to.contain('nothing was written')
        noPrivateEntryOutside([error.message])
      })
      .it('a non-admin push is refused: no key printed', (ctx) => {
        expect(pushes()).to.have.length(1)
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        state.push = {body: {json: {message: 'boom'}}, status: 500}
      })
      .command(['keyset rotate start', KS, '--private-key-file', keyPath('lost.key')])
      .catch((error) => {
        expect(error.message).to.contain('private key was not shown')
        expect(error.message).to.contain(`qfg keyset rotate abort ${KS}`)
        noPrivateEntryOutside([error.message])
      })
      .it('an unknown result names rotate abort as the way back; the empty file is removed', (ctx) => {
        expect(fs.existsSync(path.join(keyDir, 'lost.key'))).to.equal(false)
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })
  })

  describe('long keyset names', () => {
    const LONG = `QUONFIG_KEYSET_${'A'.repeat(100)}`
    for (const cmd of ['keyset rotate start', 'keyset rotate abort', 'keyset rotate finish']) {
      test
        .stdout()
        .stderr()
        .do(() => terminal())
        .command([cmd, LONG])
        .catch((error) => {
          expect(error.message).to.contain(`${LONG.slice(0, 64)}...`)
          expect(error.message.split(':')[0]).to.not.contain(LONG)
        })
        .it(`${cmd}: the error prefix cuts a long name to 64 characters`, () => {
          expect(pushes()).to.deep.equal([])
        })
    }
  })

  describe('keyset rotate abort', () => {
    for (const json of [false, true]) {
      test
        .stdout()
        .stderr()
        .do(() => workspace(twoKeys({'secrets/a.json': secretDoc('a', current.publicEntry)})))
        .command(['keyset rotate abort', KS, ...(json ? ['--json'] : [])])
        .it(`removes the pending key in one commit and prints no key${json ? ' (--json)' : ''}`, (ctx) => {
          expect(pushes()).to.have.length(1)
          const push = pushes()[0]
          expect(push.files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
            ['modify', 'quonfig.json'],
          ])
          const after = JSON.parse(push.files[0].afterJson)
          expect(after.secrets.keysets[KS].publicKeys).to.deep.equal([current.publicEntry])
          expect(push.message).to.equal(
            `qfg: keyset rotate abort ${KS}: remove pending key ${pending.fingerprint} (write key stays ${current.fingerprint})`,
          )
          if (json) {
            expect(JSON.parse(ctx.stdout)).to.deep.equal({
              commitSha: 'c'.repeat(40),
              currentFingerprint: current.fingerprint,
              keyset: KS,
              removedFingerprint: pending.fingerprint,
            })
          } else {
            expect(ctx.stdout).to.contain(`Aborted the rotation of ${KS}`)
            expect(ctx.stdout).to.contain(pending.fingerprint)
            expect(ctx.stdout).to.contain(`remove it from ${KS}`)
          }

          expect(ctx.stdout).to.not.match(/qf1-p(ub|riv)-/)
          noPrivateEntryOutside([ctx.stdout, ctx.stderr])
        })
    }

    test
      .stdout()
      .stderr()
      .do(() =>
        workspace(
          twoKeys({
            'secrets/a.json': secretDoc('a', pending.publicEntry),
            'secrets/b.json': secretDoc('b', pending.publicEntry),
            'secrets/c.json': secretDoc('c', current.publicEntry),
          }),
        ),
      )
      .command(['keyset rotate abort', KS])
      .catch((error) => {
        expect(error.message).to.match(new RegExp(`^Cannot abort the rotation of ${KS}: `))
        expect(error.message).to.contain(`2 values in secrets/ are encrypted to the pending key ${pending.fingerprint}`)
        expect(error.message).to.contain('nothing was written')
        expect(error.message).to.not.contain(PLAIN)
        expect(error.message).to.not.contain('qf1:')
      })
      .it('refuses while values use the pending key, naming the count only', () => {
        expect(pushes()).to.deep.equal([])
      })

    test
      .stdout()
      .stderr()
      .command(['keyset rotate abort', KS])
      .catch((error) => {
        expect(error.message).to.contain(`no rotation of ${KS} is pending`)
      })
      .it('refuses when no rotation is pending', () => {
        expect(pushes()).to.deep.equal([])
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        workspace(twoKeys())
        state.push = ADMIN_DENIAL
      })
      .command(['keyset rotate abort', KS])
      .catch((error) => {
        expect(error.message).to.contain('admin')
        expect(error.message).to.contain('nothing was written')
      })
      .it('a non-admin push is refused')

    test
      .stdout()
      .stderr()
      .do(() => {
        workspace(twoKeys())
        state.push = {body: {json: {message: 'boom'}}, status: 500}
      })
      .command(['keyset rotate abort', KS])
      .catch((error) => {
        expect(error.message).to.contain('the result is unknown')
        expect(error.message).to.contain('qfg keyset status')
      })
      .it('an unknown result says how to check')
  })

  describe('keyset rotate finish from a qf1 key to a qf2 key (qfg-71so0.9)', () => {
    before(needsMinting)
    // Minted lazily: X-Wing needs Node 24.7+, and needsMinting skips the block below it.
    let qf2Next: {fingerprint: string; privateEntry: string; publicEntry: string} | undefined
    const next = () => {
      qf2Next ??= keyFormat('qf2').mint(new Set([current.fingerprint, dev.fingerprint]))
      return qf2Next
    }
    const toQf2 = () => ({
      'quonfig.json': quonfigJson({
        QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]},
        [KS]: {publicKeys: [current.publicEntry, next().publicEntry]},
      }),
      'secrets/b.json': secretDoc('b', current.publicEntry),
    })

    test
      .stdout()
      .stderr()
      .do(() => workspace(toQf2()))
      .env({}, {clear: false})
      .do(() => {
        process.env[KS] = `${current.privateEntry},${next().privateEntry}`
      })
      .finally(() => {
        delete process.env[KS]
      })
      .command(['keyset rotate finish', KS, '--apply', '--json'])
      .it('--apply pushes one commit whose values are qf2 on the new key', (ctx) => {
        expect(pushes(), ctx.stderr).to.have.length(1)
        const out = JSON.parse(ctx.stdout)
        expect(out.newFormat).to.equal('qf2')
        expect(out.valuesRewrapped).to.equal(1)
        const b = JSON.parse(pushes()[0].files[1].afterJson)
        const v = b.environments[0].rules[0].value.value as string
        expect(v.startsWith(`qf2:${KS}:${next().fingerprint}:`)).to.equal(true)
        expect(decrypt(v, {[KS]: next().privateEntry})).to.equal(PLAIN)
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })
  })

  describe('keyset rotate finish', () => {
    const BOTH = `${current.privateEntry},${pending.privateEntry}`
    const OTHER_PLAIN = 'FAKE_KEYSET_CMD_plaintext_0002'
    const val = (plaintext: string, recipient: string, keyset = KS) => ({
      confidential: true,
      type: 'string',
      value: encrypt({keyset, plaintext, recipient}),
    })
    /** Old-key values in default (targeting + fallback) and production; one already on pending; one on another keyset. */
    const richDoc = (key: string) =>
      JSON.stringify(
        {
          key,
          type: 'secret',
          valueType: 'string',
          default: {
            rules: [
              {
                criteria: [
                  {
                    operator: 'PROP_IS_ONE_OF',
                    propertyName: 'user.key',
                    valueToMatch: {type: 'string_list', value: ['u1']},
                  },
                ],
                value: val(PLAIN, current.publicEntry),
              },
              {criteria: always, value: val(OTHER_PLAIN, current.publicEntry)},
            ],
          },
          environments: [
            {id: 'production', rules: [{criteria: always, value: val(PLAIN, current.publicEntry)}]},
            {id: 'staging', rules: [{criteria: always, value: val(OTHER_PLAIN, pending.publicEntry)}]},
          ],
          variants: [],
        },
        null,
        2,
      )
    const devDoc = () =>
      JSON.stringify(
        {
          key: 'd',
          type: 'secret',
          valueType: 'string',
          default: {rules: [{criteria: always, value: val(PLAIN, dev.publicEntry, 'QUONFIG_KEYSET')}]},
          environments: [],
          variants: [],
        },
        null,
        2,
      )
    const rich = () =>
      twoKeys({
        'secrets/a.json': richDoc('a'),
        'secrets/b.json': secretDoc('b', current.publicEntry),
        'secrets/d.json': devDoc(),
      })

    /** No plaintext, private entry or public entry anywhere but the pushed ciphertext. */
    function nothingLeaks(texts: string[]): void {
      noPrivateEntryOutside(texts)
      for (const t of [...texts, JSON.stringify(pushes().map((p) => ({...p, files: undefined})))]) {
        expect(t).to.not.contain(PLAIN)
        expect(t).to.not.contain(OTHER_PLAIN)
        expect(t).to.not.match(/qf1-pub-|qf1:/)
      }

      expect(JSON.stringify(state.requests)).to.not.contain(PLAIN)
      expect(JSON.stringify(state.requests)).to.not.contain(OTHER_PLAIN)
    }

    for (const json of [false, true]) {
      test
        .env({[KS]: BOTH})
        .stdout()
        .stderr()
        .do(() => workspace(rich()))
        .command(['keyset rotate finish', KS, ...(json ? ['--json'] : [])])
        .it(`is a dry run by default: reports the counts and sends no push${json ? ' (--json)' : ''}`, (ctx) => {
          expect(pushes()).to.deep.equal([])
          if (json) {
            expect(JSON.parse(ctx.stdout)).to.deep.equal({
              commitSha: null,
              dryRun: true,
              filesChanged: 2,
              keyset: KS,
              newFingerprint: pending.fingerprint,
              newFormat: 'qf1',
              oldFingerprint: current.fingerprint,
              valuesRewrapped: 4,
            })
          } else {
            expect(ctx.stdout).to.contain('Dry run')
            expect(ctx.stdout).to.contain(`would re-encrypt 4 values in 2 secrets`)
            expect(ctx.stdout).to.contain(`from key ${current.fingerprint} to key ${pending.fingerprint}`)
            expect(ctx.stdout).to.contain(`qfg keyset rotate finish ${KS} --apply`)
          }

          nothingLeaks([ctx.stdout, ctx.stderr])
        })

      test
        .env({[KS]: BOTH})
        .stdout()
        .stderr()
        .do(() => workspace(rich()))
        .command(['keyset rotate finish', KS, '--apply', ...(json ? ['--json'] : [])])
        .it(
          `--apply: one commit rewraps every old-key value and leaves only the new key${json ? ' (--json)' : ''}`,
          (ctx) => {
            expect(pushes()).to.have.length(1)
            const push = pushes()[0]
            expect(push.expectedSha).to.equal(repoHead)
            expect(push.message).to.equal(
              `qfg: keyset rotate finish ${KS}: re-encrypt 4 values from key ${current.fingerprint} to ${pending.fingerprint}, now the only key`,
            )
            expect(push.files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
              ['modify', 'quonfig.json'],
              ['modify', 'secrets/a.json'],
              ['modify', 'secrets/b.json'],
            ])
            const manifest = JSON.parse(push.files[0].afterJson)
            expect(manifest.secrets.keysets[KS].publicKeys).to.deep.equal([pending.publicEntry])
            expect(manifest.secrets.keysets.QUONFIG_KEYSET.publicKeys).to.deep.equal([dev.publicEntry])
            const a = JSON.parse(push.files[1].afterJson)
            const before = JSON.parse(push.files[1].beforeJson)
            const values = (d: any) =>
              [d.default, ...d.environments].flatMap((sc: any) => sc.rules.map((r: any) => r.value.value as string))
            const [t, f, p, s] = values(a)
            for (const [v, plain] of [
              [t, PLAIN],
              [f, OTHER_PLAIN],
              [p, PLAIN],
            ]) {
              expect(v.startsWith(`qf1:${KS}:${pending.fingerprint}:`)).to.equal(true)
              expect(decrypt(v, {[KS]: pending.privateEntry})).to.equal(plain)
              expect(() => decrypt(v, {[KS]: current.privateEntry})).to.throw()
            }

            expect(s, 'a value already on the pending key is untouched').to.equal(values(before)[3])
            expect(push.files[1].afterJson.length).to.equal(push.files[1].beforeJson.length)
            if (json) {
              expect(JSON.parse(ctx.stdout)).to.deep.equal({
                commitSha: 'c'.repeat(40),
                dryRun: false,
                filesChanged: 2,
                keyset: KS,
                newFingerprint: pending.fingerprint,
                newFormat: 'qf1',
                oldFingerprint: current.fingerprint,
                valuesRewrapped: 4,
              })
            } else {
              expect(ctx.stdout).to.contain(`commit ${'c'.repeat(40)}`)
              expect(ctx.stdout).to.contain(`Re-encrypted 4 values in 2 secrets to key ${pending.fingerprint}.`)
              expect(ctx.stdout).to.contain("No secret's value was changed.")
              expect(ctx.stdout).to.contain('bake')
              expect(ctx.stdout).to.contain('roll back')
              expect(ctx.stdout).to.contain('secret manager')
              // The revert is local until it is pushed (game-day finding, qfg-mol-5l7.4).
              expect(ctx.stdout).to.contain(`git revert ${'c'.repeat(40)}`)
              expect(ctx.stdout).to.contain('qfg pull')
              expect(ctx.stdout).to.contain('qfg push')
            }

            nothingLeaks([ctx.stdout, ctx.stderr])
          },
        )
    }

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .do(() => workspace(twoKeys({'secrets/d.json': devDoc()})))
      .command(['keyset rotate finish', KS, '--apply'])
      .it('a keyset with no values to rewrap still finishes: only quonfig.json changes', (ctx) => {
        expect(pushes()).to.have.length(1)
        expect(pushes()[0].files.map((f: {path: string}) => f.path)).to.deep.equal(['quonfig.json'])
        expect(ctx.stdout).to.contain('Re-encrypted 0 values in 0 secrets')
      })

    for (const [label, env, why] of [
      ['unset', undefined, 'is not set on this machine'],
      ['without the current entry', pending.privateEntry, `the current key ${current.fingerprint}`],
      ['without the pending entry', current.privateEntry, `the pending key ${pending.fingerprint}`],
    ] as const) {
      test
        .env({[KS]: env})
        .stdout()
        .stderr()
        .do(() => workspace(rich()))
        .command(['keyset rotate finish', KS, '--apply'])
        .catch((error) => {
          expect(error.message).to.match(new RegExp(`^Cannot finish the rotation of ${KS}: `))
          expect(error.message).to.contain(why)
          expect(error.message).to.contain('nothing was written')
          nothingLeaks([error.message])
        })
        .it(`refuses with the env var ${label}: no push`, () => {
          expect(pushes()).to.deep.equal([])
        })
    }

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .do(() => {
        const good = encrypt({keyset: KS, plaintext: PLAIN, recipient: current.publicEntry})
        const bad = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BA' : 'AA'}`
        workspace(
          twoKeys({
            'secrets/a.json': richDoc('a'),
            'secrets/z.json': secretDoc('z', current.publicEntry).replace(/qf1:[^"]+/, bad),
          }),
        )
      })
      .command(['keyset rotate finish', KS, '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('z production rule 0: qf1 decrypt_failed')
        expect(error.message).to.contain('nothing was written')
        nothingLeaks([error.message])
      })
      .it('any value that cannot be decrypted aborts before anything is pushed', () => {
        expect(pushes()).to.deep.equal([])
      })

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .do(() => {
        workspace(rich())
        state.push = {
          body: {json: {message: 'Workspace HEAD moved (expected aaa, got bbb). Run `qfg pull` and retry.'}},
          status: 409,
        }
      })
      .command(['keyset rotate finish', KS, '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('someone changed the workspace since the command read it')
        expect(error.message).to.contain('server: Workspace HEAD moved (expected aaa, got bbb)')
        expect(error.message).to.contain('nothing was written')
        expect(error.message).to.contain(`qfg keyset rotate finish ${KS} --apply`)
        nothingLeaks([error.message])
      })
      .it('a workspace that moved since it was read: nothing written, run finish again')

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .do(() => {
        workspace(rich())
        state.push = ADMIN_DENIAL
      })
      .command(['keyset rotate finish', KS, '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('admin')
        expect(error.message).to.contain('nothing was written')
      })
      .it('a non-admin push is refused')

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .do(() => {
        workspace(rich())
        state.push = {body: {json: {message: 'boom'}}, status: 500}
      })
      .command(['keyset rotate finish', KS, '--apply'])
      .catch((error) => {
        expect(error.message).to.contain('qfg keyset status')
        expect(error.message).to.contain(
          'Do not drop the old private entry anywhere until qfg keyset status shows one key',
        )
        expect(error.message).to.not.contain('Check qfg keyset status')
        expect(error.message).to.not.contain('nothing was written')
        nothingLeaks([error.message])
      })
      .it('an unknown result says to check status and not to drop the old key yet')

    for (const apply of [false, true]) {
      test
        .env({[KS]: BOTH})
        .stdout()
        .stderr()
        .do(() => {
          const bad = JSON.stringify(
            {...JSON.parse(secretDoc('a', current.publicEntry)), sendToClientSdk: true},
            null,
            2,
          )
          workspace(twoKeys({'secrets/a.json': bad}))
        })
        .command(['keyset rotate finish', KS, ...(apply ? ['--apply'] : [])])
        .catch((error) => {
          expect(error.message).to.match(new RegExp(`^Cannot finish the rotation of ${KS}: secrets/a.json: `))
          expect(error.message).to.contain('sendToClientSdk must be false or absent')
          expect(error.message).to.contain('nothing was written')
          nothingLeaks([error.message])
        })
        .it(`${apply ? '--apply' : 'the dry run'} refuses a write the writer would refuse, sending no push`, () => {
          expect(pushes()).to.deep.equal([])
        })
    }

    test
      .env({[KS]: BOTH})
      .stdout()
      .stderr()
      .command(['keyset rotate finish', KS])
      .catch((error) => {
        expect(error.message).to.contain(`no rotation of ${KS} is pending`)
      })
      .it('refuses when no rotation is pending', () => {
        expect(pushes()).to.deep.equal([])
      })
  })

  describe('a refused write says nothing was written', () => {
    const statuses: Array<[string, {body: unknown; status: number}]> = [
      ['400', {body: {json: {message: 'bad shape'}}, status: 400}],
      ['401', {body: {json: {message: 'who are you'}}, status: 401}],
      ['403 without denials', {body: {json: {message: 'forbidden'}}, status: 403}],
      ['409', {body: {json: {message: 'other conflict'}}, status: 409}],
      ['422', {body: {json: {message: 'hook says no'}}, status: 422}],
    ]
    const commands: Array<[string, string[], () => void]> = [
      ...(MINTS
        ? [['keyset rotate start', ['keyset rotate start', KS], () => terminal()] as [string, string[], () => void]]
        : []),
      ['keyset rotate abort', ['keyset rotate abort', KS], () => workspace(twoKeys())],
      [
        'keyset rotate finish',
        ['keyset rotate finish', KS, '--apply'],
        () => workspace(twoKeys({'secrets/b.json': secretDoc('b', current.publicEntry)})),
      ],
      ...(MINTS
        ? [
            ['keyset create', ['keyset create', 'QUONFIG_KEYSET_NEW'], () => terminal()] as [
              string,
              string[],
              () => void,
            ],
          ]
        : []),
    ]
    for (const [name, argv, setup] of commands) {
      for (const [label, response] of statuses) {
        test
          .env({[KS]: `${current.privateEntry},${pending.privateEntry}`})
          .stdout()
          .stderr()
          .do(() => {
            setup()
            state.push = response
          })
          .command(argv)
          .catch((error) => {
            expect(error.message).to.contain('nothing was written')
            noPrivateEntryOutside([error.message])
          })
          .it(`${name}: HTTP ${label}`, () => {
            expect(pushes()).to.have.length(1)
          })
      }
    }
  })

  describe('on a Node without ML-KEM (qf2 spec 9.4: unsupported_runtime)', () => {
    // Commands may load src/ (ts-node) or dist/: force the probe in both copies, as a Node below 24.7 answers it.
    const setters: Array<(value: boolean | undefined) => void> = [setXwingProbeForTesting]
    before(async () => {
      const built = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'secrets', 'xwing.js')
      const dist = (await import(pathToFileURL(built).href)) as {
        setXwingProbeForTesting: (value: boolean | undefined) => void
      }
      setters.push(dist.setXwingProbeForTesting)
      for (const set of setters) set(false)
    })
    after(() => {
      for (const set of setters) set(undefined)
    })

    for (const [name, argv] of [
      ['keyset create', ['keyset create', 'QUONFIG_KEYSET_NEW', '--private-key-file', keyPath('new.key')]],
      ['keyset rotate start', ['keyset rotate start', KS, '--private-key-file', keyPath('next.key')]],
    ] as const) {
      test
        .stdout()
        .stderr()
        .command([...argv])
        .catch((error) => {
          expect(error.message).to.match(
            /qf2 unsupported_runtime: minting an X-Wing key; this needs Node 24\.7 or later/,
          )
          expect(error.message).to.contain('nothing was written')
        })
        .it(`${name} refuses before any request or key file`, () => {
          expect(state.requests).to.deep.equal([])
          expect(fs.readdirSync(keyDir)).to.deep.equal([])
        })
    }
  })

  describe('keyset status', () => {
    test
      .env({[KS]: current.privateEntry})
      .stdout()
      .stderr()
      .do(() => workspace(twoKeys()))
      .command(['keyset status'])
      .it('says "rotation in progress" with both fingerprints and the next step', (ctx) => {
        expect(pushes()).to.deep.equal([])
        expect(ctx.stdout).to.contain(
          `rotation in progress: write key ${current.fingerprint}, pending key ${pending.fingerprint}`,
        )
        expect(ctx.stdout).to.contain(`qfg keyset rotate finish ${KS}`)
        expect(ctx.stderr).to.not.contain('deprecated')
        noPrivateEntryOutside([ctx.stdout, ctx.stderr])
      })

    test
      .env({[KS]: undefined})
      .stdout()
      .stderr()
      .do(() => workspace(twoKeys()))
      .command(['keyset status', '--json'])
      .it('--json carries the rotation, additively', (ctx) => {
        const out = JSON.parse(ctx.stdout)
        const ks = out.keysets.find((k: {name: string}) => k.name === KS)
        expect(ks.rotation).to.deep.equal({current: current.fingerprint, pending: [pending.fingerprint]})
        expect(ks.keys).to.have.length(2)
        expect(out.keysets.find((k: {name: string}) => k.name === 'QUONFIG_KEYSET').rotation).to.equal(null)
      })
  })
})
