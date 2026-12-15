/**
 * Where `keyset create` and `keyset rotate start` hand over a new private
 * entry (bead qfg-mol-5l7.2, spec 12 "Private entry output"):
 *   - `--private-key-file PATH`: an exclusively created file, mode 0600,
 *     never overwritten, never through a symlink; created before anything is
 *     minted, written only after the commit, removed if the command fails
 *     first;
 *   - otherwise printed only to a terminal; a stdout that is not a terminal
 *     is refused unless `--print-private-key` asks for it.
 * Keys are minted at run time.
 */
import {expect} from 'chai'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  HandoverFailedError,
  PrivateEntryOutputError,
  abandonHandover,
  choosePrivateEntryOutput,
  completeHandover,
  prepareHandover,
  reservePrivateKeyFile,
} from '../../src/secrets/private-entry-output.js'
import {testKey, tmpDir} from './plumbing-fixtures.js'

/** Windows has no owner-only file mode: stat reports 0666 there. */
const POSIX_MODES = process.platform !== 'win32'

const k = testKey()

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p
  } catch (error) {
    return error as Error
  }

  return expect.fail('expected a rejection')
}

describe('private entry output (qfg-mol-5l7.2)', () => {
  let dir: string
  beforeEach(() => {
    dir = tmpDir('qfg-private-entry-')
  })
  afterEach(() => {
    fs.rmSync(dir, {force: true, recursive: true})
  })

  describe('choosePrivateEntryOutput', () => {
    it('prints to a terminal without any flag', () => {
      expect(choosePrivateEntryOutput({print: false, stdoutIsTerminal: true})).to.deep.equal({
        kind: 'print',
        toTerminal: true,
      })
    })

    it('refuses a stdout that is not a terminal, naming both flags', () => {
      let error: Error | undefined
      try {
        choosePrivateEntryOutput({print: false, stdoutIsTerminal: false})
      } catch (error_) {
        error = error_ as Error
      }

      expect(error).to.be.instanceOf(PrivateEntryOutputError)
      expect(error!.message).to.contain('stdout is not a terminal')
      expect(error!.message).to.contain('--private-key-file')
      expect(error!.message).to.contain('--print-private-key')
      expect(error!.message).to.contain('nothing was minted or written')
    })

    it('--print-private-key prints to a pipe when asked', () => {
      expect(choosePrivateEntryOutput({print: true, stdoutIsTerminal: false})).to.deep.equal({
        kind: 'print',
        toTerminal: false,
      })
    })

    it('--private-key-file wins over the terminal check and resolves the path', () => {
      for (const stdoutIsTerminal of [true, false]) {
        expect(choosePrivateEntryOutput({file: 'k.txt', print: false, stdoutIsTerminal})).to.deep.equal({
          kind: 'file',
          path: path.resolve('k.txt'),
        })
      }
    })

    it('refuses both flags together and an empty path', () => {
      expect(() => choosePrivateEntryOutput({file: 'k', print: true, stdoutIsTerminal: false})).to.throw(
        PrivateEntryOutputError,
        /not both/,
      )
      expect(() => choosePrivateEntryOutput({file: '', print: false, stdoutIsTerminal: false})).to.throw(
        PrivateEntryOutputError,
        /empty/,
      )
    })
  })

  describe('reservePrivateKeyFile', () => {
    it('creates the file empty and 0600 at once, then writes the entry and a newline', async () => {
      const file = path.join(dir, 'prod.key')
      const reserved = await reservePrivateKeyFile(file)
      expect(reserved.path).to.equal(file)
      expect(fs.readFileSync(file, 'utf8')).to.equal('')
      if (POSIX_MODES) expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
      await reserved.write(k.privateEntry)
      expect(fs.readFileSync(file, 'utf8')).to.equal(`${k.privateEntry}\n`)
      if (POSIX_MODES) expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
      // Discard after a write keeps the file: the key is in it.
      await reserved.discard()
      expect(fs.existsSync(file)).to.equal(true)
    })

    it('stays 0600 under a permissive umask', async () => {
      const old = process.umask(0)
      try {
        const file = path.join(dir, 'umask.key')
        const reserved = await reservePrivateKeyFile(file)
        if (POSIX_MODES) expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
        await reserved.discard()
      } finally {
        process.umask(old)
      }
    })

    it('discard removes the empty file', async () => {
      const file = path.join(dir, 'gone.key')
      const reserved = await reservePrivateKeyFile(file)
      await reserved.discard()
      expect(fs.existsSync(file)).to.equal(false)
      await reserved.discard() // twice is harmless
    })

    it('refuses an existing file and leaves it as it was', async () => {
      const file = path.join(dir, 'existing.key')
      fs.writeFileSync(file, 'keep me')
      const error = await rejection(reservePrivateKeyFile(file))
      expect(error).to.be.instanceOf(PrivateEntryOutputError)
      expect(error.message).to.contain('already exists')
      expect(error.message).to.contain('nothing was minted or written')
      expect(fs.readFileSync(file, 'utf8')).to.equal('keep me')
    })

    it('refuses a symlink, also a dangling one, and creates nothing at its target', async () => {
      const target = path.join(dir, 'target.key')
      const link = path.join(dir, 'link.key')
      fs.symlinkSync(target, link)
      const error = await rejection(reservePrivateKeyFile(link))
      expect(error).to.be.instanceOf(PrivateEntryOutputError)
      expect(fs.existsSync(target)).to.equal(false)
      fs.writeFileSync(target, 'keep me')
      await rejection(reservePrivateKeyFile(link))
      expect(fs.readFileSync(target, 'utf8')).to.equal('keep me')
    })

    it('refuses a directory that does not exist', async () => {
      const error = await rejection(reservePrivateKeyFile(path.join(dir, 'nope', 'k.key')))
      expect(error).to.be.instanceOf(PrivateEntryOutputError)
      expect(error.message).to.contain('does not exist')
    })

    it('write refuses anything but a private entry, without echoing it, and keeps the file empty', async () => {
      const file = path.join(dir, 'bad.key')
      const reserved = await reservePrivateKeyFile(file)
      const error = await rejection(reserved.write(k.publicEntry))
      expect(error.message).to.not.contain(k.publicEntry)
      expect(fs.readFileSync(file, 'utf8')).to.equal('')
      await reserved.discard()
    })
  })
})

describe('handover (qfg-mol-5l7.2)', () => {
  let dir: string
  beforeEach(() => {
    dir = tmpDir('qfg-handover-')
  })
  afterEach(() => {
    fs.rmSync(dir, {force: true, recursive: true})
  })

  it('print: the entry is in the lines and the JSON; toPipe follows the terminal', async () => {
    for (const stdoutIsTerminal of [true, false]) {
      const h = await prepareHandover({print: !stdoutIsTerminal, stdoutIsTerminal})
      const done = await completeHandover(h, k.privateEntry, 'QUONFIG_KEYSET_PROD')
      expect(done.json).to.deep.equal({privateKey: k.privateEntry})
      expect(done.lines.filter((l) => l === k.privateEntry)).to.have.length(1)
      expect(done.toPipe).to.equal(!stdoutIsTerminal)
    }
  })

  it('file: the entry is only in the file; lines and JSON name the path', async () => {
    const file = path.join(dir, 'k.key')
    const h = await prepareHandover({file, print: false, stdoutIsTerminal: false})
    expect(fs.existsSync(file)).to.equal(true)
    const done = await completeHandover(h, k.privateEntry, 'QUONFIG_KEYSET_PROD')
    expect(done.json).to.deep.equal({privateKeyFile: file})
    expect(JSON.stringify(done)).to.not.match(/qf1-priv-/)
    expect(done.lines.join('\n')).to.contain(file)
    expect(fs.readFileSync(file, 'utf8')).to.equal(`${k.privateEntry}\n`)
  })

  it('abandon removes the reserved file; for a print handover it does nothing', async () => {
    const file = path.join(dir, 'gone.key')
    await abandonHandover(await prepareHandover({file, print: false, stdoutIsTerminal: false}))
    expect(fs.existsSync(file)).to.equal(false)
    await abandonHandover(await prepareHandover({print: false, stdoutIsTerminal: true}))
    await abandonHandover()
  })

  it('says the file is owner-only only when it is (Windows has no such mode)', async () => {
    for (const ownerOnly of [true, false]) {
      const file = path.join(dir, `o-${ownerOnly}.key`)
      const handover = {
        choice: {kind: 'file' as const, path: file},
        reserved: {async discard() {}, ownerOnly, path: file, async write() {}},
      }
      const text = (await completeHandover(handover, k.privateEntry, 'QUONFIG_KEYSET_PROD')).lines.join('\n')
      expect(text.includes('(mode 0600)')).to.equal(ownerOnly)
      expect(text.includes('does not restrict the file to its owner')).to.equal(!ownerOnly)
      expect(text).to.not.match(/qf1-priv-/)
    }
  })

  it('a failed file write after the commit says so without the key', async () => {
    const failing = {
      choice: {kind: 'file' as const, path: path.join(dir, 'x.key')},
      reserved: {
        async discard() {},
        ownerOnly: true,
        path: path.join(dir, 'x.key'),
        async write() {
          throw Object.assign(new Error(`ENOSPC writing ${k.privateEntry}`), {code: 'ENOSPC'})
        },
      },
    }
    const error = await rejection(completeHandover(failing, k.privateEntry, 'QUONFIG_KEYSET_PROD'))
    expect(error).to.be.instanceOf(HandoverFailedError)
    expect(error.message).to.contain('could not be written to')
    expect(error.message).to.contain('ENOSPC')
    expect(error.message).to.not.match(/qf1-priv-/)
  })
})
