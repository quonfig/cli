import type {JsonObj} from '../../result.js'

import KeysetStatus from '../keyset/status.js'

/**
 * `qfg secret status`, shipped in cli 0.14.0: a deprecated alias of `qfg
 * keyset status` (spec decision 51). Same flags and output, plus one
 * deprecation line on stderr, also under --json.
 */
export default class SecretStatus extends KeysetStatus {
  // args, description, examples and flags are redeclared, not inherited: oclif reads a
  // command's options with an object spread, which copies only a class's own static members.
  static args = KeysetStatus.args

  static description = `Deprecated: use qfg keyset status (same flags and output).

${KeysetStatus.description}`

  static examples = KeysetStatus.examples

  static flags = KeysetStatus.flags

  static hidden = true

  public async run(): Promise<JsonObj | void> {
    // process.stderr directly: oclif's own warnings are silent under --json.
    process.stderr.write('Warning: "qfg secret status" is deprecated; use "qfg keyset status" instead.\n')
    return super.run()
  }
}
