/**
 * qfg-mol-hle PR 5 (R18): `qfg serve`'s eval_context never returns a secret
 * (spec 13.1: eval paths exclude secrets for every key type). sdk-node 1.10's
 * datadir loader does not read secrets/ today, so the store is stubbed to
 * hold one, as a later SDK might, even marked sendToClientSdk.
 */
import type {IncomingMessage, ServerResponse} from 'node:http'

import {expect} from 'chai'

import {type EvalHandlerDeps, handleEvalContext} from '../../src/serve/handlers/evalContext.js'

type Entry = {
  default: {rules: unknown[]}
  id: string
  key: string
  sendToClientSdk: boolean
  type: string
  valueType: string
}

const entry = (key: string, type: string, sendToClientSdk: boolean): Entry => ({
  default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {type: 'string', value: `value-of-${key}`}}]},
  id: `id-${key}`,
  key,
  sendToClientSdk,
  type,
  valueType: 'string',
})

async function evaluate(entries: Entry[]): Promise<{body: any; evaluated: string[]; status: number}> {
  const byKey = new Map(entries.map((e) => [e.key, e]))
  const evaluated: string[] = []
  const deps = {
    getSnapshot: () => ({
      environment: 'production',
      evaluator: {
        evaluateConfig(cfg: Entry) {
          evaluated.push(cfg.key)
          return {
            isMatch: true,
            ruleIndex: 0,
            value: {confidential: true, type: 'string', value: `value-of-${cfg.key}`},
          }
        },
      },
      store: {get: (k: string) => byKey.get(k), keys: () => [...byKey.keys()]},
      version: 'v1',
    }),
  } as unknown as EvalHandlerDeps
  let status = 0
  let text = ''
  const res = {
    end(chunk?: string) {
      text = chunk ?? ''
    },
    writeHead(code: number) {
      status = code
    },
  } as unknown as ServerResponse
  const ctx = Buffer.from(JSON.stringify({user: {key: 'u1'}})).toString('base64url')
  await handleEvalContext({} as IncomingMessage, res, ctx, deps)
  return {body: JSON.parse(text), evaluated, status}
}

describe('qfg serve eval_context and secrets (qfg-mol-hle PR 5, R18)', () => {
  it('eval_context never returns a secret entry even if the store holds one', async () => {
    const {body, evaluated, status} = await evaluate([
      entry('db.password', 'secret', true),
      entry('api.token', 'secret', false),
      entry('public.config', 'config', true),
      entry('my.flag', 'feature_flag', false),
    ])
    expect(status).to.equal(200)
    expect(Object.keys(body.evaluations)).to.have.members(['public.config', 'my.flag'])
    // Not even evaluated: the value never reaches the envelope.
    expect(evaluated).to.not.include('db.password')
    expect(JSON.stringify(body)).to.not.contain('value-of-db.password')
  })
})
