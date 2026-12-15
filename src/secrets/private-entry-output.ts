/**
 * Where a newly minted private entry goes (bead qfg-mol-5l7.2, spec 12
 * "Private entry output", decision 51). Used by `keyset create` and
 * `keyset rotate start`:
 *
 *   - `--private-key-file PATH`: the entry is written to PATH, mode 0600,
 *     and left out of stdout and of --json. The file is created exclusively
 *     (never overwritten, never through a symlink) BEFORE anything is
 *     minted, so an unusable path fails before a commit; the entry is
 *     written only after the commit has landed, and the empty file is
 *     removed when the command fails first.
 *   - otherwise the entry is printed, but only to a terminal. A stdout that
 *     is not a terminal (an agent, CI, a pipe) is refused before anything is
 *     minted or sent, unless `--print-private-key` asks for it.
 *
 * The caller says whether stdout is a terminal; this module reads no
 * global state.
 */
import {Flags} from '@oclif/core'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {formatOfPrivateEntry} from './key-formats.js'

/** A refusal before anything was minted or written. Names flags and the path the operator gave, never a key. */
export class PrivateEntryOutputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrivateEntryOutputError'
  }
}

export const PRIVATE_ENTRY_FLAGS = {
  'print-private-key': Flags.boolean({
    default: false,
    description: 'print the private key entry even when stdout is not a terminal (a pipe, a log, an agent transcript)',
    exclusive: ['private-key-file'],
  }),
  'private-key-file': Flags.string({
    description: 'write the private key entry to this new file (mode 0600; never overwrites) instead of printing it',
    exclusive: ['print-private-key'],
    helpValue: 'PATH',
  }),
}

/** The stderr note when a private entry is printed (--print-private-key) to something that is not a terminal. */
export const PIPE_WARNING =
  'Warning: stdout is not a terminal, so the private key entry went to a pipe or a file. Make sure that is not a log.\n'

export type PrivateEntryChoice = {kind: 'file'; path: string} | {kind: 'print'; toTerminal: boolean}

/**
 * Decide where the private entry goes, or refuse. Call before anything is
 * minted or sent.
 */
export function choosePrivateEntryOutput(options: {
  file?: string
  print: boolean
  stdoutIsTerminal: boolean
}): PrivateEntryChoice {
  if (options.file !== undefined && options.print) {
    throw new PrivateEntryOutputError('pass --private-key-file or --print-private-key, not both')
  }

  if (options.file !== undefined) {
    if (options.file.trim() === '') throw new PrivateEntryOutputError('--private-key-file is empty')
    return {kind: 'file', path: path.resolve(options.file)}
  }

  if (options.stdoutIsTerminal) return {kind: 'print', toTerminal: true}
  if (options.print) return {kind: 'print', toTerminal: false}
  throw new PrivateEntryOutputError(
    'stdout is not a terminal, so the private key entry would land in a pipe, a log or a transcript. ' +
      'Pass --private-key-file PATH to write it to a new file (mode 0600), or --print-private-key to print it anyway; ' +
      'nothing was minted or written',
  )
}

/** An exclusively created, still empty key file. */
export type ReservedKeyFile = {
  /** Remove the file if nothing was written to it yet; harmless after a write or twice. */
  discard(): Promise<void>
  /** The file really is owner-only (0600). False where the system has no such modes (Windows). */
  readonly ownerOnly: boolean
  readonly path: string
  /** Write the private entry and a newline, then close. Refuses anything but a private entry. */
  write(privateEntry: string): Promise<void>
}

// O_NOFOLLOW is absent on Windows; there O_EXCL alone refuses an existing name.
const CREATE_FLAGS =
  // eslint-disable-next-line no-bitwise -- open(2) flags are a bit set
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)

function reserveFailure(file: string, error: unknown): PrivateEntryOutputError {
  const code = (error as NodeJS.ErrnoException)?.code
  const why =
    code === 'EEXIST' || code === 'ELOOP'
      ? `${file} already exists; qfg never overwrites or follows an existing file. Choose a new path`
      : code === 'ENOENT'
        ? `the directory of ${file} does not exist`
        : code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
          ? `${file} cannot be created here (${code})`
          : `${file} cannot be created (${code ?? 'unknown error'})`
  return new PrivateEntryOutputError(`${why}; nothing was minted or written`)
}

/**
 * Create `file` empty, exclusively and with mode 0600, before anything is
 * minted. Fails if the name exists in any form (file, directory, symlink,
 * dangling symlink).
 */
export async function reservePrivateKeyFile(file: string): Promise<ReservedKeyFile> {
  // Refuse any existing name first, a symlink included (lstat does not follow
  // it). On POSIX O_EXCL|O_NOFOLLOW below already refuses these; Windows has
  // no O_NOFOLLOW and would create the target of a dangling symlink.
  let exists = true
  try {
    await fs.promises.lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw reserveFailure(file, error)
    exists = false
  }

  if (exists) throw reserveFailure(file, {code: 'EEXIST'})

  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(file, CREATE_FLAGS, 0o600)
  } catch (error) {
    throw reserveFailure(file, error)
  }

  // The mode given to open() is narrowed by the umask; make it exactly 0600,
  // then read it back: Windows has no owner-only mode and reports 0666.
  let ownerOnly: boolean
  try {
    await handle.chmod(0o600)
    // eslint-disable-next-line no-bitwise -- permission bits
    ownerOnly = ((await handle.stat()).mode & 0o777) === 0o600
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.promises.unlink(file).catch(() => {})
    throw reserveFailure(file, error)
  }

  let state: 'discarded' | 'open' | 'written' = 'open'
  return {
    async discard() {
      if (state !== 'open') return
      state = 'discarded'
      await handle.close().catch(() => {})
      await fs.promises.unlink(file).catch(() => {})
    },
    ownerOnly,
    path: file,
    async write(privateEntry: string) {
      if (state !== 'open') throw new Error('the key file is no longer open')
      // Never echo the value: whatever it is, it is not to be shown.
      if (!formatOfPrivateEntry(privateEntry)) throw new Error('only a private key entry is written to a key file')
      try {
        await handle.writeFile(`${privateEntry}\n`, 'utf8')
        await handle.sync()
      } finally {
        state = 'written'
        await handle.close()
      }
    },
  }
}

/** A handover prepared before minting: where the entry will go, and the reserved file if any. */
export type PrivateEntryHandover = {choice: PrivateEntryChoice; reserved?: ReservedKeyFile}

/**
 * Decide where the private entry goes and, for a file, create it now.
 * Throws PrivateEntryOutputError before anything is minted or sent.
 */
export async function prepareHandover(options: {
  file?: string
  print: boolean
  stdoutIsTerminal: boolean
}): Promise<PrivateEntryHandover> {
  const choice = choosePrivateEntryOutput(options)
  return choice.kind === 'file' ? {choice, reserved: await reservePrivateKeyFile(choice.path)} : {choice}
}

/** The command failed before its commit landed: remove the still empty key file. */
export async function abandonHandover(handover?: PrivateEntryHandover): Promise<void> {
  await handover?.reserved?.discard()
}

/** After the commit could not be handed the key: the text says where the key went wrong, never the key. */
export class HandoverFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HandoverFailedError'
  }
}

export type CompletedHandover = {
  /** The --json member: the entry itself when printed, the file path when written. */
  json: {privateKey: string} | {privateKeyFile: string}
  /** The lines that hand the entry over (or say where it went), for the success text. */
  lines: string[]
  /** Printed to something that is not a terminal (--print-private-key): the caller warns on stderr. */
  toPipe: boolean
}

/**
 * Hand the private entry over, after the commit has landed. For a file,
 * write it now; if that fails the entry is NOT shown anywhere else and
 * HandoverFailedError says so (the caller adds the way back).
 * `shownKeyset` is the full keyset name: these are instructions to copy.
 */
export async function completeHandover(
  handover: PrivateEntryHandover,
  privateEntry: string,
  shownKeyset: string,
): Promise<CompletedHandover> {
  if (handover.choice.kind === 'file') {
    const file = handover.choice.path
    try {
      await handover.reserved!.write(privateEntry)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      throw new HandoverFailedError(
        `the private key entry could not be written to ${file}${code ? ` (${code})` : ''}, ` +
          'so it may be missing or incomplete there and was not shown anywhere else',
      )
    }

    return {
      json: {privateKeyFile: file},
      lines: [
        `Private key entry for ${shownKeyset} written to ${file}${handover.reserved!.ownerOnly ? ' (mode 0600)' : ''}. Quonfig does not keep it.`,
        ...(handover.reserved!.ownerOnly
          ? []
          : [
              'This system does not restrict the file to its owner: other accounts on this machine may be able to read it.',
            ]),
        'Move it into your secret manager now (for example 1Password), then delete the file.',
      ],
      toPipe: false,
    }
  }

  return {
    json: {privateKey: privateEntry},
    lines: [
      `Private key entry for ${shownKeyset}, shown once (Quonfig does not keep it):`,
      '',
      privateEntry,
      '',
      'Store it in your secret manager now (for example 1Password).',
    ],
    toPipe: !handover.choice.toTerminal,
  }
}
