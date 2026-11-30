import {Flags} from '@oclif/core'

import {type Environment, getEnvironments} from '../api/get-environments.js'
import {APICommand} from '../index.js'
import {JsonObj} from '../result.js'
import {isQf1String} from '../secrets/qf1.js'
import {qf1Summary, readQf1} from '../secrets/read-secret.js'
import {openCommandSnapshot} from '../secrets/secret-command.js'
import {redactedDisplay, redactedSummary} from '../util/redact.js'
import autocomplete from '../util/autocomplete.js'
import {getAppUrl} from '../util/domain-urls.js'
import isInteractive from '../util/is-interactive.js'
import nameArg from '../util/name-arg.js'
import {isCatchAllRule} from '../util/rules.js'

export default class Info extends APICommand {
  static aliases = ['flag:show', 'flag:info']

  static args = {...nameArg}

  static description = `Show current values, rules, and evaluation stats for a flag or config.

Output shows the value for each environment:
  - A simple value (true / false / "hello") means a single unconditional rule.
  - "[see rules]" means the environment has targeting rules or a percentage rollout.
  - "[inherit]" means the environment falls back to the Default value.

Percentage rollouts are displayed as "20.0% true, 80.0% false".
Evaluation counts for the past 24 hours are included by default.

Related commands:
  qfg set-default my.flag --environment production --value true   # set a scalar fallback
  qfg set-rollout my.flag --environment production --true-percent 20  # set a % rollout`

  static examples = [
    '<%= config.bin %> <%= command.id %> my.config.name',
    '<%= config.bin %> <%= command.id %> my.config.name --exclude-evaluations   # skip 24h stats',
  ]

  static flags = {
    'exclude-evaluations': Flags.boolean({default: false, description: 'Exclude evaluation data'}),
  }

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(Info)

    // Fetch all configs from metadata endpoint
    const metadataRequest = await this.apiClient.post('/api/v1/metadata/list', {workspaceId: this.workspaceId})

    if (!metadataRequest.ok) {
      const errorMsg = metadataRequest.error?.error || `Failed to fetch configs: ${metadataRequest.status}`
      return this.err(errorMsg, {serverError: metadataRequest.error})
    }

    interface ConfigMetadata {
      key: string
      type?: string
    }

    interface ConfigMetadataResponse {
      configs: ConfigMetadata[]
    }

    const metadataResponse = metadataRequest.json as unknown as ConfigMetadataResponse
    const configs = metadataResponse.configs

    // Get the key - from args or prompt
    let key = args.name

    if (!key && isInteractive(flags)) {
      const configKeys = configs.map((c) => c.key)
      const selectedKey = await autocomplete({
        message: 'Which item would you like to see?',
        source: configKeys,
      })
      if (selectedKey) {
        key = selectedKey
      }
    }

    if (!key) {
      return this.err('Key is required')
    }

    // Fetch full config details
    const configRequest = await this.apiClient.post('/api/v1/metadata/getByKey', {workspaceId: this.workspaceId, key})

    let fullConfig = (configRequest.ok ? configRequest.json : {}) as Record<string, unknown>
    if (!configRequest.ok) {
      // A secret the server lists but metadata/getByKey does not serve (it
      // does not search secrets/, plan Q2) is read from a workspace snapshot.
      const listedAsSecret = configs.some((c) => c.key === key && c.type === 'secret')
      const fromSnapshot =
        configRequest.status === 404 && listedAsSecret ? await this.secretFromSnapshot(key, flags.workspace) : undefined
      if (fromSnapshot && 'doc' in fromSnapshot) {
        fullConfig = fromSnapshot.doc
      } else {
        let errorMsg = configRequest.error?.error || `Failed to fetch config: ${configRequest.status}`
        // Customize "Not found" to include the key name
        if (errorMsg === 'Not found' || configRequest.status === 404) {
          errorMsg = `Key ${key} not found`
        }

        // A listed secret whose snapshot read failed says why, in one clause
        // that carries no token or URL.
        if (fromSnapshot) {
          errorMsg += ` (it is listed as a secret, but secrets/${key}.json could not be read from a workspace snapshot: ${fromSnapshot.why})`
        }

        return this.err(errorMsg, {error: errorMsg})
      }
    }

    this.verboseLog('Full config:', fullConfig)

    const readyForCleanup = fullConfig?.readyForCleanup === true

    // Get environments
    const environments = await getEnvironments(this)

    const appUrl = getAppUrl()
    // Use new URL format: /workspaces/{workspaceId}/flags/{key}
    if (!this.workspaceId) {
      return this.err('Workspace ID not found. Please run `qfg login`.')
    }
    const url = `${appUrl}/workspaces/${this.workspaceId}/flags/${key}`

    this.log(url)
    this.log('')

    const json: JsonObj = {url}
    if (readyForCleanup) {
      json.readyForCleanup = true
    }

    json.values = this.parseConfig(fullConfig, environments, url)
    this.log('')

    // Fetch evaluation stats if needed
    if (!flags['exclude-evaluations']) {
      const evalStats = await this.fetchEvaluationStats(key, flags, environments)
      if (evalStats) {
        json.evaluations = evalStats
      }
    }

    if (readyForCleanup) {
      this.log(
        `→ This flag is marked for cleanup. Run \`qfg cleanup status ${key}\` for telemetry, \`qfg cleanup remove ${key}\` to start the removal handoff.`,
      )
    }

    return {[key]: json}
  }

  private displayEvaluationStats(statsPerEnv: JsonObj, environments: Environment[]): void {
    this.log('Evaluations over the last 24 hours:\n')

    // Collect all environment stats first
    const envStatsArray: Array<{
      name: string
      total: number
      valueBreakdown: Map<string, number>
    }> = []

    for (const env of environments) {
      const envStats = statsPerEnv[env.name] as Record<string, unknown>
      if (!envStats || !Array.isArray(envStats.intervals)) continue

      let totalEvaluations = 0
      const valueBreakdown: Map<string, number> = new Map()

      // Aggregate data across all intervals for this environment
      for (const interval of envStats.intervals) {
        if (interval.data) {
          for (const dataPoint of interval.data) {
            const count = this.evalRowCount(dataPoint)
            totalEvaluations += count

            const parsedValue = this.evalRowValue(dataPoint)
            const valueKey = parsedValue ? this.extractSimpleValue(parsedValue) : 'unknown'

            valueBreakdown.set(valueKey, (valueBreakdown.get(valueKey) || 0) + count)
          }
        }
      }

      if (totalEvaluations > 0) {
        envStatsArray.push({
          name: env.name,
          total: totalEvaluations,
          valueBreakdown,
        })
      }
    }

    // Sort by total count descending
    envStatsArray.sort((a, b) => b.total - a.total)

    // Deduplicate by environment name (keep the one with more evaluations)
    const seenNames = new Set<string>()
    const uniqueStats = envStatsArray.filter((envStat) => {
      if (seenNames.has(envStat.name)) {
        return false
      }

      seenNames.add(envStat.name)
      return true
    })

    // Display sorted stats
    const contents: string[] = []
    for (const envStat of uniqueStats) {
      contents.push(`${envStat.name}: ${envStat.total.toLocaleString()}`)

      // Keep values in the order they were encountered (insertion order in Map)
      for (const [value, count] of envStat.valueBreakdown.entries()) {
        const percentage = Math.round((count / envStat.total) * 100)
        contents.push(`- ${percentage}% - ${value}`)
      }

      contents.push('')
    }

    if (contents.length > 0) {
      this.log(contents.join('\n').trim())
      this.log('')
    } else {
      this.log('No evaluations found for the past 24 hours')
      this.log('')
    }
  }

  // The analytics/evaluationStats endpoint returns ClickHouse EvalStatRow[]
  // (app-quonfig/src/lib/clickhouse/queries.ts): each row carries `total` (the
  // evaluation count) and `selected_value` — a JSON-encoded STRING like
  // '{"bool":false}', NOT an object. Earlier code read `count` / `selectedValue`
  // (an object), which silently yielded 0 / undefined: totals summed to 0
  // ("No evaluations found" even with real data) and the undefined value crashed
  // transformValueForJson ('Cannot read properties of undefined (reading bool)').
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private evalRowCount(dataPoint: any): number {
    const total = dataPoint?.total
    return typeof total === 'number' ? total : Number(total) || 0
  }

  // Parse a row's `selected_value` into the object shape ({bool: false}, etc.)
  // that extractSimpleValue / transformValueForJson expect. Returns undefined
  // for missing or unparseable values so callers render them as 'unknown'
  // rather than throwing.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private evalRowValue(dataPoint: any): Record<string, unknown> | undefined {
    const raw = dataPoint?.selected_value
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'object') return raw as Record<string, unknown>
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
      } catch {
        return undefined
      }
    }

    return undefined
  }

  private extractSimpleValue(value: Record<string, unknown>): string {
    if (!value) return 'null'

    // Handle old format: {type: 'bool', value: false}
    if (value.type && value.value !== undefined) {
      // Format the value based on type
      if (value.type === 'string') {
        return `"${value.value}"`
      }
      if (value.type === 'json') {
        return JSON.stringify(value.value)
      }
      if (value.type === 'stringList') {
        // Format as comma-separated values
        if (Array.isArray(value.value)) {
          return value.value.join(',')
        }
        return JSON.stringify(value.value)
      }
      return String(value.value)
    }

    // Handle new format: {bool: false}, {string: "test"}, etc.
    if (value.bool !== undefined) {
      return String(value.bool)
    }
    if (value.string !== undefined) {
      return `"${value.string}"`
    }
    if (value.int !== undefined || value.double !== undefined) {
      return String(value.int || value.double)
    }
    if (value.stringList !== undefined) {
      if (Array.isArray(value.stringList)) {
        return value.stringList.join(',')
      }
      return JSON.stringify(value.stringList)
    }
    if (value.json !== undefined) {
      return JSON.stringify(value.json)
    }

    return JSON.stringify(value)
  }

  private async fetchEvaluationStats(
    key: string,
    flags: Record<string, unknown>,
    environments: Environment[],
  ): Promise<JsonObj | undefined> {
    // Fetch stats for all environments (similar to original implementation)
    const endTime = Date.now()
    const startTime = endTime - 24 * 60 * 60 * 1000 // 24 hours ago

    const statsPerEnv: JsonObj = {}

    // Fetch stats for each environment via oRPC
    for (const env of environments) {
      // eslint-disable-next-line no-await-in-loop
      const request = await this.apiClient.post('/api/v1/analytics/evaluationStats', {
        workspaceId: this.workspaceId,
        environment: env.name,
        configKey: key,
        days: 1,
      })

      if (request.ok) {
        // oRPC returns EvalStatRow[] directly — wrap for display compatibility
        const rows = request.json as unknown as Array<Record<string, unknown>>
        statsPerEnv[env.name] = {intervals: [{data: rows}]}
      }
    }

    // Check if we have any actual evaluation data
    let hasData = false
    for (const envName of Object.keys(statsPerEnv)) {
      const envStats = statsPerEnv[envName] as Record<string, unknown>
      if (Array.isArray(envStats.intervals)) {
        for (const interval of envStats.intervals) {
          if (interval.data && interval.data.length > 0) {
            hasData = true
            break
          }
        }
      }
      if (hasData) break
    }

    if (!hasData) {
      this.log('No evaluations found for the past 24 hours')
      return {error: 'No evaluations found for the past 24 hours'}
    }

    this.displayEvaluationStats(statsPerEnv, environments)

    // Transform statsPerEnv into the expected JSON format
    return this.transformEvaluationStatsForJson(statsPerEnv, environments, startTime, endTime)
  }

  private formatValue(value: Record<string, unknown>, includeQuotes: boolean = true): string {
    if (!value) return 'null'

    // Handle provided values (ENV_VAR). The stored value is the env var NAME,
    // not a secret, so it is shown even when the value is confidential.
    // Shape: {type: 'provided', value: {source, lookup}} (qfg-r3a47).
    const provided = (value.type === 'provided' ? value.value : value.provided) as {lookup?: string} | undefined
    if (provided && typeof provided === 'object') {
      return `\`${provided.lookup}\` via ENV`
    }

    // Secrets and confidential values show the redacted fingerprint (qfg-r3a47).
    const redacted = this.redactedValue(value)
    if (redacted) return redacted

    // Handle weighted values (A/B testing)
    if (Array.isArray(value.weightedValues)) {
      const weights = value.weightedValues
        .sort((a: Record<string, unknown>, b: Record<string, unknown>) => (b.weight as number) - (a.weight as number))
        .map((wv: Record<string, unknown>) => {
          const percent = (((wv.weight as number) / 1000) * 100).toFixed(1)
          const val = this.extractSimpleValue(wv.value as Record<string, unknown>)
          return `${percent}% ${val}`
        })
      return weights.join(', ')
    }

    // Handle simple values
    // For config display, extract raw value without quotes
    if (!includeQuotes) {
      // Old format: {type: 'string', value: 'abc'}
      if (value.type && value.value !== undefined) {
        if (value.type === 'stringList' && Array.isArray(value.value)) {
          return value.value.join(',')
        }
        // JSON values must be stringified, else they render as [object Object]
        if (value.type === 'json') {
          return JSON.stringify(value.value)
        }
        return String(value.value)
      }
      // New format: {string: 'abc'}
      if (value.string !== undefined) return String(value.string)
      if (value.bool !== undefined) return String(value.bool)
      if (value.int !== undefined || value.double !== undefined) return String(value.int || value.double)
      if (value.stringList !== undefined && Array.isArray(value.stringList)) {
        return value.stringList.join(',')
      }
      if (value.json !== undefined) return JSON.stringify(value.json)
    }

    return this.extractSimpleValue(value)
  }

  // The redacted display for an encrypted or confidential value, or undefined
  // for a value that may be shown. An encrypted value hashes its ciphertext,
  // a confidential one its plaintext, matching the SDK (src/util/redact.ts).
  // shared predicate, qfg-9kr8.
  private hasNonTrivialCriteria(rule: unknown): boolean {
    return !isCatchAllRule(rule)
  }

  // Anything that is not a catch-all targets someone. Both live catch-all
  // spellings (`criteria: []` and all-ALWAYS_TRUE) are unconditional — one
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private isSimpleScalarRuleValue(value: any): boolean {
    if (!value || typeof value !== 'object') return false
    if (value.type === 'weighted_values' || Array.isArray(value.weightedValues)) return false
    if (value.type === 'provided' || value.provided) return true
    // Old format: {type: 'string'|'bool'|'int'|'double'|'stringList'|'json', value: X}
    if (typeof value.type === 'string' && value.value !== undefined) {
      // A `json` payload may legitimately be an object — render it as JSON, not [object Object].
      if (value.type === 'json') return true
      return typeof value.value !== 'object' || Array.isArray(value.value)
    }
    // New format: {string: X} / {bool: X} / {int: X} / {double: X} / {stringList: [...]} / {json: ...}
    return (
      value.string !== undefined ||
      value.bool !== undefined ||
      value.int !== undefined ||
      value.double !== undefined ||
      value.stringList !== undefined ||
      value.json !== undefined
    )
  }

  // A rule value is a "simple scalar" if it carries a literal value that can be
  // rendered inline next to "[override]". Rollouts ({type: 'weighted_values',
  // ...}, or anything else where `value.value` is itself an object) cannot —
  // String(obj) yields "[object Object]" (qfg-5j9i), and a percent split is
  // never a one-token override anyway.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private parseConfig(config: any, environments: Environment[], url: string) {
    const contents: string[] = []
    const json: JsonObj = {}

    // Collect all environment configs including default
    const allEnvConfigs = []

    // Add default config as a special environment
    if (config.default) {
      allEnvConfigs.push({
        id: null,
        name: 'Default',
        rules: config.default.rules,
      })
    }

    // Add environment-specific configs
    if (config.environments) {
      for (const envConfig of config.environments) {
        const env = environments.find((e) => e.id === envConfig.id)
        allEnvConfigs.push({
          id: envConfig.id,
          name: env?.name || envConfig.id,
          rules: envConfig.rules,
        })
      }
    }

    // Display all configs
    for (const envConfig of allEnvConfigs) {
      let displayValue: string

      if (!envConfig.rules || envConfig.rules.length === 0) {
        // No rules means inherit from default
        displayValue = '[inherit]'
      } else if (envConfig.name === 'Default') {
        // For Default environment, show the unconditional fallback value
        // Find the unconditional rule (usually the last rule)
        const fallbackRule = envConfig.rules.find((r: unknown) => isCatchAllRule(r))
        displayValue = fallbackRule
          ? this.formatValue(fallbackRule.value, false)
          : this.formatValue(envConfig.rules[0].value, false)
      } else {
        // For non-default environments with rules
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const hasConditionalRules = envConfig.rules.some((r: any) => this.hasNonTrivialCriteria(r))

        if (hasConditionalRules) {
          // Has conditional rules - show [override] with the conditional value
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const overrideRule = envConfig.rules.find((r: any) => this.hasNonTrivialCriteria(r))
          if (overrideRule && this.isSimpleScalarRuleValue(overrideRule.value)) {
            const overrideValue = this.formatValue(overrideRule.value, false)
            // A redacted display or `VAR` via ENV is already delimited.
            displayValue =
              this.redactedValue(overrideRule.value) || overrideValue.startsWith('`')
                ? `[override] ${overrideValue}`
                : `[override] \`${overrideValue}\``
          } else {
            // Rollouts / weighted_values / anything we can't render inline → defer to the URL (qfg-5j9i).
            displayValue = '[see rules]'
          }
        } else {
          // Only has unconditional rules - show [see rules] to indicate env has
          // custom config. A secret / provided fallback shows its redacted
          // fingerprint or env var instead, so a rotation can be confirmed per
          // environment without revealing it (qfg-r3a47).
          const fallbackRule = envConfig.rules.find((r: unknown) => isCatchAllRule(r))
          const fallbackValue = fallbackRule?.value
          displayValue =
            fallbackValue && (this.redactedValue(fallbackValue) || fallbackValue.type === 'provided')
              ? this.formatValue(fallbackValue, false)
              : '[see rules]'
        }
      }

      contents.push(`- ${envConfig.name}: ${displayValue}`)

      // [Default] has no environment id; its URL is the flag page itself (qfg-r3a47).
      const envUrl = envConfig.id ? `${url}?environment=${envConfig.id}` : url
      json[envConfig.name] = {
        url: envUrl,
      }

      // Add value to JSON based on rule structure
      if (envConfig.rules && envConfig.rules.length > 0) {
        if (envConfig.name === 'Default') {
          // For Default, show the unconditional fallback value
          const fallbackRule = envConfig.rules.find((r: unknown) => isCatchAllRule(r))
          const shownRule = fallbackRule ?? envConfig.rules[0]
          // qfg-38lp: a confidential (unencrypted) value is redacted, as in text mode.
          // A qf1 value shows its redacted display too, never the ciphertext.
          const valueToShow =
            (shownRule.value?.confidential && !shownRule.value?.decryptWith) || isQf1String(shownRule.value?.value)
              ? this.redactedValue(shownRule.value)
              : shownRule.value.value
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ;(json[envConfig.name] as any).value = valueToShow
        } else {
          // For non-default environments
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const hasConditionalRules = envConfig.rules.some((r: any) => this.hasNonTrivialCriteria(r))

          // Always show [see rules] for non-default envs with rules
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ;(json[envConfig.name] as any).value = '[see rules]'

          // If there are conditional rules, also add override info
          if (hasConditionalRules) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const overrideRule = envConfig.rules.find((r: any) => this.hasNonTrivialCriteria(r))
            if (overrideRule) {
              // Extract just the value without formatting; a confidential
              // override is redacted, never the plaintext (qfg-r3a47).
              const overrideValue =
                (overrideRule.value?.confidential && !overrideRule.value?.decryptWith) ||
                isQf1String(overrideRule.value?.value)
                  ? this.redactedValue(overrideRule.value)
                  : overrideRule.value.value
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ;(json[envConfig.name] as any).override = overrideValue
            }
          }
        }
      }
    }

    this.log(contents.join('\n').trim())

    return json
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private redactedValue(value: any): string | undefined {
    if (!value || typeof value !== 'object') return undefined
    if (value.type === 'provided' || value.provided) return undefined
    const raw = value.value ?? value.string
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
    // qf1 (plan 3.4): keyset and key fingerprint; length and tail only when
    // this machine holds the key. Decrypted for that only, never shown.
    // The read's message is not shown (info displays the error class only),
    // so no key is passed for it.
    if (isQf1String(raw)) return redactedDisplay(qf1Summary(raw, readQf1('', raw, process.env)))
    if (value.decryptWith) return redactedDisplay(redactedSummary({ciphertext: text}))
    if (value.confidential) return redactedDisplay(redactedSummary({plaintext: text}))
    return undefined
  }

  /** `secrets/<key>.json` from a workspace snapshot, or a short reason (no token, no URL) why it cannot be read. */
  private async secretFromSnapshot(
    key: string,
    workspace: string | undefined,
  ): Promise<{doc: Record<string, unknown>} | {why: string}> {
    let target: Awaited<ReturnType<typeof openCommandSnapshot>> | undefined
    let step = 'the snapshot could not be opened'
    try {
      target = await openCommandSnapshot(this, workspace)
      step = 'it could not be read'
      const text = target.snapshot.readFile(`secrets/${key}.json`)
      if (text === undefined) return {why: 'it is not there'}
      step = 'it is not valid JSON'
      return {doc: JSON.parse(text) as Record<string, unknown>}
    } catch (error) {
      this.verboseLog(
        'secrets',
        `could not read secrets/${key}.json from a snapshot: ${error instanceof Error ? error.message : String(error)}`,
      )
      return {why: step}
    } finally {
      await target?.snapshot.cleanup().catch(() => {})
    }
  }

  private transformEvaluationStatsForJson(
    statsPerEnv: JsonObj,
    environments: Environment[],
    startTime: number,
    endTime: number,
  ): JsonObj {
    const envResults: Array<{
      counts: Array<{configValue: Record<string, unknown>; count: number}>
      envId: string
      name: string
      total: number
    }> = []

    let grandTotal = 0

    // Process each environment's stats
    for (const env of environments) {
      const envStats = statsPerEnv[env.name] as Record<string, unknown>
      if (!envStats || !Array.isArray(envStats.intervals)) continue

      let totalEvaluations = 0
      const valueCounts: Array<{configValue: Record<string, unknown>; count: number}> = []
      const seenValues = new Map<string, {configValue: Record<string, unknown>; count: number}>()

      // Aggregate data across all intervals for this environment
      for (const interval of envStats.intervals) {
        if (interval.data) {
          for (const dataPoint of interval.data) {
            const count = this.evalRowCount(dataPoint)
            totalEvaluations += count

            const parsedValue = this.evalRowValue(dataPoint)

            // Create a key for deduplication
            const valueKey = JSON.stringify(parsedValue ?? null)
            const existing = seenValues.get(valueKey)

            if (existing) {
              existing.count += count
            } else {
              const entry = {
                configValue: parsedValue ? this.transformValueForJson(parsedValue) : {},
                count,
              }
              seenValues.set(valueKey, entry)
              valueCounts.push(entry)
            }
          }
        }
      }

      if (totalEvaluations > 0) {
        envResults.push({
          counts: valueCounts,
          envId: env.id,
          name: env.name,
          total: totalEvaluations,
        })
        grandTotal += totalEvaluations
      }
    }

    // Sort by total descending
    envResults.sort((a, b) => b.total - a.total)

    // Deduplicate by environment name (keep the one with more evaluations)
    const seenNames = new Set<string>()
    const uniqueResults = envResults.filter((env) => {
      if (seenNames.has(env.name)) {
        return false
      }

      seenNames.add(env.name)
      return true
    })

    return {
      end: endTime,
      environments: uniqueResults,
      start: startTime,
      total: grandTotal,
    }
  }

  private transformValueForJson(value: Record<string, unknown>): Record<string, unknown> {
    // Tolerate a missing value — a row with no selected_value should render as
    // an empty object, never throw 'Cannot read properties of undefined'.
    if (!value || typeof value !== 'object') return {}

    // If already in new format ({bool: true}, {string: "test"}, etc.), return as-is
    if (
      value.bool !== undefined ||
      value.string !== undefined ||
      value.int !== undefined ||
      value.double !== undefined ||
      value.stringList !== undefined ||
      value.json !== undefined
    ) {
      return value
    }

    // Transform from old format {type: 'bool', value: true} to new format {bool: true}
    if (value.type && value.value !== undefined) {
      return {[value.type as string]: value.value}
    }

    return value
  }
}
