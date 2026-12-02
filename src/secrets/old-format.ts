/**
 * Old-format secrets (a value with `decryptWith`, encrypted with a shared hex
 * key) are no longer read or written by qfg (qfg-8seuf.21). The last release
 * that can convert them to qf1 secrets is 0.14.x (`qfg secret migrate`).
 */
export const OLD_FORMAT_DETAIL =
  'holds an old-format encrypted value (decryptWith), which this version of qfg no longer reads. ' +
  'Convert it to a qf1 secret with qfg 0.14 (`qfg secret migrate`)'

export const oldFormatMessage = (key: string): string => `Config '${key}' ${OLD_FORMAT_DETAIL}.`
