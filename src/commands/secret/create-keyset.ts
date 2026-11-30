import {Args} from '@oclif/core'

import type {JsonObj} from '../../result.js'

import {APICommand} from '../../index.js'
import {KeysetCommandError, addKeysetToManifest, checkNewKeysetName} from '../../secrets/keyset-admin.js'
import {formatPrivateKeyEntry, formatPublicKeyEntry, mintKeypair} from '../../secrets/qf1.js'
import {cleanupQuietly, knownSecretFailure, openCommandSnapshot} from '../../secrets/secret-command.js'
import {SecretWriteError, keysetCommitMessage, pushWorkspaceFiles} from '../../secrets/write-secret.js'
import {checkmark} from '../../util/color.js'

/** `text` as a sentence of its own: first letter upper case. */
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** What a refused push of quonfig.json means here: only an admin can change secrets.keysets. */
const ADMIN_ONLY =
  'adding a keyset changes quonfig.json, which needs an admin (the workspace.environments.manage permission)'

export default class SecretCreateKeyset extends APICommand {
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

This mints a new X25519 key pair on this machine and writes ONE commit that
adds secrets.keysets.<KEYSET>.publicKeys = [<public key>] to quonfig.json.
Changing quonfig.json needs an admin of the workspace. It refuses a keyset
that already exists, and a quonfig.json not in the layout Quonfig writes
(two-space JSON), so that nothing but the new keyset changes.

Only after the commit has landed, it prints the private key entry
(qf1-priv-...) to stdout, once. Quonfig never stores it and the CLI does
not write it anywhere else, so store it in your secret manager right away
and set it as the value of the env var named after the keyset on each
runtime that must read these secrets. If the commit fails, no key is
printed. Writing secrets to the keyset needs only the public key.`

  static examples = [
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --workspace acme/app',
    '<%= config.bin %> <%= command.id %> QUONFIG_KEYSET_PROD --json',
  ]

  static writesHostedWorkspace = true

  public async run(): Promise<JsonObj | void> {
    const {args, flags} = await this.parse(SecretCreateKeyset)
    let name: string
    try {
      name = checkNewKeysetName(args.keyset)
    } catch (error) {
      if (error instanceof KeysetCommandError)
        return this.err(`Cannot create keyset: ${error.message}; nothing was written`)
      throw error
    }

    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      // Known failures name their cause; anything else (the read token or the
      // clone failed) is reported without its text, which can carry a URL.
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`Cannot create keyset: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        'Cannot create keyset: the workspace snapshot could not be opened; nothing was written (run with --verbose for the cause)',
      )
    }

    let minted: ReturnType<typeof mintKeypair>
    let commitSha: string
    try {
      // A new keyset has no fingerprints yet, so nothing can collide (spec 4).
      minted = mintKeypair(new Set())
      const publicKey = formatPublicKeyEntry(minted.publicKey)
      const afterJson = addKeysetToManifest(target.snapshot.readFile('quonfig.json'), name, publicKey)
      ;({commitSha} = await pushWorkspaceFiles({
        files: [{afterJson, path: 'quonfig.json'}],
        message: keysetCommitMessage({keyset: name, publicKey, verb: 'create-keyset'}),
        orgSlug: target.orgSlug,
        snapshot: target.snapshot,
        workspaceId: target.workspaceId,
      }))
    } catch (error) {
      // No private key has been shown, and none is put in this message.
      return this.err(`Cannot create keyset: ${this.failureText(error)}`)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    // The commit has landed: this is the one place the private entry is printed.
    const privateKey = formatPrivateKeyEntry(minted.privateKey)
    const publicKey = formatPublicKeyEntry(minted.publicKey)
    if (!process.stdout.isTTY) {
      // process.stderr directly: oclif's logToStderr is silent under --json,
      // and `--json | tee ci.log` is exactly the case this warns about.
      process.stderr.write(
        'Warning: stdout is not a terminal, so the private key entry went to a pipe or a file. Make sure that is not a log.\n',
      )
    }

    // The full name, never cut: these are instructions to copy (spec decision 40 cuts error texts only).
    const shown = name
    const where = this.workspaceLabel ? ` in ${this.workspaceLabel}` : ''
    const text = [
      `${checkmark} Created keyset ${shown}${where} with key ${minted.fingerprint} (commit ${commitSha}).`,
      '',
      `Private key entry for ${shown}, shown once (Quonfig does not keep it):`,
      '',
      privateKey,
      '',
      'Store it in your secret manager now (for example 1Password).',
      `Set it as the value of the env var ${shown} on every runtime that must read its secrets.`,
      'Do not commit it, log it, or paste it into chat or tickets.',
      'If it is lost, values encrypted to this key cannot be read.',
      '',
      `Writing secrets to ${shown} needs only the public key, which is now in quonfig.json:`,
      `  qfg set-default <key> --secret --keyset ${shown}`,
    ].join('\n')
    return this.ok(text, {commitSha, fingerprint: minted.fingerprint, keyset: name, privateKey, publicKey})
  }

  /** The reason a create failed: names, fingerprints and server text only, never a key. */
  private failureText(error: unknown): string {
    if (error instanceof KeysetCommandError) return `${error.message}; nothing was written`
    if (error instanceof SecretWriteError) {
      if (error.code === 'denied') return `${ADMIN_ONLY}; nothing was written. ${sentence(error.message)}`
      if (error.code === 'unknown_result' || error.code === 'server_error') {
        return (
          `${error.message}. The private key was not shown, so if the keyset did land in quonfig.json ` +
          'nothing can read values encrypted to it: have an admin remove it from quonfig.json, then run create-keyset again'
        )
      }
    }

    const failure = knownSecretFailure(error)
    if (failure !== undefined) return failure
    // A bug, not a refusal: let it surface as it is (no key is ever part of an error here).
    throw error
  }
}
