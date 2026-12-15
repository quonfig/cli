import type {JsonObj} from '../../result.js'

import KeysetCreate from '../keyset/create.js'

/**
 * `qfg secret create-keyset`, shipped in cli 0.14.0: a deprecated alias of
 * `qfg keyset create` (spec decision 51). Same flags and behaviour,
 * including the private entry rules, plus one deprecation line on stderr,
 * also under --json.
 */
export default class SecretCreateKeyset extends KeysetCreate {
  // args, description, examples and flags are redeclared, not inherited: oclif reads a
  // command's options with an object spread, which copies only a class's own static members.
  static args = KeysetCreate.args

  static description = `Deprecated: use qfg keyset create (same flags and behaviour).

${KeysetCreate.description}`

  static examples = KeysetCreate.examples

  static flags = KeysetCreate.flags

  static hidden = true

  public async run(): Promise<JsonObj | void> {
    // process.stderr directly: oclif's own warnings are silent under --json.
    process.stderr.write('Warning: "qfg secret create-keyset" is deprecated; use "qfg keyset create" instead.\n')
    return super.run()
  }
}
