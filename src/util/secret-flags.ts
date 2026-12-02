import {Flags} from '@oclif/core'

const secretFlags = (secretDescription: string) => ({
  keyset: Flags.string({
    description:
      'keyset to encrypt a secret to: a QUONFIG_KEYSET* name from quonfig.json. Needed only when the workspace has several and there is no current value to keep the keyset of',
    helpValue: 'QUONFIG_KEYSET_NAME',
  }),
  secret: Flags.boolean({default: false, description: secretDescription}),
})

export type Secret = {
  keyset?: string
  selected: boolean
}

export const parsedSecretFlags = (flags: {keyset?: string; secret: boolean}): Secret => ({
  keyset: flags.keyset,
  selected: flags.secret,
})

export default secretFlags
