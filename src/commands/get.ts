import {Flags} from '@oclif/core'

import {APICommand} from '../index.js'
import {JsonObj} from '../result.js'
import autocomplete from '../util/autocomplete.js'
import getEnvironment from '../ui/get-environment.js'
import isInteractive from '../util/is-interactive.js'
import nameArg from '../util/name-arg.js'
import {decrypt} from '../util/encryption.js'
import {isQf1Row, qf1Summary, readQf1} from '../secrets/read-secret.js'
import {redactedDisplay, redactedSummary} from '../util/redact.js'

// Mirrors sdk-node's RawConfigWithDependencies. The /evaluations/evaluate
// endpoint returns an array of these (qfg-c7d.2) — raw stored values plus
// dependency pointers for providedBy / decryptWith chains. ENV_VAR resolution
// and decryption happen locally on the CLI host, never on the server.
interface EvaluationMetadata {
  conditionalValueIndex: number
  configRowIndex: number
  id: string
  type: string
  valueType: string
  weightedValueIndex?: number
}

interface Dependency {
  config?: RawConfigWithDependencies
  dependencyType: 'decryptWith' | 'providedBy'
  source: string
}

interface RawConfigWithDependencies {
  confidential?: boolean
  dependencies?: Dependency[]
  key: string
  metadata: EvaluationMetadata
  type: string
  value: unknown
}

export default class Get extends APICommand {
  static args = {...nameArg}

  static description = `Get the value of a config/feature-flag/etc.

Secrets (encrypted) and confidential values print REDACTED by default, as a
fingerprint plus length (and the last 4 characters for values of 12+ chars):
  [encrypted QUONFIG_KEYSET_PROD/9c1e2f3a *****3fa9c, 51 chars, ends …a1b2]
The fingerprint is the same one SDK telemetry and the Quonfig UI show, so you
can confirm a rotation landed without printing the secret. A secret is
decrypted on this machine with the private key in its keyset's env var
(QUONFIG_KEYSET, QUONFIG_KEYSET_PROD, ...); without it the redacted line says
"not readable here" and why. Pass --reveal to print the plaintext (that needs
the key). To inject secrets into a process, prefer \`qfg run\`.`

  static examples = [
    '<%= config.bin %> <%= command.id %> my.config.name',
    '<%= config.bin %> <%= command.id %> my.config.name --environment=production',
    '<%= config.bin %> <%= command.id %> stripe.api-key --environment=production            # redacted fingerprint',
    '<%= config.bin %> <%= command.id %> stripe.api-key --environment=production --reveal   # plaintext',
  ]

  static flags = {
    environment: Flags.string({description: 'environment to evaluate in'}),
    reveal: Flags.boolean({
      default: false,
      description: 'print the plaintext of a secret/confidential value (it is redacted by default)',
    }),
  }

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(Get)

    // Fetch metadata first for validation and autocomplete
    const metadataRequest = await this.apiClient.post('/api/v1/metadata/list', {workspaceId: this.workspaceId})

    if (!metadataRequest.ok) {
      const errorMsg = metadataRequest.error?.error || `Failed to fetch configs: ${metadataRequest.status}`
      return this.err(errorMsg, {serverError: metadataRequest.error})
    }

    interface ConfigMetadata {
      description: string
      id: number
      key: string
      name: string
      type: string
      version: number
    }

    interface ConfigMetadataResponse {
      configs: ConfigMetadata[]
    }

    const metadataResponse = metadataRequest.json as unknown as ConfigMetadataResponse
    const configKeys = metadataResponse.configs.map((c) => c.key)

    // Get the key with autocomplete
    let key = args.name

    if (!key && isInteractive(flags)) {
      const selectedKey = await autocomplete({
        message: 'Config key',
        source: configKeys,
      })

      if (selectedKey) {
        key = selectedKey
      }
    }

    if (!key) {
      return this.err('Key is required')
    }

    // Validate key exists
    const configExists = metadataResponse.configs.some((config) => config.key === key)

    if (!configExists) {
      return this.err(`${key} does not exist`)
    }

    // Get the environment
    const environment = await getEnvironment({
      command: this,
      flags,
      message: 'Which environment would you like to evaluate in?',
      providedEnvironment: flags.environment,
    })

    if (!environment) {
      return
    }

    const request = await this.apiClient.post('/api/v1/evaluations/evaluate', {
      workspaceId: this.workspaceId,
      environmentName: environment.name,
      context: {},
    })

    if (!request.ok) {
      const errorMsg = request.error?.error || `Failed to get config: ${request.status}`
      return this.err(errorMsg, {serverError: request.error})
    }

    const results = (Array.isArray(request.json) ? request.json : []) as RawConfigWithDependencies[]

    const config = results.find((r) => r.key === key)
    if (!config) {
      return this.err(`${key} could not be evaluated in this environment`)
    }

    let value: unknown = config.value
    // The stored ciphertext, kept for the redacted fingerprint (the SDK hashes
    // the ciphertext for encrypted values, qfg-38lp).
    let ciphertext: string | undefined
    let decrypted = false

    const providedByDep = config.dependencies?.find((dep) => dep.dependencyType === 'providedBy')

    if (providedByDep) {
      const envVarName = providedByDep.source
      // qfg-zvef: diagnostics go to stderr so stdout stays a bare value —
      // `qfg get` is commonly used in `$(...)` substitutions.
      this.logToStderr(`This config is provided by env var '${envVarName}'`)

      const envValue = process.env[envVarName]

      if (envValue === undefined) {
        return this.err(`Environment variable '${envVarName}' is not set. Cannot resolve config '${key}'.`, {
          [key]: null,
          provided: true,
          missingEnvVar: envVarName,
        })
      }

      value = envValue
      this.logToStderr(`Successfully resolved config '${key}' from env var`)
    }

    const decryptWithDep = config.dependencies?.find((dep) => dep.dependencyType === 'decryptWith')

    if (decryptWithDep && decryptWithDep.config) {
      const encryptionKeyConfig = decryptWithDep.config
      const keyProvidedByDep = encryptionKeyConfig.dependencies?.find((dep) => dep.dependencyType === 'providedBy')

      if (keyProvidedByDep) {
        const envVarName = keyProvidedByDep.source
        // qfg-38lp: on a redacted read these diagnostics only add noise (and
        // "Successfully decrypted" reads as if the plaintext was shown), so
        // they print with --reveal, or with --verbose.
        const diagnostic = (message: string) => (flags.reveal ? this.logToStderr(message) : this.verboseLog(message))
        diagnostic(
          `This config is encrypted by key '${encryptionKeyConfig.key}' that should be found in env var '${envVarName}'`,
        )

        const encryptionKey = process.env[envVarName]

        if (encryptionKey === undefined) {
          return this.err(`Environment variable '${envVarName}' is not set. Cannot decrypt config '${key}'.`, {
            [key]: null,
            encrypted: true,
            missingEnvVar: envVarName,
          })
        }

        if (typeof value !== 'string') {
          return this.err(`Config '${key}' is marked decryptWith but its value is not a string.`, {
            [key]: null,
            encrypted: true,
          })
        }

        try {
          ciphertext = value
          value = decrypt(value, encryptionKey)
          decrypted = true
          diagnostic(`Successfully decrypted config '${key}'`)
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          return this.err(`Failed to decrypt config '${key}': ${errorMessage}`, {
            [key]: null,
            encrypted: true,
            error: errorMessage,
          })
        }
      }
    }

    // qf1 (plan 3.5): a secret row, or any qf1 string, after the providedBy
    // and decryptWith (old format) branches. Decrypted here with this
    // machine's QUONFIG_KEYSET* key; the ciphertext is never printed.
    if (!providedByDep && !decryptWithDep && isQf1Row(config)) {
      const read = readQf1(key, value, process.env)
      if (flags.reveal) {
        if (!read.ok) {
          return this.err(read.message, {
            [key]: null,
            encrypted: true,
            ...(read.keyset === undefined ? {} : {keyFingerprint: read.keyFingerprint, keyset: read.keyset}),
            error: {code: read.code},
          })
        }

        return this.ok(read.plaintext, {[key]: read.plaintext})
      }

      const summary = qf1Summary(typeof value === 'string' ? value : JSON.stringify(value), read)
      if (!read.ok) this.logToStderr(read.message)
      this.logToStderr(
        `${key} is a secret: value redacted. ` +
          'A human can pass --reveal to print the plaintext (never do this in an agent session or CI log).',
      )
      return this.ok(redactedDisplay(summary), {[key]: summary})
    }

    const isSecret = Boolean(decryptWithDep) || config.confidential === true

    if (isSecret && !flags.reveal) {
      // qfg-38lp: never print a secret's plaintext unless asked to.
      const summary = decryptWithDep
        ? redactedSummary({
            ciphertext: ciphertext ?? String(value),
            plaintext: decrypted ? String(value) : undefined,
          })
        : redactedSummary({plaintext: typeof value === 'string' ? value : JSON.stringify(value)})

      this.logToStderr(
        `${key} is ${summary.encrypted ? 'a secret' : 'confidential'}: value redacted. ` +
          'A human can pass --reveal to print the plaintext (never do this in an agent session or CI log).',
      )
      return this.ok(redactedDisplay(summary), {[key]: summary})
    }

    return this.ok(this.toSuccessJson(value), {[key]: value as JsonObj[string]})
  }
}
