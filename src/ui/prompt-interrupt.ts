import type {PromptContext} from './get-string.js'

/** Ctrl-C at a prompt: the command stops, cleans up and exits 130, having written nothing. */
export class PromptInterrupted extends Error {
  constructor() {
    super('Interrupted: nothing was written')
    this.name = 'PromptInterrupted'
  }
}

/**
 * Run a prompt so that Ctrl-C cancels it instead of leaving it pending.
 * @inquirer/prompts closes its readline on Ctrl-C but only rejects at process
 * exit, so the command's `finally` blocks (which remove the workspace
 * snapshot) would never run and the process would end with Node's
 * "unsettled top-level await" (exit 13). Here a Ctrl-C byte on the input
 * aborts the prompt through its AbortSignal, which rejects at once, and the
 * rejection becomes PromptInterrupted.
 */
export async function interruptible<T>(
  run: (context: PromptContext) => Promise<T>,
  input: NodeJS.ReadableStream = process.stdin,
): Promise<T> {
  const controller = new AbortController()
  const onData = (chunk: Buffer | string) => {
    if (String(chunk).includes('\u0003')) controller.abort()
  }

  // Adding a 'data' listener starts reading the stream; remember how it was,
  // so the stream is left exactly so (a paused stdin must not keep the
  // process alive after the command is done).
  const stream = input as {
    isPaused?: () => boolean
    isRaw?: boolean
    isTTY?: boolean
    pause?: () => void
    setRawMode?: (on: boolean) => void
  } & NodeJS.ReadableStream
  const wasPaused = stream.isPaused?.() ?? true
  const wasFlowing = (input as {readableFlowing?: boolean | null}).readableFlowing === true
  const wasRaw = stream.isRaw
  input.on('data', onData)
  try {
    const answer = await run({signal: controller.signal})
    // A prompt that does not take a signal (autocomplete) resolves empty when cancelled.
    if (controller.signal.aborted) throw new PromptInterrupted()
    return answer
  } catch (error) {
    const name = (error as {name?: string})?.name
    if (controller.signal.aborted || name === 'AbortPromptError' || name === 'ExitPromptError') {
      throw new PromptInterrupted()
    }

    throw error
  } finally {
    input.off('data', onData)
    if (stream.isTTY && wasRaw !== undefined && stream.isRaw !== wasRaw) stream.setRawMode?.(wasRaw)
    if ((wasPaused || !wasFlowing) && stream.listenerCount('data') === 0) stream.pause?.()
  }
}
