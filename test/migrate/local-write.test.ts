/**
 * qfg-mol-hle PR 5 (D3): keys are pooled across every family, secrets
 * included (spec 11.6), so the key rewriter's workspace seed reads secrets/
 * too. An import that case-collides with an existing secret then renames
 * around it instead of failing at the push hook.
 */
import {expect} from 'chai'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  getKeyRewrites,
  planKeyRewritesForChanges,
  resetKeyRewriter,
  resolveKey,
} from '../../src/migrate/key-rewriter.js'
import {collectExistingWorkspaceKeys} from '../../src/migrate/local-write.js'
import {KNOWN_DIRS} from '../../src/verify/validate.js'

describe('collectExistingWorkspaceKeys (qfg-mol-hle PR 5, D3)', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qfg-local-write-'))
  })
  afterEach(() => {
    resetKeyRewriter()
    fs.rmSync(dir, {force: true, recursive: true})
  })

  const put = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true})
    fs.writeFileSync(path.join(dir, rel), '{}')
  }

  it('existing secret keys seed the key rewriter', () => {
    put('secrets/db.password.json')
    put('configs/pricing.json')
    expect(collectExistingWorkspaceKeys(dir)).to.have.members(['db.password', 'pricing'])

    // An incoming case-variant of the secret's key is renamed, not kept.
    planKeyRewritesForChanges([{key: 'DB.Password'}], undefined, collectExistingWorkspaceKeys(dir))
    expect(resolveKey('DB.Password').toLowerCase()).to.not.equal('db.password')
    expect(getKeyRewrites().map((r) => r.source)).to.include('DB.Password')
  })

  it('reads every directory the validator owns', () => {
    for (const d of KNOWN_DIRS) put(`${d}/k-${d}.json`)
    expect(collectExistingWorkspaceKeys(dir)).to.have.members([...KNOWN_DIRS].map((d) => `k-${d}`))
  })
})
