/**
 * The per-format table of key entries (bead qfg-mol-5l7.2): new keyset code
 * looks up a public or private entry's format by its prefix instead of
 * hard-coding qf1, so a later format (`--alg`) is one more row. Only qf1
 * exists today. Keys are minted at run time.
 */
import {expect} from 'chai'

import {KEY_FORMATS, formatOfPrivateEntry, formatOfPublicEntry, keyFormat} from '../../src/secrets/key-formats.js'
import {fingerprint, parsePrivateKeyEntry, publicKeyFromPrivate} from '../../src/secrets/qf1.js'
import {testKey} from './plumbing-fixtures.js'

const k = testKey()

describe('key formats (qfg-mol-5l7.2)', () => {
  it('has exactly one format today, qf1, with the spec 6.1 prefixes', () => {
    expect(KEY_FORMATS.map((f) => f.version)).to.deep.equal(['qf1'])
    expect(keyFormat('qf1')).to.include({privatePrefix: 'qf1-priv-', publicPrefix: 'qf1-pub-', version: 'qf1'})
  })

  it('finds a format by an entry prefix, public or private, and nothing for the wrong kind', () => {
    expect(formatOfPublicEntry(k.publicEntry)?.version).to.equal('qf1')
    expect(formatOfPrivateEntry(k.privateEntry)?.version).to.equal('qf1')
    expect(formatOfPublicEntry(k.privateEntry)).to.equal(undefined)
    expect(formatOfPrivateEntry(k.publicEntry)).to.equal(undefined)
  })

  for (const entry of ['qf2-pub-abc', 'QF1-PUB-x', '', 42, undefined, null]) {
    it(`knows no format for ${JSON.stringify(entry)}`, () => {
      expect(formatOfPublicEntry(entry)).to.equal(undefined)
      expect(formatOfPrivateEntry(entry)).to.equal(undefined)
    })
  }

  it('fingerprints a public entry and refuses an invalid one without echoing it', () => {
    const qf1 = keyFormat('qf1')
    expect(qf1.publicFingerprint(k.publicEntry)).to.equal(k.fingerprint)
    const bad = `qf1-pub-${'A'.repeat(42)}`
    expect(() => qf1.publicFingerprint(bad)).to.throw(/public key entry/)
    try {
      qf1.publicFingerprint(bad)
    } catch (error) {
      expect((error as Error).message).to.not.contain(bad)
    }
  })

  it('derives the public entry of a private entry, and refuses a public entry as private', () => {
    const qf1 = keyFormat('qf1')
    expect(qf1.publicEntryOf(k.privateEntry)).to.equal(k.publicEntry)
    expect(() => qf1.publicEntryOf(k.publicEntry)).to.throw(/private key entry/)
  })

  it('mints a keypair whose fingerprint is not in the set, as entries that match each other', () => {
    const qf1 = keyFormat('qf1')
    const minted = qf1.mint(new Set([k.fingerprint]))
    expect(minted.fingerprint).to.not.equal(k.fingerprint)
    expect(minted.privateEntry).to.match(/^qf1-priv-[\w-]{43}$/)
    expect(minted.publicEntry).to.match(/^qf1-pub-[\w-]{43}$/)
    expect(fingerprint(publicKeyFromPrivate(parsePrivateKeyEntry(minted.privateEntry)))).to.equal(minted.fingerprint)
    expect(qf1.publicEntryOf(minted.privateEntry)).to.equal(minted.publicEntry)
  })
})
