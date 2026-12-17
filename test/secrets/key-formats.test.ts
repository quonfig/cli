/**
 * The per-format table of key entries (bead qfg-mol-5l7.2): new keyset code
 * looks up a public or private entry's format by its prefix instead of
 * hard-coding qf1. qf1 (X25519) and qf2 (X-Wing) exist; new keys are always
 * qf2 (qfg-71so0.9). Keys are minted at run time.
 */
import {expect} from 'chai'

import {
  KEY_FORMATS,
  MINT_FORMAT,
  formatOfPrivateEntry,
  formatOfPublicEntry,
  formatOfValue,
  keyFormat,
} from '../../src/secrets/key-formats.js'
import {setXwingProbeForTesting, xwingMissing} from '../../src/secrets/xwing.js'
import {fingerprint, parsePrivateKeyEntry, publicKeyFromPrivate} from '../../src/secrets/qf1.js'
import {testKey} from './plumbing-fixtures.js'

const k = testKey()

describe('key formats (qfg-mol-5l7.2)', () => {
  it('has two formats, qf1 and qf2, with their spec 6.1 prefixes', () => {
    expect(KEY_FORMATS.map((f) => f.version)).to.deep.equal(['qf1', 'qf2'])
    expect(keyFormat('qf1')).to.include({privatePrefix: 'qf1-priv-', publicPrefix: 'qf1-pub-', valuePrefix: 'qf1:'})
    expect(keyFormat('qf2')).to.include({privatePrefix: 'qf2-priv-', publicPrefix: 'qf2-pub-', valuePrefix: 'qf2:'})
  })

  it('mints qf2, always (qf2 spec 12: no flag)', () => {
    expect(MINT_FORMAT.version).to.equal('qf2')
  })

  it('finds a format by an entry prefix, public or private, and nothing for the wrong kind', () => {
    expect(formatOfPublicEntry(k.publicEntry)?.version).to.equal('qf1')
    expect(formatOfPrivateEntry(k.privateEntry)?.version).to.equal('qf1')
    expect(formatOfPublicEntry(k.privateEntry)).to.equal(undefined)
    expect(formatOfPrivateEntry(k.publicEntry)).to.equal(undefined)
  })

  for (const entry of ['qf3-pub-abc', 'QF1-PUB-x', 'QF2-PUB-x', '', 42, undefined, null]) {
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

  describe('qf2', () => {
    const qf2 = keyFormat('qf2')
    // Node below 24.7 has no ML-KEM: minting and sealing are covered there by the refusal test.
    const hasXwing = xwingMissing() === undefined
    afterEach(() => setXwingProbeForTesting())

    it('mints an X-Wing keypair whose entries match each other and whose fingerprint avoids the set', function () {
      if (!hasXwing) this.skip()
      const minted = qf2.mint(new Set([k.fingerprint]))
      expect(minted.fingerprint).to.not.equal(k.fingerprint)
      expect(minted.privateEntry).to.match(/^qf2-priv-[\w-]{43}$/)
      expect(minted.publicEntry).to.match(/^qf2-pub-[\w-]{1622}$/)
      expect(qf2.publicEntryOf(minted.privateEntry)).to.equal(minted.publicEntry)
      expect(qf2.publicFingerprint(minted.publicEntry)).to.equal(minted.fingerprint)
      expect(formatOfPublicEntry(minted.publicEntry)?.version).to.equal('qf2')
      expect(formatOfPrivateEntry(minted.privateEntry)?.version).to.equal('qf2')
    })

    it('encrypts to a qf2 key and decrypts with its private entry; the value is qf2', function () {
      if (!hasXwing) this.skip()
      const minted = qf2.mint(new Set())
      const value = qf2.encrypt('QUONFIG_KEYSET', minted.publicEntry, 'FAKE_qf2_formats_plaintext')
      expect(value.startsWith(`qf2:QUONFIG_KEYSET:${minted.fingerprint}:`)).to.equal(true)
      expect(formatOfValue(value)?.version).to.equal('qf2')
      expect(qf2.decrypt(value, {QUONFIG_KEYSET: minted.privateEntry})).to.equal('FAKE_qf2_formats_plaintext')
      expect(qf2.heldFingerprints('QUONFIG_KEYSET', `${k.privateEntry},${minted.privateEntry}`)).to.deep.equal([
        minted.fingerprint,
      ])
    })

    it('mintRefusal is undefined with X-Wing, and names unsupported_runtime and Node 24.7 without it', () => {
      if (hasXwing) expect(qf2.mintRefusal()).to.equal(undefined)
      expect(keyFormat('qf1').mintRefusal()).to.equal(undefined)
      setXwingProbeForTesting(false)
      expect(qf2.mintRefusal()).to.match(/^qf2 unsupported_runtime: .*Node 24\.7 or later/)
      expect(keyFormat('qf1').mintRefusal(), 'qf1 needs nothing new').to.equal(undefined)
      expect(() => qf2.mint(new Set())).to.throw(/unsupported_runtime/)
    })

    it('refuses an invalid qf2 public entry without echoing it', () => {
      const bad = `qf2-pub-${'A'.repeat(1622)}`
      expect(() => qf2.publicFingerprint(bad)).to.throw(/qf2 public key entry/)
      try {
        qf2.publicFingerprint(bad)
      } catch (error) {
        expect((error as Error).message).to.not.contain('AAAAAAAA')
      }
    })
  })
})
