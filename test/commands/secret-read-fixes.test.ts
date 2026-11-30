/**
 * #121 fix round (bead qfg-mol-hle PR 4): Mode A without SDK deprecation
 * noise and with the no-match text main gives; info's snapshot-fallback
 * reason; and the four guards only the validator's end-to-end scenarios
 * caught (M2, M9, M14, M24). Runs the built commands (dist) against the
 * spec 13.6 fake server of secret-read-fixtures.
 */
import {expect, test} from '@oclif/test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {pathToFileURL} from 'node:url'

import {resetClientCache} from '../../src/util/get-client.js'
import {bareWorkspaceRepo, tmpDir} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {
  KEYSET,
  PLAINTEXT,
  SECRET,
  deliveredConfig,
  deliveredSecret,
  key,
  resetReadState,
  rows,
  secretDocument,
  server,
  state,
} from './secret-read-fixtures.js'

const withKey = {[KEYSET]: key.privateEntry}
const SDK_KEY = 'qf_sk_fake_mode_a_123-456'

const resetDistClient = async () => {
  const dist = '../../dist/util/get-client.js'
  ;((await import(dist)) as {resetClientCache: () => void}).resetClientCache()
}

const childChecks = (expected: Record<string, string>) => [
  process.execPath,
  '-e',
  `const e=${JSON.stringify(expected)};process.exit(Object.entries(e).every(([k,v])=>process.env[k]===v)?0:3)`,
]

const childExit = (error: unknown) => (error as {childExitCode?: number}).childExitCode

let root = ''

describe('qf1 secret reads, #121 fix round (qfg-mol-hle PR 4)', function () {
  this.timeout(30_000)
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => resetReadState())
  afterEach(async () => {
    server.resetHandlers()
    resetClientCache()
    await resetDistClient()
  })
  after(() => {
    server.close()
    cleanupTestAuth()
  })

  describe('qfg run with QUONFIG_BACKEND_SDK_KEY (Mode A)', () => {
    test
      .do(() => {
        state.delivered = [deliveredSecret('db.password')]
      })
      .env({...withKey, QUONFIG_BACKEND_SDK_KEY: SDK_KEY})
      .stdout()
      .stderr()
      .command(['run', '--env=DB=db.password', '--', ...childChecks({DB: PLAINTEXT})])
      .catch((error) => expect(childExit(error)).to.equal(0))
      .it('item 1: no SDK deprecation text on stderr', (ctx) => {
        expect(ctx.stderr).to.not.match(/deprecat/i)
        expect(ctx.stderr).to.not.include('enablePolling')
      })

    test
      .do(() => {
        state.delivered = [{...deliveredSecret('db.password'), default: {rules: []}}]
      })
      .env({...withKey, QUONFIG_BACKEND_SDK_KEY: SDK_KEY})
      .stdout()
      .stderr()
      .command(['run', '--env=DB=db.password', '--', process.execPath, '-e', 'process.exit(9)'])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include('No value found for key "db.password"')
        expect(error.message).to.not.include('malformed')
      })
      .it('item 3: a secret with no matching rule fails like main, before spawn')

    test
      .do(() => {
        state.delivered = [deliveredConfig('prefix.only', SECRET)]
      })
      .env({...withKey, QUONFIG_BACKEND_SDK_KEY: SDK_KEY})
      .stdout()
      .stderr()
      .command(['run', '--env=P=prefix.only', '--', ...childChecks({P: PLAINTEXT})])
      .catch((error) => expect(childExit(error)).to.equal(0))
      .it('M9: a qf1 value on an entry not typed secret is decrypted, never passed through')
  })

  describe('qfg get', () => {
    const notQf1 = 'FAKE_NOT_QF1_plain_on_a_secret_row'
    test
      .do(() => {
        resetReadState([{...rows.secret, confidential: false, value: notQf1}])
      })
      .env(withKey)
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal'])
      .catch((error) => {
        expect(error.message).to.include('db.password: qf1 malformed')
      })
      .it('M2: --reveal on a secret row whose value is not qf1 never prints it raw', (ctx) => {
        expect(ctx.stdout + ctx.stderr).to.not.include(notQf1)
      })

    test
      .env(withKey)
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal', '--json'])
      .it('M24: --reveal --json keys the plaintext by the key name', (ctx) => {
        expect(JSON.parse(ctx.stdout)).to.deep.equal({'db.password': PLAINTEXT})
      })
  })

  describe('qfg info', () => {
    test
      .do(() => {
        const doc = secretDocument('db.password')
        state.documents = {
          'db.password': {
            ...doc,
            commitSha: 'a'.repeat(40),
            // Not marked confidential: only the qf1 check redacts it.
            default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {type: 'string', value: SECRET}}]},
          },
        }
      })
      .env(withKey)
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations', '--json'])
      .it('M14: --json shows a non-confidential qf1 value redacted, never the ciphertext', (ctx) => {
        expect(ctx.stdout).to.not.include(SECRET)
        expect(ctx.stdout).to.include(`[encrypted ${KEYSET}/${key.fingerprint} `)
      })

    test
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations'])
      .catch((error) => {
        expect(error.message).to.equal(
          'Key db.password not found (it is listed as a secret, but secrets/db.password.json could not be read from a workspace snapshot: the snapshot could not be opened)',
        )
      })
      .it('item 5: a failed snapshot fallback says why, with no token or URL')

    test
      .do(() => {
        root = tmpDir('qfg-info-snap-')
        const {bare} = bareWorkspaceRepo(path.join(root, 'r'), {
          'quonfig.json': '{"environments":["production"],"workspace":"w"}',
        })
        state.repoUrl = pathToFileURL(bare).href
      })
      .finally(() => fs.rmSync(root, {force: true, maxRetries: 3, recursive: true}))
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations'])
      .catch((error) => {
        expect(error.message).to.equal(
          'Key db.password not found (it is listed as a secret, but secrets/db.password.json could not be read from a workspace snapshot: it is not there)',
        )
        expect(error.message).to.not.include('file:')
      })
      .it('item 5: a snapshot without the file says so')
  })
})
