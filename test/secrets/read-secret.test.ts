/**
 * Reading qf1 values in the CLI (bead qfg-mol-hle PR 4, plan 3.5, 3.6): row
 * classification, decryption with QUONFIG_KEYSET* from a given env, the
 * exact error texts, and the redacted summary. Keys are minted at run time.
 */
import {expect} from 'chai'

import {encrypt} from '../../src/secrets/qf1.js'
import {isQf1Row, qf1Summary, readQf1} from '../../src/secrets/read-secret.js'
import {redactedDisplay} from '../../src/util/redact.js'
import {testKey} from './plumbing-fixtures.js'

const PLAINTEXT = 'FAKE_READ_PLAINTEXT_value_9876'
const prod = testKey()
const other = testKey()
const value = encrypt({keyset: 'QUONFIG_KEYSET_PROD', plaintext: PLAINTEXT, recipient: prod.publicEntry})

describe('qf1 reads (qfg-mol-hle PR 4)', () => {
  describe('isQf1Row (fail closed)', () => {
    it('a row of type secret, with metadata type secret, or with a qf1 string value is a qf1 row', () => {
      expect(isQf1Row({key: 'k', type: 'secret', value})).to.equal(true)
      expect(isQf1Row({key: 'k', metadata: {type: 'secret'}, type: 'string', value})).to.equal(true)
      expect(isQf1Row({key: 'k', type: 'string', value})).to.equal(true)
      expect(isQf1Row({key: 'k', type: 'string', value: 'plain'})).to.equal(false)
      expect(isQf1Row({key: 'k', type: 'string', value: 42})).to.equal(false)
    })
  })

  describe('readQf1', () => {
    it('decrypts with the keyset env var', () => {
      const r = readQf1('db.password', value, {QUONFIG_KEYSET_PROD: prod.privateEntry})
      expect(r).to.deep.include({
        keyFingerprint: prod.fingerprint,
        keyset: 'QUONFIG_KEYSET_PROD',
        ok: true,
        plaintext: PLAINTEXT,
      })
    })

    it('keyset_missing names keyset and fingerprint, prefixed with the key (plan 3.6)', () => {
      const r = readQf1('db.password', value, {})
      expect(r.ok).to.equal(false)
      expect(r).to.deep.include({
        code: 'keyset_missing',
        keyFingerprint: prod.fingerprint,
        keyset: 'QUONFIG_KEYSET_PROD',
      })
      expect((r as {message: string}).message).to.equal(
        `db.password: qf1 keyset_missing: value is encrypted to QUONFIG_KEYSET_PROD fingerprint ${prod.fingerprint}; this machine has no QUONFIG_KEYSET_PROD`,
      )
    })

    it('returns the reason without the key too, for any key (one with ": " in it, a very long one)', () => {
      for (const k of ['a: b', 'x'.repeat(5000), 'db.password']) {
        const r = readQf1(k, value, {}) as {detail: string; message: string}
        const detail = `qf1 keyset_missing: value is encrypted to QUONFIG_KEYSET_PROD fingerprint ${prod.fingerprint}; this machine has no QUONFIG_KEYSET_PROD`
        expect(r.detail).to.equal(detail)
        expect(r.message).to.equal(`${k}: ${detail}`)
      }

      const malformed = readQf1('a: b', 42, {}) as {detail: string; message: string}
      expect(malformed.detail).to.equal('qf1 malformed: the secret value is not a string')
      expect(malformed.message).to.equal(`a: b: ${malformed.detail}`)
    })

    it('key_not_held lists the fingerprints held', () => {
      const r = readQf1('db.password', value, {QUONFIG_KEYSET_PROD: other.privateEntry}) as {message: string}
      expect(r.message).to.equal(
        `db.password: qf1 key_not_held: value is encrypted to QUONFIG_KEYSET_PROD fingerprint ${prod.fingerprint}; this machine holds QUONFIG_KEYSET_PROD fingerprints [${other.fingerprint}]`,
      )
    })

    it('keyset_invalid names the entry by position only, never its content', () => {
      const r = readQf1('db.password', value, {QUONFIG_KEYSET_PROD: `${prod.privateEntry},SENTINEL-not-a-key`}) as {
        code: string
        message: string
      }
      expect(r.code).to.equal('keyset_invalid')
      expect(r.message).to.equal(
        'db.password: qf1 keyset_invalid: QUONFIG_KEYSET_PROD entry 2 is not a qf1 private key',
      )
      expect(r.message).to.not.include('SENTINEL')
      expect(r.message).to.not.include(prod.privateEntry)
    })

    it('a malformed value is not readable, and nothing of it is echoed', () => {
      const r = readQf1('db.password', 'qf1:QUONFIG_KEYSET_PROD:zz:SENTINELPAYLOAD', {}) as {
        code: string
        message: string
      }
      expect(r.code).to.equal('malformed')
      expect(r.message).to.not.include('SENTINELPAYLOAD')
    })

    it('reads ONLY the variable the keyset names', () => {
      const seen: string[] = []
      const env = new Proxy({} as Record<string, string | undefined>, {
        get(_t, p) {
          seen.push(String(p))
          return p === 'QUONFIG_KEYSET_PROD' ? prod.privateEntry : 'OTHER'
        },
        getOwnPropertyDescriptor: (_t, p) => ({
          configurable: true,
          enumerable: true,
          value: p === 'QUONFIG_KEYSET_PROD' ? prod.privateEntry : 'OTHER',
        }),
        has: () => true,
      })
      expect(readQf1('k', value, env).ok).to.equal(true)
      expect(seen.filter((p) => p !== 'QUONFIG_KEYSET_PROD')).to.deep.equal([])
    })
  })

  describe('qf1Summary and its display', () => {
    it('readable: keyset/fingerprint, md5 of the ciphertext, length and last4', () => {
      const s = qf1Summary(value, readQf1('k', value, {QUONFIG_KEYSET_PROD: prod.privateEntry}))
      expect(s).to.deep.include({
        encrypted: true,
        keyFingerprint: prod.fingerprint,
        keyset: 'QUONFIG_KEYSET_PROD',
        length: PLAINTEXT.length,
        readable: true,
        redacted: true,
      })
      expect(redactedDisplay(s)).to.match(
        new RegExp(
          `^\\[encrypted QUONFIG_KEYSET_PROD/${prod.fingerprint} \\*{5}[\\da-f]{5}, ${PLAINTEXT.length} chars, ends …9876\\]$`,
        ),
      )
      expect(JSON.stringify(s)).to.not.include(PLAINTEXT)
    })

    it('not readable: no length or tail, the class instead', () => {
      const s = qf1Summary(value, readQf1('k', value, {}))
      expect(s).to.not.have.property('length')
      expect(s).to.not.have.property('last4')
      expect(s.readable).to.equal(false)
      expect(redactedDisplay(s)).to.match(
        new RegExp(
          `^\\[encrypted QUONFIG_KEYSET_PROD/${prod.fingerprint} \\*{5}[\\da-f]{5}, not readable here: keyset_missing\\]$`,
        ),
      )
    })
  })
})
