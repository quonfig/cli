/**
 * Final fix round of the PR 3b validation (bead qfg-mol-hle): U+FFFD from
 * every value source (D1), Ctrl-C at a prompt (D2), the old-format refusal
 * when secrets/ cannot be checked (D3), its wording (D4, D5), and the nits
 * of D6. Runs the built command (dist) against the fake server of
 * secret-write-fixtures.ts and a real file:// workspace repo.
 */
import {expect, test} from '@oclif/test'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

import SetDefault from '../../src/commands/set-default.js'
import {oldFormatRefusal} from '../../src/secrets/secret-write-flow.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {
  ONE_KEYSET,
  TWO_KEYSETS,
  allRequestText,
  fakeTty,
  oldFormatConfig,
  pushes,
  removeWorkspaces,
  resetState,
  restoreStdin,
  restoreTty,
  server,
  setStdin,
  state,
  storedSecret,
  workspace,
} from './secret-write-fixtures.js'

const PLAINTEXT = 'FAKE_FINAL_ROUND_value_0123'
const REPLACEMENT = String.fromCodePoint(0xff_fd)
const BAD = `${PLAINTEXT}${REPLACEMENT}x`
const FFFD_REFUSAL =
  'the secret value contains U+FFFD, the replacement character (often what is left of input that was not valid UTF-8), so nothing was written. Pass the exact value as UTF-8.'

const resetDistClient = async () => {
  const dist = '../../dist/util/get-client.js'
  ;((await import(dist)) as {resetClientCache: () => void}).resetClientCache()
}

const listedSecret = (files: Record<string, string> = {}) => {
  resetState()
  workspace({'quonfig.json': TWO_KEYSETS, 'secrets/db.password.json': storedSecret('db.password'), ...files})
  state.listed = [{key: 'db.password', type: 'secret', valueType: 'string'}]
}

const IDENTITY = {
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_AUTHOR_NAME: 'mirror test',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'mirror test',
}

const snapshotDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('qfg-secret-snapshot-'))

describe('secret write commands: final fix round (qfg-mol-hle PR 3b)', function () {
  this.timeout(30_000)
  before(() => {
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  beforeEach(() => listedSecret())
  afterEach(async () => {
    expect(allRequestText(), 'no request may carry the plaintext').to.not.include(PLAINTEXT)
    server.resetHandlers()
    resetClientCache()
    await resetDistClient()
  })
  after(() => {
    server.close()
    cleanupTestAuth()
    removeWorkspaces()
  })

  describe('D1: a secret value holding U+FFFD is refused from every source', () => {
    const createFresh = () => {
      resetState()
      workspace({'quonfig.json': ONE_KEYSET})
    }

    for (const [label, argv, setup, teardown] of [
      ['--value', [`--value=${BAD}`], createFresh, () => {}],
      [
        '--value-from-env',
        ['--value-from-env=QFG_FINAL_SRC'],
        () => {
          createFresh()
          process.env.QFG_FINAL_SRC = BAD
        },
        () => delete process.env.QFG_FINAL_SRC,
      ],
      [
        '--value-stdin (valid UTF-8 that encodes U+FFFD)',
        ['--value-stdin'],
        () => {
          createFresh()
          setStdin(`${BAD}\n`)
        },
        restoreStdin,
      ],
      [
        'the masked prompt',
        [],
        () => {
          createFresh()
          fakeTty(`${BAD}\r`)
        },
        restoreTty,
      ],
    ] as const) {
      test
        .do(setup)
        .finally(teardown)
        .stdout()
        .stderr()
        .command(['create', 'stripe.key', '--secret', ...argv])
        .catch((error) => {
          expect(error.message).to.equal(`Failed to create secret: ${FFFD_REFUSAL}`)
          expect(error.message).to.not.include(PLAINTEXT)
          expect(pushes()).to.deep.equal([])
        })
        .it(`create --secret, ${label}`, (ctx) => {
          expect(ctx.stdout + ctx.stderr).to.not.include(PLAINTEXT)
        })

      test
        .do(() => {
          setup()
          listedSecret()
        })
        .finally(teardown)
        .stdout()
        .stderr()
        .command(['set-default', 'db.password', '--environment=production', '--confirm', ...argv])
        .catch((error) => {
          expect(error.message).to.equal(`Failed to change default: ${FFFD_REFUSAL}`)
          expect(pushes()).to.deep.equal([])
        })
        .it(`set-default on a secret, ${label}`, (ctx) => {
          expect(ctx.stdout + ctx.stderr).to.not.include(PLAINTEXT)
        })
    }
  })

  describe('D2: Ctrl-C at a prompt removes the snapshot and exits 130, writing nothing', () => {
    let before: string[]
    beforeEach(() => {
      before = snapshotDirs()
    })

    test
      .do(() => {
        listedSecret()
        fakeTty('\u0003')
      })
      .finally(restoreTty)
      .stdout()
      .stderr()
      .command(['set-default', 'db.password', '--environment=production', `--value=${PLAINTEXT}`])
      .catch((error) => {
        expect((error as {oclif?: {exit?: number}}).oclif?.exit).to.equal(130)
        expect(error.message).to.equal('Interrupted: nothing was written')
      })
      .it('at the confirm prompt', () => {
        expect(pushes()).to.deep.equal([])
        expect(snapshotDirs()).to.deep.equal(before)
      })

    test
      .do(() => {
        resetState()
        workspace({'quonfig.json': TWO_KEYSETS})
        fakeTty('\u0003')
      })
      .finally(restoreTty)
      .stdout()
      .stderr()
      .command(['create', 'stripe.key', '--secret', `--value=${PLAINTEXT}`])
      .catch((error) => expect((error as {oclif?: {exit?: number}}).oclif?.exit).to.equal(130))
      .it('at the keyset prompt', () => {
        expect(pushes()).to.deep.equal([])
        expect(snapshotDirs()).to.deep.equal(before)
      })

    test
      .do(() => {
        resetState()
        workspace({'quonfig.json': ONE_KEYSET})
        fakeTty('\u0003')
      })
      .finally(restoreTty)
      .stdout()
      .stderr()
      .command(['create', 'stripe.key', '--secret'])
      .catch((error) => expect((error as {oclif?: {exit?: number}}).oclif?.exit).to.equal(130))
      .it('at the masked value prompt', () => {
        expect(pushes()).to.deep.equal([])
        expect(snapshotDirs()).to.deep.equal(before)
      })
  })

  describe('E2 and R1: the environment prompt is interruptible; stdin is left as it was', () => {
    let before: string[]
    beforeEach(() => {
      before = snapshotDirs()
    })

    test
      .do(() => {
        listedSecret()
        fakeTty('\u0003')
      })
      .finally(restoreTty)
      .stdout()
      .stderr()
      .command(['set-default', 'db.password', `--value=${PLAINTEXT}`])
      .catch((error) => expect((error as {oclif?: {exit?: number}}).oclif?.exit).to.equal(130))
      .it('Ctrl-C at the environment prompt removes the snapshot and exits 130', () => {
        expect(pushes()).to.deep.equal([])
        expect(snapshotDirs()).to.deep.equal(before)
      })

    let flowing: boolean | null | undefined
    test
      .do(() => {
        listedSecret()
        setStdin('')
      })
      .stdout()
      .stderr()
      .command(['set-default', 'db.password', '--environment=production', `--value=${PLAINTEXT}`, '--confirm'])
      .do(() => {
        flowing = (process.stdin as unknown as {readableFlowing: boolean | null}).readableFlowing
      })
      .finally(restoreStdin)
      .it('with --confirm no prompt runs, so stdin is never read', () => {
        expect(pushes()).to.have.length(1)
        expect(flowing).to.equal(null)
      })

    let stdinPaused: boolean | undefined
    test
      .do(() => {
        listedSecret()
        fakeTty('y\r')
      })
      .stdout()
      .stderr()
      .command(['set-default', 'db.password', '--environment=production', `--value=${PLAINTEXT}`])
      .do(() => {
        stdinPaused = (process.stdin as unknown as {isPaused: () => boolean}).isPaused()
      })
      .finally(restoreTty)
      .it('after a prompted write, stdin is paused again (nothing keeps the process alive)', () => {
        expect(pushes()).to.have.length(1)
        expect(stdinPaused).to.equal(true)
      })
  })

  describe('D3, D4, D6: the old-format refusal', () => {
    const twinWithFailingSnapshot = () => {
      listedSecret({'configs/db.password.json': JSON.stringify(oldFormatConfig('db.password'))})
      state.listed = [{key: 'db.password', type: 'config', valueType: 'string'}]
      state.documents = {'db.password': oldFormatConfig('db.password')}
      state.tokenStatus = 500
    }

    test
      .do(twinWithFailingSnapshot)
      .stdout()
      .stderr()
      .command(['set-default', 'db.password', '--environment=production', `--value=${PLAINTEXT}`, '--confirm'])
      .catch((error) => {
        expect(error.message).to.equal(
          'Failed to change default: db.password holds old-format encrypted values in configs/ (secrets/ could not be checked: qfg could not read the workspace repo), so this qfg cannot tell whether a secrets/ copy exists; nothing was written. Fix access to the workspace repo and run the command again.',
        )
        expect(error.message).to.not.include('0.13.0')
      })
      .it('D3: when secrets/ cannot be checked it says so and does not suggest an old qfg')

    it('qfg-8seuf D2: the shared text points at qfg secret migrate (shipped), not a later release or an old qfg', () => {
      const text = oldFormatRefusal('db.password')
      expect(text).to.equal(
        'db.password holds old-format encrypted values, which this version of qfg cannot change. ' +
          'Move them to secrets/ with `qfg secret migrate --map OLD_ENV_VAR=QUONFIG_KEYSET_NAME` ' +
          '(one --map per old key; without --apply it only shows the plan), ' +
          'then run qfg set-default db.password again.',
      )
      // A bare `qfg secret migrate` is refused: --map is required (validator, cli#127).
      expect(text).to.not.match(/`qfg secret migrate`/)
      expect(text).to.not.include('later release')
      expect(text).to.not.include('0.13.0')
      expect(text).to.not.include('npx')
    })

    for (const withSecret of [false, true]) {
      test
        .do(() => {
          listedSecret()
          workspace({
            'configs/db.password.json': JSON.stringify(oldFormatConfig('db.password')),
            'quonfig.json': TWO_KEYSETS,
          })
          state.listed = [{key: 'db.password', type: 'config', valueType: 'string'}]
          state.documents = {'db.password': oldFormatConfig('db.password')}
        })
        .stdout()
        .stderr()
        .command([
          'set-default',
          'db.password',
          '--environment=production',
          `--value=${PLAINTEXT}`,
          '--confirm',
          ...(withSecret ? ['--secret'] : []),
        ])
        .catch((error) =>
          expect(error.message).to.equal(`Failed to change default: ${oldFormatRefusal('db.password')}`),
        )
        .it(`D6: the same "Failed to change default:" prefix ${withSecret ? 'with' : 'without'} --secret`)
    }

    it('D5: the set-default help and the README say what the refusal says', () => {
      expect(SetDefault.description).to.not.include('(coming)')
      expect(SetDefault.description).to.include('qfg secret migrate')
      // qfg-8seuf D2: migrate ships in this release.
      expect(SetDefault.description).to.not.include('later release')
      expect(SetDefault.description).to.not.include('0.13.0')
      expect(SetDefault.description.replaceAll('\n', ' ')).to.include(
        'move it to secrets/ with `qfg secret migrate --map OLD_ENV_VAR=QUONFIG_KEYSET_NAME` (one --map per old key; without --apply it only shows the plan), then use set-default.',
      )
      const readme = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../README.md'),
        'utf8',
      )
      expect(readme).to.not.include('migrate (coming)')
    })
  })

  describe('D6 nits', () => {
    test
      .stdout()
      .stderr()
      .command([
        'set-default',
        'db.password',
        '--environment=production',
        `--value=${PLAINTEXT}`,
        '--confirm',
        '--secret-key-name=x',
      ])
      .catch((error) => expect(error.message).to.match(/--secret-key-name no longer applies\. Use --keyset\.$/))
      .it('set-default <secret> --secret-key-name prints only the error', (ctx) => {
        expect(ctx.stderr).to.not.include('Note: --secret-key-name')
      })

    test
      .do(() => {
        resetState()
        workspace({'configs/plain.config.json': '{}', 'quonfig.json': TWO_KEYSETS})
        state.listed = [{key: 'plain.config', type: 'config', valueType: 'string'}]
        state.documents = {
          'plain.config': {
            commitSha: 'a'.repeat(40),
            default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {type: 'string', value: 'p'}}]},
            environments: [],
            key: 'plain.config',
            type: 'config',
            valueType: 'string',
          },
        }
      })
      .stdout()
      .stderr()
      .command([
        'set-default',
        'plain.config',
        '--environment=production',
        '--value=x',
        '--confirm',
        '--secret-key-name=x',
      ])
      .catch(() => {})
      .it('set-default <plain config> --secret-key-name prints the note once', (ctx) => {
        expect(ctx.stderr.split('Note: --secret-key-name no longer applies')).to.have.length(2)
      })

    for (const [label, files, message] of [
      ['the key exists', {'secrets/stripe.key.json': storedSecret('stripe.key')}, /already exists \(as a secret\)/],
      ['there are no keysets', {}, /This workspace has no keysets/],
    ] as const) {
      test
        .do(() => {
          resetState()
          workspace({'quonfig.json': label === 'the key exists' ? ONE_KEYSET : '{"workspace":"w"}', ...files})
          fakeTty('')
        })
        .finally(restoreTty)
        .stdout()
        .stderr()
        .command(['create', 'stripe.key', '--secret'])
        .catch((error) => expect(error.message).to.match(message))
        .it(`interactive create --secret is refused before the value prompt when ${label}`, (ctx) => {
          expect(ctx.stdout).to.not.include('Secret value')
        })
    }

    describe('the QUONFIG_DIR mirror commits with the right verb (M14), and --json counts kept rules (M27)', () => {
      let dir: string
      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qfg-mirror-git-'))
        fs.writeFileSync(path.join(dir, 'quonfig.json'), '{}')
        const env = {
          ...process.env,
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_AUTHOR_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
        }
        execFileSync('git', ['init', '-q'], {cwd: dir, env})
        execFileSync('git', ['-c', 'commit.gpgsign=false', 'add', '-A'], {cwd: dir, env})
        execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed'], {cwd: dir, env})
        process.env.QUONFIG_DIR = dir
        // The mirror commits in QUONFIG_DIR; CI runners have no git identity.
        for (const [k, v] of Object.entries(IDENTITY)) process.env[k] = v
      })
      afterEach(() => {
        for (const k of Object.keys(IDENTITY)) delete process.env[k]
        delete process.env.QUONFIG_DIR
        fs.rmSync(dir, {force: true, recursive: true})
      })
      const lastSubject = () => execFileSync('git', ['log', '-1', '--format=%s'], {cwd: dir, encoding: 'utf8'}).trim()

      test
        .do(() => {
          resetState()
          workspace({'quonfig.json': ONE_KEYSET})
        })
        .stdout()
        .stderr()
        .command([
          'create',
          'stripe.key',
          '--secret',
          `--value=${PLAINTEXT}`,
          '--workspace',
          'test-organization/test-workspace',
        ])
        .it('create commits "Create secret"', () => expect(lastSubject()).to.equal('Create secret: stripe.key'))

      test
        .stdout()
        .stderr()
        .command([
          'set-default',
          'db.password',
          '--environment=production',
          `--value=${PLAINTEXT}`,
          '--confirm',
          '--json',
          '--workspace',
          'test-organization/test-workspace',
        ])
        .it('set-default commits "Update secret" and reports keptTargetingRuleCount', (ctx) => {
          expect(lastSubject()).to.equal('Update secret: db.password')
          expect(JSON.parse(ctx.stdout).keptTargetingRuleCount).to.equal(1)
        })
    })
  })
})
