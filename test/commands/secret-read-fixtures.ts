/**
 * A fake Quonfig server for the secret READ commands (qfg-mol-hle PR 4).
 * app-quonfig's metadata/list and evaluations/evaluate include the secret
 * family for every caller as stored qf1 ciphertext (spec 13.6 rule 1,
 * decision 31; app-quonfig#250 not yet merged): those routes are faked here
 * to that contract. api-delivery's GET /api/v2/configs is faked for
 * `qfg run` with an SDK key. Keys are minted at run time.
 */
import {encryption} from '@quonfig/node'
import {HttpResponse, http} from 'msw'
import {setupServer} from 'msw/node'

import {encrypt} from '../../src/secrets/qf1.js'
import {getDeliveryUrl} from '../../src/util/domain-urls.js'
import {testKey} from '../secrets/plumbing-fixtures.js'
import {getApiBase} from '../test-domain-helper.js'

export const KEYSET = 'QUONFIG_KEYSET_TEST'
export const key = testKey()
export const otherKey = testKey()
export const PLAINTEXT = 'FAKE_READ_SECRET_value_4321'
export const SECRET = encrypt({keyset: KEYSET, plaintext: PLAINTEXT, recipient: key.publicEntry})

/** The old format, for a not-yet-migrated key (spec 13.6 item 6). */
export const OLD_KEY_HEX = 'c4'.repeat(32)
export const OLD_PLAINTEXT = 'FAKE_OLD_FORMAT_value_1234'
export const OLD_CIPHERTEXT = encryption.encrypt(OLD_PLAINTEXT, OLD_KEY_HEX)

const meta = (type: string, id: string) => ({
  conditionalValueIndex: 0,
  configRowIndex: 0,
  id,
  type,
  valueType: 'string',
})

/** What the CLI receives for each key, as the spec 13.6 server returns it. */
export const rows = {
  oldFormat: {
    confidential: true,
    dependencies: [
      {
        config: {
          dependencies: [{dependencyType: 'providedBy', source: 'QFG_TEST_OLD_KEY'}],
          key: 'old.encryption.key',
          metadata: meta('config', '91'),
          type: 'provided',
          value: {lookup: 'QFG_TEST_OLD_KEY', source: 'ENV_VAR'},
        },
        dependencyType: 'decryptWith',
        source: 'old.encryption.key',
      },
    ],
    key: 'old.secret',
    metadata: meta('config', '90'),
    type: 'string',
    value: OLD_CIPHERTEXT,
  },
  /** A qf1 value whose row does not say `secret` (fail closed, plan 3.5). */
  prefixOnly: {key: 'prefix.only', metadata: meta('config', '81'), type: 'string', value: SECRET},
  secret: {confidential: true, key: 'db.password', metadata: meta('secret', '80'), type: 'string', value: SECRET},
}

export type ReadState = {
  /** Rows evaluate returns; metadata/list lists the same keys. */
  evaluated: Array<Record<string, unknown>>
  /** metadata/getByKey documents by key (404 otherwise). */
  documents: Record<string, unknown>
  /** api-delivery /api/v2/configs envelope entries. */
  delivered: Array<Record<string, unknown>>
  /** file:// workspace repo handed out by gitea/token (info's snapshot fallback). */
  repoUrl: string
}

export const state: ReadState = {delivered: [], documents: {}, evaluated: [], repoUrl: ''}

export function resetReadState(evaluated: Array<Record<string, unknown>> = Object.values(rows)): void {
  state.evaluated = evaluated
  state.documents = {}
  state.delivered = []
  state.repoUrl = ''
}

/** A stored secrets/ document (spec 10.2) holding `value` as its default fallback. */
export function secretDocument(docKey: string, value = SECRET): Record<string, unknown> {
  return {
    access: 'standard',
    default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {confidential: true, type: 'string', value}}]},
    environments: [],
    key: docKey,
    sendToClientSdk: false,
    tags: [],
    type: 'secret',
    valueType: 'string',
    variants: [],
  }
}

const api = getApiBase()
export const server = setupServer(
  http.post(`${api}/api/v1/metadata/list`, () =>
    HttpResponse.json({
      json: {
        configs: state.evaluated.map((r) => ({
          key: r.key,
          type: (r.metadata as {type: string}).type,
          valueType: 'string',
        })),
      },
    }),
  ),
  http.post(`${api}/api/v1/evaluations/evaluate`, () => HttpResponse.json({json: state.evaluated})),
  http.post(`${api}/api/v1/environments/list`, () =>
    HttpResponse.json({json: [{active: true, id: '7', name: 'production', protected: false}]}),
  ),
  http.post(`${api}/api/v1/metadata/getByKey`, async ({request}) => {
    const body = (await request.json()) as {json?: {key?: string}}
    const doc = state.documents[body.json?.key ?? '']
    return doc ? HttpResponse.json({json: doc}) : HttpResponse.json({json: {message: 'Not found'}}, {status: 404})
  }),
  http.post(`${api}/api/v1/gitea/token`, () =>
    state.repoUrl
      ? HttpResponse.json({
          json: {
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
            repoUrl: state.repoUrl,
            token: 'fake-read-token',
            workspaceId: 'workspace-123',
            workspaceSlug: 'test-workspace',
          },
        })
      : HttpResponse.json({json: {message: 'no repo'}}, {status: 500}),
  ),
  http.get(`${getDeliveryUrl()}/api/v2/configs`, () =>
    HttpResponse.json({configs: state.delivered, meta: {environment: 'production', version: '1'}}),
  ),
)

/** An api-delivery entry for a secret (spec 13.1): type secret, the stored ciphertext as its value. */
export function deliveredSecret(entryKey: string, value = SECRET): Record<string, unknown> {
  return {
    default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {confidential: true, type: 'string', value}}]},
    id: `id-${entryKey}`,
    key: entryKey,
    sendToClientSdk: false,
    type: 'secret',
    valueType: 'string',
  }
}

export function deliveredConfig(entryKey: string, value: string): Record<string, unknown> {
  return {
    default: {rules: [{criteria: [{operator: 'ALWAYS_TRUE'}], value: {type: 'string', value}}]},
    id: `id-${entryKey}`,
    key: entryKey,
    sendToClientSdk: false,
    type: 'config',
    valueType: 'string',
  }
}
