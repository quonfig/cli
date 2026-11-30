/**
 * The --help of the secret commands (bead qfg-mol-hle PR 6): qf1 secrets are
 * encrypted to a keyset from quonfig.json, so no help text tells the user
 * about the old workspace key `quonfig.secrets.encryption.key` except as the
 * legacy format. Runs the built CLI (bin/run.js) out of process.
 */
import {expect} from 'chai'
import {spawnSync} from 'node:child_process'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

import Create from '../../src/commands/create.js'
import SetDefault from '../../src/commands/set-default.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const BIN = path.join(ROOT, 'bin', 'run.js')
const OLD_KEY = 'quonfig.secrets.encryption.key'

function help(command: string): string {
  const r = spawnSync(process.execPath, [BIN, command, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    // A minimal env: under NODE_ENV=test oclif would load src/ instead of dist/.
    env: {
      HOME: process.env.HOME,
      NETGUARD_LOG: process.env.NETGUARD_LOG,
      NO_COLOR: '1',
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PATH: process.env.PATH,
      QFG_SKIP_NEW_VERSION_CHECK: 'true',
      TMPDIR: process.env.TMPDIR,
    },
    timeout: 60_000,
  })
  expect(r.status, `${command} --help: ${r.stderr}`).to.equal(0)
  return r.stdout
}

describe('secret command help (qfg-mol-hle PR 6)', function () {
  this.timeout(120_000)

  for (const command of ['create', 'set-default', 'get', 'run']) {
    it(`${command} --help mentions ${OLD_KEY} only as the legacy format`, () => {
      const text = help(command)
      expect(text.length).to.be.greaterThan(200)
      for (const line of text.split('\n').filter((l) => l.includes(OLD_KEY))) {
        expect(line, `${command}: "${line.trim()}"`).to.match(/legacy|old[ -]format/i)
      }
    })
  }

  for (const command of ['create', 'set-default']) {
    it(`${command} --help documents --keyset and not --secret-key-name as a way to choose a key`, () => {
      const text = help(command)
      expect(text).to.include('--keyset')
      expect(text).to.match(/--secret-key-name=<value>\s+no longer used/)
    })
  }

  for (const command of ['create', 'set-default']) {
    it(`${command} --help shows the qf1 redacted form`, () => {
      const text = help(command)
      expect(text).to.include('[encrypted QUONFIG_KEYSET_PROD/9c1e2f3a *****3fa9c, 51 chars, ends …a1b2]')
    })
  }

  // oclif indents the description by two and wraps at 80 columns, so a source
  // line longer than 78 characters renders as a ragged short line.
  for (const [name, description] of [
    ['create', Create.description],
    ['set-default', SetDefault.description],
  ] as const) {
    it(`${name}: every line of the secrets paragraph fits the help width`, () => {
      const text = String(description)
      const start = text.indexOf('Secrets (')
      expect(start).to.be.greaterThan(0)
      const paragraph = text.slice(start, text.indexOf('\n\n', start)).split('\n')
      // Indented lines are commands, which oclif does not rewrap.
      const long = paragraph.filter((line) => !line.startsWith(' ') && line.length > 78)
      expect(long, long.join(' | ')).to.deep.equal([])
    })
  }
})
