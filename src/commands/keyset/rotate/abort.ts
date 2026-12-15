import {Args} from '@oclif/core'

import type {JsonObj} from '../../../result.js'

import {APICommand} from '../../../index.js'
import {KeysetCommandError, checkNewKeysetName, planRotateAbort} from '../../../secrets/keyset-admin.js'
import {secretStatus} from '../../../secrets/keyset-status.js'
import {
  cleanupQuietly,
  keysetWriteFailure,
  knownSecretFailure,
  openCommandSnapshot,
} from '../../../secrets/secret-command.js'
import {SecretWriteError, keysetCommitMessage, pushWorkspaceFiles} from '../../../secrets/write-secret.js'
import {shownKeysetName} from '../../../secrets/qf1.js'
import {checkmark} from '../../../util/color.js'

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

const ADMIN_ONLY =
  'rotating a keyset changes quonfig.json, which needs an admin (the workspace.environments.manage permission)'

export default class KeysetRotateAbort extends APICommand {
  static args = {
    keyset: Args.string({
      description: 'the keyset whose rotation to abort, for example QUONFIG_KEYSET_PROD',
      required: true,
    }),
  }

  static description = `Back out of a keyset rotation: remove its pending key from quonfig.json.

The keyset must have exactly two public keys (a rotation in progress). This
writes ONE commit that removes the second, pending key from
secrets.keysets.<KEYSET>.publicKeys; the write key stays. It refuses while
any value in secrets/ is encrypted to the pending key (the push hook would
reject the commit too). Changing quonfig.json needs an admin. It never
prints a key.

Afterwards, remove the pending key's private entry from the keyset's env var
on any runtime where you already added it.`

  static examples = [
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --workspace acme/app --json',
  ]

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(KeysetRotateAbort)
    let name: string
    try {
      name = checkNewKeysetName(args.keyset)
    } catch (error) {
      if (error instanceof KeysetCommandError) {
        return this.err(`Cannot abort the rotation: ${error.message}; nothing was written`)
      }

      throw error
    }

    // Error texts cut a long name (spec decision 40); instructions to copy keep it whole.
    const fail = `Cannot abort the rotation of ${shownKeysetName(name)}`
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

    let plan: ReturnType<typeof planRotateAbort>
    let commitSha: string
    try {
      const before = target.snapshot.readFile('quonfig.json')
      plan = planRotateAbort(before, name)
      // Values on the pending key would be left on a key quonfig.json no
      // longer lists (spec 12, 11.5). Counted from the qf1 header; nothing is
      // decrypted and no env var is read.
      const report = secretStatus({documents: target.snapshot.documents(), quonfigJson: before}, {})
      const onPending =
        report.keysets.find((k) => k.name === name)?.keys.find((k) => k.fingerprint === plan.pendingFingerprint)
          ?.values ?? 0
      if (onPending > 0) {
        throw new KeysetCommandError(
          `${onPending === 1 ? '1 value in secrets/ is' : `${onPending} values in secrets/ are`} encrypted to the ` +
            `pending key ${plan.pendingFingerprint}. Set ${onPending === 1 ? 'it' : 'them'} again with ` +
            'qfg set-default <key> --secret (it encrypts to the write key) first, or finish the rotation instead ' +
            '(qfg keyset status lists them)',
        )
      }

      ;({commitSha} = await pushWorkspaceFiles({
        files: [{afterJson: plan.afterJson, path: 'quonfig.json'}],
        message: keysetCommitMessage({
          current: plan.current,
          keyset: name,
          pending: plan.pending,
          verb: 'rotate-abort',
        }),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      }))
    } catch (error) {
      return this.err(`${fail}: ${this.failureText(error)}`)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    const shown = name
    const where = this.workspaceLabel ? ` in ${this.workspaceLabel}` : ''
    const text = [
      `${checkmark} Aborted the rotation of ${shown}${where}: removed pending key ${plan.pendingFingerprint}; write key ${plan.currentFingerprint} stays (commit ${commitSha}).`,
      '',
      `If you already put the pending key's private entry in ${shown} on a runtime, remove it from ${shown} there:`,
      'nothing can use it now. Delete it from your secret manager too.',
    ].join('\n')
    return this.ok(text, {
      commitSha,
      currentFingerprint: plan.currentFingerprint,
      keyset: name,
      removedFingerprint: plan.pendingFingerprint,
    })
  }

  /** The reason an abort failed: names, fingerprints, counts and server text only. */
  private failureText(error: unknown): string {
    if (error instanceof KeysetCommandError) return `${error.message}; nothing was written`
    if (error instanceof SecretWriteError && error.code === 'denied') {
      return `${ADMIN_ONLY}; nothing was written. ${sentence(error.message)}`
    }

    // A refusal the writer can prove left the workspace as it was says so.
    if (error instanceof SecretWriteError) return keysetWriteFailure(error)
    const failure = knownSecretFailure(error)
    if (failure !== undefined) return failure
    throw error
  }
}
