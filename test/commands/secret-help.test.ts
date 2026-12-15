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
import KeysetCreate from '../../src/commands/keyset/create.js'
import KeysetRotateAbort from '../../src/commands/keyset/rotate/abort.js'
import KeysetRotateStart from '../../src/commands/keyset/rotate/start.js'
import KeysetStatus from '../../src/commands/keyset/status.js'
import SecretCreateKeyset from '../../src/commands/secret/create-keyset.js'
import SecretStatus from '../../src/commands/secret/status.js'
import SetDefault from '../../src/commands/set-default.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const BIN = path.join(ROOT, 'bin', 'run.js')
const OLD_KEY = 'quonfig.secrets.encryption.key'

function help(command: string): string {
  const r = spawnSync(process.execPath, [BIN, ...command.split(' '), '--help'], {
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
    it(`${command} --help documents --keyset and no longer has --secret-key-name (qfg-8seuf.21)`, () => {
      const text = help(command)
      expect(text).to.include('--keyset')
      expect(text).to.not.include('--secret-key-name')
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

  // qfg-mol-5l7.1: the keyset commands.
  for (const [name, description] of [
    ['secret create-keyset', SecretCreateKeyset.description],
    ['secret status', SecretStatus.description],
    ['keyset create', KeysetCreate.description],
    ['keyset status', KeysetStatus.description],
    ['keyset rotate start', KeysetRotateStart.description],
    ['keyset rotate abort', KeysetRotateAbort.description],
  ] as const) {
    it(`${name}: every description line fits the help width`, () => {
      const long = String(description)
        .split('\n')
        .filter((line) => line.length > 78)
      expect(long, long.join(' | ')).to.deep.equal([])
    })
  }

  it('secret create-keyset --help says the private key is printed once, after the commit', () => {
    const text = help('secret create-keyset')
    expect(text).to.include('KEYSET')
    expect(text).to.match(/prints the private key entry/)
    expect(text).to.include('qfg secret create-keyset QUONFIG_KEYSET_PROD')
  })

  it('secret status --help says it never prints a private key and never decrypts', () => {
    const text = help('secret status')
    expect(text).to.include('nothing is decrypted')
    expect(text).to.include('never prints a private key')
    expect(text).to.include('qfg secret status --json')
  })

  // qfg-mol-5l7.2: the top-level keyset group (spec 12, decision 51).
  it('keyset create --help documents both private entry flags and the terminal rule', () => {
    const text = help('keyset create')
    expect(text).to.include('--private-key-file')
    expect(text).to.include('--print-private-key')
    expect(text).to.match(/not a\s+terminal/)
    expect(text).to.include('qfg keyset create QUONFIG_KEYSET_PROD')
  })

  it('keyset rotate start --help gives the order of operations and the way back', () => {
    const text = help('keyset rotate start')
    expect(text).to.include('--private-key-file')
    expect(text).to.include('qfg keyset rotate finish')
    expect(text).to.include('qfg keyset rotate abort')
    expect(text).to.include('qfg keyset rotate start QUONFIG_KEYSET_PROD')
  })

  it('keyset rotate abort --help says it refuses while values use the pending key', () => {
    const text = help('keyset rotate abort')
    expect(text).to.match(/refuses/i)
    expect(text).to.include('qfg keyset rotate abort QUONFIG_KEYSET_PROD')
    expect(text).to.not.include('--private-key-file')
  })

  it('keyset status --help never prints a key', () => {
    const text = help('keyset status')
    expect(text).to.include('never prints a private key')
    expect(text).to.include('rotation in progress')
  })

  it('the old names say they are deprecated in their help', () => {
    expect(help('secret create-keyset')).to.include('Deprecated: use qfg keyset create')
    expect(help('secret status')).to.include('Deprecated: use qfg keyset status')
  })

  it('no keyset command name contains a bare "key" (decision 51)', () => {
    // `keyset rotate` is a topic of its own, listed with its commands in its own help.
    const text = `${help('keyset')}\n${help('keyset rotate')}`
    for (const id of ['keyset create', 'keyset status', 'keyset rotate start', 'keyset rotate abort']) {
      expect(text).to.include(id)
    }

    for (const line of text.split('\n').filter((l) => /^\s+keyset /.test(l))) {
      const name = line.trim().split(/\s{2,}/)[0]
      expect(name.split(' '), name).to.not.include('key')
    }
  })
})
