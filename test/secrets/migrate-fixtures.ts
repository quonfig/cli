/**
 * A fixture workspace in the OLD secret format, for `qfg secret migrate`
 * (bead qfg-8seuf.6): two old AES keys (a dev and a prod one, as our-config
 * has), a key config that names their env vars per environment, secret
 * configs with `decryptWith` values in the default scope and in production,
 * and one plaintext value beside encrypted ones. Every key is generated at
 * run time; no key literal is committed.
 */
import {encryption} from '@quonfig/node'
import {randomBytes} from 'node:crypto'

import {quonfigJson, testKey} from './plumbing-fixtures.js'

export const OLD_DEV_VAR = 'QFG_TEST_OLD_KEY_DEV'
export const OLD_PROD_VAR = 'QFG_TEST_OLD_KEY_PROD'
export const KEY_CONFIG = 'test.secrets.encryption.key'

export const oldKeys = {dev: randomBytes(32).toString('hex'), prod: randomBytes(32).toString('hex')}
export const keysets = {dev: testKey(), plain: testKey(), prod: testKey()}

/** quonfig.json with the two target keysets (and a third for plaintext values). */
export const MANIFEST = quonfigJson({
  QUONFIG_KEYSET: {publicKeys: [keysets.dev.publicEntry]},
  QUONFIG_KEYSET_PLAIN: {publicKeys: [keysets.plain.publicEntry]},
  QUONFIG_KEYSET_PROD: {publicKeys: [keysets.prod.publicEntry]},
})

/** The env a migrating machine has: both old keys. */
export const OLD_ENV = {[OLD_DEV_VAR]: oldKeys.dev, [OLD_PROD_VAR]: oldKeys.prod}

/** --map for the fixture. */
export const MAP = {[OLD_DEV_VAR]: 'QUONFIG_KEYSET', [OLD_PROD_VAR]: 'QUONFIG_KEYSET_PROD'}

export const plaintexts = {
  apiDefault: 'FAKE_MIGRATE_api_default_0001',
  apiProd: 'FAKE_MIGRATE_api_prod_0002',
  apiProdBeta: 'FAKE_MIGRATE_api_prod_beta_0003',
  mirrorPlain: 'FAKE_MIGRATE_mirror_plain_0004',
  mirrorProd: 'FAKE_MIGRATE_mirror_prod_0005',
} as const

const always = [{operator: 'ALWAYS_TRUE'}]
const oldValue = (plaintext: string, key: string) => ({
  type: 'string',
  value: encryption.encrypt(plaintext, key),
  confidential: true,
  decryptWith: KEY_CONFIG,
})

const provided = (lookup: string) => ({type: 'provided', value: {source: 'ENV_VAR', lookup}, confidential: true})

export function keyConfigDoc(): Record<string, unknown> {
  return {
    key: KEY_CONFIG,
    type: 'config',
    valueType: 'string',
    sendToClientSdk: false,
    default: {rules: [{criteria: always, value: provided(OLD_DEV_VAR)}]},
    environments: [{id: 'production', rules: [{criteria: always, value: provided(OLD_PROD_VAR)}]}],
    variants: [],
  }
}

/** Default on the dev key; production has a targeting rule and a fallback, both on the prod key. */
export function apiKeyDoc(): Record<string, unknown> {
  return {
    $schema: 'https://api.quonfig.com/schemas/v1/stored-config.json',
    key: 'svc.api-key',
    type: 'config',
    valueType: 'string',
    sendToClientSdk: false,
    access: 'protected-env',
    tags: ['payments'],
    default: {rules: [{criteria: always, value: oldValue(plaintexts.apiDefault, oldKeys.dev)}]},
    environments: [
      {
        id: 'production',
        rules: [
          {
            criteria: [
              {operator: 'PROP_IS_ONE_OF', propertyName: 'user.key', valueToMatch: {type: 'string_list', value: ['b']}},
            ],
            value: oldValue(plaintexts.apiProdBeta, oldKeys.prod),
          },
          {criteria: [], value: oldValue(plaintexts.apiProd, oldKeys.prod)},
        ],
      },
    ],
    variants: [],
  }
}

/** A plaintext default (as our-config's github-mirror tokens) beside an encrypted production value. */
export function mirrorDoc(): Record<string, unknown> {
  return {
    key: 'svc.mirror-token',
    type: 'config',
    valueType: 'string',
    sendToClientSdk: false,
    default: {rules: [{criteria: always, value: {type: 'string', value: plaintexts.mirrorPlain, confidential: true}}]},
    environments: [
      {id: 'production', rules: [{criteria: always, value: oldValue(plaintexts.mirrorProd, oldKeys.prod)}]},
    ],
    variants: [],
  }
}

/** A plain config that is not a secret: migrate leaves it alone. */
export function plainConfigDoc(): Record<string, unknown> {
  return {
    key: 'svc.timeout',
    type: 'config',
    valueType: 'string',
    default: {rules: [{criteria: always, value: {type: 'string', value: '30s'}}]},
    environments: [],
    variants: [],
  }
}

/** The fixture workspace as path -> text. */
export function oldWorkspace(extra: Record<string, unknown> = {}): Record<string, string> {
  const docs: Record<string, unknown> = {
    'configs/svc.api-key.json': apiKeyDoc(),
    'configs/svc.mirror-token.json': mirrorDoc(),
    'configs/svc.timeout.json': plainConfigDoc(),
    [`configs/${KEY_CONFIG}.json`]: keyConfigDoc(),
    ...extra,
  }
  const files: Record<string, string> = {'quonfig.json': MANIFEST}
  for (const [p, doc] of Object.entries(docs)) {
    if (doc !== undefined) files[p] = typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2)
  }

  return files
}

/** Every plaintext and both old keys: none may appear in any output, request, message or file. */
export const SENTINELS: string[] = [...Object.values(plaintexts), oldKeys.dev, oldKeys.prod]
