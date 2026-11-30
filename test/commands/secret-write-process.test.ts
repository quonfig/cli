/**
 * Out of process: the built CLI (bin/run.js) must exit after a secret write
 * even when its stdin is an open pipe that never ends, as automation leaves
 * it (bead qfg-mol-hle PR 3b, validator R1). A small fake Quonfig server
 * listens on 127.0.0.1; the workspace repo is a real file:// repo.
 */
import {expect} from 'chai'
import {spawn} from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

import {bareWorkspaceRepo, tmpDir} from '../secrets/plumbing-fixtures.js'
import {TWO_KEYSETS, storedSecret} from './secret-write-fixtures.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const WS = '00000000-0000-4000-8000-00000000000a'

type Fake = {close: () => Promise<void>; pushes: number; url: string}

async function fakeServer(repoUrl: string): Promise<Fake> {
  const fake = {pushes: 0} as Fake
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const input =
      (JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {json?: Record<string, unknown>}).json ?? {}
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {'content-type': 'application/json'})
      res.end(JSON.stringify(body))
    }

    switch (new URL(req.url!, 'http://x').pathname) {
      case '/api/v1/userWorkspaces/list': {
        return send(200, {
          json: [
            {
              organizationName: 'acme',
              organizationSlug: 'acme',
              workosOrgId: 'org_acme',
              workspaceId: WS,
              workspaceSlug: 'prod',
            },
          ],
        })
      }

      case '/api/v1/gitea/token': {
        return send(200, {
          json: {
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
            repoUrl,
            token: 't',
            workspaceId: WS,
            workspaceSlug: 'prod',
          },
        })
      }

      case '/api/v1/environments/getDefaultCreateAccess': {
        return send(200, {json: {defaultCreateAccess: null}})
      }

      case '/api/v1/environments/list': {
        return send(200, {json: [{active: true, id: '7', name: 'production', protected: false}]})
      }

      case '/api/v1/metadata/list': {
        return send(200, {json: {configs: [{key: 'db.password', type: 'secret', valueType: 'string'}]}})
      }

      case '/api/v1/configs/push': {
        fake.pushes++
        expect(input.workspaceId).to.equal(WS)
        return send(200, {json: {commitSha: 'c'.repeat(40)}})
      }

      default: {
        return send(500, {json: {message: 'route not faked'}})
      }
    }
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const {port} = server.address() as {port: number}
  fake.url = `http://127.0.0.1:${port}`
  fake.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return fake
}

/** Run the CLI with stdin an open pipe that is never ended. Resolves with the exit code, or 'hung'. */
function runWithOpenStdin(args: string[], url: string, home: string, timeoutMs = 20_000) {
  return new Promise<{code: 'hung' | null | number; ms: number; out: string}>((resolve) => {
    const t0 = Date.now()
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      NETGUARD_LOG: process.env.NETGUARD_LOG,
      NO_COLOR: '1',
      PATH: process.env.PATH,
      // No update check against the npm registry from the child.
      QFG_SKIP_NEW_VERSION_CHECK: 'true',
      QFG_OPEN_STDIN_SRC: 'FAKE_OPEN_STDIN_value_0042',
      QUONFIG_API_BASE_URL_OVERRIDE: url,
      QUONFIG_API_KEY: 'qf_uk_fake_open_stdin_test',
      QUONFIG_APP_BASE_URL_OVERRIDE: url,
      QUONFIG_CONFIG_HOME: path.join(home, '.quonfig'),
      QUONFIG_DOMAIN: 'lab.invalid',
      QUONFIG_WORKSPACE: 'acme/prod',
      TMPDIR: os.tmpdir(),
    }
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'run.js'), ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      out += d
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({code: 'hung', ms: Date.now() - t0, out})
    }, timeoutMs)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({code, ms: Date.now() - t0, out})
    })
    // stdin is deliberately never ended
  })
}

describe('secret writes exit with an open stdin (qfg-mol-hle PR 3b, R1)', function () {
  this.timeout(60_000)
  let root: string
  let fake: Fake

  beforeEach(async () => {
    root = tmpDir('qfg-open-stdin-')
    const {bare} = bareWorkspaceRepo(path.join(root, 'repo'), {
      'quonfig.json': TWO_KEYSETS,
      'secrets/db.password.json': storedSecret('db.password'),
    })
    fake = await fakeServer(pathToFileURL(bare).href)
  })
  afterEach(async () => {
    await fake.close()
    fs.rmSync(root, {force: true, maxRetries: 3, recursive: true})
  })

  for (const [label, args] of [
    [
      'set-default --value --confirm',
      ['set-default', 'db.password', '--environment=production', '--value=FAKE_OPEN_STDIN_1', '--confirm'],
    ],
    [
      'set-default --value-from-env --confirm',
      ['set-default', 'db.password', '--environment=production', '--value-from-env=QFG_OPEN_STDIN_SRC', '--confirm'],
    ],
    [
      'create --secret --value',
      ['create', 'new.secret', '--secret', '--keyset', 'QUONFIG_KEYSET', '--value=FAKE_OPEN_STDIN_2'],
    ],
  ] as const) {
    it(`${label} writes once and exits 0`, async () => {
      const home = fs.mkdtempSync(path.join(root, 'home-'))
      const r = await runWithOpenStdin([...args], fake.url, home)
      expect(r.code, r.out).to.equal(0)
      expect(r.ms).to.be.lessThan(15_000)
      expect(fake.pushes).to.equal(1)
    })
  }
})
