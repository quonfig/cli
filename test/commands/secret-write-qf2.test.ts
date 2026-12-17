/**
 * Secret writes to a qf2 (X-Wing) key go through the same commit self-checks as
 * qf1 ones (qfg-71so0.9): the checks build the value prefix from the key's
 * format, not a hard-coded qf1:.
 */
import {expect, test} from '@oclif/test'

import {keyFormat} from '../../src/secrets/key-formats.js'
import {decrypt} from '../../src/secrets/qf1.js'
import {xwingMissing} from '../../src/secrets/xwing.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {quonfigJson} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {allRequestText, pushes, removeWorkspaces, resetState, server, workspace} from './secret-write-fixtures.js'

const PLAINTEXT = 'FAKE_QF2_WRITE_secret_value_0001'

const resetDistClient = async () => {
  const dist = '../../dist/util/get-client.js'
  ;((await import(dist)) as {resetClientCache: () => void}).resetClientCache()
}

describe('secret writes to a qf2 key (qfg-71so0.9)', function () {
  this.timeout(30_000)
  // Minting the qf2 test key needs X-Wing (Node 24.7+).
  const qf2 = xwingMissing() === undefined ? keyFormat('qf2').mint(new Set()) : undefined
  before(function () {
    if (!qf2) this.skip()
    setupTestAuth()
    server.listen({onUnhandledRequest: 'error'})
  })
  afterEach(async () => {
    expect(allRequestText(), 'no request may carry the plaintext').to.not.include(PLAINTEXT)
    server.resetHandlers()
    resetClientCache()
    await resetDistClient()
  })
  after(() => {
    if (!qf2) return
    server.close()
    cleanupTestAuth()
    removeWorkspaces()
  })

  test
    .do(() => {
      resetState()
      workspace({'quonfig.json': quonfigJson({QUONFIG_KEYSET: {publicKeys: [qf2!.publicEntry]}})})
    })
    .stdout()
    .stderr()
    .command(['create', 'stripe.key', '--secret', `--value=${PLAINTEXT}`, '--json'])
    .it('create --secret on a qf2 write key pushes one qf2 value that decrypts', (ctx) => {
      expect(pushes(), ctx.stderr).to.have.length(1)
      const doc = JSON.parse(pushes()[0].files[0].afterJson)
      const value = doc.default.rules[0].value.value as string
      expect(value.startsWith(`qf2:QUONFIG_KEYSET:${qf2!.fingerprint}:`)).to.equal(true)
      expect(decrypt(value, {QUONFIG_KEYSET: qf2!.privateEntry})).to.equal(PLAINTEXT)
    })
})
