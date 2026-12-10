import {expect} from 'chai'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

import {runHookChecks} from '../../src/verify/standalone.js'

/**
 * qfg-8seuf.29.2: the decryptWith TOMBSTONE. This is permanent.
 *
 * The old secret format (a value with `decryptWith`) is gone from every
 * reader and writer, and value schemas are deliberately NOT strict (Jeff,
 * 2026-12-03). So without a named check nothing would reject a decryptWith
 * member: it would be stored and then silently ignored. qfg 0.14.x on a
 * customer laptop can still write one. The Gitea pre-receive hook (built from
 * src/verify) therefore keeps one named rejection forever:
 * rejectDecryptWith/decryptWithSites in src/verify/validate.ts, and the
 * secrets/ check in src/verify/secrets.ts.
 *
 * Do not delete these tests, and do not delete the tombstone to make a
 * "decryptWith sweep" come up empty.
 */
describe('decryptWith tombstone (permanent, qfg-8seuf.29.2)', () => {
  const always = [{operator: 'ALWAYS_TRUE'}]

  function gitRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quonfig-decryptwith-tombstone-'))
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'})
    git('init', '--quiet')
    git('config', 'user.email', 'test@quonfig.test')
    git('config', 'user.name', 'test')
    return dir
  }

  function write(dir: string, rel: string, doc: unknown): void {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), {recursive: true})
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(doc))
  }

  function commit(dir: string): string {
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'})
    git('add', '-A')
    git('commit', '--quiet', '-m', 'fixture')
    return git('rev-parse', 'HEAD').trim()
  }

  /** Run the pre-receive hook on a new branch at the repo's HEAD; return its exit code and output. */
  function hook(dir: string): {code: number; output: string} {
    const lines: string[] = []
    const code = runHookChecks([{newOid: commit(dir), oldOid: '0'.repeat(40), refName: 'refs/heads/x'}], {
      cwd: dir,
      env: {},
      log: (l) => lines.push(l),
      logErr: (l) => lines.push(l),
    })
    return {code, output: lines.join('\n')}
  }

  function configDoc(key: string, value: unknown): Record<string, unknown> {
    return {
      key,
      type: 'config',
      valueType: 'string',
      default: {rules: [{criteria: always, value}]},
      environments: [],
      variants: [],
    }
  }

  it('the hook rejects a config value carrying decryptWith, by name', () => {
    const dir = gitRepo()
    write(dir, 'quonfig.json', {environments: ['production']})
    write(
      dir,
      'configs/db.password.json',
      configDoc('db.password', {type: 'string', value: 'abc--def--ghi', confidential: true, decryptWith: 'enc.key'}),
    )
    const {code, output} = hook(dir)
    expect(code).to.equal(1, output)
    expect(output).to.include('configs/db.password.json')
    expect(output).to.include('decryptWith is no longer supported')
  })

  it('the hook rejects decryptWith inside a weighted value and a non-string decryptWith', () => {
    const dir = gitRepo()
    write(dir, 'quonfig.json', {environments: ['production']})
    write(
      dir,
      'configs/w.json',
      configDoc('w', {
        type: 'weighted_values',
        value: {
          hashByPropertyName: 'user.key',
          weightedValues: [{weight: 1, value: {type: 'string', value: 'x', decryptWith: 7}}],
        },
      }),
    )
    const {code, output} = hook(dir)
    expect(code).to.equal(1, output)
    expect(output).to.include('configs/w.json')
    expect(output).to.include('default rule 0 weighted value 0: decryptWith is no longer supported')
  })

  it('the same document without decryptWith passes the hook (the rejection is the named check)', () => {
    const dir = gitRepo()
    write(dir, 'quonfig.json', {environments: ['production']})
    write(dir, 'configs/db.password.json', configDoc('db.password', {type: 'string', value: 'plain'}))
    const {code, output} = hook(dir)
    expect(code).to.equal(0, output)
  })

  it('src/ names decryptWith only in the verify tombstone', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src')
    const hits: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/decryptwith|decrypt_with/i.test(fs.readFileSync(full, 'utf8')))
          hits.push(path.relative(src, full).split(path.sep).join('/'))
      }
    }

    walk(src)
    expect(hits.sort()).to.deep.equal(['verify/secrets.ts', 'verify/validate.ts'])
  })
})
