/**
 * The cross-SDK error-text rule for keyset names (bead qfg-mol-hle, #121 fix
 * round item 2): an INVALID name is never echoed, only its length and the
 * spec 2 pattern `^QUONFIG_KEYSET(_[A-Z0-9]+)*$`; a VALID name is echoed cut
 * to 64 characters plus `...`. The error classes do not change. Keys are
 * minted at run time.
 */
import {expect} from 'chai'

import {chooseKeyset, movedKeysetNotice} from '../../src/secrets/choose-keyset.js'
import {Qf1Error, decrypt, encrypt, shownKeysetName} from '../../src/secrets/qf1.js'
import {qf1Summary, readQf1} from '../../src/secrets/read-secret.js'
import {encryptedPhrase} from '../../src/secrets/secret-command.js'
import {redactedDisplay} from '../../src/util/redact.js'
import {testKey} from './plumbing-fixtures.js'

const PATTERN = '^QUONFIG_KEYSET(_[A-Z0-9]+)*$'
const key = testKey()
const other = testKey()
const LONG = `QUONFIG_KEYSET_${'A'.repeat(200)}` // 215 characters, valid
const SHOWN = `${LONG.slice(0, 64)}...`
const longValue = encrypt({keyset: LONG, plaintext: 'FAKE_LONG_NAME_value_1', recipient: key.publicEntry})
const okValue = encrypt({keyset: 'QUONFIG_KEYSET', plaintext: 'FAKE_NAME_value_2', recipient: key.publicEntry})
/** okValue re-labelled with another keyset field (only the parse step is reached). */
const relabel = (name: string) => okValue.replace(/^qf1:QUONFIG_KEYSET:/, `qf1:${name}:`)

function thrown(fn: () => unknown): Qf1Error {
  try {
    fn()
  } catch (error) {
    if (error instanceof Qf1Error) return error
    throw error
  }

  return expect.fail('expected a Qf1Error')
}

describe('keyset names in error texts (qfg-mol-hle #121 item 2)', () => {
  describe('an invalid name is never quoted', () => {
    for (const name of ['EVIL_VAR', 'HOME', 'QUONFIG_KEYSET_lower', 'QUONFIG\u0007KEYSET\u001B[31m']) {
      it(`a qf1 value on ${JSON.stringify(name)}: length and pattern only, class unchanged`, () => {
        const read = readQf1('db.password', relabel(name), {})
        expect(read.ok).to.equal(false)
        if (read.ok) return
        expect(read.code).to.equal('invalid_keyset_name')
        expect(read.message).to.equal(
          `db.password: qf1 invalid_keyset_name: keyset name (${name.length} characters) does not match ${PATTERN}`,
        )
      })
    }

    it('encrypt to an invalid name', () => {
      const error = thrown(() => encrypt({keyset: 'EVIL_VAR', plaintext: 'x', recipient: key.publicEntry}))
      expect(error.code).to.equal('invalid_keyset_name')
      expect(error.message).to.equal(`qf1 invalid_keyset_name: keyset name (8 characters) does not match ${PATTERN}`)
    })

    it('--keyset with an invalid name', async () => {
      const keysets = [
        {name: 'QUONFIG_KEYSET', writeKey: {entry: key.publicEntry, fingerprint: key.fingerprint, ok: true as const}},
      ]
      const error = await chooseKeyset({flagKeyset: 'HOME', interactive: false, keysets} as never).catch(
        (error_: Error) => error_,
      )
      expect((error as Error).message).to.equal(`keyset name (4 characters) does not match ${PATTERN}`)
    })
  })

  describe('a valid name is cut to 64 characters plus ...', () => {
    it('keyset_missing, in the message and the redacted display', () => {
      const read = readQf1('db.password', longValue, {})
      expect(read.ok).to.equal(false)
      if (read.ok) return
      expect(read.code).to.equal('keyset_missing')
      expect(read.message).to.equal(
        `db.password: qf1 keyset_missing: value is encrypted to ${SHOWN} fingerprint ${key.fingerprint}; this machine has no ${SHOWN}`,
      )
      const summary = qf1Summary(longValue, read)
      expect(summary.error?.message).to.not.include(LONG)
      const display = redactedDisplay(summary)
      expect(display).to.include(`[encrypted ${SHOWN}/${key.fingerprint} `)
      expect(display).to.not.include(LONG)
    })

    it('key_not_held, keyset_invalid and decrypt texts', () => {
      expect(thrown(() => decrypt(longValue, {[LONG]: other.privateEntry})).message).to.equal(
        `qf1 key_not_held: value is encrypted to ${SHOWN} fingerprint ${key.fingerprint}; this machine holds ${SHOWN} fingerprints [${other.fingerprint}]`,
      )
      expect(thrown(() => decrypt(longValue, {[LONG]: 'nope'})).message).to.equal(
        `qf1 keyset_invalid: ${SHOWN} entry 1 is not a qf1 private key`,
      )
      expect(thrown(() => decrypt(longValue, {[LONG]: ''})).message).to.equal(
        `qf1 keyset_missing: value is encrypted to ${SHOWN} fingerprint ${key.fingerprint}; this machine has no ${SHOWN}`,
      )
    })

    it('a name of 64 characters or fewer is shown whole', () => {
      const name = `QUONFIG_KEYSET_${'B'.repeat(49)}` // 64
      const value = encrypt({keyset: name, plaintext: 'FAKE_64_value', recipient: key.publicEntry})
      const read = readQf1('k', value, {})
      expect(read.ok).to.equal(false)
      if (!read.ok) expect(read.message).to.include(`encrypted to ${name} fingerprint`)
    })

    it('the decrypted read still works with the full name', () => {
      expect(readQf1('k', longValue, {[LONG]: key.privateEntry})).to.deep.include({
        keyset: LONG,
        ok: true,
        plaintext: 'FAKE_LONG_NAME_value_1',
      })
    })
  })

  // Writer texts (qfg-mol-hle PR 6; the #121 validator's surviving mutants N2, N13, N14, N18).
  describe('writer texts', () => {
    const keysets = [
      {
        fingerprints: [key.fingerprint],
        name: 'QUONFIG_KEYSET',
        writeKey: {entry: key.publicEntry, fingerprint: key.fingerprint, ok: true as const},
      },
    ]

    it('N2: an invalid name is shown by its length only', async () => {
      expect(shownKeysetName('HOME')).to.equal('a keyset name of 4 characters')
      const error = await chooseKeyset({inherited: 'HOME', interactive: false, keysets} as never).catch(
        (error_: Error) => error_,
      )
      expect((error as Error).message).to.equal(
        'the current value is on a keyset name of 4 characters, which quonfig.json no longer declares; pass --keyset',
      )
    })

    it('N13: an unknown --keyset is cut', async () => {
      const error = await chooseKeyset({flagKeyset: LONG, interactive: false, keysets} as never).catch(
        (error_: Error) => error_,
      )
      expect((error as Error).message).to.equal(`${SHOWN} is not a keyset in this workspace; declared: QUONFIG_KEYSET`)
    })

    it('N14: the encrypted phrase of a write is cut', () => {
      const phrase = encryptedPhrase({
        choice: {fingerprint: key.fingerprint, keyset: LONG},
        redacted: {encrypted: true, fingerprint: '*****abcde', redacted: true},
      } as never)
      expect(phrase).to.include(` on ${SHOWN} (key ${key.fingerprint})`)
      expect(phrase).to.not.include(LONG)
    })

    it('N18: a stale inherited keyset is cut', async () => {
      const error = await chooseKeyset({inherited: LONG, interactive: false, keysets} as never).catch(
        (error_: Error) => error_,
      )
      expect((error as Error).message).to.equal(
        `the current value is on ${SHOWN}, which quonfig.json no longer declares; pass --keyset`,
      )
    })

    it('the keyset move notice is cut (done with #120; checked here)', () => {
      expect(movedKeysetNotice('k', 'production', LONG, 'QUONFIG_KEYSET')).to.equal(
        `Moving k (production) from ${SHOWN} to QUONFIG_KEYSET: runtimes that hold only ${SHOWN} will fail to read it.`,
      )
    })
  })
})
