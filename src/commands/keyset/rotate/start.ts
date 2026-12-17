import {Args} from '@oclif/core'

import type {JsonObj} from '../../../result.js'

import {APICommand} from '../../../index.js'
import {
  KeysetCommandError,
  appendPendingKey,
  checkNewKeysetName,
  planRotateStart,
} from '../../../secrets/keyset-admin.js'
import {
  HandoverFailedError,
  PIPE_WARNING,
  PRIVATE_ENTRY_FLAGS,
  type PrivateEntryHandover,
  PrivateEntryOutputError,
  abandonHandover,
  completeHandover,
  prepareHandover,
} from '../../../secrets/private-entry-output.js'
import {
  cleanupQuietly,
  keysetWriteFailure,
  knownSecretFailure,
  openCommandSnapshot,
} from '../../../secrets/secret-command.js'
import {SecretWriteError, keysetCommitMessage, pushWorkspaceFiles} from '../../../secrets/write-secret.js'
import {MINT_FORMAT} from '../../../secrets/key-formats.js'
import {shownKeysetName} from '../../../secrets/qf1.js'
import {checkmark} from '../../../util/color.js'

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

const ADMIN_ONLY =
  'rotating a keyset changes quonfig.json, which needs an admin (the workspace.environments.manage permission)'

export default class KeysetRotateStart extends APICommand {
  static args = {
    keyset: Args.string({description: 'the keyset to rotate, for example QUONFIG_KEYSET_PROD', required: true}),
  }

  static description = `Start rotating a keyset: add a new key next to its current one.

A keyset holds one key, or two while a rotation is in progress. This mints a
new key pair whose fingerprint differs from the current key's and writes ONE
commit that appends the new public key to the END of
secrets.keysets.<KEYSET>.publicKeys in quonfig.json, so new values are still
encrypted to the current (write) key. Changing quonfig.json needs an admin.
It refuses a keyset that does not exist and a rotation already in progress.

After the commit has landed it hands over the new private key entry once,
as keyset create does: --private-key-file PATH writes it to a new file
(mode 0600); otherwise it is printed only to a terminal, unless
--print-private-key is given.

Then, in this order:
  1. Put the new private entry in the keyset's env var beside the current
     one (comma-separated) on every runtime that reads the keyset; deploy.
  2. Run qfg keyset rotate finish <KEYSET>.
To back out before finishing: qfg keyset rotate abort <KEYSET>.`

  static examples = [
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --private-key-file ~/prod-next.key',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --json --private-key-file ~/prod-next.key',
  ]

  static flags = {...PRIVATE_ENTRY_FLAGS}

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(KeysetRotateStart)
    let name: string
    try {
      name = checkNewKeysetName(args.keyset)
    } catch (error) {
      if (error instanceof KeysetCommandError)
        return this.err(`Cannot start rotating: ${error.message}; nothing was written`)
      throw error
    }

    // Error texts cut a long name (spec decision 40); instructions to copy keep it whole.
    const fail = `Cannot start rotating ${shownKeysetName(name)}`
    // A runtime that cannot mint the new key's format refuses before any key file or commit (qf2 spec 9.4).
    const refusal = MINT_FORMAT.mintRefusal()
    if (refusal !== undefined) return this.err(`${fail}: ${refusal}; nothing was written`)
    // Where the private entry will go, decided (and a key file created) before anything is minted or sent.
    let handover: PrivateEntryHandover
    try {
      handover = await prepareHandover({
        file: flags['private-key-file'],
        print: flags['print-private-key'],
        stdoutIsTerminal: process.stdout.isTTY === true,
      })
    } catch (error) {
      if (error instanceof PrivateEntryOutputError) return this.err(`${fail}: ${error.message}`)
      throw error
    }

    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      await abandonHandover(handover)
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`${fail}: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        `${fail}: the workspace snapshot could not be opened; nothing was written (run with --verbose for the cause)`,
      )
    }

    let plan: ReturnType<typeof planRotateStart>
    let minted: ReturnType<ReturnType<typeof planRotateStart>['format']['mint']>
    let commitSha: string
    try {
      const before = target.snapshot.readFile('quonfig.json')
      plan = planRotateStart(before, name)
      // Redrawn until its fingerprint is not one the keyset already has (spec 4, decision 42).
      minted = plan.format.mint(plan.fingerprints)
      ;({commitSha} = await pushWorkspaceFiles({
        files: [{afterJson: appendPendingKey(before, name, minted.publicEntry), path: 'quonfig.json'}],
        message: keysetCommitMessage({
          current: plan.current,
          keyset: name,
          pending: minted.publicEntry,
          verb: 'rotate-start',
        }),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      }))
    } catch (error) {
      await abandonHandover(handover)
      // No private key has been shown, and none is put in this message.
      return this.err(`${fail}: ${this.failureText(error, name)}`)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    // The full name in instructions to copy.
    const shown = name
    let handed: Awaited<ReturnType<typeof completeHandover>>
    try {
      handed = await completeHandover(handover, minted.privateEntry, shown)
    } catch (error) {
      if (!(error instanceof HandoverFailedError)) throw error
      return this.err(
        `Started rotating ${shown} (commit ${commitSha}), but ${error.message}. If the file does not hold a complete ` +
          `private key entry, nobody holds the pending key: run qfg keyset rotate abort ${shown}, then start again`,
      )
    }

    if (handed.toPipe) process.stderr.write(PIPE_WARNING)

    const where = this.workspaceLabel ? ` in ${this.workspaceLabel}` : ''
    const text = [
      `${checkmark} Started rotating ${shown}${where}: added pending key ${minted.fingerprint} after write key ${plan.currentFingerprint} (commit ${commitSha}).`,
      '',
      ...handed.lines,
      'Do not commit it, log it, or paste it into chat or tickets.',
      '',
      'Next, in this order:',
      `  1. Put the new private entry in the env var ${shown} beside the current one (comma-separated)`,
      `     on every runtime that reads ${shown}, and deploy. Paste the ${MINT_FORMAT.privatePrefix} entry whole.`,
      ...(plan.currentFormat.version === MINT_FORMAT.version
        ? []
        : [
            `     The new key is ${MINT_FORMAT.label}: those runtimes need an SDK that reads ${MINT_FORMAT.version};`,
            `     qfg keyset rotate finish lists the minimum versions.`,
          ]),
      `  2. Then run: qfg keyset rotate finish ${shown}`,
      `New values stay encrypted to the write key ${plan.currentFingerprint} until the rotation is finished.`,
      `To back out instead: qfg keyset rotate abort ${shown}`,
    ].join('\n')
    return this.ok(text, {
      commitSha,
      currentFingerprint: plan.currentFingerprint,
      fingerprint: minted.fingerprint,
      format: MINT_FORMAT.version,
      keyset: name,
      ...handed.json,
      publicKey: minted.publicEntry,
    })
  }

  /** The reason a start failed: names, fingerprints and server text only, never a key. */
  private failureText(error: unknown, name: string): string {
    if (error instanceof KeysetCommandError) return `${error.message}; nothing was written`
    if (error instanceof SecretWriteError) {
      if (error.code === 'denied') return `${ADMIN_ONLY}; nothing was written. ${sentence(error.message)}`
      if (error.code === 'unknown_result' || error.code === 'server_error') {
        return (
          `${error.message}. The private key was not shown, so if the pending key did land in quonfig.json ` +
          `nobody holds it: run qfg keyset rotate abort ${name}, then start again`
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
