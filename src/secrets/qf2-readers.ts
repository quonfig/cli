/**
 * Who can read a qf2 value (qf2 spec 12 and 13): the first release of each
 * SDK that reads qf2, and the runtime each needs. `keyset rotate finish`
 * prints this when the next key is qf2, because after the finish every value
 * on the keyset is qf2 and a reader below these fails every one of them.
 * Facts from each SDK's CHANGELOG for its qf2 release (2026-12-17).
 */
export const QF2_READERS: ReadonlyArray<{needs: string; sdk: string}> = Object.freeze([
  {needs: 'Node 24.7 or later', sdk: '@quonfig/node 3.1.0'},
  {needs: 'built with Go 1.24 or later', sdk: 'github.com/quonfig/sdk-go/v3 v3.1.0'},
  {needs: 'cryptography 50 or later on an OpenSSL with ML-KEM', sdk: 'quonfig (PyPI) 4.1.0'},
  {
    needs: "the openssl gem 4.1 or later on OpenSSL 3.5 or later (gem 'openssl', '>= 4.1')",
    sdk: 'quonfig (RubyGems) 3.1.0',
  },
  {needs: 'any supported .NET (ML-KEM comes from BouncyCastle)', sdk: 'Quonfig.Sdk 3.1.0'},
  {
    needs: 'a JDK with ML-KEM-768: Java 24 or later, or a 17/21 update that has it backported',
    sdk: 'com.quonfig:sdk-java 3.1.0',
  },
])

/** The lines `rotate finish` prints for a qf2 next key. `cliVersion` is this qfg's version. */
export function qf2ReaderRequirements(keyset: string, cliVersion: string): string[] {
  return [
    `After the finish every value on ${keyset} is qf2 (post-quantum). Every runtime that reads ${keyset} must be on`,
    'at least one of these, or it fails every value on the keyset:',
    ...QF2_READERS.map((r) => `  - ${r.sdk}, with ${r.needs}`),
    `  - qfg ${cliVersion} or later (qfg run, qfg get), on Node 24.7 or later`,
  ]
}
