import type {JsonObj} from '../../result.js'

import {APICommand} from '../../index.js'
import {formatSecretStatus, oldFormatAllCopied, secretStatus} from '../../secrets/keyset-status.js'
import {cleanupQuietly, knownSecretFailure, openCommandSnapshot} from '../../secrets/secret-command.js'

export default class SecretStatus extends APICommand {
  static description = `Show the workspace's keysets, the keys this machine holds, and values per key.

For each keyset in quonfig.json (secrets.keysets), it lists the public keys
by fingerprint in order; the first is the write key, which new values are
encrypted to. For each key it says whether this machine's env var for the
keyset (the env var named after the keyset, for example QUONFIG_KEYSET_PROD)
holds the matching private key, and how many secrets/ values are encrypted
to it. When the env var is unset or cannot be parsed, it says so, naming
the bad entry by position only.

Values are counted from their qf1 header (keyset and key fingerprint);
nothing is decrypted. It flags values on a keyset or key that quonfig.json
does not list, values that are not valid qf1, and values not on the write
key, and counts the old-format (decryptWith) values still in configs/.

It never prints a private key, any part of an env var's value, or a secret
value, and it writes nothing.`

  static examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --workspace acme/app',
    '<%= config.bin %> <%= command.id %> --json',
  ]

  public async run(): Promise<JsonObj | void> {
    const {flags} = await this.parse(SecretStatus)
    let target: Awaited<ReturnType<typeof openCommandSnapshot>>
    try {
      target = await openCommandSnapshot(this, flags.workspace ?? flags.profile)
    } catch (error) {
      // Known failures name their cause; anything else (the read token or the
      // clone failed) is reported without its text, which can carry a URL.
      const failure = knownSecretFailure(error)
      if (failure !== undefined) return this.err(`Cannot show secret status: ${failure}`)
      this.verboseLog('secrets', `could not open the workspace snapshot: ${String(error)}`)
      return this.err(
        'Cannot show secret status: the workspace snapshot could not be opened (run with --verbose for the cause)',
      )
    }

    let report: ReturnType<typeof secretStatus>
    let headSha: string
    let oldFormatCopied: boolean
    try {
      headSha = target.snapshot.headSha
      const documents = target.snapshot.documents()
      report = secretStatus({documents, quonfigJson: target.snapshot.readFile('quonfig.json')}, process.env)
      oldFormatCopied = oldFormatAllCopied(documents)
    } finally {
      await cleanupQuietly(this, target.snapshot)
    }

    const where = this.workspaceLabel ?? `workspace ${target.workspaceId}`
    const header = `Secrets in ${where} at ${headSha.slice(0, 12)}: ${report.totalValues} value${report.totalValues === 1 ? '' : 's'} in secrets/`
    return this.ok(`${header}\n\n${formatSecretStatus(report, {oldFormatCopied})}`, {
      headSha,
      ...report,
      workspaceId: target.workspaceId,
    } as unknown as JsonObj)
  }
}
