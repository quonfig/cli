import {Flags} from '@oclif/core'

import {
  failWithProposeHint,
  loadCrBase,
  parseProposeFlags,
  proposalTypeFor,
  proposeFlags,
  applyUpdateFields,
  submitProposal,
} from '../change-requests/propose.js'
import {APICommand} from '../index.js'
import {JsonObj} from '../result.js'
import getConfirmation from '../ui/get-confirmation.js'
import getEnvironment from '../ui/get-environment.js'
import {checkmark} from '../util/color.js'
import isInteractive from '../util/is-interactive.js'
import nameArg from '../util/name-arg.js'
import {
  ScopedDocument,
  catchAllRule,
  countTargetingRules,
  isCatchAllRule,
  keptTargetingNote,
  replacedTargetingNote,
  seedScopeRules,
  seededFromDefaultNote,
  upsertEnvRules,
  upsertFallbackRule,
} from '../util/rules.js'

const WEIGHT_TOTAL = 100_000

export default class SetRollout extends APICommand {
  static args = {...nameArg}

  static description = `Configure a percentage rollout (gradual rollout / A/B test / canary deploy) for a flag.

The flag must already exist. Create it first if needed:
  qfg create my.flag --type boolean-flag

Weights are specified as whole-number percentages (0–100). They must sum to 100.

For a boolean flag, use --true-percent to set the percentage of users that receive
true (the remainder automatically receive false):
  qfg set-rollout my.flag --environment production --true-percent 20
  → 20% of users get true, 80% get false

For multi-value flags or custom splits, use --weights with a comma-separated list:
  qfg set-rollout my.flag --environment production --weights "red:33,green:33,blue:34"

Hashing: users are bucketed by the value of hashByPropertyName. A new rollout
defaults to "user.key". Re-running set-rollout to change the percentages keeps
the existing rollout's property (or its absence, which means random), so you
only pass --hash-by to change it:
  qfg set-rollout my.flag --environment production --true-percent 10 --hash-by user.id
Pass --hash-by "" for a non-sticky split (a fresh random draw on every evaluation).

The rollout becomes the environment's fallback: the unconditional rule at the end
of its rule list, what users receive when no targeting rule matches. Targeting
rules above it are kept, and the command tells you how many. If the environment
has no rules of its own yet, they are copied from the flag's default rules first,
so inherited targeting is kept too.

To roll out to EVERYONE, including users matched by targeting rules, add
--replace-targeting. This deletes the environment's targeting rules (they stay in
git history).

For scripted / agent use, add --confirm to skip the interactive confirmation prompt.

To combine a rollout with segment targeting (e.g. beta ON, holdout OFF, everyone else 50/50),
you need to edit the JSON config file directly:
  qfg config-schema           # operator reference + worked multi-rule example
  qfg pull --dir ./config     # clone workspace to edit

To revert to a single value for everyone, use:
  qfg set-default my.flag --environment production --value false --replace-targeting

To inspect the current rollout:
  qfg info my.flag

To PROPOSE the rollout instead of applying it (a change request: NOT LIVE
until someone with rights merges it):
  qfg set-rollout my.flag --environment production --true-percent 20 --propose`

  static examples = [
    '<%= config.bin %> <%= command.id %> my.feature.flag --environment production --true-percent 20',
    '<%= config.bin %> <%= command.id %> my.feature.flag --environment staging --true-percent 50',
    '<%= config.bin %> <%= command.id %> my.feature.flag --environment production --true-percent 100  # full rollout',
    '# For a kill switch — false for EVERYONE, including targeted users — use set-default:',
    '<%= config.bin %> set-default my.feature.flag --value=false --environment=production --replace-targeting',
    '<%= config.bin %> <%= command.id %> my.variant.flag --environment production --weights "control:50,treatment:50"',
    '<%= config.bin %> <%= command.id %> my.variant.flag --environment production --weights "a:33,b:33,c:34" --hash-by user.id',
  ]

  static flags = {
    environment: Flags.string({description: 'environment to update (e.g. production, staging)'}),
    'hash-by': Flags.string({
      description:
        'context property used to assign buckets. Defaults to the existing rollout\'s property, or user.key for a new rollout. Pass "" for a non-sticky split.',
    }),
    'true-percent': Flags.integer({
      description: 'percentage of users that receive true (0–100). Remaining users receive false. Boolean flags only.',
      max: 100,
      min: 0,
    }),
    'replace-targeting': Flags.boolean({
      default: false,
      description:
        "roll out to EVERYONE: delete this environment's targeting rules instead of keeping them (they stay in git history)",
    }),
    weights: Flags.string({
      description:
        'comma-separated "value:percent" pairs that must sum to 100 (e.g. "true:20,false:80" or "red:33,green:33,blue:34")',
    }),
    confirm: Flags.boolean({description: 'skip the interactive confirmation prompt (useful for scripts and agents)'}),
    ...proposeFlags,
  }

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(SetRollout)

    // qfg-5bjew.37: --propose / --cr <n>.
    const propose = parseProposeFlags(flags)
    if (!propose.ok) return this.err(propose.error)
    const proposeOptions = propose.options

    // Validate flag exclusivity
    if (flags['true-percent'] !== undefined && flags.weights) {
      return this.err('Use either --true-percent or --weights, not both.')
    }

    if (flags['true-percent'] === undefined && !flags.weights) {
      return this.err('Either --true-percent or --weights is required.')
    }

    // Validate required args for non-interactive mode
    if (!args.name && !isInteractive(flags)) {
      return this.err("'name' argument is required when interactive mode isn't available.")
    }

    if (!flags.environment && !isInteractive(flags)) {
      return this.err("'environment' is required when interactive mode isn't available.")
    }

    // Fetch config metadata to validate the key exists
    const metadataRequest = await this.apiClient.post('/api/v1/metadata/list', {workspaceId: this.workspaceId})

    if (!metadataRequest.ok) {
      const errorMsg = metadataRequest.error?.error || `Failed to fetch configs: ${metadataRequest.status}`
      return this.err(errorMsg, {serverError: metadataRequest.error})
    }

    interface ConfigMetadata {
      key: string
      type: string
      valueType: string
      version: string
    }

    interface ConfigMetadataResponse {
      configs: ConfigMetadata[]
    }

    const metadataResponse = metadataRequest.json as unknown as ConfigMetadataResponse
    const configs = metadataResponse.configs

    let key = args.name

    if (!key && isInteractive(flags)) {
      const {default: autocomplete} = await import('../util/autocomplete.js')
      const selected = await autocomplete({
        message: 'Which flag would you like to configure a rollout for?',
        source: configs.map((c) => c.key),
      })
      if (selected) key = selected
    }

    if (!key) {
      return this.err("'name' argument is required when interactive mode isn't available.")
    }

    const config = configs.find((c) => c.key === key)
    if (!config) {
      return this.err(`Could not find config named ${key}`)
    }

    // qfg-mol-hle PR 5 (M3): refused before any prompt or further request.
    if (config.type === 'secret') {
      return this.err(
        `${key} is a secret: secrets cannot have rollouts (no weighted values in secrets/, spec decision 24)`,
      )
    }

    // Get environment
    const environment = await getEnvironment({
      command: this,
      flags,
      message: 'Which environment would you like to configure the rollout for?',
      providedEnvironment: flags.environment,
    })

    if (!environment) return

    // Build weighted values
    let weightedValues: Array<{value: {type: string; value: unknown}; weight: number}>

    if (flags['true-percent'] === undefined) {
      // Parse --weights "value1:N,value2:M,..."
      const parsed = this.parseWeights(flags.weights!, config.valueType)
      if (!parsed.ok) {
        return this.err(parsed.error)
      }

      weightedValues = parsed.weights
    } else {
      const truePercent = flags['true-percent']
      const falsePercent = 100 - truePercent
      weightedValues = [
        {value: {type: 'bool', value: true}, weight: truePercent * (WEIGHT_TOTAL / 100)},
        {value: {type: 'bool', value: false}, weight: falsePercent * (WEIGHT_TOTAL / 100)},
      ]
    }

    const totalWeight = weightedValues.reduce((sum, wv) => sum + wv.weight, 0)
    if (totalWeight !== WEIGHT_TOTAL) {
      return this.err(
        `Weights must sum to 100. Got: ${weightedValues.map((wv) => `${wv.weight / 1000}%`).join(' + ')} = ${totalWeight / 1000}%`,
      )
    }

    const rolloutDescription = weightedValues
      .map((wv) => `${wv.weight / 1000}% → ${JSON.stringify(wv.value.value)}`)
      .join(', ')

    // Fetch the current full config BEFORE confirming: the prompt has to say
    // how many targeting rules the write keeps (or deletes).
    const detailRequest = await this.apiClient.post('/api/v1/metadata/getByKey', {
      workspaceId: this.workspaceId,
      key,
    })

    if (!detailRequest.ok) {
      return this.err(`Failed to fetch config details: ${detailRequest.status}`)
    }

    type RolloutDocument = {
      commitSha: string
      variants?: Array<{name?: string; value: {type: string; value: unknown}; description?: string}>
    } & ScopedDocument
    let currentConfig = detailRequest.json as unknown as RolloutDocument

    // --cr <n> that already changes this key: build on #n's version of it,
    // with #n's head as the "version I read" token.
    const docType = proposeOptions ? proposalTypeFor(config.type) : undefined
    if (proposeOptions && !docType) {
      return this.err(`Cannot propose a change to ${key}: proposals cover flags, configs and log levels.`)
    }

    let proposeToken = currentConfig.commitSha
    if (proposeOptions?.changeRequest !== undefined && docType) {
      const base = await loadCrBase(this, proposeOptions.changeRequest, docType, key)
      if (base.inRequest) {
        currentConfig = {...(base.document as RolloutDocument), commitSha: base.headSha}
        proposeToken = base.headSha
      }
    }

    // The scope this write targets: one environment's rule list, or the
    // document's `default` block when the user picked [Default].
    const envName = environment.id === '' ? undefined : environment.name
    const replaceTargeting = flags['replace-targeting']
    const scope = seedScopeRules(currentConfig, envName)
    // A --replace-targeting write does NOT seed from default: there is nothing
    // in that environment to replace.
    const targetingRuleCount = replaceTargeting && scope.seeded ? 0 : countTargetingRules(scope.rules)

    // qfg-cs4vu: a re-ramp keeps the bucketing property of the rollout it
    // replaces (custom or blank), so changing the percentage never reshuffles
    // users. Same rule as the public API write path (carriedHashByPropertyName).
    // qfg-o0t7j: a replaced rollout with NO hashByPropertyName (random) stays
    // without one. Only a brand-new rollout defaults to user.key.
    const carried = carriedHashByPropertyName(scope.rules)
    const hashByPropertyName = flags['hash-by'] ?? (carried ? carried.hashByPropertyName : 'user.key')
    const rolloutValue = {
      type: 'weighted_values',
      value: {
        ...(hashByPropertyName === undefined ? {} : {hashByPropertyName}),
        weightedValues,
      },
    }

    const keptPhrase =
      targetingRuleCount > 0 ? ` (${targetingRuleCount} targeting rule${targetingRuleCount === 1 ? '' : 's'} kept)` : ''
    const deletePhrase = targetingRuleCount > 0 ? `, deleting ${targetingRuleCount} targeting rule(s)` : ''
    const message = replaceTargeting
      ? `Confirm: set rollout for ${key} in ${environment.name} to [${rolloutDescription}] for EVERYONE${deletePhrase}?`
      : `Confirm: set rollout for ${key} in ${environment.name} to [${rolloutDescription}]?${keptPhrase}`

    // Nothing goes live with --propose, so there is nothing to confirm.
    if (!proposeOptions && !(await getConfirmation({flags, message}))) {
      return
    }

    // Surgical by default (qfg-qjdm): the rollout replaces the FALLBACK rule's
    // value and every targeting rule around it is kept. A newly appended
    // catch-all uses the ALWAYS_TRUE spelling (qfg-gv54); an existing fallback
    // keeps whichever spelling it already had.
    const newRules = replaceTargeting ? [catchAllRule(rolloutValue)] : upsertFallbackRule(scope.rules, rolloutValue)

    // Auto-create variants when the config has none. The UI cannot render a
    // rollout without named variants, and the server/gitea verify now rejects
    // it. Bool configs are exempt — the UI supplies implicit true/false variants.
    const existingVariants = currentConfig.variants ?? []
    const updateFields: Record<string, unknown> = envName
      ? {environments: upsertEnvRules(currentConfig.environments ?? [], envName, newRules)}
      : {default: {rules: newRules}}
    if (existingVariants.length === 0 && config.valueType !== 'bool') {
      const synthesized = synthesizeVariants(weightedValues)
      if (synthesized.length > 0) {
        updateFields.variants = synthesized
        this.log(
          `${checkmark} Auto-created ${synthesized.length} variant${synthesized.length === 1 ? '' : 's'}: ${synthesized.map((v) => v.name).join(', ')}`,
        )
      }
    }

    this.verboseLog('Update fields:', JSON.stringify(updateFields, null, 2))

    if (proposeOptions && docType) {
      return submitProposal(this, {
        changes: [
          {
            op: 'set_document',
            type: docType,
            key,
            document: applyUpdateFields(currentConfig, updateFields),
            expectedCommitSha: proposeToken,
          },
        ],
        key,
        options: proposeOptions,
      })
    }

    let request: Awaited<ReturnType<APICommand['apiClient']['post']>>

    if (config.type === 'feature_flag') {
      request = await this.apiClient.post('/api/v1/flags/update', {
        expectedCommitSha: currentConfig.commitSha,
        flag: updateFields,
        flagKey: key,
        workspaceId: this.workspaceId,
      })
    } else {
      request = await this.apiClient.post('/api/v1/configs/update', {
        config: updateFields,
        configKey: key,
        expectedCommitSha: currentConfig.commitSha,
        workspaceId: this.workspaceId,
      })
    }

    if (request.ok) {
      const scopeLabel = envName ?? 'the default'
      const sentences = replaceTargeting
        ? [
            `Rollout set: ${key} in ${scopeLabel} → [${rolloutDescription}] for everyone.`,
            replacedTargetingNote(targetingRuleCount, currentConfig.commitSha),
          ]
        : [
            `Rollout set: ${key} in ${scopeLabel} → [${rolloutDescription}].`,
            scope.seeded && envName ? seededFromDefaultNote(envName) : '',
            keptTargetingNote(targetingRuleCount),
          ]

      this.log(`${checkmark} ${sentences.filter(Boolean).join(' ')}`)

      const counts: JsonObj = replaceTargeting
        ? {
            previousCommitSha: currentConfig.commitSha,
            ...(targetingRuleCount > 0 ? {replacedTargetingRuleCount: targetingRuleCount} : {}),
          }
        : targetingRuleCount > 0
          ? {keptTargetingRuleCount: targetingRuleCount}
          : {}

      return {
        environment: {id: environment.id, name: environment.name},
        ...(hashByPropertyName === undefined ? {} : {hashByPropertyName}),
        key,
        rollout: rolloutDescription,
        success: true,
        weightedValues,
        ...counts,
      }
    }

    this.verboseLog(request.error)

    const errMsg = `Failed to set rollout: ${request.status} | ${JSON.stringify(request.error)}`
    // qfg-5bjew.37 (rule 2.11): a refused write can be proposed instead.
    if (request.status === 403) {
      const detail = request.serverMessage ? `: ${request.serverMessage}` : ''
      return failWithProposeHint(this, `Failed to set rollout: 403${detail}`, {key, serverError: request.error})
    }

    return this.err(errMsg, {key, serverError: request.error})
  }

  private coerceValue(
    raw: string,
    valueType: string,
  ): {ok: true; typed: {type: string; value: unknown}} | {ok: false; error: string} {
    return coerceValue(raw, valueType)
  }

  private parseWeights(
    weightsStr: string,
    valueType: string,
  ): {ok: true; weights: Array<{value: {type: string; value: unknown}; weight: number}>} | {ok: false; error: string} {
    const pairs = weightsStr.split(',').map((s) => s.trim())
    const weights: Array<{value: {type: string; value: unknown}; weight: number}> = []
    let totalPercent = 0

    for (const pair of pairs) {
      const colonIdx = pair.lastIndexOf(':')
      if (colonIdx === -1) {
        return {
          error: `Invalid weight entry "${pair}". Expected format "value:percent" (e.g. "true:20").`,
          ok: false,
        }
      }

      const rawValue = pair.slice(0, colonIdx).trim()
      const percentStr = pair.slice(colonIdx + 1).trim()
      const percent = Number(percentStr)

      if (Number.isNaN(percent) || percent < 0 || percent > 100) {
        return {error: `Invalid percent "${percentStr}" in "${pair}". Must be 0–100.`, ok: false}
      }

      const typedValue = this.coerceValue(rawValue, valueType)
      if (!typedValue.ok) {
        return {error: typedValue.error, ok: false}
      }

      weights.push({value: typedValue.typed, weight: percent * (WEIGHT_TOTAL / 100)})
      totalPercent += percent
    }

    if (Math.round(totalPercent) !== 100) {
      return {error: `Weights must sum to 100. Got: ${totalPercent}%.`, ok: false}
    }

    return {ok: true, weights}
  }
}

/**
 * The hashByPropertyName of the scope's current rollout, if its fallback is
 * one. Reads the FIRST catch-all — the exact rule `upsertFallbackRule`
 * overwrites — matching app-quonfig's public-api `carriedHashByPropertyName`.
 *
 * Returns undefined when the fallback is not a rollout (nothing to carry).
 * Otherwise returns the rollout's property, which is itself undefined when
 * the stored rollout has no hashByPropertyName (qfg-o0t7j: absent means a
 * random draw per evaluation, and must stay absent on a re-ramp).
 */
export function carriedHashByPropertyName(rules: unknown[]): {hashByPropertyName: string | undefined} | undefined {
  const fallback = rules.find((rule) => isCatchAllRule(rule)) as
    {value?: {type?: unknown; value?: {hashByPropertyName?: unknown}}} | undefined
  if (fallback?.value?.type !== 'weighted_values') return undefined
  const hashBy = fallback.value.value?.hashByPropertyName
  return {hashByPropertyName: typeof hashBy === 'string' ? hashBy : undefined}
}

/**
 * Pick a short, stable variant name from a rollout value. Uses the first
 * 10 characters of the stringified value, then dedupes collisions by
 * appending `-2`, `-3`, ... so each name is unique within the set.
 */
export function synthesizeVariants(
  weightedValues: Array<{value: {type: string; value: unknown}; weight: number}>,
): Array<{name: string; value: {type: string; value: unknown}}> {
  const used = new Set<string>()
  const variants: Array<{name: string; value: {type: string; value: unknown}}> = []
  for (const wv of weightedValues) {
    const raw = typeof wv.value.value === 'string' ? wv.value.value : JSON.stringify(wv.value.value)
    const base = (raw || wv.value.type).slice(0, 10)
    let name = base
    let suffix = 2
    while (used.has(name)) {
      name = `${base}-${suffix}`
      suffix += 1
    }
    used.add(name)
    variants.push({name, value: wv.value})
  }
  return variants
}

function coerceValue(
  raw: string,
  valueType: string,
): {ok: true; typed: {type: string; value: unknown}} | {ok: false; error: string} {
  const type = valueType.toLowerCase()

  switch (type) {
    case 'bool': {
      if (raw !== 'true' && raw !== 'false') {
        return {error: `Invalid boolean value "${raw}". Must be "true" or "false".`, ok: false}
      }

      return {ok: true, typed: {type: 'bool', value: raw === 'true'}}
    }

    case 'int': {
      const n = Number.parseInt(raw, 10)
      if (Number.isNaN(n)) {
        return {error: `Invalid int value "${raw}".`, ok: false}
      }

      return {ok: true, typed: {type: 'int', value: n}}
    }

    case 'double': {
      const n = Number.parseFloat(raw)
      if (Number.isNaN(n)) {
        return {error: `Invalid double value "${raw}".`, ok: false}
      }

      return {ok: true, typed: {type: 'double', value: n}}
    }

    default: {
      // string, json, etc — pass as-is
      return {ok: true, typed: {type, value: raw}}
    }
  }
}
