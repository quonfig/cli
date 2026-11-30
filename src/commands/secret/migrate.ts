import {Flags} from '@oclif/core'

import type {JsonObj} from '../../result.js'

import {APICommand} from '../../index.js'
import {
  type CleanupPlan,
  type MigrationPlan,
  MigrationRefusal,
  parseMapFlags,
  planCleanup,
  planMigration,
} from '../../secrets/migrate-plan.js'
import {shownKeysetName} from '../../secrets/qf1.js'
import {knownSecretFailure, openCommandSnapshot} from '../../secrets/secret-command.js'
import {migrateCommitMessage, pushWorkspaceFiles} from '../../secrets/write-secret.js'
import {checkmark} from '../../util/color.js'

const pad = (text: string, width: number) => text.padEnd(width)

/** The per-config table: key, scope, rule, which old key opened it, and the keyset and key it now uses. Never a value. */
function migrationTable(plan: MigrationPlan): string {
  const rows = plan.configs.flatMap((c) =>
    c.values.map((v) => [c.key, v.scope, String(v.rule), v.from, `${shownKeysetName(v.keyset)} ${v.keyFingerprint}`]),
  )
  const header = ['KEY', 'SCOPE', 'RULE', 'FROM', 'TO (KEYSET AND KEY)']
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  return [header, ...rows]
    .map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : pad(cell, widths[i]))).join('  '))
    .join('\n')
}

export default class SecretMigrate extends APICommand {
  static description = `Move old-format secrets to secrets/ (one-off, side by side).

For every config holding old-format encrypted values (decryptWith), this
decrypts each value with the old key on this machine and encrypts it to a
keyset from quonfig.json, writing secrets/<key>.json with the same rules,
criteria and environments. The configs/ copy is left as it is until
--cleanup. Over the wire, api-delivery serves only the secrets/ copy, so an
SDK older than the minimum version gets the raw qf1: text as the value; only
SDKs older than the minimum version that read a local config directory
(datadir) still read the configs/ copy.

--map OLD_ENV_VAR=QUONFIG_KEYSET_NAME says which keyset the values opened
by each old key go to (repeat it per old key). Only env vars named in --map
are read; each value is opened by whichever of them opens it. Plaintext
values beside encrypted ones go to --plain-keyset. Every value is encrypted
to its keyset's first public key; no private key of a keyset is needed.

Without --apply nothing is written: the command prints what would change.
With --apply it writes ONE commit that only adds secrets/ files. Any value
it cannot move refuses the whole run.

Later, once every service reads secrets/, --cleanup deletes the configs/
copies that have a secrets/ twin and the old encryption key config, in ONE
commit (again only with --apply). It refuses while any twin is missing or
does not hold a qf1 value at every rule of its configs/ copy. Given the same
--map, it also decrypts both copies where this machine holds the keys and
refuses any value that differs; it says which checks it skipped. A key
config another value still names is kept.

The CLI never prints a value or a key: the table shows the scope, the old
key's env var, and the keyset and key fingerprint each value now uses.`

  static examples = [
    '<%= config.bin %> <%= command.id %> --map QUONFIG_ENCRYPTION_KEY=QUONFIG_KEYSET --map QUONFIG_ENCRYPTION_KEY_PROD=QUONFIG_KEYSET_PROD --plain-keyset QUONFIG_KEYSET',
    '<%= config.bin %> <%= command.id %> --map QUONFIG_ENCRYPTION_KEY=QUONFIG_KEYSET --map QUONFIG_ENCRYPTION_KEY_PROD=QUONFIG_KEYSET_PROD --plain-keyset QUONFIG_KEYSET --apply',
    '<%= config.bin %> <%= command.id %> --cleanup --map QUONFIG_ENCRYPTION_KEY=QUONFIG_KEYSET --map QUONFIG_ENCRYPTION_KEY_PROD=QUONFIG_KEYSET_PROD --apply',
  ]

  static flags = {
    apply: Flags.boolean({default: false, description: 'write the commit (without it, only show what would change)'}),
    cleanup: Flags.boolean({
      default: false,
      description: 'delete the configs/ copies that have a secrets/ twin, and the old encryption key config',
    }),
    map: Flags.string({
      description:
        'old key env var and the keyset its values move to (repeat per old key); with --cleanup, the old keys used to compare values',
      helpValue: 'OLD_ENV_VAR=QUONFIG_KEYSET_NAME',
      multiple: true,
    }),
    'plain-keyset': Flags.string({
      description: 'keyset for plaintext values that sit beside encrypted ones in a secret config',
      helpValue: 'QUONFIG_KEYSET_NAME',
    }),
  }

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {flags} = await this.parse(SecretMigrate)
    if (flags.cleanup) {
      if (flags['plain-keyset'] !== undefined) return this.err('--cleanup takes no --plain-keyset')
    } else if (flags.map === undefined || flags.map.length === 0) {
      return this.err('--map OLD_ENV_VAR=QUONFIG_KEYSET_NAME is required (one per old key)')
    }

    let map: Record<string, string>
    try {
      map = parseMapFlags(flags.map ?? [])
    } catch (error) {
      if (error instanceof MigrationRefusal) {
        return this.err(`Cannot ${flags.cleanup ? 'clean up' : 'migrate'}: ${error.problems.join('; ')}`)
      }

      throw error
    }

    const verb = flags.cleanup ? 'clean up' : 'migrate'
    const nothing = flags.cleanup ? 'nothing was deleted' : 'nothing was written'
    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      // Known failures name their cause; anything else (the read token or the
      // clone failed) is reported without its text, which can carry a URL.
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`Cannot ${verb}: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        `Cannot ${verb}: the workspace snapshot could not be opened; ${nothing} (run with --verbose for the cause)`,
      )
    }

    let outcome: {error: string} | {json: JsonObj; text: string}
    try {
      const documents = target.snapshot.documents()
      outcome = flags.cleanup
        ? await this.cleanup(planCleanup({documents}, {env: process.env, map}), target, flags.apply)
        : await this.migrate(
            planMigration(
              {documents, quonfigJson: target.snapshot.readFile('quonfig.json')},
              {env: process.env, map, plainKeyset: flags['plain-keyset']},
            ),
            target,
            flags.apply,
          )
    } catch (error) {
      if (error instanceof MigrationRefusal) {
        outcome = {error: `Cannot ${verb}: ${nothing}.\n  - ${error.problems.join('\n  - ')}`}
      } else {
        const failure = knownSecretFailure(error)
        if (failure === undefined) throw error
        outcome = {error: `Cannot ${verb}: ${failure}`}
      }
    } finally {
      await target.snapshot.cleanup().catch((error: unknown) => {
        this.verboseLog('secrets', `could not remove the workspace snapshot: ${String(error)}`)
      })
    }

    if ('error' in outcome) return this.err(outcome.error)
    return this.ok(outcome.text, outcome.json)
  }

  private async cleanup(
    plan: CleanupPlan,
    target: Awaited<ReturnType<typeof openCommandSnapshot>>,
    apply: boolean,
  ): Promise<{json: JsonObj; text: string}> {
    if (plan.deletes.length === 0) {
      return {
        json: {applied: false, checks: plan.checks, deletes: [], kept: []} as unknown as JsonObj,
        text: 'Nothing to clean up: no old-format secret config is left.',
      }
    }

    const table = plan.deletes.map((d) => `  ${d.path}  (${d.reason})`).join('\n')
    const notes = [
      ...plan.kept.map((k) => `Kept ${k.path}: ${k.reason}.`),
      ...(plan.checks.matched > 0
        ? [
            `Decrypt check: ${plan.checks.matched} value${plan.checks.matched === 1 ? '' : 's'} match their configs/ copy.`,
          ]
        : []),
      ...plan.checks.skipped.map((s) => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`),
    ].join('\n')
    const tail = notes ? `\n\n${notes}` : ''
    const deletes = plan.deletes as unknown as JsonObj[]
    const json = {checks: plan.checks, deletes, kept: plan.kept} as unknown as JsonObj
    if (!apply) {
      return {
        json: {...json, applied: false},
        text: `Would delete:\n${table}${tail}\n\nDry run: nothing was written. Run again with --apply to delete ${plan.deletes.length} files in one commit.`,
      }
    }

    const paths = plan.deletes.map((d) => d.path)
    const {commitSha} = await pushWorkspaceFiles({
      files: paths.map((path) => ({delete: true as const, path})),
      message: migrateCommitMessage({paths, verb: 'cleanup'}),
      orgSlug: target.orgSlug,
      snapshot: target.snapshot,
      workspaceId: target.workspaceId,
    })
    return {
      json: {...json, applied: true, commitSha},
      text: `Deleted:\n${table}${tail}\n\n${checkmark} Deleted ${paths.length} old-format configs/ files (commit ${commitSha})`,
    }
  }

  private async migrate(
    plan: MigrationPlan,
    target: Awaited<ReturnType<typeof openCommandSnapshot>>,
    apply: boolean,
  ): Promise<{json: JsonObj; text: string}> {
    const skipped = plan.skipped.map((s) => `  ${s.key}: skipped, ${s.reason}`).join('\n')
    const json = {configs: plan.configs, skipped: plan.skipped} as unknown as JsonObj
    if (plan.files.length === 0) {
      return {
        json: {...json, applied: false},
        text: ['Nothing to migrate: no old-format secret config without a secrets/ copy.', skipped]
          .filter(Boolean)
          .join('\n'),
      }
    }

    const head = [migrationTable(plan), skipped].filter(Boolean).join('\n')
    if (!apply) {
      return {
        json: {...json, applied: false},
        text: `${head}\n\nDry run: nothing was written. Run again with --apply to add ${plan.files.length} secrets/ files in one commit.`,
      }
    }

    const keys = plan.configs.map((c) => c.key)
    const {commitSha} = await pushWorkspaceFiles({
      files: plan.files,
      message: migrateCommitMessage({keys, verb: 'migrate'}),
      orgSlug: target.orgSlug,
      snapshot: target.snapshot,
      workspaceId: target.workspaceId,
    })
    return {
      json: {...json, applied: true, commitSha},
      text:
        `${head}\n\n${checkmark} Added ${plan.files.length} secrets/ files (commit ${commitSha}). ` +
        'The configs/ copies are unchanged; once every service reads secrets/, remove them with qfg secret migrate --cleanup.',
    }
  }
}
