# Changelog

## 0.18.1 - 2026-12-18

- **docs: the bundled agent skill is synced to skills v1.4.1.** `qfg agent install-skill` now writes a skill that says new keysets and rotations mint post-quantum qf2 keys from qfg 0.18.0, lists the minimum SDK and runtime that reads a `qf2:` value, and tells agents to have the human confirm every runtime that reads a keyset is on one before `keyset rotate finish --apply` onto a qf2 key.

## 0.18.0 - 2026-12-17

- **feat(secrets): qfg reads and writes qf2 (X-Wing, post-quantum) secrets.** A `qf2:<KEYSET>:<fp>:...` value is decrypted with a `qf2-priv-` entry in the keyset's env var, looked up by keyset, format and fingerprint. A keyset may hold qf1 and qf2 keys side by side. `qfg secret set` (`create --secret`, `set-default --secret`) encrypts in the format of the keyset's write key. Errors use the same classes as the SDKs. (qfg-71so0.9)
- **feat(secrets): `qfg keyset create` and `qfg keyset rotate start` always mint a qf2 key.** There is no flag for qf1. Help, the success text and `--json` (`format`) say so; the private entry starts `qf2-priv-`. (qfg-71so0.9)
- **feat(secrets): `qfg keyset rotate finish` re-encrypts qf1 values to a qf2 key.** When the new key is qf2 it prints the minimum reader of each SDK and the runtime it needs: `@quonfig/node` 3.1.0 (Node 24.7+), `github.com/quonfig/sdk-go/v3` v3.1.0 (built with Go 1.24+), `quonfig` on PyPI 4.1.0 (cryptography 50+ on an OpenSSL with ML-KEM), `quonfig` on RubyGems 3.1.0 (openssl gem 4.1+ on OpenSSL 3.5+), `com.quonfig:sdk-java` 3.1.0 (a JDK with ML-KEM-768: Java 24+ or a 17/21 backport) and `Quonfig.Sdk` 3.1.0 (any supported .NET). `--json` adds `newFormat`. A finish onto a qf2 key cannot be undone for a runtime on an older SDK: its help says so. A value on the keyset in a format qfg cannot read now stops the finish instead of being skipped. (qfg-71so0.9)
- **feat(secrets): `qfg keyset status` shows each key's format** (`qf1` or `qf2`; `format` in `--json`), and names a qf2 entry in the env var that this Node cannot use. (qfg-71so0.9)
- **feat(verify): `qfg verify` and the Gitea push hook accept qf2.** `qf2-pub-` entries in `quonfig.json` and `qf2:` values in `secrets/` are checked (a qf2 payload must be at least 1136 bytes); a `qf2:` value outside `secrets/` is still refused. (qfg-71so0.9)
- **qf2 needs Node 24.7 or later.** The cli still installs on Node 20.9+, and qf1 keeps working everywhere. On a Node without ML-KEM (probed at runtime), reading, writing or minting qf2 fails with `qf2 unsupported_runtime: ...; this needs Node 24.7 or later` and writes nothing. (qfg-71so0.9)
- **fix(secrets): change-request views show a qf2 value as `[encrypted]`, and server error text is scrubbed of any `qf<N>:` value.** (qfg-71so0.9)

**Upgrading:** anyone who creates or rotates a keyset with qfg 0.18.0 gets a qf2 key, and after `rotate finish` every value on that keyset is qf2. Every service that reads the keyset must first be on one of the SDK versions above, with its runtime; an older SDK cannot read any qf2 value. Existing qf1 keysets keep working unchanged until you rotate them.

## 0.17.0 - 2026-12-16

- **docs: `qfg secret --help` points at `qfg keyset`.** The `secret` topic now only holds the old, hidden command names, so its help says to use `qfg keyset` and how to write a secret.
- **docs: the bundled agent skill is synced to skills v1.4.0.** `qfg agent install-skill` now writes a skill that uses the `qfg keyset` commands, tells agents to pass `--private-key-file` (never `--print-private-key`) to `keyset create` and `keyset rotate start`, and covers rotating a secret and rotating a keyset. (qfg-mol-5l7.5)
- **feat(secrets): keyset commands move to `qfg keyset`.** `qfg keyset create <KEYSET>` and `qfg keyset status` replace `qfg secret create-keyset` and `qfg secret status` (spec decision 51). The old names still run, hidden from help listings, and print one line to stderr, also under `--json`: `Warning: "qfg secret create-keyset" is deprecated; use "qfg keyset create" instead.` Hints and errors that named the old commands (or the never-built `qfg secret add-key`) now name the new ones. The commit message of a keyset create is unchanged (`qfg: secret create-keyset <KEYSET> with key <fp>`). (qfg-mol-5l7.2)
- **BREAKING (secrets): a private key is no longer printed to a pipe by default.** `keyset create` (and its old name) prints the new private key entry only when stdout is a terminal. When stdout is not a terminal (an agent, CI, `| tee`), it refuses before minting a key or sending any request, unless you pass `--print-private-key` (the old behaviour, including `privateKey` in `--json`) or `--private-key-file PATH`. `--private-key-file` writes the entry to a new file with mode 0600 (it never overwrites and never follows a symlink, and the file is created before anything is minted, so a bad path fails first), leaves it out of stdout and `--json` (which returns `privateKeyFile` instead), and removes the empty file if the command fails before its commit lands. The two flags are mutually exclusive. (qfg-mol-5l7.2)
- **feat(secrets): `qfg keyset rotate start <KEYSET>` and `qfg keyset rotate abort <KEYSET>`.** `rotate start` mints a key whose fingerprint differs from the keyset's current key, appends its public key to the end of `publicKeys` in one commit (the write key stays first), hands over the private entry under the same rules as `keyset create`, and prints the next steps: put the new entry beside the old one in the keyset's env var on every runtime that reads it, deploy, then `qfg keyset rotate finish`. It refuses a keyset that does not exist and a rotation already in progress. `rotate abort` removes the pending (second) key in one commit, and refuses while any value in `secrets/` is encrypted to it (it names the count). Both need an admin, like any change to `quonfig.json`. When the server refuses a `keyset create`, `rotate start` or `rotate abort` write (or qfg refuses it before sending), the error now says nothing was written. (qfg-mol-5l7.2)
- **feat(secrets): `qfg keyset rotate finish <KEYSET> [--apply]`.** Finishes a rotation started with `rotate start`: it needs exactly two public keys and this machine's env var for the keyset holding the private entries of both (it refuses otherwise, naming the fingerprint it lacks). It decrypts every value in `secrets/` on the old key (default and environment rules, targeting and fallback), re-encrypts each to the new key with a fresh ephemeral key, checks each new value decrypts to the same plaintext, and sets `publicKeys` to exactly `[new key]`, in ONE commit (`qfg: keyset rotate finish <KEYSET>: re-encrypt <n> values from key <old> to <new>, now the only key`). Values on other keysets and values already on the new key are untouched, and every other byte of each document is kept. If any value on the keyset cannot be decrypted, it writes nothing and lists each one by key, scope, rule and reason. Without `--apply` it is a dry run that does all of this in memory, including every check the write itself makes, and writes nothing, so a clean dry run is not refused locally by `--apply`. On success it says `No secret's value was changed.` and when each kind of runtime may drop the old private entry; to undo while the old entry is still held, run `qfg pull`, `git revert` the commit and `qfg push` in a local copy of the workspace (the undo takes effect only once pushed). `--json` gives `commitSha`, `keyset`, `oldFingerprint`, `newFingerprint`, `valuesRewrapped`, `filesChanged` and `dryRun`. If the workspace changed while it ran, nothing is written and it says to run it again. Needs an admin. (qfg-mol-5l7.3)
- **feat(secrets): `qfg keyset status` shows a rotation in progress.** A keyset with more than one public key gets a `rotation in progress: write key <fp>, pending key <fp>` line and the next step; `--json` adds `rotation: {current, pending: [...]}` to each keyset (`null` when it has one key). (qfg-mol-5l7.2)

## 0.16.1 - 2026-12-15

- **deps: `@quonfig/node` upgraded from 1.10 to 3.0.** No command changes behavior: qfg uses only the SDK's untyped `get()` and raw reads, and `qfg run` still decrypts secrets itself. The cli now evaluates with the same SDK version customers run.
- **docs: the bundled agent skill is synced to skills v1.3.2.** Its Node page now says typed getters take a default (`getNumber(key, contexts?, default?)`), as they have since `@quonfig/node` 2.0, and it picks up v1.3.1's rollout and log-level notes.

## 0.16.0 - 2026-12-10

- **feat(secrets): a keyset env var may hold a private key of a newer secret format.** An entry such as `qf2-priv-...` (any `qfN-priv-` with N of 2 or more) in `QUONFIG_KEYSET`, `QUONFIG_KEYSET_PROD`, ... is skipped instead of failing the whole keyset. qfg prints one warning to stderr naming the keyset, the entry's position and its version (never the key), and `qfg secret status` shows it as `entry N is a future-version key (qf2), ignored`. A keyset that holds only such entries reads as holding no qf1 keys, so a qf1 value on it fails with "key not held", not "keyset invalid". Every other bad entry (a malformed `qf1-priv-`, `qf0-priv-`, upper case, a public key, whitespace inside, `;` separators) still makes the keyset invalid. This is the first qfg release that is safe to run with a qf2 key in a keyset env var. (qfg-0wbpl.2)

- **remove(secrets): the last of the old secret format (`decryptWith`).** No Quonfig service or workspace holds it any more. (qfg-8seuf.29.2)
  - `qfg get` and `qfg run` no longer recognise an old-format value to refuse it with a pointer to qfg 0.14.
  - `qfg set-default` no longer checks for old-format values in `configs/` (and in a change request's copy with `--cr`) or refuses them; its help no longer describes that refusal. A secret write on a key that is a config is refused as "is a config" like any other.
  - `qfg set-default --secret` and `qfg delete <secret>` no longer mention a `configs/` copy of the key ("transition twin"): the push hook does not allow one.
  - `qfg secret status` no longer counts old-format values in `configs/`; the `oldFormat` member is gone from its `--json` report.
  - `qfg info`, `qfg cr show` and other masked views no longer special-case `decryptWith`: a confidential value is redacted as confidential, and a qf1 value as encrypted.
  - `qfg migrate` from Launch no longer rewrites `decryptWith` key references.
  - Kept on purpose, permanently: `qfg verify` and the Gitea push hook still reject `decryptWith` anywhere in a config or secret, by name, because qfg 0.14 and older can still write it.

## 0.15.1 - 2026-12-03

- **fix(verify): a log level may roll out without stored variants.** `qfg verify` and the push hook now accept a `weighted_values` rule on a log level whose `variants` is empty, the same way they accept one on a bool: the six levels (TRACE, DEBUG, INFO, WARN, ERROR, FATAL) are its implicit variants in the app. Each rollout entry must still be a legal log level. A rollout on any other value type still needs stored variants. (qfg-o0t7j)

- **fix(verify, set-rollout): `hashByPropertyName` is optional with no default.** Absent (or `""`) means a fresh random draw on every evaluation, as every SDK already treats it. The verify schema no longer fills in `user.key`, the published stored-config JSON schema no longer advertises a `user.key` default, and `qfg set-rollout` re-ramping a rollout that has no `hashByPropertyName` keeps it absent instead of making it sticky on `user.key`. A brand-new rollout still defaults to `user.key`. (qfg-o0t7j)

## 0.15.0 - 2026-12-03

- **BREAKING (secrets): the old secret format is gone.** Removed with qfg-8seuf.21, after every Quonfig service reads qf1 secrets from `secrets/`:
  - `qfg generate-new-hex-key` is removed. qf1 keysets are created with `qfg secret create-keyset`.
  - `--secret-key-name` is removed from `qfg create` and `qfg set-default` (it was deprecated in 0.14.0). Passing it is now an unknown-flag error.
  - `qfg secret migrate` is removed. To convert old-format values to qf1 secrets, use qfg 0.14.
  - `qfg get` and `qfg run` no longer decrypt old-format values (`decryptWith`) with a hex key from an env var. They refuse such a value with an error that points at qfg 0.14's `qfg secret migrate`, and never print its ciphertext.
  - `qfg verify` and the push hook reject `decryptWith` anywhere in a config, and the temporary exception that let `configs/<key>.json` and `secrets/<key>.json` share a key is removed. A workspace that still holds old-format values fails verification until they are converted and the `configs/` copies are deleted.
  - `qfg serve` no longer passes `decryptWith` through in evaluation results.

## 0.14.0 - 2026-11-30

- **BREAKING (secrets): `--secret` writes the new qf1 format.** `qfg create --secret` and `qfg set-default` on a secret encrypt the value locally to a keyset's public key from `quonfig.json` and commit `secrets/<key>.json` in one push. No private key is needed to write. Old-format values (`decryptWith` + `quonfig.secrets.encryption.key`) are no longer written. `set-default` on a key that still holds old-format values is refused until it is migrated with `qfg secret migrate`. Change requests cannot carry secrets yet, so `--propose` and `--cr` are refused for a secret, including `qfg delete <secret> --propose`. `create --secret --json` now returns `{key, path, scope, commitSha, keysetSource, value}`, where `value` is the redacted summary with `keyset` and `keyFingerprint`. (qfg-mol-hle)

- **feat(secrets): `--keyset QUONFIG_KEYSET_<NAME>`** chooses the keyset to encrypt to. It is needed only when the workspace has several keysets and there is no current value whose keyset to keep. Interactively, a prompt lists the keysets and whether this machine can read each. Moving a value to another keyset prints a notice. (qfg-mol-hle)

- **feat(secrets): qf1 reads.** `qfg get` shows a secret redacted, with its keyset and key fingerprint (`[encrypted QUONFIG_KEYSET_PROD/9c1e2f3a *****3fa9c, 51 chars, ends …a1b2]`), and with `not readable here: <reason>` when this machine lacks the key. `--reveal` decrypts with the private key in the keyset's env var (`QUONFIG_KEYSET`, `QUONFIG_KEYSET_PROD`, ...). `qfg run` decrypts secrets locally in both modes and fails before starting the child if one cannot be read; it never passes ciphertext on as a value. `qfg info` and change-request views show qf1 values redacted. `--verbose` prints the API response as stored, so a qf1 value appears there as its full ciphertext, never as plaintext. Old-format values still decrypt the old way. (qfg-mol-hle)

- **feat(secrets): the secret family everywhere else.** `qfg list --secrets` filters to secrets (values are never listed). `qfg delete <secret>` deletes `secrets/<key>.json` in one commit after the usual confirmation; an old-format `configs/` copy of the key is left in place and the command says so. `set-rollout` refuses a secret (secrets have no weighted values). `qfg serve` never returns a secret, `qfg generate` never types one, and `qfg init`, the push summary and `qfg migrate` know the `secrets/` directory. (qfg-mol-hle)

- **deprecate(secrets): `--secret-key-name`.** qf1 secrets are encrypted to a keyset, not to a named key config. With `--secret` the flag is an error; without it, a note says it no longer applies. (qfg-mol-hle)

- **notice(secrets): minimum SDK versions.** Backend SDKs read qf1 secrets only from a minimum version; an older SDK returns the encrypted text as the value. The first secret written to a workspace prints this notice with the versions page: https://docs.quonfig.com/docs/explanations/features/secret-management (qfg-mol-hle)

- **fix(verify): keyset names in error texts follow the cross-SDK rule.** An invalid keyset name is never echoed, only its length and the pattern `^QUONFIG_KEYSET(_[A-Z0-9]+)*$`; a valid name is cut to 64 characters plus `...`. This covers `qfg verify`, the push hook and every CLI message. What is accepted or rejected does not change. (qfg-mol-hle)

- **feat(secrets): `qfg secret migrate`.** A one-off move of old-format secrets to qf1, side by side. For each config in `configs/` holding `decryptWith` values, it decrypts each value with the old key on this machine and encrypts it to the first public key of a keyset in `quonfig.json`, writing `secrets/<key>.json` with the same rules, criteria and environments. The `configs/` copy stays in place. `--map OLD_ENV_VAR=QUONFIG_KEYSET_NAME` says which keyset the values opened by each old key go to (repeat it per old key); only env vars named in `--map` are read. `--plain-keyset QUONFIG_KEYSET_NAME` takes the plaintext values that sit beside encrypted ones in a secret config. No private key of a keyset is needed. Without `--apply` it is a dry run that prints the plan: each value's key, scope, rule, old key env var, and the keyset and key fingerprint it moves to. With `--apply` it writes one commit that only adds `secrets/` files, and any value it cannot move refuses the whole run. Later, once every service reads `secrets/`, `--cleanup --apply` deletes the `configs/` copies that have a `secrets/` twin, and the old encryption key config, in one commit. It refuses while any twin is missing or does not hold a qf1 value at every rule of its `configs/` copy; given the same `--map`, it also decrypts both copies where this machine holds the keys and refuses any value that differs, and says which checks it skipped. A key config another value still names is kept. It never prints a value or a key. (qfg-8seuf.6)

- **feat(secrets): `qfg secret create-keyset <KEYSET_ENV_VAR>`.** Mints an X25519 key pair on this machine and adds the keyset with its public key to `quonfig.json` (`secrets.keysets.<KEYSET>.publicKeys`) in one commit. Changing `quonfig.json` needs an admin; a refused push says so. An existing keyset is refused, and so is a `quonfig.json` not in the two-space layout Quonfig writes, so nothing but the keyset changes. Only after the commit lands, the private key entry (`qf1-priv-...`) is printed once to stdout, with what to do with it; it is never written to disk, logs, stderr, the commit or an error, and nothing is printed when the write fails. A warning goes to stderr when stdout is not a terminal, with or without `--json`. `--json` returns `{keyset, fingerprint, publicKey, privateKey, commitSha}`. (qfg-mol-5l7.1)

- **feat(secrets): `qfg secret status`.** For each keyset in `quonfig.json`: its keys by fingerprint (the first is the write key), whether this machine's env var for the keyset holds each one (or is unset or cannot be parsed, naming the bad entry by position only), and how many `secrets/` values sit on each key, read from the qf1 header without decrypting. It flags values on a keyset or key `quonfig.json` does not list, values that are not valid qf1, and values not on the write key, and counts the old-format `decryptWith` values still in `configs/`. It never prints a private key, env var content or a value. `--json` returns the report. (qfg-mol-5l7.1)

## 0.13.0 - 2026-11-23

- **feat(auth): `QUONFIG_WORKSPACE` is optional with `QUONFIG_API_KEY`.** An API key belongs to one workspace, so the CLI now asks Quonfig which one and uses it. `--workspace`, `QUONFIG_WORKSPACE` and a `quonfig.json` pin still win, and none of them triggers the lookup. This covers API commands, `qfg run`, `qfg generate`, `qfg pull`, `qfg push`, `qfg sync` and `qfg workspace bootstrap`. A rejected key now says the key was rejected instead of asking for a workspace. (qfg-oscj0.8)

- **fix(workspace): `qfg workspace` with an API key accepts `<org>/<workspace>`.** It asked for a bare `<workspace-slug>` and matched only bare slugs. It now lists workspaces as `<org>/<workspace>`; bare slugs still match. (qfg-j0j8v)

## 0.12.1 - 2026-11-22

- **fix(activity): `qfg activity feed` and `qfg activity history` show the environment of each change line.** Each line is printed as `<environment>: <change>`, for example `staging: - everyone gets false`, without the leading `- ` bullet. The first line of a created, deleted or restored entry is its header and has no prefix. Quonfig's activity messages are becoming redline-style lines that do not name their environment in the text, so without this the output would not say which environment changed. (qfg-yuyck.22)

## 0.12.0 - 2026-11-19

- **feat(cr): propose without a clone.** `set-default`, `set-rollout`, `log-level`, `create` and `delete` take `--propose` (plus `--title` / `--description`). The change becomes a change request instead of going live. `--cr <n>` adds the change to open request #n. The output names the request, its link, the masked summary and `NOT LIVE`. `--json` returns `{proposed: true, applied: false, changeRequest}`. A proposed create can't carry `--secret`, `--confidential` or `--env-var`, so the command refuses before sending anything. (qfg-5bjew.37)

- **feat(cr): `qfg push --propose` works on a bare path.** Changed and deleted flag, config and log-level files are proposed without a clone. New files, segments and schemas are refused before anything is sent. (qfg-5bjew.37)

- **feat(cr): `qfg cr wait <n|branch>`.** Waits until the request is merged (exit 0) or closed (exit 2). A request blocked by a conflict with main exits 4 and prints the fix. A timeout exits 124. Options: `--timeout` and `--interval`. (qfg-5bjew.37)

- **feat(push, set-default, set-rollout, log-level, create, delete): a refused live write says how to propose it.** After the server's message, the CLI prints the same command with `--propose`. `--json` adds `proposable: true` and `proposeCommand`. (qfg-5bjew.37)

- **feat(cr): `qfg cr show` for requests Quonfig built on a `cr/<n>` branch.** It shows how the request was built, how to add more changes (`--cr <n>` or the MCP tool), and the fix when a conflict blocks it. (qfg-5bjew.39)

- **fix(cr): `cr show`, `cr merge` and `cr wait` mask secrets.** Encrypted values show as `[encrypted]` (`[encrypted, changed]` when changed), and confidential values are redacted as on the web review page. This covers text output and `--json`. Before, `cr show` printed raw ciphertext. (qfg-5bjew.48)

- **fix(pull): git stops on flag files edited on both sides.** `qfg pull`, `qfg sync` and `qfg workspace bootstrap` add `*.json -merge` to the clone's `.git/info/attributes`. Before, a line merge could silently mix main's edit with a branch's edit inside one flag file. Nothing is committed, so the storage format is unchanged. `qfg pull --help` explains how to resolve these. (qfg-5bjew.28)

- **fix(pull): no false pin warning with an API key.** With `QUONFIG_API_KEY` and `QUONFIG_WORKSPACE=org/slug`, `qfg pull` no longer warns that the pin does not match `/<slug>`. (qfg-5bjew.46)

- **fix(cr): `qfg cr --help` has its own topic description**, instead of borrowing `cr close`'s. (qfg-5bjew.27)

- **chore(agent): `qfg agent install-skill` writes skill 1.3.0**, which covers change requests, including proposing without a clone. (qfg-5bjew.19, qfg-5bjew.40)

## 0.11.0 - 2026-11-16

- **feat(cr): change requests from a clone.** On a branch other than `main`, `qfg push --propose [--title] [--description]` pushes the branch and opens a change request, or updates the one already open for it. It prints the request number and link, and says the change is not live until someone with rights merges it. `--propose` on `main` refuses and prints the git commands to move your unpushed commits to a branch. A plain push to a branch with an open request says it updated that request. (qfg-5bjew.17)

- **feat(cr): `qfg cr list`, `qfg cr show <n>`, `qfg cr merge <n>` and `qfg cr close <n>`**, all with `--json`. `show` leads with the computed diff and any conflicts with `main`. `merge` shows what will land, asks to confirm, and refuses if the request changed since it was shown. (qfg-5bjew.17)

- **feat(push): a refused push to `main` says how to propose instead.** After the unchanged denial lines, the CLI prints how to push to a branch and run `qfg push --propose`. `--json` adds `proposable: true`. (qfg-5bjew.17)

- **fix(push): branch pushes.** A branch that ran `git merge origin/main` no longer re-uploads main's objects. A refused branch push shows the server's reason (for example: merge `origin/main` and push again, or only the proposer can push to this branch) instead of "Run `qfg pull` and retry". The summary names the branch, and "Pushed N commit(s)" counts only the commits not on `origin/main`. Pushes to `main` are unchanged. (qfg-5bjew.9, qfg-5bjew.24)

- **fix(set-default): a 403 prints the server's message.** (qfg-5bjew.17)

- **docs: `qfg pull --help` and `qfg create --help`** explain that `main` is append-only, how to update a branch with `git merge origin/main` and `qfg push`, and that rewriting a branch is not supported yet. (qfg-5bjew.9)

## 0.10.0 - 2026-11-12

- **fix(set-rollout): re-running `qfg set-rollout` keeps the rollout's sticky property (behavior change).** `--hash-by` defaulted to `user.key` and was always written, so changing the percentage on a rollout that bucketed on another property (such as `organization.key`), or on a non-sticky one, reset it to `user.key` and reshuffled every user. Without `--hash-by`, the existing rollout's property is now kept; a new rollout still defaults to `user.key`. `--hash-by ""` authors a non-sticky split. `--json` `hashByPropertyName` reports the value written. (qfg-cs4vu)

- **fix(schema): updating a protected schema without `--protected` keeps it protected (behavior change).** The CLI sent `protected: false` whenever `--protected` was omitted, which moved a protected schema to standard storage (or was refused without protected edit access). An update now leaves the storage alone unless you pass `--protected` or the new `--no-protected`. A new schema is still standard unless you pass `--protected`. (qfg-2o7ms)

- **fix(generate): configs bound to a schema in `schemas-protected/` get their schema-derived type.** `qfg generate` read only `schemas/`. (qfg-s2afr)

- **fix(migrate): Flagsmith `ANY` segment rules are migrated instead of dropped (behavior change).** The Flagsmith dashboard saves each segment as an `ALL` rule wrapping one `ANY` rule per block, and the converter dropped every `ANY` rule, so those segments migrated matching no one. They now convert as Flagsmith evaluates them: each OR becomes its own Quonfig segment rule, and rules (including top-level ones, which were wrongly ORed) are ANDed. A segment with a `NONE` rule or an unsupported condition (`MODULO`, `PERCENTAGE_SPLIT`) migrates matching no one, with a note in the migration report, instead of with that piece silently removed. Re-run the migration to pick up the fixed segments. (qfg-ug6kd)

- **fix(migrate): `--from flagsmith` requires `--project`, as documented (behavior change).** It silently fell back to project ID 1, which migrated the wrong project or failed with an unexplained 404. It now exits with an error unless `--project` or `FLAGSMITH_PROJECT_ID` is set, and rejects a non-numeric ID. (qfg-ug6kd)

- **feat(sdk-key): `qfg sdk-key list` shows a NAME column**, as the 0.8.0 entry described. Keys created before names were stored show `-`. (qfg-70utk)

- **chore: help text and messages match current behavior.** `qfg migrate --help` lists all three sources with their guides, and its examples no longer use the deprecated `--api-key`. `qfg serve --help` gives the real datadir order (`QUONFIG_DIR` first) and says `--cors-origin` is recommended, not required, off loopback. The bad-`QUONFIG_API_KEY` error points at Environments & Keys → CLI & API keys. `MIGRATION_REPORT.md` names the actual source in its duplicate-key section. `qfg init` sample files carry `$schema`. `qfg migrate status` no longer suggests `qfg migrate my-code`. (qfg-70utk)

## 0.9.0 - 2026-11-09

- **feat(local-workspace): commands that write to a hosted workspace refuse to run inside a local-only workspace (breaking).** `create`, `delete`, `set-default`, `set-rollout`, `log-level`, `override` and `activity:restore` write to the workspace of your login profile, not to the files in the directory you run them from. Inside a workspace made by `qfg init` (its `quonfig.json` has no `"workspace"` pin), the write used to land in whatever hosted workspace was the profile default, and the local files did not change. Now these commands exit 1 and tell you to edit the JSON files and run `qfg verify`. **Scripts that run one of these commands from inside an unpinned workspace on purpose now fail.** To write to a hosted workspace from there, pass `--workspace <org>/<workspace>` (or `--profile`), or set `QUONFIG_WORKSPACE`. Outside a local workspace, or inside one pinned to a hosted workspace, nothing changes.

- **feat(create): the success line names the target workspace.** For example `Created boolean flag: my.flag in acme/web`. `--json` output is unchanged.

## 0.8.0 - 2026-11-02

- **feat(sdk-key): `qfg sdk-key create` takes a required `--name` / `-n` (breaking).** Keys created from the CLI used to get an auto-generated name. Now the name you pass is stored on the key and shown by `qfg sdk-key list`, in the create output, and as `name` in `--json`. Leading and trailing spaces are trimmed, and a blank name is an error. **Scripts that run `qfg sdk-key create` without `--name` now fail with "Missing required flag".** Add `--name "<what uses this key>"` to them.

## 0.7.0 - 2026-11-02

- **feat(cleanup): `qfg cleanup list --all` finds cleanup candidates across every flag and config (minor).** Without `--all` the command still lists only flags marked ready for cleanup. With it, every flag and config in the workspace is listed, marked or not, with eval counts (24h / 2d / 7d / 30d), the last eval date, and new `KIND` and `MARKED` columns, sorted quiet-first and oldest-first. `--environment <name>` counts evals in one environment; an unknown name is an error rather than an empty, all-quiet list. `--json` rows gain `kind`, `ready_for_cleanup` and `per_environment`. The command now makes one request for the whole workspace instead of one per environment, and errors if eval data is unavailable instead of reporting everything as quiet. `LAST_EVAL` `-` means no evals in the last 90 days. (qfg-1nyzs.2)

## 0.6.0 - 2026-10-30

- **feat(environments): `qfg environments` (alias `qfg envs`) lists the environment names in your workspace (minor).** Commands that take `--environment` need an exact name, and there was no CLI way to find one, so agents guessed `production`. The command prints each name, marks protected ones, and reminds you that `"[Default]"` names the inherited default rules; `--json` prints `{environments: [{id, name, protected}]}`. (qfg-r3a47)

- **fix(secrets): `qfg info --json` no longer prints a confidential targeting override in the clear.** A confidential (unencrypted) value served by an environment's targeting rule appeared verbatim in `values.<env>.override`. It is now the redacted form, the same as the default value. (qfg-r3a47)

- **fix(set-default): an update to a confidential key stays confidential (behavior change).** `set-default` auto-detected encryption but not `confidential`, so updating a confidential key without `--confidential` silently stored the new value in the clear. It is now kept confidential, with a note on stderr; pass `--no-confidential` to store it in the clear on purpose. Encryption is also auto-detected from per-environment rules, not only the default rules, so a key encrypted in one environment is not written in the clear there. (qfg-r3a47)

- **fix(info): secrets and env-var values render readably.** A value provided by an env var shows as `` `MY_API_KEY` via ENV `` (it showed `[object Object]` or `[confidential]`). Encrypted and confidential values show the redacted fingerprint, such as `[encrypted *****ee2d9]`, for the default and for each environment whose fallback is a secret (they showed `[encrypted]` / `[see rules]`), so you can confirm a rotation landed per environment. The `[Default]` URL in `--json` no longer ends in `?environment=undefined`. (qfg-r3a47)

- **fix(ui): confirmation prompts read `(y/N)` and default to no.** `set-default` and `set-rollout` prompts use a raw-mode prompt, so a stray `^D` no longer appears before the success line in a terminal, and pressing Enter alone declines. `--confirm` is unchanged. (qfg-r3a47)

- **test: a secret leak matrix runs `create`, `set-default`, `get` and `info` in text, `--json` and `--verbose` mode and fails if any secret or confidential plaintext reaches stdout or stderr.** (qfg-r3a47)

## 0.5.0 - 2026-10-29

- **feat(secrets): secrets stay out of terminals, logs and agent transcripts (minor; one behavior change).** No command prints a secret's plaintext anymore. `create --secret` and `set-default --secret` (including the confirm prompt, the auto-detected-encryption path and `--confidential`) show a redacted form instead, such as `[encrypted *****31118, 37 chars, ends …abcd]`. The `*****abcde` fingerprint is the same one SDK telemetry reports, and the last 4 characters appear only for values of 12 or more characters. In `--json` the value is replaced by `{redacted, encrypted, fingerprint, length, last4?}`. **Behavior change:** `qfg get <secret>` prints the redacted form by default; pass `--reveal` to print the plaintext (scripts using `$(qfg get secret)` need `--reveal`, or use `qfg run`). New `--value-stdin` and `--value-from-env <VAR>` on `create` and `set-default` keep the value out of argv and shell history. `create --secret` implies `--type string` (secrets are string-only; store JSON as a string secret), and the interactive menu no longer asks for a type. Secret value prompts are masked. `set-default --secret` on a non-string config gives a clear error instead of a bare 422. Also closed: `--verbose` dumps, `info --json`, coercion errors and oclif parse/unexpected-argument errors no longer echo confidential values. The bundled agent skill gains secrets guidance. `qfg history` still shows confidential (non-encrypted) diffs from the server; tracked as qfg-7usey. (qfg-38lp)

- **feat(verify): `qfg verify`, `qfg push`, `qfg migrate --push` and the Git server's pre-receive hook reject a regex outside "Quonfig regex v1" (minor).** A `PROP_MATCHES` / `PROP_DOES_NOT_MATCH` pattern is compiled by a different regex engine in each SDK, so a pattern outside the shared subset silently never matched in some SDKs, matched different strings in others (`\d` and `\w` match Unicode digits and letters in python and .NET only), or could take exponential time (`(a+)+$` in node, python and java). The value must now be `{"type": "string"}` and the pattern must be in Quonfig regex v1: literals, `.`, `^ $`, `|`, `( )` and `(?: )`, `* + ?` and `{n} {n,} {n,m}` up to 1000 (optionally lazy), `[...]` / `[^...]` with literals and ranges, and the escapes `\` + ASCII punctuation other than `_`, `\t \n \r \f` and `\xHH` from `\x00` to `\x7F`. Lookaround, named groups, inline flags such as `(?i)`, backreferences, possessive quantifiers, POSIX classes, `\d \w \s \b`, and `\_`, `\v` and `\x80`-`\xFF` (read differently by .NET, java and ruby; write `_`, `\x0B` or the character itself) are rejected, as are a quantified group that contains a quantifier or `|`, more than 2 unbounded quantifiers, and patterns over 256 characters. Each error names the rule's path, the reason and a fix-it hint (for `\d`: use `[0-9]`, `[A-Za-z0-9_]` or `[ \t\r\n\f\x0B]`) and links the docs. The dialect is the integration-test-data fixture `tests/regex/dialect.yaml` (tag v2026.10.22.1), and `src/verify/regex-dialect.ts` is tested against every row of it. A scan of every production workspace found no stored regex rule. `qfg migrate` from LaunchDarkly or Flagsmith now drops a rule whose pattern is outside the dialect and lists it under skipped rules with the reason, instead of writing a file that cannot be pushed; a multi-pattern LaunchDarkly clause is only joined into one alternation when the result is in the dialect. `qfg config-schema` documents the dialect. The hook picks this up when the Quonfig Git server is rebuilt from this repository. (qfg-ktkr.2, qfg-ktkr.7)

- **fix(migrate): `qfg migrate --from launchdarkly` keeps every pattern of a multi-value `matches` clause (minor).** LaunchDarkly ORs a `matches` clause's values (it matches when any pattern matches); the migrator kept only the first pattern, so the imported rule silently matched fewer contexts. The patterns are now joined into one alternation, `(?:a)|(?:b)`, when the result stays inside the Quonfig regex v1 safety caps (at most 256 characters and 2 unbounded quantifiers). When it would not, a positive clause becomes one rule per pattern (same value, so first-match-wins is the OR) and a negated clause becomes one `PROP_DOES_NOT_MATCH` per pattern ANDed in the same rule; a rule that would fan out into more than 16 rules is dropped and reported. Applies to flag and segment rules in new migrations; workspaces you already migrated are not rewritten. (qfg-ktkr.6)

- **feat(migrate): `qfg migrate --from launchdarkly` keeps LaunchDarkly's missing-attribute behavior on negated clauses (minor).** LaunchDarkly never matches a context that lacks the clause's attribute, even for a negated clause ("role is not one of admin" does not match a user with no `role`). Quonfig's negated operators do match a missing attribute, and keep doing so. So every negated property clause the migrator translates (`in`, `contains`, `startsWith`, `endsWith`, `matches` with `negate: true`, in flag and segment rules) now gets an `IS_PRESENT` criterion on the same property ANDed in front of the negated criterion: `user.role IS_PRESENT AND user.role PROP_IS_NOT_ONE_OF [admin]`. Without it, a migrated rule matched every context missing the attribute. Negated segment matches (`NOT_IN_SEG`) have no property and are unchanged. This applies to new migrations, with or without `--push`; workspaces you already migrated are not rewritten. Re-running a migration into an existing workspace writes the guarded rules for the flags it re-imports. (qfg-goi1.5.10)

## 0.4.0 - 2026-10-12

- **feat(verify): `qfg verify` and the Git server's pre-receive hook check the value of every date, version and int-range rule.** A value no SDK can evaluate used to be accepted and then never matched, silently, and some SDKs matched it anyway. Now a push is rejected with the rule's path and the expected format when: a `PROP_BEFORE` / `PROP_AFTER` value is not epoch milliseconds (a number or an all-digit string) or an RFC3339 timestamp with `Z` or an offset (`"2025-01-01"`, `"2025-01-01T00:00:00"` and free-form dates are rejected); a `PROP_SEMVER_*` value is not a SemVer 2.0 version or an abbreviated `4` / `4.1` (`"v4.0.0"` is rejected); an `IN_INT_RANGE` value is not `{"start": int, "end": int}` with at least one bound (`{min, max}` is rejected). These are the shapes every Quonfig SDK will evaluate identically (qfg-goi1.5). A scan of every production workspace found no stored rule these checks reject. The hook picks this up when the Quonfig Git server is rebuilt from this repository. (qfg-goi1.5.9)

- **fix(verify): `IN_INT_RANGE` rules pass validation.** Their `int_range` value type was missing from the validator, so any workspace with a range rule (for example one migrated from Reforge Launch) failed `qfg verify` and could not be pushed. (qfg-goi1.5.9)

- **docs(config-schema): the criterion reference shows the real value formats.** `PROP_BEFORE` / `PROP_AFTER` take epoch ms or RFC3339 with an offset (it said "ISO 8601", which invited date-only values), `IN_INT_RANGE` takes `{"start", "end"}` as `[start, end)` (it said `{min, max}`, which no SDK reads), and the semver operators describe the version grammar. (qfg-goi1.5.9)

## 0.3.0 - 2026-10-09

- **feat(contexts): `qfg contexts search CONTEXT_TYPE QUERY` finds a context's key from a name.** Targeting rules should match a customer or user by its key (`organization.key`, `user.key`), not a slug or email, and there was no way to look a key up from the CLI. `qfg contexts search organization formhealth` searches the contexts your SDKs have reported through telemetry, matching the query against each context's key and properties, and prints a KEY / NAME / EMAIL table of the matches, most recently seen first (`--environment` narrows to one environment, `--limit` caps the matches at 1-100, default 20, and `--json` prints `{contexts: [{key, name, email?}]}`, where `name` is the context's own `name` property or null and `email` appears only when the context reported one). Only telemetry-reported contexts are searchable, so an empty result says the key is unknown rather than suggesting a slug. Only the key, `name` and `email` come back, never the context's other properties, and a missing name is left blank rather than filled in from another property. `qfg set-default --help` and the `qfg config-schema` criterion reference now say to target by key and point at the new command. Needs the Quonfig app's `contexts.searchKeys` endpoint (app-quonfig 56ae2cf). (qfg-dpzk.2)

- **feat(agent): `qfg agent install-skill` installs the Quonfig agent skill into an application repo.** It writes `.claude/skills/quonfig/` (`SKILL.md` plus `references/` for each SDK, the CLI, the MCP tools and flag retirement): the same files as `claude plugin install quonfig@quonfig` from the new public repo github.com/quonfig/skills. Claude Code loads it automatically; `--add-pointer` adds one line to `AGENTS.md` for Codex, Cursor and other agents. The skill text is embedded in the build (vendored by `scripts/sync-agent-skill.mjs` into `src/agent/skill-bundle.generated.ts`), so nothing is fetched at run time. Re-running is idempotent and upgrades files qfg wrote earlier (tracked in `.quonfig-skill.json`); a file you edited is left alone and the command fails listing it, unless you pass `--force`. `--dir` installs elsewhere (e.g. `.agents/skills`). (qfg-y3x1)

- **docs(init): the workspace `AGENTS.md` shares its qfg-vs-MCP and "setting a value keeps targeting" sections with the agent skill.** `qfg init` now embeds the skill's `references/writes.md` instead of keeping its own copy, drops the stale note that the MCP could not yet create flags, configs or log levels, and points agents in application repos at `qfg agent install-skill`. (qfg-y3x1)

- **fix(cleanup): `qfg cleanup remove` hands off to the Quonfig agent skill, not `/qfg-flag-cleanup`.** The next-step instructions told you to run a `qfg-flag-cleanup` Claude skill that only existed inside the qfg repo. They now point at the public quonfig agent skill, whose `references/retire-a-flag.md` covers the same workflow (read the payload, ask which value wins, inline it, run tests, open one PR), with a sample `claude` prompt and how to install the skill (`qfg agent install-skill`, or `claude plugin install quonfig@quonfig`). The payload's and `--json` output's `skill` field is now `quonfig`. `qfg cleanup`, `cleanup list` and `cleanup status` help say the same. (qfg-y3x1)

- **fix(build): `yarn build` regenerates `src/version.ts` from `package.json`.** The generator (`scripts/generate-version.mjs`) ran from a `prebuild` hook, and Yarn 4 does not run `pre*` scripts, so `yarn build` (CI and the release workflow) never refreshed the version the CLI reports; it was only right because release commits edited `src/version.ts` by hand. `build` now runs the generator itself, `prebuild` is gone, and a test asserts `src/version.ts` equals the `package.json` version. No behaviour change in 0.2.3, whose stamp is already correct. (qfg-goi1.2.18)

- **fix(verify): a duplicate-items violation names the rows by their 1-based number, matching the app.** A schema with `uniqueItems: true` reported Ajv's wording, `must NOT have duplicate items (items ## 3 and 1 are identical)`: 0-based, later item first, with a stray `##`. `qfg verify`, `qfg push` and the other commands that validate a workspace, plus the Quonfig Git server's pre-receive hook, now say `must NOT have duplicate items (items 2 and 4 are identical)`, the same text the Quonfig app shows. `src/verify/schema-error-reshape.ts` is re-copied from app-quonfig (it also gains the `duplicateItemIndexes` export) and the shared `schema-error-reshape.cases.json` fixture gains the `tags` case. The hook picks this up when the Quonfig Git server is rebuilt from this repository. (qfg-e87r.22)

- **fix(generate): a required Mustache template is typed `string` in the Raw interface.** In `NodeServerConfigurationRaw` and `FrontEndConfigurationRaw`, every templated string was typed `string | undefined`, even when the schema lists it in `required` or it is a whole config's value; the Accessor interface already typed it as a required function. It is now `string`. An optional templated field keeps its `?` (`"hint"?: string`). Regenerating narrows these types; code that handled `undefined` still compiles. In the Jev demo this changes one line: `questions.urgent.instructions`. (qfg-v7s8)

- **feat(generate): JSON Schema `$ref` is resolved within the schema (minor: generated types change).** `qfg generate` ignored `$ref`, so a property such as `{"$ref": "#/$defs/address"}` generated an empty object type (`{  }`). A local ref is now followed: a JSON pointer into the same schema document, such as `#/$defs/address` (draft 2020-12), `#/definitions/address` (draft-07), or `#` for the whole schema, including a ref to a ref. A `oneOf`/`anyOf` whose branches are refs is a discriminated union when the branches it points at have a tag. A `title`, `description` or `default` next to the `$ref` overrides the target's. A recursive schema (a tree node whose `children` refer back to the node) is expanded until the ref repeats, and that occurrence is typed `unknown`, with the comment `Recursive $ref #/$defs/node, typed unknown at this depth.`: the generated types are written inline, with no named type aliases a recursive type could refer to. Nothing is fetched: a remote or relative ref (`https://...`, `other.json`), an anchor (`#name`) and a pointer to nothing are typed `unknown`, with a comment that names the ref. **Regenerating can surface compile errors** where code relied on the loose `{  }` type a ref used to produce. (qfg-o5rp)

## 0.2.3 - 2026-10-02

- **fix(verify): `qfg verify` and the pre-receive hook enforce the duration, int and double grammars.** A `duration` value was any string (`30s`, `PT-5S` and `banana` all passed), and `int`/`double` were any number or string. Every value of those types (default rules, environment rules, weighted values, variants) must now pass the same grammar `qfg create`, `set-default` and `override` use: a duration is an ISO 8601 duration (fraction on seconds only, no dangling `T`, at most `P36500D`, so `P1DT` and `PT0.5H` are rejected); an int is a whole number within +/-(2^53-1) (a JSON number or a digit string); a double is finite. The error names the value path, the bad value, the expected format and the config key. The grammar now lives in `src/verify/value-grammar.ts` (no imports, so the standalone hook build includes it) and `util/coerce.ts` re-exports it. (qfg-e87r.30)

- **fix(set-default, create): int and double values must be whole, finite numbers.** `qfg set-default` parsed ints with `parseInt`, so `12abc` was written as `12` and `1.9` as `1`, and parsed doubles with `parseFloat` and no check, so `abc` became `NaN` (sent as `null`, rejected by the server) and `1.5abc` became `1.5`. `qfg create` accepted ` ` as `0`, `0x10` as `16`, `99999999999999999999` as `1e20` and `1.5abc` as `1.5`. Both commands now share one grammar: an int is an optional `-` followed by ASCII digits, within +/-(2^53-1) so it survives as a JSON number; a double is a decimal number with an optional exponent (`2.5`, `.5`, `-1.5e3`) that is finite (no `NaN`, `Infinity` or overflow such as `1e400`). Anything else is rejected with `Invalid default value for int: <value>` (or `double`) before anything is written. `qfg verify` is unchanged. (qfg-2agi.23)

- **docs(config-schema): the published JSON Schema now describes durations as ISO 8601.** The `duration` value description in `qfg config-schema --json-schema` (and the schema `qfg init` drops into a workspace) said `Go-style duration (e.g. "30s", "5m", "1h30m")`, values the SDKs read as 0, None or an error. It now reads `ISO 8601 duration (e.g. "PT30S", "PT5M", "PT1H30M", "P1DT6H")` and states the grammar: optional days, then T and hours/minutes/seconds, with a fraction on seconds only. Description text only; validation is unchanged. (qfg-2agi.25)

- **fix(set-default, override, create): durations must match the one shared ISO 8601 grammar.** `qfg set-default` wrote any string to a duration config unvalidated; it now rejects anything outside the grammar with the expected format. `qfg override` on a duration flag typed `PT30S` as a string; it now types the override from the flag's declared `valueType` (`{type: 'duration'}`) and validates it (other value types keep inference). `qfg create` shares the same definition, which is now stricter: `P1DT` (dangling T), fractions on D/H/M (`PT0.5H`), more than 9 fractional digits and anything over `P36500D` are rejected, matching the app. Values are stored verbatim; nothing is converted. (qfg-2agi.3)

## 0.2.2 - 2026-09-30

- **feat(verify): warn when a map's integer keys would be moved by a save from the app.** JavaScript puts integer keys (`"0"`, `"5"`, `"1001"`: no sign, no leading zero, no decimal point, at most 4294967294) first, in ascending order, and the Quonfig app saves JSON values with `JSON.stringify`. So a hand-written map such as `{"b": 2, "a": 1, "5": 0}` is saved from the app as `{"5": 0, "b": 2, "a": 1}`: nothing is lost, but git gets a one-time key-order diff. `qfg verify`, `qfg push` and the other commands that validate a workspace, plus the Quonfig Git server's pre-receive hook, now print a warning such as `map at default.rules[0].value.hiddenIorsByTenant has integer keys ("1001") that aren't first, in ascending order. Saving from the app moves them to the front. Reorder them here to avoid a one-time diff.` It also fires when integer keys are first but not ascending (`{"10": .., "5": ..}`). Only maps are checked, meaning objects whose keys you choose under an `additionalProperties` schema in a JSON config bound to a schema (following local `$ref`, `allOf`, `anyOf` and `oneOf`); objects with only schema-fixed `properties` are skipped. The key order is read from the file text, because `JSON.parse` has already reordered it, and only when some map has an integer key. It is a warning: it never fails `qfg verify` or rejects a push, except under `qfg verify --strict`, which turns every warning into an error. (qfg-e87r.21)

## 0.2.1 - 2026-09-28

- **fix(verify): segment and `decryptWith` reference cycles are rejected.** A segment that reaches itself through `IN_SEG` / `NOT_IN_SEG` criteria (directly, or through other segments) and a confidential value whose `decryptWith` chain leads back to its own config make the SDKs recurse until the stack overflows at evaluation time; in .NET that is an uncatchable `StackOverflowException` that ends the process. `qfg verify`, `qfg push` and the other commands that validate a workspace, plus the Quonfig Git server's pre-receive hook, now report each cycle once, as an error on the file of its first key, with the full path: `Segment reference cycle: seg-a -> seg-b -> seg-a` or `decryptWith cycle: key-a -> key-b -> key-a`. `decryptWith` is followed only on confidential values, as the SDKs do, in default and environment rules, weighted-rollout values and variants. A reference to a key that does not exist is still reported by the existing missing-reference check. **A workspace that already contains such a cycle now fails validation**; it could not be evaluated safely before. (qfg-9dxb.11)
- **perf(qfg-verify): the pre-receive hook reads the pushed tree with two git processes instead of one per file.** The hook listed each directory and then ran one `git show` per config file, which took about 10 seconds on a 620-file workspace. It now uses one `git ls-tree -r` and one `git cat-file --batch`: about 0.17 seconds on the same tree, with identical results. It still fails closed: an entry that is not a file, or a blob git cannot return, rejects the push. No CLI behaviour change. (qfg-3nyi)
- **qfg-verify: the pre-receive hook now validates schema-bound JSON values and schema compilation.** The hook baked into the Quonfig Git server (`qfg-verify --git-hook`) now runs the same checks `qfg verify` gained in 0.2.0: every JSON value of a config with `valueType: "json"` and a `schemaKey` must match its schema (default and environment rules, each weighted-rollout value, and top-level variants; `provided` values are skipped), and a schema that does not compile is rejected whether or not a config uses it. A push that fails either check is rejected with the same messages, such as `Value does not match schema "retry": default.rules[0].value.retries: must be integer` under the config's file name. No CLI behaviour change: the CLI commands already ran these checks. This takes effect for a workspace when the Quonfig Git server is rebuilt from this repository. (qfg-q5f6.10)

## 0.2.0 - 2026-09-28

- **feat(verify): JSON config values are validated against their schema (minor: new failures).** A config with `valueType: "json"` and a `schemaKey` now has every JSON value checked against that schema with Ajv, using the same rules as the Quonfig app: default and environment rules, each weighted-rollout value, and top-level variants. `provided` values, feature flags that carry a `schemaKey`, and non-JSON configs are not checked. Schemas are JSON Schema draft 2020-12, or draft-07 when `$schema` says so; `format` is enforced (`textarea` is free text). Each violation is an error such as `Value does not match schema "retry": default.rules[0].value.retries: must be integer`; a `oneOf` whose branches are told apart by one constant property (a tag like `type`) reports only the matching branch's errors, or one `` `type` must be one of ... `` error when the tag is missing or unknown. A schema that does not compile (for example an empty `enum: []`, or a draft-04 `$schema`) is one error on the schema file, `schema <key> is invalid: <reason>`, whether or not a config uses it; values bound to it are not reported again. **This can turn a previously green run red** in every command that validates a workspace: `qfg verify` (`--strict` is unchanged), `qfg push` (the client-side check; `--skip-validate` bypasses it), `qfg workspace bootstrap` (both validation passes; `--skip-validate` bypasses them), and `qfg migrate --push`, which has no skip flag. A Launch migration converts every Zod `z.object()` to a closed object (`additionalProperties: false`), so a Launch value that carries a key its Zod schema never declared now stops the migration before anything is pushed; fix the value in Launch, or loosen the emitted schema, and run it again. The Quonfig Git server's pre-receive hook does not check values or compile schemas yet. Adds `ajv` 8 and `ajv-formats` as dependencies. (qfg-phcv)
- **feat(generate): `oneOf`/`anyOf` become real unions, and arrays with `minItems` become tuples with a rest element (minor: generated types change).** A `oneOf` or `anyOf` next to `type: "object"`, or with no `type`, used to be dropped and emitted a loose object (`{  }`); it is now checked first and emitted as a union, so `oneOf: [A, B]` generates `A | B`. When every branch is an object and exactly one property is required and pinned to a different `const` (or one-value `enum`) in each branch, the union is a Zod `discriminatedUnion` on that property. Properties declared next to the `oneOf`/`anyOf` are kept, as an intersection (`{ "id": string } & (A | B)`). An array with `minItems: n` (n >= 1) and no `maxItems` now generates `[T, T, ...T[]]` (n items then a rest) instead of `Array<T>`, and the rest element is printed in the type, kept in `z.tuple([...]).rest(...)` schema strings, and passed through at runtime by accessors of configs with mustache templates (they previously cut the array to its fixed items). **Regenerating can surface compile errors** for any schema that uses `oneOf`/`anyOf` (a loose object becomes a union; a migrated nullable field `anyOf: [T, {"type": "null"}]` goes from `{}` to `T | null`) or an array with `minItems` and no `maxItems`. This is what makes the Jev questions schema generate a type that `@typesafe-ai/sdk`'s `Questions` accepts with no cast. Field comments no longer pick up the title of a union branch or array item nested inside the field. (qfg-q5f6.14)
- **qfg-verify: the append-only `main` rule is now enforced for every workspace.** The server-side rollout switch introduced in 0.1.0 was flipped to all workspaces on the Quonfig Git server on 2026-09-22. A `git push --force` to a workspace's `main`, a delete of `main`, or a create of `main` by push is rejected on every workspace from that date, with the same message as before naming the alternatives (pull and rebase; restore earlier content as a forward commit; upgrade a pre-0.1.0 CLI whose `workspace bootstrap` force-pushed). No CLI change is needed; this entry records the server change because the rule ships from this repository. (qfg-jxml.22)

## 0.1.0 - 2026-09-21

- **fix(workspace bootstrap): bootstrap works on a machine with no git identity.** Replaying your history writes a committer on every commit, and git refuses (`empty ident name ... not allowed`) on a machine with no `user.name` / `user.email` and nothing to guess one from: every GitHub Actions runner, and a fresh laptop. When git cannot find a committer at all, bootstrap now supplies `quonfig migrator <migrator@quonfig.com>` as the committer of the replayed commits (and as the author of the one reconcile commit, which is the CLI's own). Your commits keep their authors and dates. A machine whose identity works keeps using it, configured or guessed. (qfg-8p8i)
- **fix(workspace bootstrap): the directory's `quonfig.json` pin chooses the target, and a mismatch is refused.** Bootstrap was the one command that took `--dir` and ignored that directory's pin: the target was `QUONFIG_WORKSPACE` or the active profile, full stop. It now resolves the workspace the way `push`, `pull` and `sync` do: `QUONFIG_WORKSPACE`, then the pin in `<dir>/quonfig.json`, then the active profile. And, as `qfg push` already does, a directory pinned to one workspace is refused for another: `This directory's quonfig.json is pinned to workspace "acme/prod", but the target workspace is "staging". Nothing was pushed.` The check runs before the remote is touched. A directory with no pin, or a pin that matches your active workspace, behaves as before. (qfg-8p8i)
- **fix(workspace bootstrap): the confirmation prompt names the workspace that will actually be pushed to.** It named the active profile's workspace whatever had been resolved, so with `QUONFIG_WORKSPACE` set it confirmed one workspace while the push landed in another. It now names whichever source chose the target (the env var, the pin, or the profile when the profile really is the resolved workspace), and the workspace id otherwise. (qfg-8p8i)
- **feat(qfg-verify): workspace `main` is append-only.** The pre-receive hook (`qfg-verify --git-hook`, the validator baked into the Quonfig Git server) now requires every update to `refs/heads/main` to fast-forward: the old oid must be non-zero and an ancestor of the new one, checked with `git merge-base --is-ancestor`. A force-push, a delete of `main` and a create of `main` by push are all rejected, with a message naming what to do instead — pull and rebase, or bring back earlier content as a **forward** commit (`git restore --source=<sha> --staged --worktree -- .`, commit, `qfg push`) — because a rewritten `main` silently wedges config delivery. Branches other than `main` stay rewritable, and content validation is unchanged. Enforcement is per repo and off until a workspace is named in the server's allowlist, so nothing changes for a workspace until it is rolled out. Operators can repair a corrupted repo with a declared, two-key bypass; the hook logs the reason. The hook also prints the `cli` sha it was built from as its first line. (qfg-jxml.21)
- **feat(workspace bootstrap): `qfg workspace bootstrap` keeps your history and never force-pushes.** Every workspace repo is provisioned with an initial commit, so the old bootstrap could only ever land by rewriting `main` (`--force-with-lease`, or `--force`) — and a rewritten `main` silently wedges config delivery: api-delivery updates its clone with `git pull --ff-only` and never recovers, and connected SDKs ignore a snapshot whose generation is not strictly greater than the one they hold. Bootstrap now fetches the workspace repo and replays your local history onto it **on a temporary worktree** (`git rebase --root --onto origin/main`), then pushes plainly. Your commits keep their authors and dates, your local branch is not moved, and nothing is rewritten. Because rebasing linearises merges, the replayed tip is required to have the same tree as your local tip (ignoring files the workspace seeded that you do not have); when it does not — a hand-resolved merge conflict is the case that matters — one final commit sets the tree to exactly your local content (`reconcile merge resolutions`, or `use the hosted workspace's quonfig.json` when that pin file is the only difference). If that cannot be done cleanly, nothing is pushed and your repository is untouched. If the replay hits a conflict it cannot resolve at all, it aborts, nothing is pushed, and the error points at `qfg push --dir <dir>` as the way to land the files without their history. The replay runs with your own `commit.gpgsign`, `core.hooksPath` and `rebase.autosquash` settings switched off — they are your existing commits being replayed onto a temporary worktree, not new work of yours to sign or to gate. (qfg-jxml.16)
- **fix(workspace bootstrap): "the workspace is empty" now means "it holds no documents", and a workspace that is in use is refused.** The old check was "the remote has no commits", which every real workspace fails: provisioning commits `README.md` and then `quonfig.json`. A workspace is treated as fresh when it has no documents under `configs/`, `feature-flags/`, `segments/`, `log-levels/`, `schemas/` or `schemas-protected/`; one that does is refused with a pointer to `qfg push --dir <dir>`, because landing a local history under a live workspace would overwrite edits made in the app — a schema authored in the UI just as much as a flag. If the check cannot read the workspace at all it fails, rather than reading as "empty". A workspace repo with no `main` branch is refused as not provisioned instead of having one pushed into existence. On a collision, your `README.md` wins and the workspace's `quonfig.json` wins — that file carries the pin naming the hosted workspace, so bootstrap no longer writes or pushes a pin commit of its own. (qfg-jxml.16)
- **feat(workspace bootstrap): the tree that is about to be pushed is validated, and the command tells you how to point your clone at the workspace.** Validation now runs a second time against the exact tree being pushed, which carries the workspace's `quonfig.json` rather than yours — so a config with an override for an environment that exists only in your local pin file fails with a readable message and nothing pushed, instead of being rejected by the server. (`--skip-validate` skips both passes.) Because bootstrap never moves your branch, the replayed commits have new ids and `qfg pull` cannot reconcile the two histories; on success the command now prints the recipe that can: `git branch pre-bootstrap && git fetch origin && git reset --hard origin/main` (the content is identical, and `pre-bootstrap` keeps your original history). It is also in `--json` as `localResetRecipe`. (qfg-jxml.16)
- **`--force` on `qfg workspace bootstrap` is now accepted and ignored.** The flag stays so pinned scripts do not fail on an unknown flag, and the command says it is ignoring it. There is no way to make bootstrap rewrite a workspace's `main`. (qfg-jxml.16)

## 0.0.74 - 2026-09-14

- fix(serve): `qfg serve` now actually honors `QUONFIG_ENVIRONMENT`, as its help text and docs have claimed since the command shipped. The `--environment` flag declared a `development` default, so oclif always populated it and the env-var fallback in the command body was unreachable: `QUONFIG_ENVIRONMENT=production qfg serve` served `development`. Resolution is now flag, then `QUONFIG_ENVIRONMENT`, then `development`. `qfg serve` hosts a service, so it reads the variable the same way an SDK does. (qfg-xk98)
- **fix(override): `qfg override` no longer reads `QUONFIG_ENVIRONMENT`.** `--env` is now required, and omitting it fails with `No environment specified. Pass --env=<env>. qfg override does not read QUONFIG_ENVIRONMENT.` Before, a variable left over from local development (a direnv `.envrc`, a CI image that sets it for the app under test) silently chose the environment an override was written to. The rule, now stated in the CLI docs: `QUONFIG_ENVIRONMENT` tells a _service_ which environment it is, and only `qfg serve` and `qfg run` read it; every command that reads or writes a workspace on your behalf takes the environment as an explicit flag. If a script relied on the old fallback, add `--env=<env>`. (qfg-xk98)

## 0.0.73 - 2026-09-02

- fix(set-default, set-rollout): both commands **destroyed every targeting rule** in the environment they wrote, while their help text and the docs claimed the opposite ("Any targeting rules or percentage rollouts you have configured are NOT affected"). They replaced the target environment's ENTIRE rule list with one unconditional rule, so a `qfg set-default my.flag --environment production --value false` in a CI script silently deleted the production targeting a team had built in the UI, reported success, and said nothing. Both commands are now **surgical**: they replace the value of the environment's fallback rule — the unconditional rule that decides what users receive when no targeting rule matches — **in place**, keep every other rule in order, and append a fallback only when the scope has none. The same applies to the `[Default]` scope. Every write now reports what it did: "Kept 2 targeting rule(s); matched users still receive their targeted value. To set for everyone, add --replace-targeting." (qfg-97z9, qfg-qjdm)
- feat(set-default, set-rollout): new `--replace-targeting` flag opts in to the old behavior explicitly — the environment collapses to a single unconditional rule and its targeting rules are deleted. The command says so ("Set production to `false` for everyone. Replaced 2 targeting rule(s); previous version 9f2c1ab.") and the interactive confirmation prompt names the count before you answer. The deleted rules stay in git history; `previous version` is the commit to restore from. This is the flag to use for a kill switch. (qfg-qjdm)
- feat(set-default, set-rollout): an environment with **no rules of its own** inherits the document's `default` rules, so writing it now starts from a copy of those rules ("production had no rules of its own; copied them from default.") instead of from an empty list. Without the copy, setting a fallback in an environment that had been inheriting silently stopped the inherited targeting from applying there — the exact shape of `our-config/feature-flags/app.workspaces.advanced-git-import.json`, whose only targeting lives in `default.rules`. This matches what the UI writes when an environment stops inheriting. (qfg-qjdm)
- feat(set-default, set-rollout): `--json` gained `keptTargetingRuleCount` on a surgical write, and `previousCommitSha` + `replacedTargetingRuleCount` under `--replace-targeting` (counts are omitted when zero). Every existing field is unchanged. (qfg-qjdm)
- fix(log-level): `qfg log-level --target ... --environment <env>` on an environment with no rules of its own now seeds that environment from a clone of `default.rules` before merging, the same as the two commands above. It previously started from an empty list, so adding a per-logger rule to an inheriting environment dropped every rule it had been inheriting. Merging itself is unchanged. (qfg-qjdm)
- fix(info, cleanup status): both readers now recognize **both** live catch-all spellings — `criteria: []` (what `qfg set-default` wrote before 0.0.72) and `criteria: [{"operator": "ALWAYS_TRUE"}]` — through one shared predicate. `qfg cleanup status` on a flag whose rules are `[targeting rule, bare catch-all]` reported the TARGETING rule's value as the fallback and counted both rules as overrides ("true (+2 override rules)" for a flag serving `false` to everyone but one address). (qfg-9kr8)
- fix(set-rollout): choosing `[Default]` as the environment now writes the document's `default` block, instead of creating an environment literally named `[Default]` that no SDK would ever match. (qfg-qjdm)

## 0.0.72 - 2026-08-11

- fix(get): `qfg get` now prints **only the value** on stdout — the resolve/decrypt diagnostics ("This config is provided by env var …", "Successfully resolved config … from env var", "This config is encrypted by key … that should be found in env var …", "Successfully decrypted config …") moved to **stderr**. They were on stdout, ahead of the value, so a shell command substitution (`KEY=$(qfg get my.secret --environment production)`) captured the chatter along with the value; in the incident that prompted this, the polluted value was passed as a `Bearer` header and the downstream error echoed the whole blob — including the decrypted secret — into the logs. Only `providedBy`/`decryptWith` configs printed these lines; plain values were always clean. **If you added a `| tail -1` workaround you can drop it — and it keeps working either way**, since the value is still the last (now only) line on stdout. `--json` output is unchanged: those lines were already suppressed under `--json` and still are. (qfg-zvef)
- fix(workspace): `qfg workspace` no longer reports "(no workspaces yet — `qfg workspace create` to add one)" when the real problem is an expired login. Per-org token-refresh failures were swallowed, so a dead session produced an empty list that rendered as an empty account — telling a user with a perfectly good workspace that they had none, and nudging them toward creating a duplicate. (`qfg pull` and `qfg get` surfaced the same failure correctly; only the workspace listing swallowed it.) Now: if **every** org fails auth, the command exits 401 with the same "Session expired … Run `qfg login` to re-authenticate." error the other commands use; if **some** orgs fail, the healthy ones still list (one dead org must not blank out the others in a multi-org account) and each failed org gets a stderr warning naming `qfg login` plus a "(could not list workspaces)" line instead of a false "empty" one. Under `--json`, where warnings are suppressed, the payload carries a new `failedOrgs[]` array. (qfg-t15h)
- fix(push): a 403 push denial now prints the server's reason once, without duplicating the path or the permission slug. The clone/pack path appended `, requires <permission>` to a reason that already ends with that slug (and prefixed a path column the reason already names), so a protected-environment denial showed both twice; the bare-path engine had the opposite bug — it printed only `<path>: missing permission <slug>` and dropped the server's reason entirely, so the _why_ (which environment is protected, which rule reaches the default value) never reached the user. Both engines now render the reason and add back only the path/slug it does not already carry. Cosmetic + diagnostic only — which pushes are denied, and the named permission, are unchanged. (qfg-szte)

## 0.0.71 - 2026-07-31

- feat(auth): `QUONFIG_API_KEY` now accepts service-account keys (`qf_sa_` prefix) alongside user keys (`qf_uk_`). Service accounts are machine principals whose keys carry the new prefix (server side lands in app-quonfig, plan 2026-07-claude-tag-mcp-service-accounts Part 1); the headless-auth prefix check accepts either prefix, names both in its rejection message, and every other key path treats the two identically. (qfg-qw5i.6)
- fix(verify): `qfg verify --json` on an invalid workspace now emits the JSON result before exiting non-zero. The command called `this.exit(1)` — which throws — _before_ the JSON return/print path, so a failing `--json` run exited with code 1 but **empty stdout**, making `--json` useless exactly when there were findings to report. The result (`valid: false` plus the `issues`/`stats`) is now written to stdout first and exit code 1 is preserved, matching the `migrate doctor` emit-then-exit idiom. Human (non-`--json`) output was already correct and is unchanged. (qfg-ez47)

## 0.0.70 - 2026-07-14

- fix(generate): `qfg generate` no longer aborts (writing NOTHING) when two Policy-A-legal keys camelCase to the same accessor identifier — `my-flag`, `my_flag`, and `my.flag` legally coexist but all mangle to `myFlag()`, and the generator threw on the collision. Colliding identifiers are now deduplicated deterministically: within a colliding group, keys sort lexicographically, the first keeps the plain identifier, and the rest get numeric suffixes (`myFlag2()`, `myFlag3()`), skipping any identifier already claimed by another key (including a literal `myFlag2` key). A warning lists each colliding group's `key -> identifier` mapping. String lookups (`get('my_flag')`) are unaffected, and workspaces without collisions produce byte-identical output to before. Applies to both generators (node and react); the react generator dedups its client-side-filtered set, so a collision among server-only keys never affects or warns in react output. (qfg-hbuy.8)
- fix(schema): the published stored-config JSON Schema (`qfg config-schema --json-schema`) now describes the `key` property with the SAME bounds the prod `qfg-verify` hook actually enforces — Policy A charset `^[A-Za-z0-9._-]+$` and a 200-char cap — instead of the old loose `maxLength: 512` + `^[^/\\]+$`. Before this, a config file whose key was, say, 300 chars or contained a space validated green against our own published schema in a customer's editor and was then hard-rejected at push time. The schema now matches enforcement so editor-time validation and push-time validation agree. (The hook additionally enforces the FS-safety floor — no leading/trailing dot, no Windows reserved device names — which a JSON Schema `pattern` can't express cleanly; the charset and cap are the parts that fit.) (qfg-hbuy.9)
- fix(create): `qfg create` now mirrors the two FS-safety floor refinements app-quonfig's `PolicyAKeySchema` gained (qfg-hbuy.6), so create-time key validation is byte-identical on both surfaces and a bad key fails with a clear client-side error instead of a confusing 422 at push time. A key that ends with a dot or space (`foo.`, silently stripped on Windows) is rejected, as is a key whose first dot-segment is a Windows reserved device name (`con`, `CON`, `com3.foo` — `com10`, `console`, `foo.con` remain legal). The charset check already covered the hook's control-char and reserved-char floor items; these two are the only floor items the charset alone permitted. The reserved-name regex is kept byte-identical to app-quonfig `config-schemas.ts` and the `qfg-verify` hook's `validate.ts`. (qfg-hbuy.6)
- fix(migrate): a LaunchDarkly project with a flag and a segment sharing one source key no longer aborts the whole migration. LD flags and segments are separate key namespaces, but the migrator's shared key map resolved both to the same final key, wrote `feature-flags/<k>.json` AND `segments/<k>.json`, and the duplicate-key check fail-stopped the run ("Unexpected cross-type key collision"). Segment keys now plan in their own namespace: on a collision the flag keeps the clean name and the segment gets a deterministic `-segment` suffix (disambiguating around every other key, so it can never steal a different valid key's name), with every `IN_SEG`/`NOT_IN_SEG` reference following the rename. The rename is listed in `MIGRATION_REPORT.md` ("Rewritten keys") and the namespaced mapping persists in `.qf/key-plan.json` — the file gains a `segmentKeys` map and bumps its `version` to 2 **only when** the collision actually occurs; all other workspaces keep the byte-stable version-1 file, and version-1 files remain fully readable. Segments that don't collide with a flag are planned exactly as before (clean names, bare entries in the plan). (qfg-hbuy.10)
- fix(migrate): `schemaKey` and `decryptWith` references now follow key renames on Launch imports. Both fields reference OTHER keys — `schemaKey` points a config at its schema, `decryptWith` names the config holding a value's AES-GCM key — but the Launch converter passed them through verbatim, so when the referenced key was itself sanitized/renamed by the key rewriter the reference dangled (a dangling `decryptWith` = a config that can no longer decrypt). Both are now rewritten through the final key map wherever they appear (`schemaKey` on the config; `decryptWith` on default rules, per-environment rules, weighted-value entries, and variants). A reference whose key is NOT in the map points at a pre-existing workspace key the import does not own and is deliberately left untouched — never speculatively sanitized. LaunchDarkly and Flagsmith sources cannot carry either field (no such concept in their data models, and their converters build Quonfig output from scratch), so the fix is Launch-only by construction. (qfg-hbuy.11)
- fix(migrate): importing a key that collides case-insensitively with a key ALREADY in the target workspace no longer aborts the migration. The key rewriter only knew about the import set, so importing `Foo` into a workspace that already had `foo` (created via the UI, or by any earlier tool that left no key plan) sailed through planning and failed at the verify gate — worse, on a case-insensitive macOS/Windows clone the write itself could clobber the existing file first. The rewriter is now seeded with every key on disk in the target workspace (push mode reads the clone; `--dir` mode reads the reuse/pulled dir): a **byte-equal** incoming key keeps today's behavior — silent overwrite, the intentional re-migration/update path — while a **case-variant-only** collision deterministically renames the incoming key via the existing suffix machinery (`Foo` → `Foo-2`) and lists it in `MIGRATION_REPORT.md` with the existing workspace key named. Disambiguation suffixes skip existing keys entirely, so a renamed key can never clobber an unrelated existing one. The persisted `.qf/key-plan.json` stays authoritative; workspace seeding only fills in what the plan doesn't cover. Audit-log (`--full-summary`) pushes now also re-plan against the freshly-cloned workspace before the first per-change commit, so they honor the cloned key plan and existing keys the same way collapsed pushes do. (qfg-hbuy.12)
- fix(verify): closed the remaining file-enumeration bypasses in `qfg verify` and the app-gitea `qfg-verify` pre-receive hook (qfg-hbuy.4). Within the validated content dirs (`configs/`, `feature-flags/`, `segments/`, `log-levels/`, `schemas/`, `schemas-protected/`), three kinds of entry were silently **skipped** rather than validated — "ghost" files that push fine but no loader ever reads: dotfiles (`configs/.evil.json` — which also made the FS-floor's leading-dot check unreachable from the file walk), nested paths (`configs/sub/x.json` — the hook's `ls-tree` was non-recursive, so subdirectory contents were invisible), and case-variant extensions (`configs/FOO.JSON` — worse than inert, since it can collide with `foo.json` on a case-insensitive macOS/Windows clone, the exact clonability failure Policy A exists to prevent). All three are now **hard errors** at the committed-tree boundary (the hook and `validateFileMap`), as is any non-`.json` file in those dirs. The local disk walk (`qfg verify` / `qfg push` preflight) hard-errors on subdirectories and non-lowercase-`.json` files, warns on `.json`-looking dotfiles, and still silently ignores inert OS junk like `.DS_Store` (which `qfg push` never sends). Legitimate non-config paths (`quonfig.json`, `README.md`, the `.qf/` bookkeeping dir) are unaffected. app-quonfig's push-path allow-list was aligned in the same change, so every write channel now agrees. Deployed only after a full-corpus enumeration verified zero existing ghost entries in production workspaces.

## 0.0.69 - 2026-07-10

- feat(verify): `qfg verify` (and the app-gitea `qfg-verify` pre-receive hook, once redeployed) now **hard-errors** on a weighted rollout whose weights are neither an even split (all weights equal and > 0) nor percentages summing to 100000. Both valid forms are exactly what the app-quonfig editor writes ("Split evenly" stores all-equal weights; typed percentages store 1000 units per percent). Anything else was written by a broken client and silently mis-serves traffic: evaluators normalize by total weight, so stored `100000/80000` serves 55.6%/44.4% no matter what a display of the raw weights suggests (the Form Health incident, qfg-wis6). A fleet scan on 2026-07-10 verified every production workspace HEAD already satisfies the predicate, so no existing workspace is affected. (qfg-wis6.10)
- feat(migrate): imported rollout weights are now normalized to satisfy the same predicate. All-equal weights import verbatim (Launch's `1/1` rollouts are the canonical even-split encoding, not a bug); any other non-conforming ratio is scaled to sum 100000 (largest remainder, ties to the earliest index) and a zero total becomes an even split of ones. Serving ratios are unchanged — SDKs already normalize by total — this only makes the stored form canonical. Every adjustment is listed in `MIGRATION_REPORT.md` under "Normalized rollout weights". Applies to all three sources (Launch, LaunchDarkly, Flagsmith). (qfg-wis6.11)

## 0.0.68 - 2026-07-06

- feat(cli): `-w` is now accepted as the short alias for `--workspace` on `qfg push`, `qfg pull`, `qfg init`, and `qfg migrate`. `-w` already worked on every other workspace-aware command (`qfg get`/`run`/`list`/`generate`/…), but these four declared their own `--workspace` flag without the short char, so `qfg push -w my-ws` errored with `Nonexistent flag: -w`. The alias is now uniform across the CLI. Purely additive and backward-compatible — passing `-w` to these commands previously only ever produced an error. (qfg-qdcb)

## 0.0.67 - 2026-07-03

- feat(verify): the Policy A key charset (`^[A-Za-z0-9._-]+$`) is now a **hard error** in `qfg verify` (and the app-gitea `qfg-verify` pre-receive hook) — the final stage of the warn→error rollout begun in 0.0.66. A key outside the charset now fails verification and cannot be pushed. Flipped only after a full-corpus enumeration of every production workspace (2026-07-03) verified zero non-conforming stored keys, so no existing workspace is affected. Create (`qfg create`, app-quonfig API) and migrate already hard-enforce the same rule, so all boundaries now agree. (qfg-6na9.6)
- fix(verify): the `qfg-verify` pre-receive hook can no longer be bypassed by "unusual" filenames. The hook read the pushed tree with string-interpolated `execSync` calls and default `git ls-tree` output, so a filename containing a space (shell word-splitting) or non-ASCII characters (git's C-quoting of unusual paths) was **silently skipped and never validated** — exactly the Policy-A-violating keys the hook exists to catch (confirmed live on staging: a `configs/bad charset key.json` push was accepted unvalidated). File listing now uses `ls-tree -z` and all git invocations use `execFileSync` (no shell), and a listed-but-unreadable file now rejects the push (fail closed) instead of being skipped. (qfg-6na9.6)
- fix(migrate): an already-valid source key can no longer lose its name to a sanitized one. Key-rewrite planning is now two-pass: keys that already conform to Policy A and the FS-safety floor claim their own names first and are never renamed; sanitized keys disambiguate around them. Previously, with `my flag` and `my-flag` in the same import, `my flag` was rewritten to `my-flag` and the already-valid `my-flag` was renamed to `my-flag-2` — so customer code calling `get("my-flag")` silently evaluated the wrong flag. Two valid keys that collide case-insensitively (`Foo`/`foo`) remain a genuine source conflict, resolved deterministically (lexicographically-first keeps its name).
- fix(migrate): incremental (delta) re-runs now resolve keys exactly as the original full run did. The complete source→final key mapping (including unchanged keys) is persisted to `.qf/key-plan.json` and is authoritative on every subsequent run: previously-mapped keys keep their finals, and new keys can never claim a final owned by the plan. Before this fix a delta run (the default on dir reuse for Launch imports, or any `--recent`/`--since` run) replanned over only the fetched subset, so a key that resolved to `my-flag-2` in the full run could resolve to `my-flag` in the delta and silently overwrite a different flag's file. Also freezes mappings across future sanitizer-rule changes. `.qf/key-map.json` (the per-run rewrites report) is unchanged, except a run with zero rewrites now removes a stale map left by a prior run.
- fix(migrate): the key sanitizer no longer rewrites valid dash-edged keys. `-foo-` is fully legal under Policy A and the FS-safety floor, but was trimmed to `foo` — which also made `--strict-keys` abort on a perfectly valid key. Leading/trailing dots (and trailing whitespace) are still trimmed — those are real floor violations. The sanitizer is now an identity on every key that passes both validators (fuzz-verified with a seeded property test).

## 0.0.66 - 2026-07-01

- feat(create): `qfg create` now hard-enforces the Policy A key charset (`^[A-Za-z0-9._-]+$`, ≤ 200 chars, not `"new"`, no leading dot) client-side, failing fast with a clear error before the network round-trip. The app-quonfig create API already hard-enforces the same rule (qfg-6na9.1); this mirrors it client-side so a bad key is rejected immediately rather than after a server round-trip. Covers config, boolean-flag, and log-level creation. (qfg-6na9.2)
- feat(migrate): `qfg migrate` now rewrites imported keys so every migrated workspace is 100% Policy-A-conformant, instead of importing them verbatim. A key that is not filesystem-safe, or that contains characters outside `[A-Za-z0-9._-]`, is deterministically sanitized (path separators → `.`, other disallowed characters → `-`, leading/trailing separators trimmed, Windows reserved device names escaped, capped at 200 chars); two source keys that would collide (including case-insensitively) are disambiguated with a numeric suffix. Crucially, references are rewritten in lockstep with definitions — a renamed segment key and every `IN_SEG`/`NOT_IN_SEG` rule that targets it resolve to the same new key, so targeting never dangles. Every rewrite is listed in `MIGRATION_REPORT.md` ("Rewritten keys") and a machine-readable `.qf/key-map.json` so you can update your SDK lookups. LaunchDarkly keys already conform, so LD imports are unaffected (zero rewrites). A new `--strict-keys` flag refuses to migrate — rather than rewriting — if any key would change, for teams that require byte-identical keys. (qfg-6na9.3)
- feat(verify): `qfg verify` (and the app-gitea `qfg-verify` pre-receive hook) now emits a **warning — not an error** — for a key outside the Policy A charset `^[A-Za-z0-9._-]+$`. This is the warn stage of a warn→error rollout: a config that trips it still verifies and still pushes. The charset is hard-enforced only at **create** time (`qfg create` above, and the app-quonfig API) and at **migrate**; verify does **not** hard-reject a charset-violating key yet — that flip ships later, after a soak (qfg-6na9.6). The filesystem-safety floor and case-insensitive duplicate checks from 0.0.65 remain hard errors. (qfg-6na9.5)
- feat(update-check): `qfg` now surfaces an "update available" notice on stderr when a newer version has been published to npm, via the official `@oclif/plugin-warn-if-update-available` plugin. The notice includes the upgrade command (`Run npm i -g @quonfig/cli to upgrade.`). The version check is cached under the CLI cache dir and refreshed in a detached background process, so it never adds latency to a command, and the notice is written to stderr (via oclif `warn`) so it never contaminates stdout or piped output. Pinned to `3.0.16` — the newest release that still targets our `@oclif/core ^3`: `3.0.17`–`3.0.19` regressed the message renderer to a bare `import('lodash')` + `lodash.template`, which throws `lodash.template is not a function` under Node ≥18 (the export lives at `.default.template`); the hook swallows that error so no notice would ever print. The properly fixed `3.1.x` line switched to `lodash.default.template` but requires `@oclif/core ^4`, so it is not yet usable here.

## 0.0.65 - 2026-06-30

- feat(verify): `qfg verify` (and `qfg push`'s preflight, which runs verify) now hard-errors on filesystem-unsafe config/flag keys and on case-insensitive duplicate keys, matching the validation the app-gitea `qfg-verify` pre-receive hook already enforces server-side (qfg-6na9.4). Until now this validation lived only in the compiled server-side hook, so a bad key was caught only after the pack reached the cloud; running it in local preflight surfaces a clear, actionable error before anything is sent (and ahead of the server rejection -- a companion app-quonfig fix maps that rejection to a clean `HTTP 422` carrying the reason rather than the previous opaque `HTTP 500`). The Policy A production audit found zero existing keys that violate any of these rules, so no existing workspace is affected. Specifically:
  - Key length cap lowered from 512 to 200 characters. A key becomes a `<key>.json` filename in a git repo customers clone onto macOS/Windows machines; 200 chars leaves ample headroom under the 255-byte filesystem path-component limit even with the `.json` suffix.
  - New hard errors for keys that produce un-clonable or invisible files on a customer's checkout: a leading dot, control characters / NUL, Windows-reserved characters (`: * ? " < > |`), Windows reserved device names (`con`/`prn`/`aux`/`nul`/`com1`-`com9`/`lpt1`-`lpt9`), and a trailing dot or space.
  - Case-insensitive duplicate detection: two keys in a workspace that differ only by case (e.g. `Foo`/`foo`, `MyFlag`/`myflag`) now error with a distinct "differ only by case" message -- they collide to a single file on case-insensitive macOS/Windows clones, silently dropping a config.
  - The general Policy A charset rule (`^[A-Za-z0-9._-]+$`) is intentionally NOT part of this release; it ships later as a warning, then a hard error, after a soak (qfg-6na9.5 / qfg-6na9.6). (qfg-6na9.4)

## 0.0.64 - 2026-06-10

- fix(migrate): the LaunchDarkly importer no longer writes a junk `propertyName` (e.g. `user.segmentMatch`) onto segment-match criteria. LD `segmentMatch` clauses have no real attribute, but the clause converter normalized the pseudo-attribute into `propertyName` on every `IN_SEG`/`NOT_IN_SEG` criterion. Evaluation was unaffected (segment match keys off `valueToMatch`), but the criterion was non-canonical and previously rendered as an empty Property bubble in the app's rule editor. Segment criteria now serialize as operator + `valueToMatch` only, matching what the app editor expects and what the Launch importer already emits. Existing imports need no re-run — the stray field is ignored everywhere. (qfg-gc3u)

## 0.0.63 - 2026-06-07

- fix(info): `qfg info <key>` no longer crashes with `Cannot read properties of undefined (reading 'bool')`, and now actually renders evaluation stats. The command read the `analytics/evaluationStats` response with the wrong field names — `count`/`selectedValue` (an object) — but the endpoint returns ClickHouse `EvalStatRow[]` with `total` and `selected_value` (a JSON-encoded string like `{"bool":false}`). As a result every total summed to 0, so `qfg info` printed "No evaluations found for the past 24 hours" even for flags with real traffic, then threw on the undefined value while building its output. The 24h eval breakdown (per-environment counts and value percentages) now displays correctly, and rows with a missing/unparseable value render as `unknown` instead of throwing. Display-only fix — no change to what the server returns. (qfg-nkpe)

## 0.0.62 - 2026-06-06

- chore(deps): bump `@quonfig/node` to `^1.0.0` to track the stable Quonfig Node SDK 1.0.0 release. No CLI behavior change — the SDK is API-identical to 0.0.37.

## 0.0.61 - 2026-06-05

- fix(workspace): a directory's `quonfig.json` `workspace` pin is now authoritative over the active profile when resolving which workspace `qfg pull`, `qfg push`, and `qfg sync` target. Resolution precedence is now `--workspace` flag → `QUONFIG_WORKSPACE` env → `quonfig.json` pin → active OAuth profile. Previously the pin was never consulted as a resolution source — only as a guard — so a bare `qfg pull`/`qfg sync` in a pinned dir resolved to whatever the active profile pointed at. With an unrelated active profile (e.g. a `semgrep-test-1` default), `qfg sync --dir ./our-config` silently rewrote that dir's git `origin` to the wrong workspace on every poll and fetched it in, producing a phantom "diverged" state against unrelated history. A pinned dir is now self-describing: bare commands in it target the pinned workspace regardless of the global default. (qfg-08i)
- fix(sync): `qfg sync` now refuses to rewrite `origin` when the directory's existing remote points at a different workspace than the one being synced, instead of clobbering it. It reuses the same multi-remote guard `qfg pull` already runs, and errors with the configured-vs-expected remotes so the mismatch is obvious. (qfg-08i)

## 0.0.60 - 2026-05-30

- fix(workspace): `QUONFIG_WORKSPACE` (and `--workspace`) now require the org-qualified `org/workspace` form in `QUONFIG_API_KEY` (CI/headless) mode, matching every other surface — `quonfig.json`, the interactive shell, and all error messages. Previously the API-key path matched on the bare workspace slug while the OAuth path and `quonfig.json` required `org/workspace`, so test-`*` apps and CI had to special-case a bare `prod-testing` against `mhw-works/prod-testing` used everywhere else. A bare slug now fails fast with the same migration message the OAuth path emits, the org component disambiguates a slug shared across orgs, and the not-found error lists org-qualified pins (`org/workspace`) rather than bare slugs. UUIDs are still accepted directly. (qfg-dl87)

## 0.0.59 - 2026-05-29

- fix(migrate): `qfg migrate --from launch` is now resilient to transient Reforge API failures. Requests to the change-history endpoint retry on HTTP 429 and 5xx with exponential backoff + jitter, and pages are paced with a small inter-request delay — bringing the Launch importer up to the resilience the LaunchDarkly and Flagsmith importers already had. A 403 now fails fast with the response body surfaced, instead of being retried: a 403 from Reforge is an authorization failure or a server-side firewall block that does not clear by waiting, so retrying only delayed the error. (Surfaced by a form-health migration where a Reforge WAF rule briefly 403'd change-history requests whose pagination cursor contained certain flag-key substrings; the rule was fixed on the Reforge side.)

## 0.0.58 - 2026-05-29

- fix(migrate): `qfg migrate --push` (and any `cloneAndStackPush` clone-reuse) now re-points the local clone's `origin` at the freshly-minted Gitea token before fetching or pushing. Re-running a push from a directory used on a previous run reused the _stale_ token baked into `origin` at clone time — write-scope PATs are 1h TTL (and tokens can be swept), so that embedded credential was frequently dead and git failed with `remote: Failed to authenticate user` / `Authentication failed`. A fresh `--dir` worked (clone-path mints a live token) while an existing dir kept failing, which masqueraded as an intermittent server-side auth race. The reuse branch now runs `git remote set-url origin <fresh-url>` so every network op uses the live token, not the one captured at clone time. (qfg-fsdj)

## 0.0.57 - 2026-05-28

- fix(cleanup): `qfg cleanup remove` now emits forward-slash payload paths on Windows (e.g. `.qf/cleanup/<key>.json`) instead of backslashes, matching the docs and the gitignore entry. v0.0.56 was tagged but never published — Windows CI caught the path-separator divergence in `cleanup remove`'s next-step output / `--json` payloadPath, plus a CRLF-vs-LF mismatch in the `qfg-flag-cleanup` skill structural test. This release ships the same `qfg cleanup` workflow as v0.0.56 with those three failures fixed.
- feat(cleanup): new `qfg cleanup` command family that turns the `readyForCleanup` flag state into an end-to-end retirement workflow. `qfg cleanup list` shows every flag flagged ready-for-cleanup with eval-volume sparklines (24h / 2d / 7d / 30d windows) and rule state; `qfg cleanup status <key>` drills into one. `qfg cleanup remove <key>` is the handoff — it validates `readyForCleanup=true`, refuses if `evals_2d > 0` unless `--force`, writes a structured `.qf/cleanup/<key>.json` payload (flag shape per env, sparkline summary, SDK grep patterns, flag URL) into the current repo, and prints next-step instructions pointing at the new `qfg-flag-cleanup` Claude skill. `qfg cleanup verify <key>` is a non-mutating gate that confirms zero evals in the trailing N days (default 7) and exits non-zero otherwise, so you can chain `qfg cleanup verify <key> && qfg delete <key>` once the cleanup PR has merged. Modeled on `qfg migrate my-code` — the CLI writes a payload, the skill applies the change. (qfg-olm2.1, qfg-olm2.3, qfg-olm2.4)
- feat(qfg-flag-cleanup skill): new `cli/.claude/skills/qfg-flag-cleanup/` skill that consumes the `.qf/cleanup/<key>.json` payload written by `qfg cleanup remove`. Greps the current repo for call sites using the payload's SDK patterns, asks the driving engineer once which branch/variant wins, mechanically applies that direction across all call sites, runs the repo's formatter + tests, and opens one PR per repo. Handles bool, variant, and config (string/int/double/json/string-list/duration/log_level) flag types. Never auto-merges. Trigger phrases in the front matter auto-load the skill when an agent invokes any `qfg cleanup` command or encounters a `readyForCleanup` flag. (qfg-olm2.5)
- feat(info): `qfg info <key>` now prints a cleanup-workflow hint when the flag has `readyForCleanup=true`, pointing at `qfg cleanup remove <key>`. (qfg-olm2.6)
- feat(delete): `qfg delete <key>` now nudges before deleting flags with recent evals — surfaces the eval count and recommends `qfg cleanup remove` + `qfg cleanup verify` instead of going straight to delete. (qfg-olm2.7)
- docs(help): `qfg create --help` and `qfg config-schema --help` now cross-reference the cleanup workflow so agents discover `qfg cleanup` when reading docs for adjacent commands. `config-schema` reference output documents the `readyForCleanup` lifecycle field. (qfg-olm2.2)
- docs(cleanup): `cli/AGENTS.md` gains a "Retiring a flag" section and the README lists the new `qfg cleanup *` commands. (qfg-olm2.8)

## 0.0.55 - 2026-05-21

- chore(deps): dependency-only release — picks up four just-merged Dependabot bumps with no user-facing CLI behavior change. `chalk` 5.5.0 → 5.6.2 (terminal-color runtime dep) and `@oclif/plugin-help` 6.2.32 → 6.2.49 (oclif help-output runtime dep); `tsx` 4.21.0 → 4.22.0 and `oclif` 4.22.29 → 4.23.7 (build/dev-only — TypeScript runner and the oclif manifest/readme tooling). Cut so the published `@quonfig/cli` is not left sitting behind `main`. (#26, #27, #28, #30)

## 0.0.54 - 2026-05-20

- fix(push): bare-path `qfg push` now sends the workspace-HEAD optimistic lock (`expectedSha`) the server requires. Pushing from a `qfg migrate` output directory failed with `configs.push failed (HTTP 426): Your qfg CLI is older than 0.0.37 ...` even on an up-to-date CLI — the bare-path push branch never sent `expectedSha`, and the server rejects its absence as a presumed-too-old client. A migrated directory is a git repo with no origin, so `qfg push` from it always takes the bare path, which meant the migrate→push flow was broken on the happy path. The bare-path probe-clone already clones the cloud repo to compute the diff, so the CLI now uses that clone's HEAD as `expectedSha`. (qfg-nhcb)
- fix(migrate): `MIGRATION_REPORT.md` is now written to `<dir>/.qf/MIGRATION_REPORT.md` instead of the workspace root. `qfg push` mirrors every non-dotfile and the server's path allow-list rejects a root-level report (`Path not allowed by push allow-list: MIGRATION_REPORT.md`), which broke `qfg migrate --dir X` followed by `qfg push`. The report now sits beside the migrator's other bookkeeping in `.qf/`, which `qfg push` already skips; the migrate output and the `--push` success message print the new (hidden) path so the report stays discoverable. (qfg-a631)
- feat(migrate): `qfg migrate` now narrates its progress instead of running silently. It prints a plan up front (source, target directory, and dry-run / local / push mode), a step line before each slow phase (authenticating, reading environments, fetching change history), a running count while paginating large change histories, and — after a local migration — explicit next steps (review the files, read the report, then `qfg push`). A large migration previously produced no output for minutes and looked frozen.
- fix(workspace create): the "To use this workspace locally" hint now prints `qfg workspace switch <org-slug>/<workspace-slug>`. It previously printed a bare workspace slug, which `qfg workspace switch` rejects.
- fix(friction-log): the `QFG_FRICTION_LOG=true` default now writes to `~/.quonfig/friction.log` instead of `~/.qfg/friction.log`. The CLI keeps tokens, profile config, and gitea tokens in `~/.quonfig/` (see `getQuonfigConfigHome()`), but the friction log was landing in a separate `~/.qfg/` dir — so the CLI scattered its state across two home-directory dotdirs. The default now resolves through `getQuonfigConfigHome()`, which also means it honors `QUONFIG_CONFIG_HOME` like every other CLI-managed file. Custom paths via `QFG_FRICTION_LOG=<path>` are unaffected. If you have an existing `~/.qfg/friction.log`, move it to `~/.quonfig/friction.log` (or just delete it) — the CLI no longer writes there.

## 0.0.53 - 2026-05-20

- feat(qfg-38sf): new `qfg serve` command — a local HTTP server that serves a [datadir](https://docs.quonfig.com/docs/how-tos/open-source-local) to browser and React Native SDK clients. Server-side SDKs (`@quonfig/node`, `sdk-go`, `sdk-ruby`, `sdk-python`, `sdk-java`) read a datadir straight off the filesystem, but browser SDKs (`@quonfig/javascript`, `@quonfig/react`, `@quonfig/react-native`) have no filesystem and can't consume a checked-in workspace. `qfg serve` bridges that gap: it reads a datadir on disk and exposes it over the same HTTP wire protocol the browser SDKs already speak to `api-delivery` in production, so you point your SDK at `http://localhost:6580` and the existing client code works unmodified. Flags: `--datadir` (workspace directory), `--environment` (which environment to evaluate), `--port` (default `6580`), `--host` (default `127.0.0.1`), `--frontend-sdk-key` (optional `Authorization: Basic 1:<key>` gate to catch a forgotten frontend key locally), `--cors-origin` (repeatable allow-list; echoes the matching `Origin`, defaults to `*`), and `--watch` (live-reload the datadir on disk changes via `dataDirAutoReload`). Telemetry is intentionally not served — a misconfigured client posting to the telemetry endpoint gets a `404` so the mistake surfaces. See the how-to: https://docs.quonfig.com/docs/how-tos/qfg-serve.

## 0.0.52 - 2026-05-19

- fix(migrate/flagsmith, qfg-ybt9): value-less STANDARD features now emit as bool flags. Previously, when a Flagsmith STANDARD feature had no value payload — every env's `feature_state_value` was `{type: 'unicode', boolean_value: null, integer_value: null, string_value: null}`, which is Flagsmith's default for a bool-only flag — the converter inferred `valueType: 'string'` and emitted `value: ''`, silently losing the per-env `enabled` bit. 31 of 110 features (28%) in the live `Test1` project hit this shape; any Flagsmith migration done with 0.0.51 would have produced string-typed empty-string flags where the user intended bools. The fix adds an `isValuelessStandardBool` detector and an early-return in the three value-emission sites (`envDefaultRuleValue`, `identityOverrideRuleValue`, `servedValueSilent`) that serves `{type: 'bool', value: fsState.enabled}` directly. Anyone who migrated with 0.0.51 should re-run.
- chore(migrate/flagsmith): move the per-multivariate-feature "users will be re-bucketed" note emission from the source accessor (`sources/flagsmith.ts`) into the converter (`sources/flagsmith/translate.ts`), matching the LaunchDarkly precedent and plan §5.4. No user-visible change — live-corpus MIGRATION_REPORT.md is byte-identical before and after.

## 0.0.51 - 2026-05-18

- feat(migrate): `qfg migrate --from flagsmith` ships for real — the previously stubbed source is now a complete Flagsmith importer. The fetcher walks the Flagsmith Management API (project metadata, environments, features with full per-env featurestate including segment + edge-identity overrides, project segment pool, tag pool) with token auth and 429 backoff, and canonicalises the API's quirks before handing data to the converter (MV-options sort by `id` ascending so variation order matches the dashboard; per-environment identity UUIDs resolve transparently; weight orders normalise for idempotent diffing). The converter goes straight from raw Flagsmith JSON to `QuonfigFile[]` via the shared `cli/src/migrate/quonfig-target/` verb library — same pipeline as LaunchDarkly. The numeric `--project <id>` flag (or `FLAGSMITH_PROJECT_ID`) is required; Flagsmith has no default-project concept. Both write modes work: `--dir` produces a standalone local workspace git repo; `--push --workspace <slug>` clones the hosted Gitea repo, validates, and pushes. Tested against the live `Test1` project (110 features, 32 segments, 11 identities) plus a 188-fixture corpus in `cli/test/migrate/fixtures/flagsmith/{raw,expected}/`. Design: `project/plans/migrator-flagsmith.md`; user docs: `docs.quonfig.com/docs/migrating/from-flagsmith`.
- feat(migrate/flagsmith): MIGRATION_REPORT.md covers the seven Flagsmith dispositions ratified in the design plan — D-F1 enabled=false on non-boolean features (Quonfig serves stored value, not your code default), D-F2 identity > segment priority (identity overrides become a leading PROP_IS_ONE_OF rule on `user.key`), D-F3 MODULO operator (skipped), D-F4 segment-level PERCENTAGE_SPLIT (skipped, no Quonfig equivalent), D-F5 cross-env value-type divergence (coerce to string), D-F6 identity-trait references (your SDK callers must include those attributes on the eval context), D-F7 MV identity overrides (preserved — pinning and re-weighting both supported). The dedicated "users will be re-bucketed" section lists every multivariate feature (Flagsmith and Quonfig hash with different salts).
- feat(local-codegen): `qfg generate` now auto-detects a local Quonfig workspace when run inside one. Previously, with no `--dir` or `QUONFIG_DIR` set, the command minted a Gitea token and cloned the workspace from the server — which silently pulled fully-local / no-account users into `qfg login`. Now: if neither `--dir`/`QUONFIG_DIR` nor `--workspace` is set, `generate` walks up from cwd (via the same `resolveWorkspaceDir` helper `qfg push` / `qfg pull` use) looking for `quonfig.json`. If found, codegen reads the files directly with no network. The server-snapshot path is preserved as a fallback for codegen-only CI callers without a checkout; passing `--workspace` explicitly still skips the cwd walk. Surfaced while writing the open-source / fully-local docs (`docs.quonfig.com/docs/how-tos/open-source-local`).
- docs(init): `qfg init` templates no longer recommend hosted-only commands. The generated `README.md`, `CLAUDE.md`, and `AGENTS.md` now lead with the local workflow (edit JSON, `qfg verify`, `qfg generate`, commit) and explicitly tell AI agents not to call `qfg create`, `qfg set-default`, `qfg push`, `qfg pull`, `qfg get`, or `qfg list` against a local workspace — those commands require a Quonfig account. The previous README example (`qfg create my.new.flag --type=boolean-flag` + `qfg list`) was actively misleading for the no-account use case.

## 0.0.50 - 2026-05-16

- fix(qfg-0ugv): the `QFG_FRICTION_LOG=true` default now writes to `~/.qfg/friction.log` instead of `<cwd>/.qfg-friction.log`. The previous default created an untracked file inside whatever workspace clone you ran `qfg` from, which on 2026-05-15 caused a stacked `.gitignore` commit to block a config push (`.gitignore` isn't on the Gitea push allow-list, and shouldn't be — it's a customer-facing storage-format rule). Custom file paths via `QFG_FRICTION_LOG=<path>` still work (absolute paths used as-is, relative paths resolve against cwd). Parent dir is auto-created.

## 0.0.49 - 2026-05-15

- fix(qfg-wu85): `qfg migrate --dir <path>` no longer commits the migration into an ancestor git repo when the target is a subdirectory of one. Previously the `isGitRepo()` check ran `git rev-parse --git-dir`, which walks UP the filesystem — so running `qfg migrate --dir ./my-flags` from anywhere inside an existing git tree (your app repo, a monorepo) silently reused that ancestor repo for the migration commit. The actual migration files ended up loose in the target dir (often gitignored by the ancestor), while the commit landed on the ancestor with author `quonfig migrator` and swept in whatever unrelated uncommitted changes were sitting in the ancestor's working tree. Discovered by the first real LaunchDarkly migration smoke test against staging. The fix uses `git rev-parse --show-prefix`, which returns the relative path from the enclosing toplevel down to `dir` — empty string when `dir` IS the toplevel, non-empty when it's a subdir of an ancestor — sidestepping the cross-platform path-string pitfalls of comparing `--show-toplevel` against `dir` (macOS `/var/folders` ↔ `/private/var/folders` symlinks, Windows 8.3 `RUNNER~1` short names, case folding). Same fix applied to all three `isGitRepo` definitions: `cli/src/migrate/local-write.ts`, `cli/src/util/clone-and-stack-push.ts`, `cli/src/util/git-ops.ts`. Regression test in `cli/test/migrate/launchdarkly-write-modes.test.ts`.

## 0.0.48 - 2026-05-15

- feat(qfg-88cx): `qfg migrate --from launchdarkly` ships for real — the previously stubbed source is now a complete LaunchDarkly importer. Phase-1 config-snapshot fetcher walks the LD REST API (projects, environments, context kinds, flags with full per-env targeting, segments per env, optional members and AI Configs) with header auth, offset pagination, and 429 backoff against `X-Ratelimit-Reset`. The converter goes straight from raw LD JSON to `QuonfigFile[]` via a new shared `cli/src/migrate/quonfig-target/` verb library (`ruleset.ts`, `operators.ts`, `values.ts`, `report.ts`) — no provider-neutral IR; Quonfig is the IR. Both write modes inherited from the source-agnostic framework: `--dir` produces a standalone local workspace git repo; `--push --workspace <slug>` clones the hosted Gitea repo, validates, and pushes. Tested against 80 flags + 11 segments + 1 hand-authored fixture exported from the live `competitor-launchdarkly` account into `cli/test/migrate/fixtures/launchdarkly/{raw,expected}/` — 257 LaunchDarkly-specific tests passing, including converter golden tests and a convert→sdk-node-evaluate round-trip. See `project/plans/migrator-launch-darkly.md` for the full design.
- feat(qfg-88cx, D8): generalize the source API-key flag. New `--source-api-key` flag with `QUONFIG_MIGRATE_API_KEY` env, plus per-provider env fallback (`LAUNCHDARKLY_API_KEY`). Existing `--api-key` / `LAUNCH_API_KEY` kept as deprecated aliases for the `launch` source so prior commands still work.
- feat(qfg-mol-bkd): `--full-summary` Phase 2 history backfill for LaunchDarkly — resumable audit-log walker reifies per-change git commits with original author / date / message via `getCommitMeta()`. Pre-flight retention check probes the account's actual audit horizon (LD Developer plans retain only 30 days) and warns the user up-front before the slow phase starts. History is best-effort and provider-dependent: without `--full-summary`, current state only; with it, backfill whatever the source retained; if a provider can't support history, fail fast with a clear message.
- feat(qfg-mol-0iy): the `MIGRATION_REPORT.md` writer now consumes LaunchDarkly converter dispositions — skipped flags (prerequisites, individual targets converted to leading `PROP_IS_ONE_OF` rule, negated comparison/date/semver operators), dropped overrides (`privateAttributes`, experiment-rollout seed/metadata, `clientSideAvailability` mobile-key dimension), coerced sentinels — plus a dedicated "users will be re-bucketed" section listing every flag with a percentage rollout, since LaunchDarkly and Quonfig hash differently. Nothing is silently dropped.

## 0.0.47 - 2026-05-14

- chore(deps): dependency maintenance sweep — bump `zod` 4.1.12 → 4.4.3 and `acorn-walk` 8.3.4 → 8.3.5 (runtime), and `prettier` 3.6.2 → 3.8.3, `msw` 2.10.4 → 2.14.6, `@types/node` 18.19.129 → 18.19.130 (dev). All five dependabot PRs rebased onto the post-`qfg-qilt` test matrix (Windows dropped) and merged green.

## 0.0.46 - 2026-05-14

- feat(qfg-7429): `qfg push` now ships your actual local git commits to the server as a packfile, instead of shipping file deltas and letting the server fabricate a fresh commit. The commit on origin is the commit you made locally — same SHA, same message, same author. Multi-commit history is preserved (N local commits land as N commits, not squashed). A successful `qfg push` leaves your local repo genuinely in sync with origin: no more phantom "ahead by 1" / "local commits diverge" loop. Authorization is per-commit and file-level on pushes to `main`; pushes to other branches are membership-gated only. Requires app-quonfig with the `configs.gitPush` handler (live in production as of 2026-05-14).
- feat(qfg-7429.5): push denials now render per-commit attribution — which commit, which file, which permission was missing. When a forbidden change appears to have come from a non-Quonfig upstream remote, the error includes a `revert-upstream` recovery hint pointing at the offending commit.
- feat(qfg-7429.6): `qfg push` detects the legacy orphan-commit divergence state (created by older CLI versions that fabricated server-side commits) and prints a `git reset --hard origin/<branch>` migration hint instead of failing opaquely.
- feat(qfg-glrd.2): `qfg push` / `qfg pull` resolve the workspace directory from the current working directory — explicit `--dir` is no longer required when you're standing in a workspace. The error when cwd isn't a workspace is now specific.
- feat(qfg-glrd.3): the wrong-directory safety check walks all configured git remotes, not just `origin`, when matching the local checkout against the backend repo.
- fix(qfg-glrd.6): retire the `Pushed-Via` commit trailer. Server-added trailers changed the commit SHA and reintroduced divergence; the push channel is now recorded in the server-side `push_events` audit table instead.

## 0.0.45 - 2026-05-11

- fix(qfg-c3es): bump the hosted JSON Schema URL in `qfg init` templates to `https://api.quonfig.com/schemas/v1/stored-config.json`. 0.0.44 advertised an unversioned URL that didn't actually exist as a route (Next.js served the schema at `/api/schemas/...` while the templates pointed at `/schemas/...`, which 307'd to WorkOS auth on production). app-quonfig now serves the schema at the versioned, no-`/api/`-prefix path; this release aligns the workspace templates so newly-emitted `$schema` references resolve. The `/v1/` segment also gives us an immutable-`$id` escape hatch — future breaking changes ship as `/v2/...` instead of mutating in place.

## 0.0.44 - 2026-05-11

- feat(qfg-sv3c): `qfg init` no longer emits a per-workspace `quonfig.schema.json`. The README.md, CLAUDE.md, and AGENTS.md templates now reference the hosted JSON Schema at `https://api.quonfig.com/schemas/stored-config.json` (served by app-quonfig as of qfg-c3es), so every workspace gets the current schema without needing to re-run `qfg init`. Existing stale `quonfig.schema.json` files in customer repos are left untouched — explicit non-migration decision; they're harmless and the hosted URL takes precedence in `$schema` references. `src/init/schema.ts` is kept (not deleted) because `qfg config-schema --json-schema` and the operator-parity test still import `storedConfigJsonSchema()`.
- fix(schema): align the hand-curated `storedConfigJsonSchema()` with the Zod `StoredConfigSchema` source-of-truth in app-quonfig. Adds the `readyForCleanup` property (added to Zod in qfg-580q, never ported here) and renames `variant.key` → `variant.name` to match the Zod (the cli copy was stale; no workspace data references either field name). Drift surfaced by the new cross-repo drift check in qfg-svmx; the check now reports "No drift detected".

## 0.0.43 - 2026-05-10

- chore(qfg-y7xh): bump `engines.node` floor to `>=20.9.0` to align with the rest of the Quonfig SDK family (Node 20.9 is the minimum LTS that supports `fetch`, `--import`, and the global `crypto` shape we rely on).
- feat(qfg-7jnb.8): `qfg verify` accepts `IS_PRESENT` and `IS_NOT_PRESENT` operators in rule criteria. (Also shipped in 0.0.42; included here for the intentional release-commit gap that 0.0.42's tag covered.)
- fix(qfg-3fc6): `qfg push` on the clone path now picks up untracked files in the working tree instead of silently skipping anything not yet `git add`'d. The clone-path stager was using `git diff --name-only` against `HEAD`, which by definition only sees tracked files; switched to a `git status --porcelain`-based enumeration that includes `??` entries so a brand-new config file gets pushed on first try.
- ci(qfg-uzoo): the cli repo now runs `lint`, `prettier`, `build`, and `test` on every push to `main` (not just PRs) so an admin-merge through a red PR can't silently land a regression. Three "not logged in" tests were leaking the user's real `~/.quonfig/tokens.json` via process-wide env state and have been migrated to the `setupTestAuth` / `cleanupTestAuth` helpers that redirect `~/.quonfig/` to a per-test tmp dir via `QUONFIG_CONFIG_HOME`.
- fix(qfg-3uks): `qfg push --no-interactive` now aborts with a specific, actionable error when the gitea token mint step fails (e.g. expired session, missing scope) instead of silently falling back to an interactive prompt that no automation can answer. The same mint-failure path on the bare-token bootstrap now reports the underlying gitea error rather than a generic "auth failed".
- chore(cli): expand the published `package.json` `description` with a one-liner showing `qfg run` usage so the npm registry page surfaces the new env-injection workflow. Add `.beads/` to `.gitignore`.

## 0.0.42 - 2026-05-07

- feat(qfg-7jnb.8): `qfg verify` accepts `IS_PRESENT` and `IS_NOT_PRESENT` operators in rule criteria. These take only `propertyName` and intentionally have no `valueToMatch`. The verify schema's `OperatorSchema` enum, the `PROPERTY_OPERATORS` set (so missing `propertyName` is still flagged), and the Launch migrator allowlist are all extended in lockstep — the existing parity test asserts the migrator and verify enums never drift. The `qfg init` operator-reference table and `qfg config-schema` REFERENCE table both get a new presence-operator row.
- fix(qfg-7jnb.8): the `QUONFIG_SUPPORTED_OPERATORS` parity test (`test/migrate/operator-validation.test.ts`) now reads the runtime-exported `OPERATORS` tuple from `src/verify/validate.ts` instead of regex-matching an inline `z.enum([...])` literal. The regex hadn't matched since `OPERATORS` was extracted into a `const` (and `z.enum(OPERATORS)` was substituted in its place), so the lockstep guard had been silently failing on `null` — fixed and now actually enforces parity.

## 0.0.41 - 2026-05-06

- fix(qfg-84df): `qfg create … --env-var=X` and `qfg set-default … --env-var=X` no longer fail with `defaultValue.value: Invalid input: expected string, received undefined`. The CLI was emitting `{type: '<scalar>', provided: {…}}`, but the API's `ProvidedValueSchema` is a Zod discriminated union expecting `{type: 'provided', value: {source, lookup}}`. Both write paths now emit the correct shape via the shared `mapConfigValueToDto` helper. Unblocks the encryption-key bootstrap (`qfg create quonfig.secrets.encryption.key --type string --env-var=QUONFIG_ENCRYPTION_KEY`).

## 0.0.40 - 2026-05-06

- feat(qfg-4jya): new `qfg run` command wraps a child process with Quonfig values resolved into env vars — for build steps, migrations, and one-shot scripts that read config from `process.env` before user code runs (e.g. `drizzle-kit migrate`, `next-auth`'s `AUTH_SECRET`). Inline form `qfg run --env DATABASE_URL=db.url -- drizzle-kit migrate` and env-file form `qfg run --env-file=.qfg.env -- next build`. Required `--` separates qfg flags from the child command. Default behavior overrides parent env (`--preserve-env` to skip already-set vars). Fail-fast on missing keys before spawning the child. Auth/environment uses a binary mutually-exclusive rule: Mode A (`QUONFIG_BACKEND_SDK_KEY` set, env encoded in key — error if `--environment` or `QUONFIG_ENVIRONMENT` is also set, even if they would agree) or Mode B (no SDK key, requires exactly one of `--environment` or `QUONFIG_ENVIRONMENT`). Companion docs site update tracked separately (qfg-kj0e).

## 0.0.39 - 2026-05-06

- fix(qfg-57q): `qfg generate` no longer crashes with `template.match is not a function` on workspaces that contain a `weighted_values` rule. The `local-config-reader.mapGitValue` default branch was casting the weighted-values wrapper object into `valueObj.value.string`, and downstream codegen called `.match()` on the object from `MustacheExtractor`. The fix expands `weighted_values` rules into N row values (one per variant) so codegen sees real strings, drops unknown rule types instead of corrupting `value.string`, and adds defensive type guards in `MustacheExtractor.extractSchema` and `SchemaExtractor.getAllStringsAtLocation` so a future malformed row can't crash codegen. JSON-typed configs were always handled correctly via `resolveUserSchema` + `jsonSchemaToZod`; the original bug report's diagnosis ("JSON configs break codegen") was a misattribution — the actual trigger was a sibling string config with a weighted-values rule.

## 0.0.38 - 2026-05-05

- feat(qfg-d6cn): new `qfg activity` namespace surfaces audit-log / history events, with `qfg audit-log`, `qfg history`, and `qfg log` aliases pointing at the same command.
- fix(qfg-kemk): `qfg info` now passes the environment **name** (not UUID) to `evaluationStats`, fixing the empty-stats output users saw when scoping `qfg info` to a specific environment.

## 0.0.37 - 2026-05-03

- feat: `qfg push` sends `expectedSha = origin/main HEAD sha at fetch time` to the server-side `configs.push` optimistic lock (qfg-gj3i). CLI half of the atomic flip with the upcoming app-quonfig change that makes the server enforce this. Bare-path pushes (no `.git/`) omit the field entirely so the server applies its bare-path lock policy unchanged.

## 0.0.36 - 2026-05-03

- feat(qfg-0q1f): `qfg verify` accepts `PROP_SEMVER_LESS_THAN`, `PROP_SEMVER_EQUAL`, and `PROP_SEMVER_GREATER_THAN` operators in rule criteria. Schema's `OperatorSchema` extended; parity test asserts the migrator allowlist stays in lockstep.
- feat(qfg-0q1f): Launch migrator now passes `PROP_SEMVER_*` rules through to the output config instead of skipping them as unsupported. Resolves the FormHealth migration blocker on mobile-app-version-gated flags (qfg-l18w).

## 0.0.35 - 2026-05-03

- fix(qfg-7eig): `MIGRATION_REPORT.md` Counts section now reflects what was actually written to disk per type (flags, configs, segments, schemas, log-levels) instead of the source change-event count. The migrator commit message uses the same per-type summary (e.g. `migrator: imported 166 flag(s), 142 config(s), 1 segment(s) from launch`) instead of `migrator: import 5332 change(s)`.
- fix(qfg-qhk1): migrator now normalizes `/` to `.` in source keys so outputs are always flat `<type-dir>/<key>.json`. Detects post-normalization key collisions and throws `MigratorKeyCollisionError` with both colliding source keys named. Refuses to write nested paths if a translate() emits one. Cleans up empty parent dirs left over from legacy nested layouts on tombstone.
- fix(qfg-l18w): migrator validates rule operators against the Quonfig schema at migrate time. Configs whose rules use unsupported operators (e.g. `PROP_SEMVER_*`) are now per-config skipped — the offending key lands in `MIGRATION_REPORT.md`'s "Skipped invalid configs" section with the operator name(s) listed, instead of silently writing JSON that fails at qfg-verify. A parity test asserts the migrator's allowlist stays in lockstep with verify's `OperatorSchema`.
- fix(qfg-fbh0): when `qfg migrate --push` refuses to clobber a local dir whose origin doesn't match the target, the error now names the most likely cause (you ran `qfg migrate --dir` first, which `git init`'d a no-remote repo) and lists two concrete fixes (re-run with `--push` against a NEW empty path, or `qfg pull` first then re-run). Docs at https://docs.quonfig.com/docs/migrating/from-launch updated to use the proven single-command flow.

## 0.0.34 - 2026-05-03

- fix: `qfg push` refuses to run when local HEAD is behind or has diverged from origin/main. Previously the clone-path push computed `HEAD..origin/main` after fetch and shipped the _reversal_ deltas to the server, silently undoing any commits landed since the user's last `qfg pull`. Working-tree edits the user had not committed were also dropped without warning. Now throws `STALE_HEAD` with a "run `qfg pull` first" message, and warns about every dirty tracked file so the user knows their uncommitted edits were not pushed (qfg-fboj). The same guard also covers the delete-vs-edit silent-revival case (qfg-0j59).
- feat: `qfg pull --rebase` invokes `git pull --rebase origin main` to replay local commits on top of origin. Conflicts are surfaced via standard git markers with a step-by-step recovery recipe (resolve markers → `git add` → `git rebase --continue` → `qfg push`, plus `git rebase --abort` as the escape hatch) (qfg-4tey).
- fix: `qfg pull` divergence error now lists concrete recovery options (rebase vs `git reset --hard origin/main`) with the directory path filled in, instead of the previous "resolve manually" message that left non-git-savvy users stranded.

## 0.0.24 - 2026-04-28

- feat: `qfg login` now opens the WorkOS verification URL in the browser when the user presses Enter. Polling for the device-code token continues regardless, so manual paste still works exactly as before.
- style: prettier --write across the codebase — 20 files reformatted with no semantic changes.

## 0.0.23 - 2026-04-28

- feat: `qfg push` now produces a JSON diff and POSTs it to the new server-side `configs.push` oRPC procedure instead of running `git push` against Gitea with a user-held write token. Surfaces per-file permission denials and conflict→pull-and-retry hints. The bootstrap and migrate carve-outs still mint a write-PAT (qfg-azk.13).
- feat: `qfg verify` validates the renamed `access` enum (`support`, `standard`, `protected-env`, `protected-all-envs`) on configs. Drops the unused `protection` field. JSON Schema generator emits the new enum (qfg-azk.1).
- fix: test-auth-helper now redirects `~/.quonfig/` to a per-test tmp dir via a new `QUONFIG_CONFIG_HOME` env var. Previously `setupTestAuth`/`cleanupTestAuth` overwrote and unlinked the user's real `~/.quonfig/tokens.json` and `~/.quonfig/config` on every CLI test run.

## 0.0.22 - 2026-04-27

- feat: `qfg delete <key>` — server-mediated delete that resolves the key's type via `metadata.list` and dispatches to the existing flags/configs/logLevels delete oRPC endpoints. Confirmation required: `--yes` for scripts, otherwise an interactive type-back prompt; refuses to proceed when stdin is not a TTY without `--yes` (qfg-88a).
- feat: `qfg delete` threads `expectedCommitSha` from `metadata.list` and retries once on a 409 conflict by parsing the fresh SHA from the server message — matches the override pattern (qfg-o2s).
- fix: SDK-key eval path no longer defaults to the dead `api.quonfig.com` hostname. The CLI now resolves the delivery URL via a new `getDeliveryUrl()` helper that returns `QUONFIG_API_URL` if set, else `https://primary.${QUONFIG_DOMAIN || 'quonfig.com'}`. Staging users with `QUONFIG_DOMAIN=quonfig-staging.com` automatically pick up `primary.quonfig-staging.com` with no extra env var.

## 0.0.21 - 2026-04-26

- feat: `qfg override <flag> <value>` rewritten against the new oRPC `flags/findOrCreateOverride` endpoint. Previous releases pointed at the dead Prefab `/internal/ops/v1/assign-variant` endpoint and failed with `Unexpected token <` (qfg-pj0.6, qfg-pj0.1).
- feat: `qfg create --type duration` for ISO-8601 duration configs (qfg-n53).
- feat: `qfg generate` works without `--dir` by cloning the workspace into a tmp dir (qfg-0mj).
- fix: `qfg login` verifies token and config writes actually persisted before reporting success (qfg-2qj).
- fix: recover auth config from existing tokens before declaring `Not logged in` (qfg-ogr).
- fix: codegen `JSON.stringify`s object-form JSON default values; surfaces a clearer hint when `mustache` isn't installed.

## 0.0.20 - 2026-04-24

- chore: fix stale `'gen' command` string in the autogen header emitted by `qfg generate` (both node-ts and react-ts targets). The command has been named `generate` since the Reforge fork; the comment now matches.

  Note: `qfg generate --targets node-ts` output requires `@quonfig/node` **>=0.0.16**, which widens `ContextValue` to `unknown` so the generated `contexts?: Contexts | ContextObj` signatures compile.

## 0.0.11 - 2026-04-18

- fix: `qfg get` resolves `providedBy` (ENV_VAR) pointers and decrypts `decryptWith` ciphertext locally against the new raw-match response shape from `/api/v1/evaluations/evaluate` (qfg-c7d.3). Prior 0.0.10 still expected the legacy shape and silently printed nothing for confidential configs.

## 0.0.8 - 2026-04-17

- fix: `qfg get` sends the environment slug instead of the DB UUID to `/api/v1/evaluations/evaluate` (rename `environmentId` → `environmentName` on that endpoint). Fixes 500s on value evaluation.

## 0.0.6 - 2026-04-11

- feat: workspace-first login UX — picker shows all workspaces across orgs with `Organization / workspace` format
- feat: `qfg workspace switch` — switch workspace without re-authenticating
- feat: `QUONFIG_WORKSPACE=slug` env var and `--workspace` flag to pin workspace per project or per command
- feat: `qfg workspace` — shows current workspace with org name and hints for switching
- chore: `qfg profile` hidden and redirected to `qfg workspace switch` (deprecated)
- chore: `--profile` flag hidden on all commands; use `--workspace` instead

## 0.0.5 - 2026-03-31

- feat: `qfg init` — initialize or update a Quonfig workspace. Creates directory structure, managed docs (README.md, CLAUDE.md, AGENTS.md), `quonfig.schema.json`, git repo, and pre-commit hook. Idempotent — safe to re-run for updates.
  - `--samples` / `--no-samples` to control example config generation
  - `--dry-run` to preview without writing
- feat: `qfg verify` now shows detailed summary of checks performed: file counts by type, rules validated, unique keys verified, segment and schema ref integrity.
- fix: staging and production token storage separated by domain so credentials don't collide.

## 0.0.13 - 2025-12-08

- fix: string/number comparison issue

## 0.0.11 - 2025-11-24

- fix: typos in 'reforge generate --help'

## 0.0.10 - 2025-11-24

- fix: ignore Zod.describe method to not interfere with type generation

## 0.0.9 - 2025-11-20

- feat: upgrade to zod v4 + support for `meta`
- docs: encourage use of direnv when contributing

## 0.0.8 - 2025-10-29

- Added support for `ZodRecord` types in code generation mappers
- Added `-o` / `--output-directory` flag to `generate` command to specify output directory per run

## 0.0.7 - 2025-10-20

- Adds "whoami" command and optional verbose logging to debug login process [#65]
- Updated `get` command to support encrypted config values that need a local env var to decrypt [#66]

## 0.0.6 - 2025-10-13

- fix: Handle enum values that come back as a single string, not an array of strings

## 0.0.5 - 2025-10-09

- Updated `get` command to no longer prompt for an sdk key, ensured no other commands will either
- Updated `create` command to better handle creation of encrypted values

## 0.0.4 - 2025-10-09

- Adds mcp command to assist installation of quonfig's mcp in claude desktop
- Clean up logging output (especially test output)
- Improve the get command to interactively prompt for a key and confirm it exists before proceeding

## 0.0.3 - 2025-10-07

- fix: automated release process

## 0.0.2

N/A

## 0.0.1 - 2025-10-07

- feat: OAuth login with JWT authentication and v1 API migration
- feat: nodejs typegen shouldn't generate unnecessary async methods
- feat: expose the reforge client directly in nodejs typegen

## 0.0.0-pre.11 - 2025-10-01

- fix: don't assume feature flags are boolean values in typegen

## 0.0.0-pre.10 - 2025-09-30

- Type generation improvements to support javascript sdk

## 0.0.0-pre.9 - 2025-09-05

- Type generation improvements to support module augmentation

## 0.0.0-pre.8 - 2025-08-18

- Type generation support for node + react

## 0.0.0-pre.0 - 2025-08-04

- Reforge rebrand

# @prefab-cloud/prefab

All releases below were released as part of the
[@prefab-cloud/prefab-cli](https://github.com/prefab-cloud/prefab-cli) package.

## @prefab-cloud/prefab - [0.4.6](https://github.com/oclif/hello-world/compare/0.4.5...0.4.6) (2023-11-11)

### Bug Fixes

- **deps:** bump @oclif/plugin-plugins from 4.0.2 to 4.1.5 ([90e69e5](https://github.com/oclif/hello-world/commit/90e69e58caab0d401869a7523dbcd1387803234d))

## @prefab-cloud/prefab - [0.4.5](https://github.com/oclif/hello-world/compare/0.4.4...0.4.5) (2023-11-05)

### Bug Fixes

- **deps:** bump @oclif/plugin-help from 5.2.19 to 5.2.20 ([d710325](https://github.com/oclif/hello-world/commit/d710325af125cd0acc4cb7ee732569efa29d9e6c))

## @prefab-cloud/prefab - [0.4.4](https://github.com/oclif/hello-world/compare/0.4.3...0.4.4) (2023-10-28)

### Bug Fixes

- **deps:** bump @oclif/plugin-plugins from 3.7.0 to 3.9.4 ([8369b56](https://github.com/oclif/hello-world/commit/8369b566d0ce50909e54b477ae5bb6c11b082f3d))

## @prefab-cloud/prefab - [0.4.3](https://github.com/oclif/hello-world/compare/0.4.2...0.4.3) (2023-10-10)

### Bug Fixes

- update dev.cmd too ([2ce7bdc](https://github.com/oclif/hello-world/commit/2ce7bdc2c2b262f8f16bcab62fe7c9c5dd8d3f48))
- use node with ts-node loader ([5f406d6](https://github.com/oclif/hello-world/commit/5f406d6dd2ce06bcfe50a9c003bcfe25c63d93b4))

## @prefab-cloud/prefab - [0.4.2](https://github.com/oclif/hello-world/compare/0.4.1...0.4.2) (2023-10-09)

### Bug Fixes

- use latest eslint-config-oclif-typescript ([a010663](https://github.com/oclif/hello-world/commit/a010663092a2c269c56cecc96bfd4ff3bcb4a2f1))

## @prefab-cloud/prefab - [0.4.1](https://github.com/oclif/hello-world/compare/0.4.0...0.4.1) (2023-10-04)

### Bug Fixes

- deps ([ede92f9](https://github.com/oclif/hello-world/commit/ede92f95be182a8cd08f970781988959e02550b0))
- satisfy linter ([896fd96](https://github.com/oclif/hello-world/commit/896fd96ab5821774751811567ab7d97d01e8bb2b))

# [0.4.0](https://github.com/oclif/hello-world/compare/0.3.0...0.4.0) (2023-10-04)

### Features

- bump core, add prettier ([5be0350](https://github.com/oclif/hello-world/commit/5be0350ed4446ec1fc2eba55b73b459875f8b90b))

# [0.3.0](https://github.com/oclif/hello-world/compare/0.2.3...0.3.0) (2023-09-18)

### Features

- update eslint configs ([85c1530](https://github.com/oclif/hello-world/commit/85c15307f8faefb2646050276a58c310f48cff2b))

## @prefab-cloud/prefab - [0.2.3](https://github.com/oclif/hello-world/compare/0.2.2...0.2.3) (2023-09-17)

### Bug Fixes

- **deps:** bump @oclif/plugin-plugins from 3.4.0 to 3.7.0 ([04939c2](https://github.com/oclif/hello-world/commit/04939c21e6db4018ab8655c1f37ae3c10d85f0d1))

## @prefab-cloud/prefab - [0.2.2](https://github.com/oclif/hello-world/compare/0.2.1...0.2.2) (2023-09-16)

### Bug Fixes

- **deps:** bump @oclif/core from 3.0.0-beta.12 to 3.0.0-beta.13 ([f054f82](https://github.com/oclif/hello-world/commit/f054f823c30b6080ae005a8f9fe5dd30290ad061))

## @prefab-cloud/prefab - [0.2.1](https://github.com/oclif/hello-world/compare/0.2.0...0.2.1) (2023-09-09)

### Bug Fixes

- **deps:** bump @oclif/plugin-help from 5.2.17 to 5.2.19 ([60d2b33](https://github.com/oclif/hello-world/commit/60d2b338401d4d9a5790416c99b7cbe6c019346f))

# [0.2.0](https://github.com/oclif/hello-world/compare/0.1.6...0.2.0) (2023-09-07)

### Features

- use ts-node in bin/dev.js ([6ab5e0f](https://github.com/oclif/hello-world/commit/6ab5e0f31cb7c09c196d30bd3ecdf2f9e7462ea8))

## @prefab-cloud/prefab - [0.1.6](https://github.com/oclif/hello-world/compare/0.1.5...0.1.6) (2023-09-05)

### Bug Fixes

- remove ts-node loader ([370eba5](https://github.com/oclif/hello-world/commit/370eba5db778c240bf95fca27f5afac71aa48466))

## @prefab-cloud/prefab - [0.1.5](https://github.com/oclif/hello-world/compare/0.1.4...0.1.5) (2023-09-05)

### Bug Fixes

- update bin scripts ([9d14905](https://github.com/oclif/hello-world/commit/9d1490590a11ff79f817dd8ec8e9a548b70d9aa6))

## @prefab-cloud/prefab - [0.1.4](https://github.com/oclif/hello-world/compare/0.1.3...0.1.4) (2023-09-03)

### Bug Fixes

- **deps:** bump @oclif/core from 3.0.0-beta.6 to 3.0.0-beta.12 ([4a67b9f](https://github.com/oclif/hello-world/commit/4a67b9f67e287de7fca92376899b00cab25a2ada))

## @prefab-cloud/prefab - [0.1.3](https://github.com/oclif/hello-world/compare/0.1.2...0.1.3) (2023-09-02)

### Bug Fixes

- **deps:** bump @oclif/plugin-plugins from 3.3.2 to 3.4.0 ([d077b38](https://github.com/oclif/hello-world/commit/d077b38d54d06aefd3ffc3d78235f4a682da423b))

## @prefab-cloud/prefab - [0.1.2](https://github.com/oclif/hello-world/compare/0.1.1...0.1.2) (2023-08-31)

### Bug Fixes

- use core v3 ([0896ec1](https://github.com/oclif/hello-world/commit/0896ec15081020dd38f8cf9a26fd61f899182d29))

## @prefab-cloud/prefab - [0.1.1](https://github.com/oclif/hello-world/compare/0.1.0...0.1.1) (2023-08-23)

### Bug Fixes

- add void to bin scripts ([a3e257e](https://github.com/oclif/hello-world/commit/a3e257efa4984834d221ec356dc5269dc8c39ee9))

# [0.1.0](https://github.com/oclif/hello-world/compare/0.0.10...0.1.0) (2023-08-21)

### Features

- remove ts-node/esm shebang ([c2c3aab](https://github.com/oclif/hello-world/commit/c2c3aabcea5edf646ef87874cd4c7b87ad05c5f5))

## @prefab-cloud/prefab - [0.0.10](https://github.com/oclif/hello-world/compare/0.0.9...0.0.10) (2023-08-13)

### Bug Fixes

- **deps:** bump @oclif/plugin-help from 5.2.15 to 5.2.17 ([08b2587](https://github.com/oclif/hello-world/commit/08b25875b07788a2969393efcbb7b1d7a1bdc1dd))

## @prefab-cloud/prefab - [0.0.9](https://github.com/oclif/hello-world/compare/0.0.8...0.0.9) (2023-08-12)

### Bug Fixes

- **deps:** bump @oclif/plugin-plugins from 3.1.8 to 3.2.6 ([11e89e0](https://github.com/oclif/hello-world/commit/11e89e06d3eb1e12104bd562ff79ca2eaf0e3425))

## @prefab-cloud/prefab - [0.0.8](https://github.com/oclif/hello-world/compare/0.0.7...0.0.8) (2023-08-12)

### Bug Fixes

- **deps:** bump @oclif/core from 2.11.7 to 2.11.8 ([ff1da5a](https://github.com/oclif/hello-world/commit/ff1da5aa66ede6dc657f2ceb0c57b3a3d71fa8ba))

## @prefab-cloud/prefab - [0.0.7](https://github.com/oclif/hello-world/compare/0.0.6...0.0.7) (2023-08-10)

### Bug Fixes

- update tsconfig ([0cd7321](https://github.com/oclif/hello-world/commit/0cd73218c2a0c3fc44de072331a1b77217d06cc9))

## @prefab-cloud/prefab - [0.0.6](https://github.com/oclif/hello-world/compare/0.0.5...0.0.6) (2023-08-10)

### Bug Fixes

- bin/dev shebang ([e1633f2](https://github.com/oclif/hello-world/commit/e1633f21c04eec833747080a3da9e10b51653840))

## @prefab-cloud/prefab - [0.0.5](https://github.com/oclif/hello-world/compare/0.0.4...0.0.5) (2023-08-09)

### Bug Fixes

- bin/run shebang ([abbf92a](https://github.com/oclif/hello-world/commit/abbf92ab774077ef2e3634c6c8b679932d5f6158))

## @prefab-cloud/prefab - [0.0.4](https://github.com/oclif/hello-world/compare/0.0.3...0.0.4) (2023-08-06)

### Bug Fixes

- **deps:** bump @oclif/plugin-help from 5.2.14 to 5.2.15 ([5a25888](https://github.com/oclif/hello-world/commit/5a258889436705c8a430188343294660b0aec8af))

## @prefab-cloud/prefab - [0.0.3](https://github.com/oclif/hello-world/compare/0.0.2...0.0.3) (2023-08-03)

### Bug Fixes

- add experimentalSpecifierResolution ([a57c7e0](https://github.com/oclif/hello-world/commit/a57c7e07f2cfcc6a67d598773fe3a6ab7903c4ae))

## @prefab-cloud/prefab - [0.0.2](https://github.com/oclif/hello-world/compare/0.0.1...0.0.2) (2023-07-29)

### Bug Fixes

- **deps:** bump @oclif/core from 2.10.0 to 2.11.1 ([2a28629](https://github.com/oclif/hello-world/commit/2a286297f0e021df4ab2c3f33686b142351c70ea))

## @prefab-cloud/prefab - [0.0.1](https://github.com/oclif/hello-world/compare/27cc5bb44cc4aee53f74bfaef39c1fe03e637d72...0.0.1) (2023-07-27)

### Bug Fixes

- **deps:** bump @oclif/core from 2.9.4 to 2.10.0 ([27cc5bb](https://github.com/oclif/hello-world/commit/27cc5bb44cc4aee53f74bfaef39c1fe03e637d72))
