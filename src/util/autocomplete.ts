// eslint-disable-next-line import/default
import fuzzy from 'fuzzy'
import internalAutocomplete from 'inquirer-autocomplete-standalone'

import {green} from '../util/color.js'

const options = {
  post: '\u001B[0m',
  pre: '\u001B[31m',
}

const unformat = (str: string) => str.replaceAll(options.pre, '').replaceAll(options.post, '')

type Args = {
  message: string
  /** Cancels the prompt (see ui/prompt-interrupt.ts); it then resolves to null. */
  signal?: AbortSignal
  source: (() => string[]) | string[]
}

const autocomplete = async ({message, signal, source}: Args) => {
  try {
    const prompt = internalAutocomplete({
      message: green(message),
      async source(input: string | undefined) {
        const list = typeof source === 'function' ? source() : source

        // eslint-disable-next-line import/no-named-as-default-member
        return fuzzy.filter(input ?? '', list, options).map((el) => ({value: el.string}))
      },
    })
    const cancel = () => (prompt as {cancel?: () => void}).cancel?.()
    if (signal?.aborted) cancel()
    signal?.addEventListener('abort', cancel, {once: true})
    const result = await prompt

    return unformat(result)
  } catch {}

  return null
}

export default autocomplete
