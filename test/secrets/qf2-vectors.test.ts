/**
 * qf2 known-answer vectors (bead qfg-71so0.9; spec project/plans/secrets-qf2-spec.md
 * section 14). Every case in integration-test-data tests/secrets/qf2-vectors.json
 * that the cli has code for runs here:
 *
 *   - xwingChecks: the X-Wing draft's own key expansion and decapsulation;
 *   - positive: every intermediate a reader derives (kem ciphertext, shared
 *     secrets, HKDF, AAD), then the plaintext through the public decrypt;
 *   - decryptOnly and negative, through the prefix dispatcher, with the exact
 *     error class (the file mixes qf1 and qf2 values, as a customer's read does);
 *   - writerCases: every refusal, with its class;
 *   - keyEntryCases: private entries, public entries, env values.
 *
 * The positive ciphertexts cannot be re-created byte for byte: Node's
 * crypto.encapsulate draws its own ML-KEM randomness, so the writer is held
 * to a round trip instead (and to the reader the vectors pin).
 *
 * unsupported_runtime cannot be a vector (spec 14): it is tested by forcing
 * the capability probe to say no, and for real on CI's Node 20.9 and lts rows
 * when they have no ML-KEM.
 *
 * The file is read from QUONFIG_ITD_DIR (CI checks out the pinned tag) or the
 * sibling checkout; a missing file FAILS, so the vectors can never skip
 * silently. The cli repo holds no private key literal.
 */
import {expect} from 'chai'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

import {keyFormat} from '../../src/secrets/key-formats.js'
import {
  QF2_PRIVATE_KEY_PREFIX,
  QF2_PUBLIC_KEY_PREFIX,
  Qf1Error,
  decrypt,
  encrypt,
  keysetEnvSummary,
  mintQf2Keypair,
  parseQf2PrivateKeyEntry,
  qf2PublicKeyFromSeed,
} from '../../src/secrets/qf1.js'
import {buildQf2Aad, deriveQf2KeyAndNonce, parseQf2, sealQf2WithEphemeral} from '../../src/secrets/qf2-internal.js'
import {setXwingProbeForTesting, xwingDecapsulate, xwingKeyFromSeed, xwingMissing} from '../../src/secrets/xwing.js'
import {parsePublicKeyEntry as parsePublicKeyEntryKeyless} from '../../src/verify/secrets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const itdDir = process.env.QUONFIG_ITD_DIR ?? path.resolve(here, '../../../integration-test-data')
const vectorsPath = path.join(itdDir, 'tests', 'secrets', 'qf2-vectors.json')

type Env = Record<string, string>
type Vectors = {
  constants: {kemCiphertextLength: number; minPayloadLength: number; privateKeyPrefix: string; publicKeyPrefix: string}
  decryptOnly: Array<{ciphertext: string; env: Env; name: string; plaintext: string}>
  keyEntryCases: Array<{
    expectedError?: string
    expectedFingerprints?: string[]
    expectedHex?: string
    expectedSkipped?: Array<{position: number; version: string}>
    input: string
    keyset?: string
    kind: 'envValue' | 'privateKeyEntry' | 'publicKeyEntry'
    name: string
  }>
  negative: Array<{ciphertext: string; env: Env; expectedError: string; name: string}>
  positive: Array<{
    aadHex: string
    aesKeyHex: string
    ciphertext: string
    ciphertextAndTagHex: string
    fingerprint: string
    kemCiphertextHex: string
    keyset: string
    name: string
    nonceHex: string
    okmHex: string
    plaintext: string
    prkHex: string
    recipientPrivateKeyEntry: string
    recipientPublicKeyHex: string
    sharedSecretHex: string
    x25519SharedSecretHex: string
  }>
  positiveEnv: Env
  writerCases: Array<{
    eseedHex: string
    expectedError: string
    keyset: string
    name: string
    plaintextUtf16CodeUnits: number[]
    recipientPublicKeyHex: string
  }>
  xwingChecks: Array<{ciphertextHex: string; publicKeyHex: string; seedHex: string; sharedSecretHex: string}>
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'))
const publicEntryOfHex = (h: string) => `${QF2_PUBLIC_KEY_PREFIX}${Buffer.from(h, 'hex').toString('base64url')}`

function qf1ErrorOf(fn: () => unknown): Qf1Error {
  try {
    fn()
  } catch (error) {
    expect(error, String(error)).to.be.instanceOf(Qf1Error)
    return error as Qf1Error
  }

  return expect.fail('expected a Qf1Error')
}

describe('qf2 vectors (qf2 spec 14, qfg-71so0.9)', () => {
  it(`the vector file is present (${vectorsPath}; set QUONFIG_ITD_DIR to an integration-test-data v2026.12.16.3 or later)`, () => {
    expect(fs.existsSync(vectorsPath)).to.equal(true)
  })
  if (!fs.existsSync(vectorsPath)) return

  const V = JSON.parse(fs.readFileSync(vectorsPath, 'utf8')) as Vectors
  // Every vector below needs X-Wing; a runtime without it is covered by the unsupported_runtime block.
  const hasXwing = xwingMissing() === undefined

  beforeEach(function () {
    if (!hasXwing && !/unsupported_runtime|constants/.test(this.currentTest?.fullTitle() ?? '')) this.skip()
  })
  afterEach(() => setXwingProbeForTesting())

  it('constants: on Node 24.7 or later the X-Wing probe passes, so these vectors cannot all skip there', () => {
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (major > 24 || (major === 24 && minor >= 7)) expect(xwingMissing()).to.equal(undefined)
  })

  it('constants: the prefixes and lengths match', () => {
    expect(QF2_PRIVATE_KEY_PREFIX).to.equal(V.constants.privateKeyPrefix)
    expect(QF2_PUBLIC_KEY_PREFIX).to.equal(V.constants.publicKeyPrefix)
    expect(V.constants.kemCiphertextLength).to.equal(1120)
    expect(V.constants.minPayloadLength).to.equal(1136)
  })

  describe('xwingChecks (the X-Wing draft vectors)', () => {
    for (const [i, c] of V.xwingChecks.entries()) {
      it(`check ${i}: seed -> public key, and decapsulation -> shared secret`, () => {
        const seed = fromHex(c.seedHex)
        expect(hex(qf2PublicKeyFromSeed(seed))).to.equal(c.publicKeyHex)
        expect(hex(xwingDecapsulate(xwingKeyFromSeed(seed), fromHex(c.ciphertextHex)).ss)).to.equal(c.sharedSecretHex)
      })
    }
  })

  describe('positive', () => {
    for (const c of V.positive) {
      it(`${c.name}: every intermediate, then the plaintext`, () => {
        const parsed = parseQf2(c.ciphertext)
        expect(parsed.keyset).to.equal(c.keyset)
        expect(parsed.fingerprint).to.equal(c.fingerprint)
        expect(hex(parsed.kemCiphertext)).to.equal(c.kemCiphertextHex)
        expect(hex(parsed.ciphertextAndTag)).to.equal(c.ciphertextAndTagHex)
        expect(hex(parsed.aad)).to.equal(c.aadHex)
        expect(hex(buildQf2Aad(c.keyset, c.fingerprint))).to.equal(c.aadHex)

        const seed = parseQf2PrivateKeyEntry(c.recipientPrivateKeyEntry)
        const key = xwingKeyFromSeed(seed)
        expect(hex(key.publicKey)).to.equal(c.recipientPublicKeyHex)
        const shared = xwingDecapsulate(key, parsed.kemCiphertext)
        expect(hex(shared.ss)).to.equal(c.sharedSecretHex)
        expect(hex(shared.ssX)).to.equal(c.x25519SharedSecretHex)
        const d = deriveQf2KeyAndNonce(shared.ss, parsed.kemCiphertext, key.publicKey)
        expect(hex(d.prk)).to.equal(c.prkHex)
        expect(hex(d.okm)).to.equal(c.okmHex)
        expect(hex(d.aesKey)).to.equal(c.aesKeyHex)
        expect(hex(d.nonce)).to.equal(c.nonceHex)

        expect(decrypt(c.ciphertext, V.positiveEnv)).to.equal(c.plaintext)
      })
    }
  })

  describe('decryptOnly', () => {
    for (const c of V.decryptOnly) {
      it(`${c.name}: decrypts with its env`, () => {
        expect(decrypt(c.ciphertext, c.env)).to.equal(c.plaintext)
      })
    }
  })

  describe('negative', () => {
    for (const c of V.negative) {
      it(`${c.name}: fails with ${c.expectedError}`, () => {
        const error = qf1ErrorOf(() => decrypt(c.ciphertext, c.env))
        expect(error.code, error.message).to.equal(c.expectedError)
      })
    }
  })

  describe('writerCases', () => {
    for (const c of V.writerCases) {
      it(`${c.name}: refused with ${c.expectedError}`, () => {
        // UTF-16 code units, lone surrogates included (the invalid_plaintext case): fromCodePoint would differ.
        // eslint-disable-next-line unicorn/prefer-code-point
        const plaintext = String.fromCharCode(...c.plaintextUtf16CodeUnits)
        const recipient = publicEntryOfHex(c.recipientPublicKeyHex)
        // X-Wing derandomized encapsulation: ek_X is the second half of eseed.
        const eseed = fromHex(c.eseedHex)
        const error = qf1ErrorOf(() =>
          sealQf2WithEphemeral({keyset: c.keyset, plaintext, recipient}, eseed.subarray(32, 64)),
        )
        expect(error.code, error.message).to.equal(c.expectedError)
        expect(qf1ErrorOf(() => encrypt({keyset: c.keyset, plaintext, recipient})).code).to.equal(c.expectedError)
      })
    }
  })

  describe('keyEntryCases', () => {
    for (const c of V.keyEntryCases) {
      const outcome = c.expectedError ?? 'valid'
      it(`${c.kind}/${c.name}: ${outcome}`, () => {
        switch (c.kind) {
          case 'privateKeyEntry': {
            if (c.expectedError === undefined) {
              expect(hex(parseQf2PrivateKeyEntry(c.input))).to.equal(c.expectedHex)
            } else {
              expect(qf1ErrorOf(() => parseQf2PrivateKeyEntry(c.input)).code).to.equal(c.expectedError)
            }

            break
          }

          case 'publicKeyEntry': {
            // The hook's keyless parser; a qf2 key must parse AS qf2.
            const parsed = parsePublicKeyEntryKeyless(c.input)
            const asQf2 = parsed.ok && parsed.format === 'qf2'
            if (c.expectedError === undefined) {
              expect(asQf2).to.equal(true)
              expect(hex((parsed as {publicKey: Uint8Array}).publicKey)).to.equal(c.expectedHex)
              expect(keyFormat('qf2').publicFingerprint(c.input)).to.match(/^[\da-f]{8}$/)
            } else {
              expect(asQf2).to.equal(false)
              expect(() => keyFormat('qf2').publicFingerprint(c.input)).to.throw()
            }

            break
          }

          default: {
            if (c.expectedError === undefined) {
              const summary = keysetEnvSummary(c.keyset!, c.input)
              expect(summary.held).to.deep.equal([...c.expectedFingerprints!].sort())
              expect(summary.skipped).to.deep.equal(
                (c.expectedSkipped ?? []).map((s) => ({entry: s.position, version: s.version})),
              )
            } else {
              expect(qf1ErrorOf(() => keysetEnvSummary(c.keyset!, c.input)).code).to.equal(c.expectedError)
            }
          }
        }
      })
    }
  })

  describe('writer round trip', () => {
    it('a value encrypted to a fresh qf2 key decrypts with its private entry, and is fresh each time', () => {
      const k = mintQf2Keypair(new Set())
      const recipient = publicEntryOfHex(hex(k.publicKey))
      const plaintext = 'FAKE_qf2_round_trip_é🙂'
      const a = encrypt({keyset: 'QUONFIG_KEYSET_TEST', plaintext, recipient})
      const b = encrypt({keyset: 'QUONFIG_KEYSET_TEST', plaintext, recipient})
      expect(a).to.not.equal(b)
      expect(a.startsWith(`qf2:QUONFIG_KEYSET_TEST:${k.fingerprint}:`)).to.equal(true)
      expect(Buffer.from(a.split(':')[3], 'base64url').length).to.equal(1120 + Buffer.byteLength(plaintext) + 16)
      const entry = `${QF2_PRIVATE_KEY_PREFIX}${Buffer.from(k.seed).toString('base64url')}`
      expect(keyFormat('qf2').publicEntryOf(entry)).to.equal(recipient)
      const env = {QUONFIG_KEYSET_TEST: entry}
      expect(decrypt(a, env)).to.equal(plaintext)
      expect(decrypt(b, env)).to.equal(plaintext)
    })

    it('each ciphertext top bit of ct_X is clear (spec 5.2), over many encryptions', () => {
      const k = mintQf2Keypair(new Set())
      const recipient = publicEntryOfHex(hex(k.publicKey))
      for (let i = 0; i < 32; i++) {
        const payload = Buffer.from(
          encrypt({keyset: 'QUONFIG_KEYSET_TEST', plaintext: 'x', recipient}).split(':')[3],
          'base64url',
        )
        expect(payload[1119] & 0x80).to.equal(0)
      }
    })
  })

  describe('unsupported_runtime (a runtime without ML-KEM-768; spec 9.4)', () => {
    const qf2Value = V.positive[0]
    const mixedQf1 = V.decryptOnly.find((c) => c.name === 'qf1-value-in-mixed-keyset')

    it('reading a qf2 value fails with unsupported_runtime, naming Node 24.7, before the env is read', () => {
      setXwingProbeForTesting(false)
      const error = qf1ErrorOf(() => decrypt(qf2Value.ciphertext, {}))
      expect(error.code).to.equal('unsupported_runtime')
      expect(error.message).to.match(/^qf2 unsupported_runtime: .*Node 24\.7 or later/)
    })

    it('a qf1 value on a keyset that also holds a qf2 key still decrypts; the qf2 entry is held as not usable', () => {
      expect(mixedQf1, 'decryptOnly qf1-value-in-mixed-keyset').to.not.equal(undefined)
      setXwingProbeForTesting(false)
      expect(decrypt(mixedQf1!.ciphertext, mixedQf1!.env)).to.equal(mixedQf1!.plaintext)
      const name = Object.keys(mixedQf1!.env).find((n) => mixedQf1!.ciphertext.startsWith(`qf1:${n}:`))!
      expect(keysetEnvSummary(name, mixedQf1!.env[name]).unusable).to.have.length(1)
    })

    it('writing to a qf2 key fails with unsupported_runtime; minting is refused', () => {
      setXwingProbeForTesting(false)
      const recipient = publicEntryOfHex(qf2Value.recipientPublicKeyHex)
      expect(qf1ErrorOf(() => encrypt({keyset: 'QUONFIG_KEYSET_TEST', plaintext: 'x', recipient})).code).to.equal(
        'unsupported_runtime',
      )
      expect(qf1ErrorOf(() => mintQf2Keypair(new Set())).code).to.equal('unsupported_runtime')
    })

    it('a malformed qf2 value is still malformed, not unsupported_runtime (parse comes first)', () => {
      setXwingProbeForTesting(false)
      expect(qf1ErrorOf(() => decrypt('qf2:QUONFIG_KEYSET_TEST:00000000:AAAA', {})).code).to.equal('malformed')
    })
  })
})
