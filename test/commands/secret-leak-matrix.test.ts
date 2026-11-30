import type {SetupServer} from 'msw/node'

import {expect, test} from '@oclif/test'

import {resetClientCache} from '../../src/util/get-client.js'
import {server as createServer} from '../responses/create.js'
import {server as getServer} from '../responses/get.js'
import {confidentialOverridePlaintext, server as infoServer} from '../responses/info.js'
import {server as setDefaultServer} from '../responses/set-default.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import * as qf1Reads from './secret-read-fixtures.js'

/**
 * Secret leak matrix (qfg-r3a47, from the qfg-38lp QA script).
 *
 * Every command that touches a secret or confidential value runs in each
 * output mode, and its stdout + stderr must never contain the plaintext. A
 * new command or output path that prints a value should get a row here.
 * `qfg get --reveal` is the one path meant to print plaintext and is left out;
 * `qfg history` renders server-side diffs and is covered by qfg-7usey.
 */

// Fake 64-hex keys, built at runtime so secret scanners don't flag test data.
// get's fixture ciphertext was encrypted with the '0123456789abcdef' key.
const ENCRYPTION_KEY = 'c8'.repeat(32)
const GET_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)

const MODES: Array<{label: string; flags: string[]}> = [
  {flags: [], label: 'text'},
  {flags: ['--json'], label: '--json'},
  {flags: ['--verbose'], label: '--verbose'},
]

type Row = {
  argv: string[]
  /**
   * qf1 ciphertext: never in text or --json output. --verbose request logs
   * keep ciphertext as they do for decryptWith values (plan R14): it is not
   * the secret.
   */
  ciphertext?: string
  /** The command throws (a refusal, or `qfg run`'s child-exit marker under NODE_ENV=test); output and error are checked. */
  fails?: boolean
  label: string
  sentinels: string[]
  setup?: () => void
}

/** qf1 reads (qfg-mol-hle PR 4): neither the plaintext nor the ciphertext is ever printed. */
const qf1Info = () => {
  qf1Reads.resetReadState()
  qf1Reads.state.documents = {'db.password': {...qf1Reads.secretDocument('db.password'), commitSha: 'a'.repeat(40)}}
}

const QF1_READ_ROWS: Row[] = [
  {
    argv: ['get', 'db.password', '--environment=production'],
    label: 'get on a qf1 secret',
    ciphertext: qf1Reads.SECRET,
    sentinels: [qf1Reads.PLAINTEXT],
  },
  {
    argv: ['get', 'prefix.only', '--environment=production'],
    label: 'get on a qf1-prefixed value',
    ciphertext: qf1Reads.SECRET,
    sentinels: [qf1Reads.PLAINTEXT],
  },
  {
    argv: ['info', 'db.password', '--exclude-evaluations'],
    label: 'info on a qf1 secret',
    ciphertext: qf1Reads.SECRET,
    sentinels: [qf1Reads.PLAINTEXT],
    setup: qf1Info,
  },
  {
    argv: ['run', '--env=DB=db.password', '--environment=production', '--', process.execPath, '-e', ''],
    fails: true,
    label: 'run on a qf1 secret (the child prints nothing)',
    ciphertext: qf1Reads.SECRET,
    sentinels: [qf1Reads.PLAINTEXT],
  },
]

const GROUPS: Array<{env: Record<string, string | undefined>; name: string; rows: Row[]; server: SetupServer}> = [
  {
    env: {[qf1Reads.KEYSET]: qf1Reads.key.privateEntry},
    name: 'qf1 reads, key held',
    rows: QF1_READ_ROWS,
    server: qf1Reads.server,
  },
  {
    env: {[qf1Reads.KEYSET]: undefined},
    name: 'qf1 reads, key not held',
    rows: QF1_READ_ROWS,
    server: qf1Reads.server,
  },
  {
    env: {QUONFIG_INTEGRATION_TEST_ENCRYPTION_KEY: ENCRYPTION_KEY},
    name: 'create',
    rows: [
      {
        argv: ['create', 'matrix.secret', '--type=string', '--secret', '--value=FAKE_MATRIX_CREATE_SECRET_01'],
        label: 'create --secret',
        sentinels: ['FAKE_MATRIX_CREATE_SECRET_01'],
      },
      {
        argv: ['create', 'matrix.conf', '--type=string', '--confidential', '--value=FAKE_MATRIX_CREATE_CONF_02'],
        label: 'create --confidential',
        sentinels: ['FAKE_MATRIX_CREATE_CONF_02'],
      },
    ],
    server: createServer,
  },
  {
    env: {QUONFIG_INTEGRATION_TEST_ENCRYPTION_KEY: ENCRYPTION_KEY},
    name: 'set-default',
    rows: [
      {
        argv: [
          'set-default',
          'jeffreys.test.key.reforge',
          '--environment=Staging',
          '--secret',
          '--value=FAKE_MATRIX_SD_SECRET_03',
          '--confirm',
        ],
        label: 'set-default --secret',
        sentinels: ['FAKE_MATRIX_SD_SECRET_03'],
      },
      {
        argv: ['set-default', 'robocop-secret', '--environment=Staging', '--value=FAKE_MATRIX_SD_AUTO_04', '--confirm'],
        label: 'set-default on an encrypted key (auto-detected)',
        sentinels: ['FAKE_MATRIX_SD_AUTO_04'],
      },
      {
        argv: [
          'set-default',
          'env-only.secret',
          '--environment=Staging',
          '--value=FAKE_MATRIX_SD_ENVONLY_05',
          '--confirm',
        ],
        label: 'set-default on a key encrypted only per-environment (auto-detected)',
        sentinels: ['FAKE_MATRIX_SD_ENVONLY_05'],
      },
      {
        argv: [
          'set-default',
          'confidential.plain',
          '--environment=Staging',
          '--confidential',
          '--value=FAKE_MATRIX_SD_CONF_06',
          '--confirm',
        ],
        label: 'set-default --confidential',
        sentinels: ['FAKE_MATRIX_SD_CONF_06', 'FAKE_OLD_CONFIDENTIAL_0001'],
      },
      {
        argv: [
          'set-default',
          'confidential.plain',
          '--environment=Staging',
          '--value=FAKE_MATRIX_SD_CONF_07',
          '--confirm',
        ],
        label: 'set-default on a confidential key (auto-detected)',
        sentinels: ['FAKE_MATRIX_SD_CONF_07', 'FAKE_OLD_CONFIDENTIAL_0001'],
      },
    ],
    server: setDefaultServer,
  },
  {
    env: {TEST_CLI_ENCRYPTION_KEY: GET_ENCRYPTION_KEY},
    name: 'get',
    rows: [
      {
        argv: ['get', 'encrypted.config', '--environment=[default]'],
        label: 'get on a secret',
        sentinels: ['test-secret'],
      },
      {
        argv: ['get', 'confidential.plain', '--environment=[default]'],
        label: 'get on a confidential value',
        sentinels: ['FAKE_CONF_PLAINTEXT_0001'],
      },
    ],
    server: getServer,
  },
  {
    env: {},
    name: 'info',
    rows: [
      {
        argv: ['info', 'a.confidential.config', '--exclude-evaluations'],
        label: 'info on a confidential value',
        sentinels: ['FAKE_INFO_CONFIDENTIAL_0001'],
      },
      {
        argv: ['info', 'a.secret.config', '--exclude-evaluations'],
        label: 'info on a secret with a confidential override',
        sentinels: [confidentialOverridePlaintext],
      },
    ],
    server: infoServer,
  },
]

describe('secret leak matrix (qfg-r3a47)', () => {
  before(() => setupTestAuth())
  after(() => cleanupTestAuth())

  for (const group of GROUPS) {
    describe(group.name, () => {
      // A request with no handler fails instead of reaching a real server.
      before(() => group.server.listen({onUnhandledRequest: 'error'}))
      afterEach(() => {
        group.server.resetHandlers()
        resetClientCache()
      })
      after(() => group.server.close())

      for (const row of group.rows) {
        for (const mode of MODES) {
          let thrown: unknown
          const base = test
            .env(group.env)
            .do(() => {
              thrown = undefined
              if (group.server === qf1Reads.server) qf1Reads.resetReadState()
              row.setup?.()
            })
            .stdout()
            .stderr()
            .command([...row.argv, ...mode.flags])
          const chain = row.fails
            ? base.catch((error) => {
                thrown = error
              })
            : base
          chain.it(`${row.label} [${mode.label}] prints no plaintext`, (ctx) => {
            const errorText = thrown instanceof Error ? `${thrown.message}\n${JSON.stringify(thrown)}` : ''
            const output = ctx.stdout + ctx.stderr + errorText
            expect(output, 'command printed nothing; is the fixture wired?').to.not.equal('')
            for (const sentinel of row.sentinels) expect(output).to.not.contain(sentinel)
            if (row.ciphertext && mode.label !== '--verbose') {
              expect(output, 'the ciphertext is shown redacted, not as the value').to.not.contain(row.ciphertext)
            }

            expect(output, 'no private key entry is ever printed').to.not.match(/qf1-priv-/)
          })
        }
      }
    })
  }
})
