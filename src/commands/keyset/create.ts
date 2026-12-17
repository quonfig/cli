import {Args} from '@oclif/core'

import type {JsonObj} from '../../result.js'

import {APICommand} from '../../index.js'
import {MINT_FORMAT} from '../../secrets/key-formats.js'
import {KeysetCommandError, addKeysetToManifest, checkNewKeysetName} from '../../secrets/keyset-admin.js'
import {
  HandoverFailedError,
  PIPE_WARNING,
  PRIVATE_ENTRY_FLAGS,
  type PrivateEntryHandover,
  PrivateEntryOutputError,
  abandonHandover,
  completeHandover,
  prepareHandover,
} from '../../secrets/private-entry-output.js'
import {
  cleanupQuietly,
  keysetWriteFailure,
  knownSecretFailure,
  openCommandSnapshot,
} from '../../secrets/secret-command.js'
import {SecretWriteError, keysetCommitMessage, pushWorkspaceFiles} from '../../secrets/write-secret.js'
import {checkmark} from '../../util/color.js'

/** `text` as a sentence of its own: first letter upper case. */
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** What a refused push of quonfig.json means here: only an admin can change secrets.keysets. */
const ADMIN_ONLY =
  'adding a keyset changes quonfig.json, which needs an admin (the workspace.environments.manage permission)'

export default class KeysetCreate extends APICommand {
  static args = {
    keyset: Args.string({
      description: 'the keyset name, which is also the env var that will hold its private key (QUONFIG_KEYSET...)',
      required: true,
    }),
  }

  static description = `Create a keyset: mint a key pair and add its public key to quonfig.json.

The keyset name is also the name of the env var that holds its private key
on every runtime that reads its secrets. It matches
^QUONFIG_KEYSET(_[A-Z0-9]+)*$, for example QUONFIG_KEYSET or
QUONFIG_KEYSET_PROD.

This mints a new X-Wing key pair (qf2, post-quantum) on this machine and
writes ONE commit that adds secrets.keysets.<KEYSET>.publicKeys =
[<public key>] to quonfig.json. Minting needs Node 24.7 or later; on an older
Node it refuses before anything is written.
Changing quonfig.json needs an admin of the workspace. It refuses a keyset
that already exists, and a quonfig.json not in the layout Quonfig writes
(two-space JSON), so that nothing but the new keyset changes.

Only after the commit has landed, it hands over the private key entry
(qf2-priv-...), once; Quonfig never stores it. With --private-key-file PATH
it writes the entry to that new file (mode 0600) and nowhere else; the file
is created before anything is minted, so a bad path fails first. Otherwise
it prints the private key entry to stdout, but only to a terminal: when
stdout is not a terminal (an agent, CI, a pipe) it refuses before minting
unless --print-private-key is given. If the commit fails, no key is shown.

Store the entry in your secret manager right away and set it as the value
of the env var named after the keyset on each runtime that must read these
secrets. Writing secrets to the keyset needs only the public key. Reading
them needs an SDK release that reads qf2: 3.1.0 or later of each SDK
except Python, which needs 4.1.0.`

  static examples = [
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --private-key-file ~/prod.key',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --workspace acme/app --json --private-key-file ~/prod.key',
  ]

  static flags = {...PRIVATE_ENTRY_FLAGS}

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(KeysetCreate)
    let name: string
    try {
      name = checkNewKeysetName(args.keyset)
    } catch (error) {
      if (error instanceof KeysetCommandError)
        return this.err(`Cannot create keyset: ${error.message}; nothing was written`)
      throw error
    }

    // A runtime that cannot mint the key's format refuses before any key file or commit (qf2 spec 9.4).
    const refusal = MINT_FORMAT.mintRefusal()
    if (refusal !== undefined) return this.err(`Cannot create keyset: ${refusal}; nothing was written`)

    // Where the private entry will go, decided (and a key file created) before anything is minted or sent.
    let handover: PrivateEntryHandover
    try {
      handover = await prepareHandover({
        file: flags['private-key-file'],
        print: flags['print-private-key'],
        stdoutIsTerminal: process.stdout.isTTY === true,
      })
    } catch (error) {
      if (error instanceof PrivateEntryOutputError) return this.err(`Cannot create keyset: ${error.message}`)
      throw error
    }

    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      await abandonHandover(handover)
      // Known failures name their cause; anything else (the read token or the
      // clone failed) is reported without its text, which can carry a URL.
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`Cannot create keyset: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        'Cannot create keyset: the workspace snapshot could not be opened; nothing was written (run with --verbose for the cause)',
      )
    }

    let minted: ReturnType<typeof MINT_FORMAT.mint>
    let commitSha: string
    try {
      // A new keyset has no fingerprints yet, so nothing can collide (spec 4).
      minted = MINT_FORMAT.mint(new Set())
      const afterJson = addKeysetToManifest(target.snapshot.readFile('quonfig.json'), name, minted.publicEntry)
      ;({commitSha} = await pushWorkspaceFiles({
        files: [{afterJson, path: 'quonfig.json'}],
        message: keysetCommitMessage({keyset: name, publicKey: minted.publicEntry, verb: 'create-keyset'}),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      }))
    } catch (error) {
      await abandonHandover(handover)
      // No private key has been shown, and none is put in this message.
      return this.err(`Cannot create keyset: ${this.failureText(error)}`)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    // The full name, never cut: these are instructions to copy (spec decision 40 cuts error texts only).
    const shown = name
    // The commit has landed: this is the one place the private entry is handed over.
    let handed: Awaited<ReturnType<typeof completeHandover>>
    try {
      handed = await completeHandover(handover, minted.privateEntry, shown)
    } catch (error) {
      if (!(error instanceof HandoverFailedError)) throw error
      return this.err(
        `Created keyset ${shown} (commit ${commitSha}), but ${error.message}. If the file does not hold a complete ` +
          `private key entry, nobody holds this keyset's private key: have an admin remove ${shown} from quonfig.json, ` +
          'then run qfg keyset create again',
      )
    }

    // process.stderr directly: oclif's logToStderr is silent under --json,
    // and `--json | tee ci.log` is exactly the case this warns about.
    if (handed.toPipe) process.stderr.write(PIPE_WARNING)

    const where = this.workspaceLabel ? ` in ${this.workspaceLabel}` : ''
    const text = [
      `${checkmark} Created keyset ${shown}${where} with key ${minted.fingerprint} (commit ${commitSha}).`,
      '',
      ...handed.lines,
      `Set it as the value of the env var ${shown} on every runtime that must read its secrets.`,
      'Do not commit it, log it, or paste it into chat or tickets.',
      'If it is lost, values encrypted to this key cannot be read.',
      '',
      `Writing secrets to ${shown} needs only the public key, which is now in quonfig.json:`,
      `  qfg set-default <key> --secret --keyset ${shown}`,
    ].join('\n')
    return this.ok(text, {
      commitSha,
      fingerprint: minted.fingerprint,
      format: MINT_FORMAT.version,
      keyset: name,
      ...handed.json,
      publicKey: minted.publicEntry,
    })
  }

  /** The reason a create failed: names, fingerprints and server text only, never a key. */
  private failureText(error: unknown): string {
    if (error instanceof KeysetCommandError) return `${error.message}; nothing was written`
    if (error instanceof SecretWriteError) {
      if (error.code === 'denied') return `${ADMIN_ONLY}; nothing was written. ${sentence(error.message)}`
      if (error.code === 'unknown_result' || error.code === 'server_error') {
        return (
          `${error.message}. The private key was not shown, so if the keyset did land in quonfig.json ` +
          'nothing can read values encrypted to it: have an admin remove it from quonfig.json, then run qfg keyset create again'
        )
      }
    }

    // A refusal the writer can prove left the workspace as it was says so.
    if (error instanceof SecretWriteError) return keysetWriteFailure(error)
    const failure = knownSecretFailure(error)
    if (failure !== undefined) return failure
    // A bug, not a refusal: let it surface as it is (no key is ever part of an error here).
    throw error
  }
}
