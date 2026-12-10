import {expect, test} from '@oclif/test'

import {resetClientCache} from '../../src/util/get-client.js'
import {server} from '../responses/get.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'

const validKey = 'my-string-list-key'
const secretKey = 'a.secret.config.reforge'

describe('get', () => {
  before(() => {
    setupTestAuth()
    server.listen()
  })
  afterEach(() => {
    server.resetHandlers()
    resetClientCache()
    delete process.env.TEST_CLI_PROVIDED_VAR
  })
  after(() => {
    server.close()
    cleanupTestAuth()
  })
  test
    .stdout()
    .command(['get', validKey, '--environment=[default]'])
    .it('returns a value for a valid name', (ctx) => {
      expect(ctx.stdout).to.eql("[ 'a', 'b', 'c' ]\n")
    })

  test
    .stdout()
    .command(['get', validKey, '--json', '--environment=[default]'])
    .it('returns JSON for a value for a valid name', (ctx) => {
      expect(JSON.parse(ctx.stdout)).to.eql({[validKey]: ['a', 'b', 'c']})
    })

  test
    .stdout()
    .command(['get', secretKey, '--environment=[default]'])
    .it('returns a normal config value', (ctx) => {
      expect(ctx.stdout).to.eql('hello.world\n')
    })

  // providedBy: the server returns the dependency pointer only; the CLI reads
  // the env var from the CLI host and returns the resolved value.
  //
  // qfg-zvef: stdout must be the bare value and NOTHING else — `qfg get` is
  // routinely used inside a shell command substitution, and diagnostics on
  // stdout get captured into the value (that is how a decrypted prod secret
  // ended up in a Bearer header). Diagnostics belong on stderr.
  test
    .do(() => {
      process.env.TEST_CLI_PROVIDED_VAR = 'cli-host-env-value'
    })
    .stdout()
    .stderr()
    .command(['get', 'provided.config', '--environment=[default]'])
    .it('resolves a providedBy config from the CLI host process.env', (ctx) => {
      expect(ctx.stdout).to.eql('cli-host-env-value\n')
      expect(ctx.stderr).to.contain("This config is provided by env var 'TEST_CLI_PROVIDED_VAR'")
      expect(ctx.stderr).to.contain("Successfully resolved config 'provided.config' from env var")
    })

  test
    .stdout()
    .command(['get', 'provided.config', '--json', '--environment=[default]'])
    .catch((error: {missingEnvVar?: string} & Error) => {
      expect(error.missingEnvVar).to.equal('TEST_CLI_PROVIDED_VAR')
    })
    .it('errors with missingEnvVar when the providedBy env var is unset')

  // qfg-hzmb: the caller's structured payload (the second argument to
  // `this.err`) has to survive onto stdout, not just onto the thrown object —
  // an agent reading `--json` output can only see stdout.
  test
    .stdout()
    .command(['get', 'provided.config', '--json', '--environment=[default]'])
    .catch(/.*/)
    .it('carries the err() payload into the JSON error envelope on stdout', (ctx) => {
      expect(ctx.stdout.trim(), 'stdout must not be empty on a --json failure').to.not.equal('')

      const output = JSON.parse(ctx.stdout) as {error: {message: string; missingEnvVar?: string}}
      expect(output.error.missingEnvVar).to.equal('TEST_CLI_PROVIDED_VAR')
      expect(output.error.message).to.be.a('string').and.to.have.length.greaterThan(0)
    })

  test
    .command(['get', 'this-does-not-exist', '--environment=[default]'])
    .catch((error) => {
      expect(error.message).to.eql(`this-does-not-exist does not exist`)
    })
    .it('shows an error if the key is invalid', () => {
      // Error assertion done in catch block
    })

  test
    .command(['get', '--no-interactive'])
    .catch((error) => {
      expect(error.message).to.eql('Key is required')
    })
    .it("shows an error if no key is provided when things aren't interactive", () => {
      // Error assertion done in catch block
    })

  // qfg-38lp fix pass: --verbose dumped the whole evaluate response, which
  // carries every confidential plaintext in the workspace.
  test
    .stdout()
    .stderr()
    .command(['get', validKey, '--environment=[default]', '--verbose'])
    .it('--verbose does not leak other keys confidential plaintext', (ctx) => {
      expect(ctx.stdout + ctx.stderr).to.not.contain('FAKE_CONF_PLAINTEXT_0001')
      expect(ctx.stderr).to.contain('[ApiClient]')
    })
})
