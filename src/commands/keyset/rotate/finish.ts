import {Args, Flags} from '@oclif/core'

import type {JsonObj} from '../../../result.js'

import {APICommand} from '../../../index.js'
import {KeysetCommandError, checkNewKeysetName} from '../../../secrets/keyset-admin.js'
import {type RotateFinishPlan, planRotateFinish} from '../../../secrets/keyset-finish.js'
import {qf2ReaderRequirements} from '../../../secrets/qf2-readers.js'
import {
  cleanupQuietly,
  keysetWriteFailure,
  knownSecretFailure,
  openCommandSnapshot,
} from '../../../secrets/secret-command.js'
import {
  SecretWriteError,
  checkWorkspaceFiles,
  keysetCommitMessage,
  pushWorkspaceFiles,
} from '../../../secrets/write-secret.js'
import {shownKeysetName} from '../../../secrets/qf1.js'
import {checkmark} from '../../../util/color.js'

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const ADMIN_ONLY =
  'rotating a keyset changes quonfig.json, which needs an admin (the workspace.environments.manage permission)'

export default class KeysetRotateFinish extends APICommand {
  static args = {
    keyset: Args.string({
      description: 'the keyset whose rotation to finish, for example QUONFIG_KEYSET_PROD',
      required: true,
    }),
  }

  static description = `Finish a keyset rotation: move every value to the new key and drop the old one.

The keyset must have exactly two public keys (started with keyset rotate
start), and this machine's env var for the keyset must hold the private
entries of BOTH; it refuses otherwise, naming the fingerprint it lacks.

It decrypts every value in secrets/ on the old key (default and environment
rules, targeting and fallback), re-encrypts each to the new key with a fresh
ephemeral key, checks that each new value decrypts to the same plaintext,
and sets publicKeys to exactly [new key]. Values on other keysets, and
values already on the new key, are untouched; so is every other byte of
each document. If any value on the keyset cannot be decrypted it stops and
lists them (key, scope, rule and reason only).

Without --apply this is a dry run: it does all of that in memory, reports
what would change, and writes nothing. With --apply it writes ONE commit
(needs an admin). No secret's value changes, only the key it is encrypted
to. It never prints a key or a value.

Before applying, every runtime that reads the keyset must hold both private
entries. After it, drop the old entry only as the success text describes.
To undo while the old entry is still held: in a local copy of the workspace
(qfg pull --dir <dir> makes one), run qfg pull, git revert the commit, then
qfg push.

A finish onto a qf2 (post-quantum) key re-encrypts qf1 values as qf2: after
it, a runtime on an SDK release without qf2 support (the dry run lists the
minimum versions) cannot read any value on the keyset, and a revert puts back
qf1 values only while the old entry is still held.`

  static examples = [
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --apply',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --apply --json',
  ]

  static flags = {
    apply: Flags.boolean({
      default: false,
      description: 'write the commit; without it, only report what would change',
    }),
  }

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(KeysetRotateFinish)
    let name: string
    try {
      name = checkNewKeysetName(args.keyset)
    } catch (error) {
      if (error instanceof KeysetCommandError) {
        return this.err(`Cannot finish the rotation: ${error.message}; nothing was written`)
      }

      throw error
    }

    // Error texts cut a long name (spec decision 40); instructions to copy keep it whole.
    const fail = `Cannot finish the rotation of ${shownKeysetName(name)}`
    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`${fail}: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        `${fail}: the workspace snapshot could not be opened; nothing was written (run with --verbose for the cause)`,
      )
    }

    let plan: RotateFinishPlan
    let commitSha: null | string = null
    try {
      // The command reads its own environment and passes it in (src/secrets reads no global state).
      plan = planRotateFinish(
        {documents: target.snapshot.documents(), quonfigJson: target.snapshot.readFile('quonfig.json')},
        name,
        process.env,
      )
      const write = {
        files: plan.files,
        message: keysetCommitMessage({
          current: plan.current,
          keyset: name,
          next: plan.next,
          valuesRewrapped: plan.valuesRewrapped,
          verb: 'rotate-finish',
        }),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      }
      // The dry run makes every check the write makes, short of sending it.
      if (flags.apply) ({commitSha} = await pushWorkspaceFiles(write))
      else checkWorkspaceFiles(write)
    } catch (error) {
      return this.err(`${fail}: ${this.failureText(error, name)}`)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    const json = {
      commitSha,
      dryRun: !flags.apply,
      filesChanged: plan.filesChanged,
      keyset: name,
      newFingerprint: plan.nextFingerprint,
      newFormat: plan.nextFormat,
      oldFingerprint: plan.currentFingerprint,
      valuesRewrapped: plan.valuesRewrapped,
    }
    const shown = name
    const where = this.workspaceLabel ? ` in ${this.workspaceLabel}` : ''
    const counts = `${plural(plan.valuesRewrapped, 'value')} in ${plural(plan.filesChanged, 'secret')}`
    // qf2 spec 12: a finish to a qf2 key is one-way for readers; say who can read the result.
    const readers = plan.nextFormat === 'qf2' ? qf2ReaderRequirements(shown, this.config.version) : []
    if (commitSha === null) {
      const text = [
        `Dry run: finishing the rotation of ${shown}${where} would re-encrypt ${counts}`,
        `from key ${plan.currentFingerprint} to key ${plan.nextFingerprint}, and leave ${plan.nextFingerprint} as its only key.`,
        'Every value was decrypted and re-encrypted in memory and checked; nothing was written.',
        '',
        `Before applying, every runtime that reads ${shown} must hold both private entries.`,
        ...readers,
        'Then run:',
        `  qfg keyset rotate finish ${shown} --apply`,
      ].join('\n')
      return this.ok(text, json)
    }

    const text = [
      `${checkmark} Finished the rotation of ${shown}${where} (commit ${commitSha}).`,
      `Re-encrypted ${counts} to key ${plan.nextFingerprint}. No secret's value was changed.`,
      `${plan.nextFingerprint} is now the only key of ${shown}.`,
      ...(readers.length > 0 ? ['', ...readers] : []),
      '',
      `Drop the old private entry (${plan.currentFingerprint}) from ${shown} on a runtime only once it serves config at or after this commit:`,
      '  - Runtimes that read config over the network: once they serve config from this commit or later',
      '    (and any fallback they keep, such as a cached copy or a secondary, is that new too).',
      '  - Runtimes that bake the workspace into their image: only in a deploy that also bakes config at or',
      '    after this commit. If you roll back to an image baked before it, that image needs the old entry again,',
      '    so keep it while such a rollback is possible.',
      'Delete the old entry from your secret manager last.',
      '',
      'To undo while the old private entry is still held (there is no unrotate command), in a local copy of the',
      'workspace (qfg pull --dir <dir> makes one):',
      '  qfg pull',
      `  git revert ${commitSha}`,
      '  qfg push',
      'The undo takes effect only once it is pushed.',
    ].join('\n')
    return this.ok(text, json)
  }

  /** The reason a finish failed: names, fingerprints, counts, locations and server text only. */
  private failureText(error: unknown, name: string): string {
    if (error instanceof KeysetCommandError) {
      return /nothing was written/.test(error.message) ? error.message : `${error.message}; nothing was written`
    }

    if (error instanceof SecretWriteError) {
      if (error.code === 'denied') return `${ADMIN_ONLY}; nothing was written. ${sentence(error.message)}`
      if (error.code === 'conflict') {
        const why = error.serverReason ? ` (server: ${error.serverReason})` : ''
        return (
          `someone changed the workspace since the command read it${why}; nothing was written. ` +
          `Run qfg keyset rotate finish ${name} --apply again`
        )
      }

      if (error.code === 'unknown_result' || error.code === 'server_error') {
        return (
          `${error.message}. If ${shownKeysetName(name)} has one key, the commit landed and the rotation is ` +
          'finished; if it still has two, run the finish again. Do not drop the old private entry anywhere until ' +
          'qfg keyset status shows one key'
        )
      }
    }

    // A refusal the writer can prove left the workspace as it was says so.
    if (error instanceof SecretWriteError) return keysetWriteFailure(error)
    const failure = knownSecretFailure(error)
    if (failure !== undefined) return failure
    throw error
  }
}
