import {Args, Flags} from '@oclif/core'

import {
  failWithProposeHint,
  loadCrBase,
  parseProposeFlags,
  proposalTypeFor,
  proposeFlags,
  submitProposal,
} from '../change-requests/propose.js'
import {APICommand} from '../index.js'
import {checkRecentEvalsSafetyNudge, type SparklinesResult} from '../delete/safety-nudge.js'
import {confirmTypedSlug, confirmYesNo} from '../push/confirm.js'
import isInteractive from '../util/is-interactive.js'
import {knownSecretFailure, openCommandSnapshot} from '../secrets/secret-command.js'
import {secretPath} from '../secrets/secret-doc.js'
import {pushWorkspaceFiles, secretCommitMessage} from '../secrets/write-secret.js'
import {checkmark} from '../util/color.js'
import {loadTokens} from '../util/token-storage.js'
import type {JsonObj} from '../result.js'

interface MetadataItem {
  description?: string
  key: string
  name?: string
  type: string
  valueType: string
  version?: string
}

interface MetadataListResponse {
  configs: MetadataItem[]
}

const DELETE_ROUTES: Record<string, {endpoint: string; keyField: string}> = {
  config: {endpoint: '/api/v1/configs/delete', keyField: 'configKey'},
  feature_flag: {endpoint: '/api/v1/flags/delete', keyField: 'flagKey'},
  log_level: {endpoint: '/api/v1/logLevels/delete', keyField: 'logLevelKey'},
}

/** Q7 for a delete: change requests cannot carry secrets yet, so the secret is deleted directly. */
const proposeDeleteSecretError = (key: string): string =>
  `Change requests cannot carry secrets yet; delete it directly with qfg delete ${key} (without --propose / --cr).`

/**
 * L1 (#122 validation): deleting secrets/<key>.json leaves an old-format
 * configs/ copy (the transition twin) live; say so, and how to remove it.
 */
const deletedTwinNotice = (key: string, twin: string): string =>
  `Note: ${key} still exists in ${twin} (old format), so the key is still live, and new SDKs will now fail to read it. ` +
  `Run \`qfg delete ${key}\` again to remove it.`

/**
 * Parse the fresh SHA out of a 409 conflict message of the form
 *   "<path> was modified (expected <oldSha>, got <newSha>)"
 */
function parseFreshShaFromConflict(message: string | undefined): string | undefined {
  if (!message) return undefined
  const match = message.match(/got\s+([\w.-]+)\)/)
  return match?.[1]
}

export default class Delete extends APICommand {
  static args = {
    name: Args.string({description: 'flag/config/log-level/secret key to delete', required: true}),
  }

  static description = `Delete a flag, config, log-level or secret from the workspace.

DESTRUCTIVE — removes the underlying JSON file from the workspace git repo
and commits with the actor's identity. The commit history preserves the
prior content; this is a hard-delete on the file but a soft-delete on
history.

Confirmation is required:
  --yes                       skip the prompt (for scripts and CI)
  interactive (default)       you'll be asked to type the key name back

To PROPOSE the delete instead (a change request: NOT LIVE until someone with
rights merges it; no --yes needed):
  qfg delete my.flag --propose

A secret (secrets/<key>.json) is deleted directly, in one commit, after the
same confirmation. Change requests cannot carry secrets yet, so --propose and
--cr are refused for a secret.

Examples
  qfg delete my.flag --yes
  qfg delete my.flag                          # interactive: type the key back to confirm
  qfg delete my.config --yes`

  static examples = [
    '<%= config.bin %> <%= command.id %> my.flag --yes',
    '<%= config.bin %> <%= command.id %> my.config --yes',
  ]

  static flags = {
    yes: Flags.boolean({default: false, description: 'skip confirmation prompt'}),
    ...proposeFlags,
  }

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(Delete)

    const propose = parseProposeFlags(flags)
    if (!propose.ok) return this.err(propose.error)
    const proposeOptions = propose.options

    // Auth happens through APICommand's apiClient (used below). This is just
    // a "logged in?" gate — any cached token answers that.
    const store = await loadTokens()
    const tokens = store ? Object.values(store.tokensByOrg)[0] : undefined
    if (!tokens?.access_token) {
      return this.err('Not logged in. Run `qfg login` first.')
    }

    const key = args.name

    const metaRes = await this.apiClient.post('/api/v1/metadata/list', {workspaceId: this.workspaceId})
    if (!metaRes.ok) {
      return this.err(`Failed to look up ${key}: ${metaRes.status} ${JSON.stringify(metaRes.error)}`)
    }

    const items = (metaRes.json as unknown as MetadataListResponse)?.configs ?? []
    const item = items.find((i) => i.key === key)
    if (!item) {
      return this.err(`${key} not found in this workspace.`)
    }

    if (item.type === 'secret') {
      return this.deleteSecret(key, {...flags, proposing: proposeOptions !== undefined})
    }

    const route = DELETE_ROUTES[item.type]
    if (!route) {
      return this.err(
        `Cannot delete ${key}: unsupported type "${item.type}". Supported: flag, config, log-level, secret.`,
      )
    }

    // qfg-5bjew.37: a proposed delete changes nothing live, so it needs no
    // confirmation; the merge is the confirmation.
    if (proposeOptions) {
      const docType = proposalTypeFor(item.type)
      if (!docType) return this.err(`Cannot propose deleting ${key}: unsupported type "${item.type}".`)
      let token = item.version
      if (proposeOptions.changeRequest !== undefined) {
        const base = await loadCrBase(this, proposeOptions.changeRequest, docType, key)
        if (base.inRequest) token = base.headSha
      }

      if (!token) return this.err(`Cannot propose deleting ${key}: the server did not say which version it read.`)

      return submitProposal(this, {
        changes: [{op: 'delete', type: docType, key, expectedCommitSha: String(token)}],
        key,
        options: proposeOptions,
      })
    }

    if (!flags.yes) {
      if (!isInteractive(flags)) {
        return this.err(`Refusing to delete ${key} without confirmation. Pass --yes or run interactively.`)
      }

      if (item.type === 'feature_flag') {
        const safety = await checkRecentEvalsSafetyNudge({
          key,
          fetchSparklines: async (): Promise<SparklinesResult> => {
            const res = await this.apiClient.post('/api/v1/analytics/configSparklines', {
              workspaceId: this.workspaceId,
              configKey: key,
            })
            if (!res.ok) {
              const errMsg = (res.error as {error?: string} | undefined)?.error ?? `HTTP ${res.status}`
              return {ok: false, error: errMsg}
            }

            const json = res.json as {rows?: Array<{counts: number[]; days: string[]; environment: string}>}
            return {ok: true, rows: json.rows ?? []}
          },
          prompt: (msg) => confirmYesNo(msg),
          warn: (msg) => this.log(`warning: ${msg}`),
        })
        if (!safety.proceed) {
          return this.err(
            `Aborted: ${key} still has recent evals. Run \`qfg cleanup remove ${key}\` first, then retry.`,
          )
        }
      }

      this.log(`About to delete ${item.type.replaceAll('_', ' ')}: ${key}`)
      this.log('This rewrites the workspace repo and is destructive.')
      const confirmed = await confirmTypedSlug(key, `Type "${key}" to confirm: `)
      if (!confirmed) {
        return this.err(`Aborted: ${key} was not typed back exactly. No changes made.`)
      }
    }

    let expectedCommitSha = item.version
    let attempt = 0

    while (attempt < 2) {
      attempt += 1
      const payload = {
        workspaceId: this.workspaceId,
        [route.keyField]: key,
        ...(expectedCommitSha ? {expectedCommitSha} : {}),
      }

      this.verboseLog(`RPC ${route.endpoint}`, payload)

      // eslint-disable-next-line no-await-in-loop
      const res = await this.apiClient.post(route.endpoint, payload)
      if (res.ok) {
        const commitSha = (res.json as {commitSha?: string})?.commitSha
        const shaSuffix = commitSha ? ` (commit ${commitSha})` : ''
        return this.ok(`${checkmark} Deleted ${item.type.replaceAll('_', ' ')}: ${key}${shaSuffix}`, {
          key,
          type: item.type,
          ...(commitSha ? {commitSha} : {}),
        })
      }

      if (res.status === 404) {
        return this.err(`${key} not found on the server (it may have been deleted by someone else).`)
      }

      // qfg-5bjew.37 (rule 2.11): a refused delete can be proposed instead.
      if (res.status === 403) {
        return failWithProposeHint(
          this,
          `Failed to delete ${key}: 403${res.serverMessage ? `: ${res.serverMessage}` : ''}`,
          {key, serverError: res.error},
        )
      }

      if (res.status === 409 && attempt === 1) {
        const fresh = parseFreshShaFromConflict((res.error as {message?: string} | undefined)?.message)
        if (fresh) {
          this.verboseLog(`Stale SHA — retrying delete with fresh SHA ${fresh}`)
          expectedCommitSha = fresh
          continue
        }
      }

      return this.err(`Failed to delete ${key}: ${res.status} ${JSON.stringify(res.error)}`)
    }
  }

  /**
   * qfg-mol-hle PR 5 (M2, Q8): one `configs.push` delete delta of
   * secrets/<key>.json, locked to the snapshot's HEAD, after the same
   * type-the-key-back confirmation as any delete. No value is read or shown.
   */
  private async deleteSecret(
    key: string,
    flags: {interactive?: boolean; profile?: string; proposing: boolean; workspace?: string; yes: boolean},
  ): Promise<JsonObj | void> {
    // Q7: change requests cannot carry secrets yet.
    if (flags.proposing) return this.err(`Cannot delete ${key}: ${proposeDeleteSecretError(key)}`)

    if (!flags.yes) {
      if (!isInteractive(flags)) {
        return this.err(`Refusing to delete ${key} without confirmation. Pass --yes or run interactively.`)
      }

      this.log(`About to delete secret: ${key}`)
      this.log('This rewrites the workspace repo and is destructive.')
      const confirmed = await confirmTypedSlug(key, `Type "${key}" to confirm: `)
      if (!confirmed) {
        return this.err(`Aborted: ${key} was not typed back exactly. No changes made.`)
      }
    }

    const outcome = await this.pushSecretDelete(key, flags.workspace ?? flags.profile)
    if ('failure' in outcome) return this.err(`Cannot delete ${key}: ${outcome.failure}`)
    for (const twin of outcome.twins) this.logToStderr(deletedTwinNotice(key, twin))
    return this.ok(`${checkmark} Deleted secret: ${key} (commit ${outcome.commitSha})`, {
      commitSha: outcome.commitSha,
      key,
      type: 'secret',
    })
  }

  private async pushSecretDelete(
    key: string,
    workspace: string | undefined,
  ): Promise<{commitSha: string; twins: string[]} | {failure: string}> {
    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, workspace)
    } catch (error) {
      // Known failures name their cause; anything else (the read token or the
      // clone failed) is reported without its text, which can carry a URL.
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return {failure}
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return {
        failure: 'the workspace snapshot could not be opened; nothing was deleted (run with --verbose for the cause)',
      }
    }

    try {
      const file = secretPath(key)
      if (target.snapshot.readFile(file) === undefined) {
        return {
          failure: `${file} is not in the workspace (it may have been deleted by someone else); nothing was deleted.`,
        }
      }

      // Q9: an old-format copy in configs/ (the transition twin) is not touched.
      const twins = target.snapshot
        .findKey(key)
        .filter((match) => match.dir === 'configs')
        .map((match) => match.file)
      const {commitSha} = await pushWorkspaceFiles({
        files: [{delete: true, path: file}],
        message: secretCommitMessage({key, verb: 'delete'}),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      })
      return {commitSha, twins}
    } catch (error) {
      const failure = knownSecretFailure(error)
      if (failure === undefined) throw error
      return {failure}
    } finally {
      await target.snapshot.cleanup().catch((error: unknown) => {
        this.verboseLog('secrets', `could not remove the workspace snapshot: ${String(error)}`)
      })
    }
  }
}
