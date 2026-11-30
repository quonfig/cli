import {PassThrough} from 'node:stream'

import {expect} from 'chai'

import {PromptInterrupted, interruptible} from '../src/ui/prompt-interrupt.js'

// qfg-mol-hle PR 3b (validator R1, D2): Ctrl-C cancels a prompt, and the input
// stream is left as it was found, so a paused stdin never keeps the process alive.
describe('interruptible (qfg-mol-hle)', () => {
  it('leaves a stream that was not being read not flowing afterwards', async () => {
    const input = new PassThrough()
    expect(input.readableFlowing).to.equal(null)
    expect(await interruptible(async () => 'answer', input)).to.equal('answer')
    expect(input.readableFlowing).to.not.equal(true)
  })

  it('leaves a stream that someone else is reading flowing', async () => {
    const input = new PassThrough()
    input.on('data', () => {})
    await interruptible(async () => 'answer', input)
    expect(input.readableFlowing).to.equal(true)
  })

  it('puts raw mode back as it was', async () => {
    const input = new PassThrough() as {
      isRaw?: boolean
      isTTY?: boolean
      setRawMode?: (on: boolean) => void
    } & PassThrough
    input.isTTY = true
    input.isRaw = false
    input.setRawMode = (on: boolean) => {
      input.isRaw = on
    }

    await interruptible(async () => {
      input.setRawMode!(true) // as a prompt does
      return 'x'
    }, input)
    expect(input.isRaw).to.equal(false)
  })

  it('a Ctrl-C byte aborts the prompt and becomes PromptInterrupted', async () => {
    const input = new PassThrough()
    const err = await interruptible(
      ({signal}) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), {name: 'AbortPromptError'})),
          )
          input.write('\u0003')
        }),
      input,
    ).then(
      () => null,
      (error: Error) => error,
    )
    expect(err).to.be.instanceOf(PromptInterrupted)
  })

  it('a prompt that resolves empty after the abort (autocomplete) is still an interrupt', async () => {
    const input = new PassThrough()
    const err = await interruptible(async () => {
      input.write('\u0003')
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
      return null
    }, input).then(
      () => null,
      (error: Error) => error,
    )
    expect(err).to.be.instanceOf(PromptInterrupted)
  })
})
