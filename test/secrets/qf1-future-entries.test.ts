/**
 * qfg-0wbpl.2: the keyset env var tolerates future-version private entries
 * (spec 6.2 as revised by qfg-0wbpl.1). qf2 is a real format since
 * qfg-71so0.9, so the stand-in here is qf3, and a malformed qf2-priv- entry
 * now fails the keyset like a malformed qf1 one (qf2 spec 6.2).
 *
 * An entry that full-string matches ^qf([3-9]|[1-9][0-9]+)-priv-[A-Za-z0-9_-]+$
 * is skipped with one warning per parse that names the keyset, the entry's
 * 1-based position and its version prefix, never the body. Every other bad
 * entry still makes the keyset keyset_invalid. A keyset holding only
 * future-version entries is present with no qf1 keys: qf1 values on it fail
 * key_not_held with an empty held list.
 *
 * Keys are throwaways derived at run time from a public label.
 */
import {expect} from 'chai'
import {createHash} from 'node:crypto'

import {secretStatus, formatSecretStatus} from '../../src/secrets/keyset-status.js'
import {
  Qf1Error,
  decrypt,
  encrypt,
  fingerprint,
  formatPrivateKeyEntry,
  formatPublicKeyEntry,
  parseKeysetEnv,
  publicKeyFromPrivate,
  setKeysetWarningSink,
} from '../../src/secrets/qf1.js'
import {parseKeysetEnvDetailed} from '../../src/secrets/qf1-internal.js'

const label = (s: string) => createHash('sha256').update(`qfg-0wbpl.2 future entries key: ${s}`).digest()
const privA = label('A')
const pubA = publicKeyFromPrivate(privA)
const entryA = formatPrivateKeyEntry(privA)
const fpA = fingerprint(pubA)
// The body of a future entry is opaque to qf1; this one is a label, not a key.
const BODY = 'FUTUREBODYsentinel_0123456789-abcdefghijklmnopqrstuvwxyz'
const QF3 = `qf3-priv-${BODY}`
const QF10 = `qf10-priv-${BODY}`

function qf1ErrorOf(fn: () => unknown): Qf1Error {
  try {
    fn()
  } catch (error) {
    expect(error).to.be.instanceOf(Qf1Error)
    return error as Qf1Error
  }

  throw new Error('expected a Qf1Error')
}

describe('keyset env var: future-version private entries (qfg-0wbpl.2, spec 6.2)', () => {
  let warnings: string[]
  let restore: () => void

  beforeEach(() => {
    warnings = []
    restore = setKeysetWarningSink((message) => warnings.push(message))
  })
  afterEach(() => restore())

  const value = encrypt({
    keyset: 'QUONFIG_KEYSET_PROD',
    plaintext: 'FAKE_FUTURE_plaintext_1',
    recipient: formatPublicKeyEntry(pubA),
  })

  it('a qf1 key next to a qf3-priv entry decrypts, in either order', () => {
    for (const env of [`${entryA},${QF3}`, `${QF3},${entryA}`]) {
      expect(decrypt(value, {QUONFIG_KEYSET_PROD: env}), env.slice(0, 4)).to.equal('FAKE_FUTURE_plaintext_1')
    }
  })

  it('a qf10-priv entry is skipped too', () => {
    expect(decrypt(value, {QUONFIG_KEYSET_PROD: `${QF10},${entryA}`})).to.equal('FAKE_FUTURE_plaintext_1')
  })

  it('reports skipped entries by 1-based position and version prefix', () => {
    const parsed = parseKeysetEnvDetailed('QUONFIG_KEYSET_PROD', ` ${QF3} ,${entryA},\n${QF10}`)
    expect([...parsed.held.keys()]).to.deep.equal([fpA])
    expect(parsed.skipped).to.deep.equal([
      {entry: 1, version: 'qf3'},
      {entry: 3, version: 'qf10'},
    ])
  })

  it('warns once per parse, naming keyset, position and version, never the body', () => {
    parseKeysetEnv('QUONFIG_KEYSET_PROD', `${QF3},${entryA},${QF10}`)
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.include('QUONFIG_KEYSET_PROD')
    expect(warnings[0]).to.include('entry 1 (qf3)')
    expect(warnings[0]).to.include('entry 3 (qf10)')
    expect(warnings[0]).to.not.include('FUTUREBODY')
    expect(warnings[0]).to.not.include(entryA.slice(9, 20))
  })

  it('no warning when there is no future entry', () => {
    parseKeysetEnv('QUONFIG_KEYSET_PROD', entryA)
    expect(warnings).to.deep.equal([])
  })

  it('only future entries: the keyset is present with no qf1 keys, so a qf1 value is key_not_held', () => {
    expect(parseKeysetEnv('QUONFIG_KEYSET_PROD', `${QF3},${QF10}`).size).to.equal(0)
    const err = qf1ErrorOf(() => decrypt(value, {QUONFIG_KEYSET_PROD: QF3}))
    expect(err.code).to.equal('key_not_held')
    expect(err.held).to.deep.equal([])
  })

  it('everything else is still keyset_invalid, by position', () => {
    const bad: Array<[string, string]> = [
      ['qf0-priv-', `qf0-priv-${BODY}`],
      ['uppercase QF3-PRIV-', `QF3-PRIV-${BODY}`],
      ['qf3-pub-', `qf3-pub-${BODY}`],
      ['qf3-priv- with an illegal character', `qf3-priv-${BODY}.x`],
      ['qf3-priv- with an empty body', 'qf3-priv-'],
      ['a malformed qf2-priv- entry (qf2 is no longer a future version)', `qf2-priv-${BODY}`],
      ['qf2-priv- with an empty body', 'qf2-priv-'],
      ['qf02-priv- (leading zero)', `qf02-priv-${BODY}`],
      ['a malformed qf1-priv- entry', `${entryA.slice(0, -1)}`],
      ['whitespace inside', `qf3-priv-${BODY.slice(0, 5)} ${BODY.slice(5)}`],
      ['a ; separator', `${QF3};${entryA}`],
    ]
    for (const [name, entry] of bad) {
      const err = qf1ErrorOf(() => parseKeysetEnv('QUONFIG_KEYSET_PROD', `${entryA},${entry}`))
      expect(err.code, name).to.equal('keyset_invalid')
      expect(err.entry, name).to.equal(2)
      expect(err.message, name).to.not.include('FUTUREBODY')
    }
  })

  it('qfg secret status shows a skipped entry as a future-version key, ignored', () => {
    const manifest = JSON.stringify({
      environments: ['production'],
      secrets: {keysets: {QUONFIG_KEYSET_PROD: {publicKeys: [formatPublicKeyEntry(pubA)]}}},
    })
    const report = secretStatus(
      {documents: new Map(), quonfigJson: manifest},
      {QUONFIG_KEYSET_PROD: `${entryA},${QF3}`},
    )
    expect(report.keysets[0].local).to.deep.include({held: [fpA], state: 'holds'})
    const text = formatSecretStatus(report)
    expect(text).to.include(`QUONFIG_KEYSET_PROD on this machine holds ${fpA}`)
    expect(text).to.include('entry 2 is a future-version key (qf3), ignored')
    expect(text).to.not.include('FUTUREBODY')
    expect(warnings, 'status shows it inline, not as a warning too').to.deep.equal([])
  })
})
