/**
 * `qfg secret create-keyset` and `qfg secret status` end to end (bead
 * qfg-mol-5l7.1), against a real file:// workspace repo handed out by a
 * faked `gitea/token`, with `configs.push` captured. Every key is minted at
 * run time; no request leaves the test process (msw errors on anything
 * unhandled).
 *
 * create-keyset:
 *   - an invalid name is refused before any request, and never echoed;
 *   - an existing keyset is refused, nothing written, no key printed;
 *   - success: ONE commit that only adds the keyset to quonfig.json; the
 *     private entry is printed exactly once, to stdout, after the push
 *     returned, and it matches the public key that was committed;
 *   - a refused or failed push prints no private entry anywhere;
 *   - the private entry never reaches a request, the commit message, stderr,
 *     a `--json` error or a file.
 * status:
 *   - counts per key, held / missing / unset / unparseable, undeclared
 *     keysets and keys, `--json`; never a private key, env content or
 *     plaintext; never writes.
 */
import {expect, test} from '@oclif/test'
import {HttpResponse, http} from 'msw'
import {setupServer} from 'msw/node'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {pathToFileURL} from 'node:url'

import {encrypt, fingerprint, parsePrivateKeyEntry, publicKeyFromPrivate} from '../../src/secrets/qf1.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {bareWorkspaceRepo, quonfigJson, testKey, tmpDir} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {getApiBase} from '../test-domain-helper.js'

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
  root ??= tmpDir('qfg-secret-keysets-')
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
    // What the command had printed when the push arrived.
    state.pushedAt = state.stdoutSoFar.join('')
    return HttpResponse.json(state.push.body as never, {status: state.push.status})
  }),
  http.post(`${api}/api/v1/:family/:action`, async ({request}) => {
    await record(request)
    return HttpResponse.json({json: {message: 'route not faked in secret keyset tests'}}, {status: 500})
  }),
)

const PRIV_RE = /qf1-priv-[\w-]{43}/g
const snapshotDirs = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((d) => d.startsWith('qfg-secret-snapshot-'))
    .sort()

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, {recursive: true, withFileTypes: true}).flatMap((e) => {
    const p = path.join(e.parentPath ?? (e as unknown as {path: string}).path, e.name)
    return e.isFile() ? [p] : []
  })
}

/** No private entry in any request, the config home, or the given texts. */
function noPrivateEntryOutside(...texts: string[]): void {
  expect(JSON.stringify(state.requests)).to.not.match(/qf1-priv-/)
  for (const t of texts) expect(t).to.not.match(/qf1-priv-/)
  for (const f of filesUnder(process.env.QUONFIG_CONFIG_HOME!)) {
    expect(fs.readFileSync(f, 'utf8'), f).to.not.match(/qf1-priv-/)
  }
}

/** Mirror stdout writes into state.stdoutSoFar (on top of the test's own capture). */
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

const existing = testKey()
const dev = testKey()
const prodNew = testKey()
const prodOld = testKey()
const stray = testKey()
const PLAIN = 'FAKE_KEYSETS_plaintext_0001'

describe('qfg secret create-keyset / status (qfg-mol-5l7.1)', function () {
  this.timeout(60_000)
  let dirsBefore: string[] = []
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => {
    state.requests = []
    state.pushedAt = undefined
    state.push = {body: {json: {commitSha: 'c'.repeat(40)}}, status: 200}
    workspace({'quonfig.json': quonfigJson({QUONFIG_KEYSET: {publicKeys: [existing.publicEntry]}})})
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

  describe('create-keyset', () => {
    let restore: (() => void) | undefined
    afterEach(() => {
      restore?.()
      restore = undefined
    })

    test
      .stdout()
      .stderr()
      .do(() => {
        restore = spyStdout()
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .it('adds the keyset in one commit, then prints the private entry once', (ctx) => {
        expect(pushes()).to.have.length(1)
        const push = pushes()[0]
        expect(push.expectedSha).to.equal(repoHead)
        expect(push.files.map((f: {kind: string; path: string}) => [f.kind, f.path])).to.deep.equal([
          ['modify', 'quonfig.json'],
        ])
        const after = JSON.parse(push.files[0].afterJson)
        const [publicEntry] = after.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys
        expect(after.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys).to.have.length(1)
        expect(after.secrets.keysets.QUONFIG_KEYSET).to.deep.equal({publicKeys: [existing.publicEntry]})

        // Printed exactly once, to stdout, and it is the key whose public half was committed.
        const printed = ctx.stdout.match(PRIV_RE) ?? []
        expect(printed).to.have.length(1)
        const pub = publicKeyFromPrivate(parsePrivateKeyEntry(printed[0] as string))
        const fp = fingerprint(pub)
        expect(push.message).to.equal(`qfg: secret create-keyset QUONFIG_KEYSET_PROD with key ${fp}`)
        expect(after.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys[0]).to.equal(publicEntry)
        expect(Buffer.from(publicEntry.slice('qf1-pub-'.length), 'base64url').equals(Buffer.from(pub))).to.equal(true)

        // Only after the push returned.
        expect(state.pushedAt).to.not.equal(undefined)
        expect(state.pushedAt).to.not.match(/qf1-priv-/)

        expect(ctx.stdout).to.match(
          new RegExp(`Created keyset QUONFIG_KEYSET_PROD in workspace workspace-123 with key ${fp} \\(commit c{40}\\)`),
        )
        expect(ctx.stdout).to.contain('shown once')
        expect(ctx.stdout).to.contain('secret manager')
        expect(ctx.stdout).to.contain('env var QUONFIG_KEYSET_PROD')
        // stdout is not a terminal under test: a warning, on stderr, without the key.
        expect(ctx.stderr).to.contain('stdout is not a terminal')
        noPrivateEntryOutside(ctx.stderr, push.message)
      })

    test
      .stdout()
      .stderr()
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD', '--json'])
      .it('--json returns the keyset, fingerprint, public key, private entry and commit', (ctx) => {
        const out = JSON.parse(ctx.stdout)
        expect(Object.keys(out).sort()).to.deep.equal(['commitSha', 'fingerprint', 'keyset', 'privateKey', 'publicKey'])
        expect(out.keyset).to.equal('QUONFIG_KEYSET_PROD')
        expect(out.commitSha).to.equal('c'.repeat(40))
        expect(out.privateKey).to.match(/^qf1-priv-[\w-]{43}$/)
        expect(fingerprint(publicKeyFromPrivate(parsePrivateKeyEntry(out.privateKey)))).to.equal(out.fingerprint)
        const after = JSON.parse(pushes()[0].files[0].afterJson)
        expect(after.secrets.keysets.QUONFIG_KEYSET_PROD.publicKeys).to.deep.equal([out.publicKey])
        expect(ctx.stdout.match(PRIV_RE)).to.have.length(1)
        noPrivateEntryOutside(ctx.stderr)
      })

    for (const name of ['HOME', 'QUONFIG_KEYSET_prod', 'AWS_SECRET_ACCESS_KEY']) {
      test
        .stdout()
        .stderr()
        .command(['secret create-keyset', name])
        .catch((error) => {
          expect(error.message).to.contain(`keyset name (${name.length} characters) does not match`)
          expect(error.message).to.not.contain(name)
          expect(error.message).to.contain('nothing was written')
        })
        .it(`refuses ${name} before any request, without echoing it`, (ctx) => {
          expect(state.requests).to.deep.equal([])
          expect(ctx.stdout).to.not.contain(name)
          expect(ctx.stderr).to.not.contain(name)
          noPrivateEntryOutside(ctx.stdout, ctx.stderr)
        })
    }

    test
      .stdout()
      .stderr()
      .command(['secret create-keyset', 'QUONFIG_KEYSET'])
      .catch((error) => {
        expect(error.message).to.contain('QUONFIG_KEYSET already exists in quonfig.json')
        expect(error.message).to.contain('qfg secret add-key')
        expect(error.message).to.contain('nothing was written')
        noPrivateEntryOutside(error.message)
      })
      .it('refuses a keyset that already exists: no push, no key printed', (ctx) => {
        expect(pushes()).to.deep.equal([])
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        state.push = {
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
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .catch((error) => {
        expect(error.message).to.match(/^Cannot create keyset: /)
        expect(error.message).to.contain('admin')
        expect(error.message).to.contain('workspace.environments.manage')
        expect(error.message).to.contain('nothing was written')
        noPrivateEntryOutside(error.message)
      })
      .it("a non-admin push is refused: the server's denial is shown, no key printed", (ctx) => {
        expect(pushes()).to.have.length(1)
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        state.push = {body: {json: {message: 'boom'}}, status: 500}
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .catch((error) => {
        expect(error.message).to.match(/^Cannot create keyset: /)
        expect(error.message).to.contain('qfg secret status')
        expect(error.message).to.contain('private key was not shown')
        noPrivateEntryOutside(error.message)
      })
      .it('a failed push with an unknown result prints no key and says how to check', (ctx) => {
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        state.push = {body: {json: {message: 'Workspace head moved'}}, status: 409}
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD', '--json'])
      .catch((error) => {
        expect(error.message).to.contain('nothing was written')
        noPrivateEntryOutside(error.message, JSON.stringify(error))
      })
      .it('a --json error carries no private entry', (ctx) => {
        expect(ctx.stdout).to.contain('"error"')
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })
  })

  describe('create-keyset fix round', () => {
    test
      .stdout()
      .stderr()
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD', '--json'])
      .it('--json with stdout not a terminal still warns on stderr (item 1)', (ctx) => {
        expect(ctx.stdout.match(PRIV_RE)).to.have.length(1)
        expect(ctx.stderr).to.contain('stdout is not a terminal')
        noPrivateEntryOutside(ctx.stderr)
      })

    test
      .stdout()
      .stderr()
      .do(() => workspace({'quonfig.json': JSON.stringify({environments: ['production'], workspace: 'w'}, null, 4)}))
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .catch((error) => {
        expect(error.message).to.contain('quonfig.json is not in the layout Quonfig writes')
        expect(error.message).to.contain('nothing was written')
        noPrivateEntryOutside(error.message)
      })
      .it('refuses a non-canonical quonfig.json: no push, no key (item 2)', (ctx) => {
        expect(pushes()).to.deep.equal([])
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })

    const LONG = `QUONFIG_KEYSET_${'A'.repeat(100)}`
    test
      .stdout()
      .stderr()
      .command(['secret create-keyset', LONG])
      .it('the success instructions use the full env var name, never a cut one (item 3)', (ctx) => {
        expect(ctx.stdout).to.contain(`env var ${LONG} on every runtime`)
        expect(ctx.stdout).to.contain(`--keyset ${LONG}`)
        expect(ctx.stdout).to.contain(`Created keyset ${LONG}`)
        expect(ctx.stdout).to.not.contain(`${LONG.slice(0, 64)}...`)
      })

    test
      .stdout()
      .stderr()
      .do(() => {
        state.push = {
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
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .catch((error) => {
        expect(error.message).to.match(/nothing was written\. The server refused/)
      })
      .it('the 403 text joins its sentences cleanly (item 4)')

    test
      .stdout()
      .stderr()
      .do(() => {
        server.use(http.post(`${api}/api/v1/configs/push`, () => HttpResponse.error()))
      })
      .command(['secret create-keyset', 'QUONFIG_KEYSET_PROD'])
      .catch((error) => {
        expect(error.message).to.match(/^Cannot create keyset: /)
        expect(error.message).to.contain('the result is unknown')
        expect(error.message).to.contain('qfg secret status')
        expect(error.message).to.contain('private key was not shown')
        noPrivateEntryOutside(error.message)
      })
      .it('a network error during the push prints no key and gives the unknown-result advice (item 6)', (ctx) => {
        noPrivateEntryOutside(ctx.stdout, ctx.stderr)
      })
  })

  describe('status', () => {
    const qf1 = (keyset: string, recipient: string) => encrypt({keyset, plaintext: PLAIN, recipient})
    const always = [{operator: 'ALWAYS_TRUE'}]
    const rule = (v: string) => ({criteria: always, value: {confidential: true, type: 'string', value: v}})
    const doc = (key: string, defaults: string[], production: string[] = []) =>
      JSON.stringify({
        key,
        type: 'secret',
        valueType: 'string',
        default: {rules: defaults.map((v) => rule(v))},
        environments: production.length > 0 ? [{id: 'production', rules: production.map((v) => rule(v))}] : [],
        variants: [],
      })

    const files = () => ({
      'quonfig.json': quonfigJson({
        QUONFIG_KEYSET: {publicKeys: [dev.publicEntry]},
        QUONFIG_KEYSET_PROD: {publicKeys: [prodNew.publicEntry, prodOld.publicEntry]},
      }),
      'secrets/a.json': doc(
        'a',
        [qf1('QUONFIG_KEYSET', dev.publicEntry)],
        [qf1('QUONFIG_KEYSET_PROD', prodNew.publicEntry)],
      ),
      'secrets/b.json': doc(
        'b',
        [qf1('QUONFIG_KEYSET', dev.publicEntry)],
        [qf1('QUONFIG_KEYSET_PROD', prodOld.publicEntry)],
      ),
    })

    const leakFree = (...texts: string[]) => {
      noPrivateEntryOutside(...texts)
      for (const t of texts) expect(t).to.not.contain(PLAIN)
    }

    test
      .env({QUONFIG_KEYSET: dev.privateEntry, QUONFIG_KEYSET_PROD: undefined})
      .stdout()
      .stderr()
      .do(() => workspace(files()))
      .command(['secret status'])
      .it('shows each keyset, what this machine holds, and values per key', (ctx) => {
        expect(pushes()).to.deep.equal([])
        expect(ctx.stdout).to.match(new RegExp(`${dev.fingerprint}\\s+write key\\s+held here\\s+2 values`))
        expect(ctx.stdout).to.contain('QUONFIG_KEYSET_PROD is not set on this machine')
        expect(ctx.stdout).to.match(new RegExp(`${prodNew.fingerprint}\\s+write key\\s+not held here\\s+1 value`))
        expect(ctx.stdout).to.contain(`1 value is not on the write key ${prodNew.fingerprint} (b)`)
        leakFree(ctx.stdout, ctx.stderr)
      })

    test
      .env({
        QUONFIG_KEYSET: 'garbage-FAKE_KEYSETS_env_content',
        QUONFIG_KEYSET_PROD: `${prodOld.privateEntry},${stray.privateEntry}`,
      })
      .stdout()
      .stderr()
      .do(() => workspace(files()))
      .command(['secret status', '--json'])
      .it('--json: the report, with unparseable and partly held env vars, never their content', (ctx) => {
        const out = JSON.parse(ctx.stdout)
        expect(out.headSha).to.equal(repoHead)
        expect(out.keysets[0]).to.deep.include({
          heldUndeclared: [],
          local: {entry: 1, state: 'unparseable'},
          name: 'QUONFIG_KEYSET',
          writeKey: dev.fingerprint,
        })
        expect(out.keysets[1].local).to.deep.equal({
          held: [prodOld.fingerprint, stray.fingerprint].sort(),
          state: 'holds',
        })
        expect(out.keysets[1].heldUndeclared).to.deep.equal([stray.fingerprint])
        expect(out.keysets[1].keys).to.deep.equal([
          {fingerprint: prodNew.fingerprint, held: false, values: 1, writeKey: true},
          {fingerprint: prodOld.fingerprint, held: true, values: 1, writeKey: false},
        ])
        expect(out).to.deep.include({
          invalidValues: [],
          undeclared: [],
          valuesOnUndeclaredKeys: 0,
          valuesOnUndeclaredKeysets: 0,
        })
        expect(out.oldFormat).to.deep.equal({configs: 0, values: 0})
        expect(ctx.stdout).to.not.contain('garbage')
        leakFree(ctx.stdout, ctx.stderr)
      })

    test
      .env({QUONFIG_KEYSET: undefined, QUONFIG_KEYSET_PROD: undefined})
      .stdout()
      .stderr()
      .do(() => {
        const f: Record<string, string> = files()
        f['secrets/c.json'] = doc('c', [qf1('QUONFIG_KEYSET_GHOST', stray.publicEntry)])
        workspace(f)
      })
      .command(['secret status'])
      .it('flags values on a keyset quonfig.json does not declare', (ctx) => {
        expect(ctx.stdout).to.contain(`QUONFIG_KEYSET_GHOST ${stray.fingerprint}: 1 value, keyset not in quonfig.json`)
        expect(ctx.stdout).to.contain('1 value on keysets not declared in quonfig.json')
        leakFree(ctx.stdout, ctx.stderr)
      })

    // qfg-8seuf D5: after `qfg secret migrate --apply` the configs/ copy is
    // still there next to its secrets/ copy; the hint is the cleanup, not migrate.
    const oldConfig = (key: string) =>
      JSON.stringify({
        key,
        type: 'config',
        valueType: 'string',
        default: {
          rules: [{criteria: always, value: {confidential: true, decryptWith: 'k', type: 'string', value: 'x--y--z'}}],
        },
        environments: [],
        variants: [],
      })

    for (const copied of [false, true]) {
      test
        .env({QUONFIG_KEYSET: undefined, QUONFIG_KEYSET_PROD: undefined})
        .stdout()
        .stderr()
        .do(() => {
          const f: Record<string, string> = files()
          f['configs/a.json'] = oldConfig('a')
          f['configs/legacy.json'] = oldConfig('legacy')
          if (copied) f['secrets/legacy.json'] = doc('legacy', [qf1('QUONFIG_KEYSET', dev.publicEntry)])
          workspace(f)
        })
        .command(['secret status'])
        .it(
          `D5: the old-format hint ${copied ? 'points to --cleanup once every value has its secrets/ copy' : 'stays migrate while one has no secrets/ copy'}`,
          (ctx) => {
            expect(ctx.stdout).to.contain('Old-format values (decryptWith) still in configs/: 2 in 2 configs.')
            if (copied) {
              expect(ctx.stdout).to.contain('`qfg secret migrate --cleanup` (qfg 0.14) deletes the configs/ copies')
              expect(ctx.stdout).to.not.contain('copies them to secrets/')
            } else {
              expect(ctx.stdout).to.contain('`qfg secret migrate` (qfg 0.14) copies them to secrets/.')
              expect(ctx.stdout).to.not.contain('--cleanup')
            }

            leakFree(ctx.stdout, ctx.stderr)
          },
        )
    }
  })
})
