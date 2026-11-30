/**
 * The cross-SDK keyset-name rule on the write path (bead qfg-mol-hle, #120
 * after merging #121): a valid name is cut to 64 characters plus `...` in
 * every text a write prints; the commit message and the stored value keep
 * the full name. Keys are minted at run time.
 */
import {expect, test} from '@oclif/test'

import {movedKeysetNotice} from '../../src/secrets/choose-keyset.js'
import {readWorkspaceKeysets} from '../../src/secrets/workspace-keysets.js'
import {keysetChoiceLabel} from '../../src/ui/get-keyset.js'
import {resetClientCache} from '../../src/util/get-client.js'
import {quonfigJson, testKey} from '../secrets/plumbing-fixtures.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {
  pushes,
  removeWorkspaces,
  resetState,
  restoreStdin,
  server,
  setStdin,
  workspace,
} from './secret-write-fixtures.js'

const LONG = `QUONFIG_KEYSET_${'L'.repeat(200)}`
const SHOWN = `${LONG.slice(0, 64)}...`
const OTHER = `QUONFIG_KEYSET_${'M'.repeat(100)}`
const key = testKey()

describe('keyset names on the write path (qfg-mol-hle #120 merge)', function () {
  this.timeout(30_000)

  it('the move notice cuts both names', () => {
    const text = movedKeysetNotice('db.password', 'production', LONG, OTHER)
    expect(text).to.equal(
      `Moving db.password (production) from ${SHOWN} to ${OTHER.slice(0, 64)}...: runtimes that hold only ${SHOWN} will fail to read it.`,
    )
  })

  it('the keyset prompt shows the cut name; the choice value stays full', () => {
    const label = keysetChoiceLabel(
      {annotation: 'not on this machine', name: LONG, writeFingerprint: key.fingerprint},
      67,
    )
    expect(label.startsWith(`${SHOWN}  writes use ${key.fingerprint}`)).to.equal(true)
    expect(label).to.not.include(LONG)
  })

  it('a keyset problem names the cut keyset', () => {
    const {keysets} = readWorkspaceKeysets(quonfigJson({[LONG]: {publicKeys: []}}))
    const problem = keysets[0].writeKey.ok ? '' : keysets[0].writeKey.problem
    expect(problem).to.equal(`quonfig.json secrets.keysets.${SHOWN}.publicKeys is empty`)
  })

  describe('create --secret', () => {
    before(() => {
      setupTestAuth()
      server.listen({onUnhandledRequest: 'error'})
    })
    beforeEach(() => {
      resetState()
      workspace({'quonfig.json': quonfigJson({[LONG]: {publicKeys: [key.publicEntry]}})})
    })
    afterEach(() => {
      server.resetHandlers()
      resetClientCache()
    })
    after(() => {
      server.close()
      cleanupTestAuth()
      removeWorkspaces()
    })

    test
      .do(() => setStdin('FAKE_LONG_KEYSET_write_0001\n'))
      .finally(restoreStdin)
      .stdout()
      .stderr()
      .command(['create', 'long.secret', '--secret', '--value-stdin'])
      .it('the success line and notices cut the name; the commit and value keep it whole', (ctx) => {
        expect(ctx.stdout).to.include(`Created secret: long.secret on ${SHOWN} (key ${key.fingerprint})`)
        expect(ctx.stdout + ctx.stderr).to.not.include(LONG)
        expect(pushes()[0].message).to.equal(`qfg: create secret long.secret on ${LONG} ${key.fingerprint}`)
        expect(pushes()[0].files[0].afterJson).to.include(`qf1:${LONG}:${key.fingerprint}:`)
      })
  })
})
