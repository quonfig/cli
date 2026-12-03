import {expect, test} from '@oclif/test'
import {HttpResponse, http} from 'msw'
import {PassThrough} from 'node:stream'

import {synthesizeVariants} from '../../src/commands/set-rollout.js'
import {resetClientCache} from '../../src/util/get-client.js'
// Shares the set-default mock server: `set-rollout` talks to the same
// metadata/environments/update endpoints.
import {flagsUpdateCapture, server} from '../responses/set-default.js'
import {cleanupTestAuth, setupTestAuth} from '../test-auth-helper.js'
import {getApiBase} from '../test-domain-helper.js'

describe('set-rollout', () => {
  describe('synthesizeVariants', () => {
    it('uses the first 10 chars of the value as the variant name', () => {
      const variants = synthesizeVariants([
        {value: {type: 'string', value: 'red'}, weight: 50_000},
        {value: {type: 'string', value: 'blue'}, weight: 50_000},
      ])

      expect(variants).to.deep.equal([
        {name: 'red', value: {type: 'string', value: 'red'}},
        {name: 'blue', value: {type: 'string', value: 'blue'}},
      ])
    })

    it('truncates long values to 10 characters', () => {
      const variants = synthesizeVariants([
        {value: {type: 'string', value: 'hello-world-foo-bar'}, weight: 50_000},
        {value: {type: 'string', value: 'short'}, weight: 50_000},
      ])

      expect(variants.map((v) => v.name)).to.deep.equal(['hello-worl', 'short'])
    })

    it('dedupes colliding names by appending -2, -3, ...', () => {
      const variants = synthesizeVariants([
        {value: {type: 'string', value: 'hello-worldX'}, weight: 33_000},
        {value: {type: 'string', value: 'hello-worldY'}, weight: 33_000},
        {value: {type: 'string', value: 'hello-worldZ'}, weight: 34_000},
      ])

      expect(variants.map((v) => v.name)).to.deep.equal(['hello-worl', 'hello-worl-2', 'hello-worl-3'])
    })

    it('handles non-string values via JSON stringification', () => {
      const variants = synthesizeVariants([
        {value: {type: 'int', value: 42}, weight: 50_000},
        {value: {type: 'int', value: 9_999_999_999}, weight: 50_000},
      ])

      expect(variants.map((v) => v.name)).to.deep.equal(['42', '9999999999'])
    })

    it('preserves the original value on the variant', () => {
      const variants = synthesizeVariants([{value: {type: 'json', value: {foo: 'bar'}}, weight: 100_000}])

      expect(variants).to.have.length(1)
      expect(variants[0].value).to.deep.equal({type: 'json', value: {foo: 'bar'}})
    })
  })

  describe('written rule shape', () => {
    before(() => {
      setupTestAuth()
      server.listen({onUnhandledRequest: 'error'})
    })
    afterEach(() => {
      server.resetHandlers()
      resetClientCache()
      flagsUpdateCapture.body = null
    })
    after(() => {
      server.close()
      cleanupTestAuth()
    })

    // qfg-gv54: a rollout catch-all we CREATE must use the ALWAYS_TRUE
    // spelling. `criteria: []` means the same thing to every evaluator, but
    // only one spelling gets written going forward so readers stop needing to
    // guess. (An existing fallback is edited in place and keeps whichever
    // spelling it already had — qfg-qjdm.)
    test
      .stdout()
      .command(['set-rollout', 'targeting-only.flag', '--environment=Development', '--true-percent=25', '--confirm'])
      .it('writes the rollout catch-all with the ALWAYS_TRUE spelling', () => {
        const body = flagsUpdateCapture.body
        expect(body, 'flags/update was never called').to.not.be.null
        const environments = body.json.flag.environments as Array<{id: string; rules: Array<{criteria: unknown[]}>}>
        const devEnv = environments.find((e) => e.id === 'Development')
        expect(devEnv, 'development env missing from update payload').to.exist
        expect(devEnv!.rules.at(-1)!.criteria).to.deep.equal([{operator: 'ALWAYS_TRUE'}])
      })
  })

  // ── Surgical targeting (qfg-qjdm) ──────────────────────────────────
  //
  // Same semantics as `set-default`: the rollout replaces the FALLBACK
  // rule's value and keeps every targeting rule around it, unless
  // --replace-targeting says otherwise.
  describe('surgical targeting', () => {
    before(() => {
      setupTestAuth()
      server.listen({onUnhandledRequest: 'error'})
    })
    afterEach(() => {
      server.resetHandlers()
      resetClientCache()
      flagsUpdateCapture.body = null
    })
    after(() => {
      server.close()
      cleanupTestAuth()
    })

    test
      .stdout()
      .command(['set-rollout', 'targeted.flag', '--environment=Development', '--true-percent=25', '--confirm'])
      .it('keeps the environment targeting rules and rolls out only the fallback', (ctx) => {
        const body = flagsUpdateCapture.body
        expect(body, 'flags/update was never called').to.not.be.null
        const environments = body.json.flag.environments as Array<{id: string; rules: any[]}>
        const devEnv = environments.find((e) => e.id === 'Development')
        expect(devEnv!.rules).to.have.length(2)
        expect(devEnv!.rules[0].criteria[0].operator).to.equal('PROP_IS_ONE_OF')
        expect(devEnv!.rules[0].value).to.deep.equal({type: 'bool', value: true})
        expect(devEnv!.rules[1].criteria).to.deep.equal([{operator: 'ALWAYS_TRUE'}])
        expect(devEnv!.rules[1].value.type).to.equal('weighted_values')
        expect(ctx.stdout).to.contain('Kept 1 targeting rule')
      })

    // The [Default] scope writes the document's `default` block. Before
    // qfg-qjdm this created an environment literally named "[Default]", which
    // no SDK would ever match.
    test
      .stdout()
      .command(['set-rollout', 'targeted.flag', '--environment=[default]', '--true-percent=25', '--confirm'])
      .it('rolls out the [Default] scope into default.rules, keeping its targeting', (ctx) => {
        const body = flagsUpdateCapture.body
        expect(body, 'flags/update was never called').to.not.be.null
        expect(body.json.flag.environments, 'no environments key on a [Default] write').to.equal(undefined)
        const rules = (body.json.flag.default as {rules: any[]}).rules
        expect(rules).to.have.length(2)
        expect(rules[0].criteria[0].operator, 'default targeting rule kept').to.equal('PROP_IS_ONE_OF')
        expect(rules[0].value).to.deep.equal({type: 'bool', value: true})
        expect(rules[1].criteria).to.deep.equal([{operator: 'ALWAYS_TRUE'}])
        expect(rules[1].value.type).to.equal('weighted_values')
        expect(ctx.stdout).to.contain('in the default')
        expect(ctx.stdout).to.contain('Kept 1 targeting rule')
      })

    test
      .stdout()
      .command([
        'set-rollout',
        'targeted.flag',
        '--environment=Development',
        '--true-percent=25',
        '--replace-targeting',
        '--confirm',
      ])
      .it('--replace-targeting collapses the scope to the rollout alone', (ctx) => {
        const body = flagsUpdateCapture.body
        const environments = body.json.flag.environments as Array<{id: string; rules: any[]}>
        const devEnv = environments.find((e) => e.id === 'Development')
        expect(devEnv!.rules).to.have.length(1)
        expect(devEnv!.rules[0].criteria).to.deep.equal([{operator: 'ALWAYS_TRUE'}])
        expect(devEnv!.rules[0].value.type).to.equal('weighted_values')
        expect(ctx.stdout).to.contain('Replaced 1 targeting rule')
        expect(ctx.stdout).to.contain('abc102')
      })
  })

  // ── Re-ramp keeps the bucketing property (qfg-cs4vu) ───────────────
  //
  // Changing the percentage must not reshuffle users: without --hash-by the
  // existing fallback's hashByPropertyName (custom or blank) is carried
  // forward. Only a brand-new rollout defaults to user.key.
  describe('hash-by carry-forward', () => {
    before(() => {
      setupTestAuth()
      server.listen({onUnhandledRequest: 'error'})
    })
    afterEach(() => {
      server.resetHandlers()
      resetClientCache()
      flagsUpdateCapture.body = null
    })
    after(() => {
      server.close()
      cleanupTestAuth()
    })

    const fallbackHashBy = (envId: string): unknown => {
      const body = flagsUpdateCapture.body
      expect(body, 'flags/update was never called').to.not.be.null
      const environments = body.json.flag.environments as Array<{id: string; rules: any[]}>
      const env = environments.find((e) => e.id === envId)
      expect(env, `${envId} env missing from update payload`).to.exist
      return env!.rules.at(-1)!.value.value.hashByPropertyName
    }

    test
      .stdout()
      .command(['set-rollout', 'rollout.flag', '--environment=Development', '--true-percent=50', '--confirm', '--json'])
      .it('keeps a custom sticky property on re-ramp when --hash-by is omitted', (ctx) => {
        expect(fallbackHashBy('Development')).to.equal('organization.key')
        expect(JSON.parse(ctx.stdout).hashByPropertyName).to.equal('organization.key')
      })

    test
      .stdout()
      .command(['set-rollout', 'rollout.flag', '--environment=Staging', '--true-percent=50', '--confirm'])
      .it('keeps a blank (non-sticky) property on re-ramp when --hash-by is omitted', () => {
        expect(fallbackHashBy('Staging')).to.equal('')
      })

    test
      .stdout()
      .command([
        'set-rollout',
        'rollout.flag',
        '--environment=Development',
        '--true-percent=50',
        '--hash-by=user.id',
        '--confirm',
      ])
      .it('an explicit --hash-by still wins over the existing property', () => {
        expect(fallbackHashBy('Development')).to.equal('user.id')
      })

    test
      .stdout()
      .command([
        'set-rollout',
        'rollout.flag',
        '--environment=Development',
        '--true-percent=50',
        '--hash-by=',
        '--confirm',
      ])
      .it('--hash-by "" authors a non-sticky split', () => {
        expect(fallbackHashBy('Development')).to.equal('')
      })

    // qfg-o0t7j: an absent hashByPropertyName means random too. A re-ramp
    // must keep it absent rather than invent user.key (which would make the
    // rollout sticky behind the user's back).
    test
      .stdout()
      .command(['set-rollout', 'rollout.flag', '--environment=Production', '--true-percent=50', '--confirm', '--json'])
      .it('keeps an absent (random) property absent on re-ramp when --hash-by is omitted', (ctx) => {
        const env = (flagsUpdateCapture.body.json.flag.environments as Array<{id: string; rules: any[]}>).find(
          (e) => e.id === 'Production',
        )
        expect(env, 'Production env missing from update payload').to.exist
        expect(env!.rules.at(-1)!.value.value).to.not.have.property('hashByPropertyName')
        expect(JSON.stringify(flagsUpdateCapture.body)).to.not.include('user.key')
        expect(JSON.parse(ctx.stdout)).to.not.have.property('hashByPropertyName')
      })

    test
      .stdout()
      .command(['set-rollout', 'targeted.flag', '--environment=Development', '--true-percent=25', '--confirm'])
      .it('a first rollout (no weighted fallback yet) defaults to user.key', () => {
        expect(fallbackHashBy('Development')).to.equal('user.key')
      })
  })

  // qfg-mol-hle PR 5 (M3): a secret has no weighted values (spec decision 24),
  // so set-rollout refuses it before any prompt or further request.
  describe('secrets', () => {
    const requests: string[] = []
    const onRequest = ({request}: {request: Request}) => {
      requests.push(new URL(request.url).pathname)
    }

    let savedStdin: PropertyDescriptor | undefined
    let savedStdoutTty: PropertyDescriptor | undefined
    const fakeTty = () => {
      savedStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
      const input = new PassThrough() as {isTTY?: boolean; setRawMode?: () => void} & PassThrough
      input.isTTY = true
      input.setRawMode = () => {}
      Object.defineProperty(process, 'stdin', {configurable: true, value: input})
      savedStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
      Object.defineProperty(process.stdout, 'isTTY', {configurable: true, value: true, writable: true})
    }

    before(() => {
      setupTestAuth()
      server.listen({onUnhandledRequest: 'error'})
      server.events.on('request:start', onRequest)
    })
    beforeEach(() => {
      requests.length = 0
      server.use(
        http.post(`${getApiBase()}/api/v1/metadata/list`, () =>
          HttpResponse.json({
            json: {configs: [{key: 'db.password', type: 'secret', valueType: 'string', version: 'v1'}]},
          }),
        ),
      )
    })
    afterEach(() => {
      if (savedStdin) Object.defineProperty(process, 'stdin', savedStdin)
      savedStdin = undefined
      if (savedStdoutTty) Object.defineProperty(process.stdout, 'isTTY', savedStdoutTty)
      else delete (process.stdout as {isTTY?: boolean}).isTTY
      savedStdoutTty = undefined
      server.resetHandlers()
      resetClientCache()
      flagsUpdateCapture.body = null
    })
    after(() => {
      server.events.removeListener('request:start', onRequest)
      server.close()
      cleanupTestAuth()
    })

    const REFUSAL = 'secrets cannot have rollouts (no weighted values in secrets/, spec decision 24)'

    test
      .stdout()
      .stderr()
      .command(['set-rollout', 'db.password', '--environment=Development', '--true-percent=25', '--confirm'])
      .catch((error) => {
        expect(error.message).to.contain(REFUSAL)
      })
      .it('refuses a secret before any further request', () => {
        expect(requests).to.deep.equal(['/api/v1/metadata/list'])
        expect(flagsUpdateCapture.body).to.equal(null)
      })

    test
      .stdout()
      .stderr()
      .do(() => fakeTty())
      .command(['set-rollout', 'db.password', '--true-percent=25'])
      .catch((error) => {
        expect(error.message).to.contain(REFUSAL)
      })
      .it('refuses a secret before prompting', (ctx) => {
        expect(requests).to.deep.equal(['/api/v1/metadata/list'])
        expect(ctx.stdout).to.not.match(/environment|percent|\?/i)
      })
  })
})
