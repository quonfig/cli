/**
 * The read path for qf1 secrets (bead qfg-mol-hle PR 4, plan 3.5 to 3.7):
 * qfg get, qfg run (both modes) and qfg info, against a fake server that
 * follows the spec 13.6 contract. Runs the built commands (dist).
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
  OLD_KEY_HEX,
  OLD_PLAINTEXT,
  PLAINTEXT,
  SECRET,
  deliveredConfig,
  deliveredSecret,
  key,
  otherKey,
  resetReadState,
  rows,
  secretDocument,
  server,
  state,
} from './secret-read-fixtures.js'

const withKey = {[KEYSET]: key.privateEntry}
const MISSING = `db.password: qf1 keyset_missing: value is encrypted to ${KEYSET} fingerprint ${key.fingerprint}; this machine has no ${KEYSET}`

const resetDistClient = async () => {
  const dist = '../../dist/util/get-client.js'
  ;((await import(dist)) as {resetClientCache: () => void}).resetClientCache()
}

/** A child that exits 0 only when each NAME=expected holds in its env, else 3. */
const childChecks = (expected: Record<string, string>) => [
  process.execPath,
  '-e',
  `const e=${JSON.stringify(expected)};process.exit(Object.entries(e).every(([k,v])=>process.env[k]===v)?0:3)`,
]

let root = ''

const childExit = (error: unknown) => (error as {childExitCode?: number}).childExitCode

describe('qf1 secret reads (qfg-mol-hle PR 4)', function () {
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

  describe('qfg get', () => {
    test
      .env(withKey)
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production'])
      .it('a secret row is shown redacted with its keyset and key fingerprint when readable', (ctx) => {
        expect(ctx.stdout.trim()).to.match(
          new RegExp(
            `^\\[encrypted ${KEYSET}/${key.fingerprint} \\*{5}[\\da-f]{5}, ${PLAINTEXT.length} chars, ends …4321\\]$`,
          ),
        )
        expect(ctx.stdout + ctx.stderr).to.not.include(PLAINTEXT)
        expect(ctx.stderr).to.include('--reveal')
      })

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production'])
      .it('a redacted read without the key exits 0, says not readable here, and prints the reason on stderr', (ctx) => {
        expect(ctx.stdout.trim()).to.match(/, not readable here: keyset_missing]$/)
        expect(ctx.stderr).to.include(MISSING)
      })

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--json'])
      .it('--json of an unreadable secret: readable false with the error class and text', (ctx) => {
        const out = JSON.parse(ctx.stdout)['db.password']
        expect(out).to.deep.include({encrypted: true, keyFingerprint: key.fingerprint, keyset: KEYSET, readable: false})
        expect(out.error).to.deep.equal({code: 'keyset_missing', message: MISSING})
      })

    test
      .env(withKey)
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal'])
      .it('--reveal prints the plaintext with the key', (ctx) => {
        expect(ctx.stdout.trim()).to.equal(PLAINTEXT)
      })

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal'])
      .catch((error) => expect(error.message).to.equal(MISSING))
      .it('--reveal without the keyset fails with the keyset_missing text')

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal', '--json'])
      .catch(() => {})
      .it('--reveal --json without the keyset: null value, encrypted, keyset, key fingerprint, error code', (ctx) => {
        const out = JSON.parse(ctx.stdout)
        expect(out.error ?? out).to.deep.include({
          'db.password': null,
          encrypted: true,
          keyFingerprint: key.fingerprint,
          keyset: KEYSET,
        })
        expect((out.error ?? out).error).to.deep.include({code: 'keyset_missing'})
      })

    test
      .env({[KEYSET]: otherKey.privateEntry})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal'])
      .catch((error) =>
        expect(error.message).to.equal(
          `db.password: qf1 key_not_held: value is encrypted to ${KEYSET} fingerprint ${key.fingerprint}; this machine holds ${KEYSET} fingerprints [${otherKey.fingerprint}]`,
        ),
      )
      .it('--reveal with another key fails with the key_not_held text listing the held fingerprints')

    test
      .env({[KEYSET]: `${key.privateEntry},SENTINEL-not-a-key`})
      .stdout()
      .stderr()
      .command(['get', 'db.password', '--environment=production', '--reveal'])
      .catch((error) => {
        expect(error.message).to.equal(`db.password: qf1 keyset_invalid: ${KEYSET} entry 2 is not a qf1 private key`)
        expect(error.message).to.not.include('SENTINEL')
      })
      .it('an invalid keyset env var fails naming the entry position only')

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['get', 'prefix.only', '--environment=production'])
      .it('a qf1-prefixed value without type secret is still treated as a secret (fail closed)', (ctx) => {
        expect(ctx.stdout).to.not.include(SECRET)
        expect(ctx.stdout).to.match(/^\[encrypted /)
      })

    test
      .env({QFG_TEST_OLD_KEY: OLD_KEY_HEX})
      .stdout()
      .stderr()
      .command(['get', 'old.secret', '--environment=production', '--reveal'])
      .catch((error) => {
        expect(error.message).to.include('old-format encrypted value (decryptWith)')
        expect(error.message).to.not.include(OLD_PLAINTEXT)
      })
      .it('qfg-8seuf.21: an old decryptWith row is refused, even with its old key set', (ctx) => {
        expect(ctx.stdout).to.not.include(OLD_PLAINTEXT)
      })
  })

  describe('qfg run (plan 3.7)', () => {
    test
      .env(withKey)
      .stdout()
      .stderr()
      .command(['run', '--env=DB=db.password', '--environment=production', '--', ...childChecks({DB: PLAINTEXT})])
      .catch((error) => expect(childExit(error)).to.equal(0))
      .it('new server returns the secret row; the child gets it decrypted with the keyset', (ctx) => {
        expect(ctx.stdout + ctx.stderr).to.not.include(PLAINTEXT)
      })

    test
      .env({...withKey, QFG_TEST_OLD_KEY: OLD_KEY_HEX})
      .stdout()
      .stderr()
      .command([
        'run',
        '--env=DB=db.password',
        '--env=OLD=old.secret',
        '--environment=production',
        '--',
        ...childChecks({DB: PLAINTEXT, OLD: OLD_PLAINTEXT}),
      ])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include('old-format encrypted value (decryptWith)')
      })
      .it('qfg-8seuf.21: an unmigrated decryptWith row fails the run before spawn', (ctx) => {
        expect(ctx.stdout + ctx.stderr).to.not.include(OLD_PLAINTEXT)
      })

    test
      .do(() => resetReadState([rows.oldFormat]))
      .env({QFG_TEST_OLD_KEY: OLD_KEY_HEX})
      .stdout()
      .stderr()
      .command(['run', '--env=OLD=old.secret', '--environment=production', '--', ...childChecks({OLD: OLD_PLAINTEXT})])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include('old-format encrypted value (decryptWith)')
      })
      .it('qfg-8seuf.21: new qfg against an old server refuses the configs/ copy')

    test
      .do(() => resetReadState([rows.oldFormat]))
      .env(withKey)
      .stdout()
      .stderr()
      .command([
        'run',
        '--env=DB=db.password',
        '--environment=production',
        '--',
        process.execPath,
        '-e',
        'process.exit(9)',
      ])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include('missing config key(s) in workspace: db.password')
      })
      .it('a secret-only key against an old server is missing, and the child is not spawned')

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command([
        'run',
        '--env=DB=db.password',
        '--environment=production',
        '--',
        process.execPath,
        '-e',
        'process.exit(9)',
      ])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include(MISSING)
        expect(error.message).to.include('Child not spawned')
      })
      .it('a secret without its keyset fails before spawn with the keyset_missing text')

    test
      .do(() => resetReadState([{...rows.secret, key: 'odd: key'}]))
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command([
        'run',
        '--env=DB=odd: key',
        '--environment=production',
        '--',
        process.execPath,
        '-e',
        'process.exit(9)',
      ])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.include(
          `  - odd: key: qf1 keyset_missing: value is encrypted to ${KEYSET} fingerprint ${key.fingerprint}; this machine has no ${KEYSET}`,
        )
      })
      .it('a key containing ": " gets the right per-key reason (Mode B)')

    test
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command([
        'run',
        '--env=P=prefix.only',
        '--environment=production',
        '--',
        process.execPath,
        '-e',
        'process.exit(9)',
      ])
      .catch((error) => {
        expect(childExit(error)).to.equal(undefined)
        expect(error.message).to.not.include(SECRET)
      })
      .it('a qf1 value is never exported as if it were the value (fail closed)')

    describe('with QUONFIG_BACKEND_SDK_KEY (Mode A)', () => {
      test
        .do(() => {
          state.delivered = [deliveredSecret('db.password'), deliveredConfig('plain.key', 'plain-value')]
        })
        .env({...withKey, QUONFIG_BACKEND_SDK_KEY: 'qf_sk_fake_mode_a_123-456'})
        .stdout()
        .stderr()
        .command([
          'run',
          '--env=DB=db.password',
          '--env=P=plain.key',
          '--',
          ...childChecks({DB: PLAINTEXT, P: 'plain-value'}),
        ])
        .catch((error) => expect(childExit(error)).to.equal(0))
        .it('a secret entry from api-delivery is decrypted by the CLI, not passed through')

      test
        .do(() => {
          state.delivered = [deliveredSecret('db.password')]
        })
        .env({[KEYSET]: undefined, QUONFIG_BACKEND_SDK_KEY: 'qf_sk_fake_mode_a_123-456'})
        .stdout()
        .stderr()
        .command(['run', '--env=DB=db.password', '--', process.execPath, '-e', 'process.exit(9)'])
        .catch((error) => {
          expect(childExit(error)).to.equal(undefined)
          expect(error.message).to.include(MISSING)
          expect(error.message).to.not.include(SECRET)
        })
        .it('never exports a qf1 string: without the keyset the child is not spawned')
    })
  })

  describe('qfg info', () => {
    test
      .do(() => {
        state.documents = {'db.password': {...secretDocument('db.password'), commitSha: 'a'.repeat(40)}}
      })
      .env(withKey)
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations'])
      .it('a secret document shows each value encrypted, with keyset and key fingerprint', (ctx) => {
        expect(ctx.stdout).to.match(
          new RegExp(`\\[encrypted ${KEYSET}/${key.fingerprint} \\*{5}[\\da-f]{5}, ${PLAINTEXT.length} chars`),
        )
        expect(ctx.stdout + ctx.stderr).to.not.include(PLAINTEXT)
        expect(ctx.stdout).to.not.include(SECRET)
        expect(ctx.stdout).to.not.match(/confidential \*{5}/)
      })

    test
      .do(() => {
        state.documents = {'db.password': {...secretDocument('db.password'), commitSha: 'a'.repeat(40)}}
      })
      .env({[KEYSET]: undefined})
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations', '--json'])
      .it('--json shows the redacted display, never the ciphertext; not readable here without the key', (ctx) => {
        expect(ctx.stdout).to.not.include(SECRET)
        expect(ctx.stdout).to.include('not readable here: keyset_missing')
      })

    test
      .do(() => {
        root = tmpDir('qfg-info-snap-')
        const {bare} = bareWorkspaceRepo(path.join(root, 'r'), {
          'quonfig.json': '{"environments":["production"],"workspace":"w"}',
          'secrets/db.password.json': JSON.stringify(secretDocument('db.password'), null, 2),
        })
        state.repoUrl = pathToFileURL(bare).href
      })
      .finally(() => fs.rmSync(root, {force: true, maxRetries: 3, recursive: true}))
      .env(withKey)
      .stdout()
      .stderr()
      .command(['info', 'db.password', '--exclude-evaluations'])
      .it('getByKey 404 for a key the server lists as a secret falls back to the snapshot', (ctx) => {
        expect(ctx.stdout).to.match(new RegExp(`\\[encrypted ${KEYSET}/${key.fingerprint} `))
        expect(ctx.stdout).to.not.include(SECRET)
      })
  })
})
