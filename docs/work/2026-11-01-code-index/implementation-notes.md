# Codebase index implementation notes

## 2026-11-01: build decisions and confirmed facts

- The implementation follows the approved phase 1 brief at base `31011e8`. The scope document stays unchanged.
- New modules use `.mjs`, as required by the brief. The repository already uses ES modules and supports Node 20 or later.
- No package dependency is added. Typecheck and lint configuration remain outside this feature scope. Their verification state lives in [status](../../status.md).
- `lib/codebase-index/header.mjs` centralizes the shared header reader. `lib/analyze.mjs` delegates to it, and index purposes use the same reader.
- The header reader keeps all non-license leading comments, including adjacent declaration documentation. This preserves its previous comment-combination behavior.
- The name table uses `surfaces` from `lib/api-compare.mjs`. Exact names include aliases, `default`, named default-function bindings and qualified local names.
- Re-export paths remain separate lookup records, each with its declaring file. This preserves the consumer evidence for each public alias.
- External or unresolved re-export records carry `declarationState: UNKNOWN`. Their stored location identifies the re-export syntax, not a proven external declaration.
- Nested members are local declaration records. The analyzer's member-level `exported` flag does not establish a separately importable module export.
- Route matching uses the existing route parameters and inventories. Parent support files follow physical folder ancestry within the same router and root.
- Electron process labels follow non-type import edges from resolved entries. Any unresolved entry keeps the process label unknown.
- `index file` accepts manifest and schema paths for configuration inventories. This gives brief omissions a lookup without adding another command.
- A refresh without an explicit selector uses the working tree. Lookups use the current generation. Conflicting explicit selectors require a refresh.
- Content hashes supplement `analysisInputs` and `changedInputs`. Commit, worktree-diff, coverage, labels, types and base-branch changes alone are excluded.
- The settings input has a canonical structural hash, including when the settings file is absent. Output-only and compiler-only settings do not invalidate navigation facts.
- Mapped source symlinks include the source contents that the collector reads. Environment-template symlinks are not followed.
- All other Git-visible paths retain a presence hash, because an added asset can resolve an existing import. Resolver JSON files in dot folders retain content hashes.
- Generation publication uses an atomic `current` symlink replacement. Stable brief and folder symlinks support plain file reads.
- Readers verify checksums and load one generation into memory. A concurrent prune can cause a retry before any output is emitted.
- Published markers prevent pruning another writer's unpublished generation. Old published generations are removed after publication.
- The index retains all lookup facts. Removing a stored analysis does not remove navigation facts.
- A refresh reuses header purposes when file contents and the header reader are unchanged. Headerless files still apply current descriptions without another syntax parse.
- The token estimate is provisionally four UTF-8 bytes per token. All provisional limits live in `lib/codebase-index/limits.mjs`.
- The budget floor is 256 estimated tokens. The next complete record can require a larger page minimum, which the error reports.
- The implementation refuses a budget that cannot hold that record. It does not split a signature, route candidate or channel record in the middle.
- Complete default output takes precedence over the provisional size targets. Long signatures, paths or purposes can exceed those targets without an explicit budget.
- The size cases use bounded fixtures. They do not establish a universal default size cap. The deferred measurement must assess real repositories.
- Markdown groups channel calls by process so the provisional twenty-call fixture fits its lookup limit. JSON retains each call's process field.
- The hook runner is copied into the target repository. It needs Node and the installed `code-map` executable, without a new runtime package.
- The runner shares one deadline across a missing-index refresh and the following brief retry. All failure paths exit zero.
- The main dispatch awaits output flushing before it exits. This prevents large pipe output from being cut despite an absent budget (`lib/codebase-index/cli.mjs`, `indexCli`).
- Hook installation plans and validates settings before writing. Existing hooks and settings are retained. Outside paths produce printed instructions.
- The shared block markers match only complete lines after surrounding whitespace and a trailing carriage return are removed. Inline marker examples are ordinary text.
- An absent marker pair triggers the first append. An incomplete, repeated or reversed pair fails before any installation write.
- The first append adds one blank separator when necessary. An existing final blank line is preserved without another blank line.
- The `AGENTS.md` block has one production constant. Its approved SHA-256 is `cd15f1d691cd8f75df6be4f11e1a4d47a56b239bd74f709cccbba9286d0ab832`.
- No measurement repositories were selected. Tokenizer calibration, performance acceptance and human session-context acceptance remain deferred under the brief.

## 2026-11-01: Codex hook evidence

The installed executable reports `codex-cli 0.166.0`. The source at tag `rust-v0.166.0` confirms both required capabilities:

1. [Configuration state, lines 225–242](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/config/src/state.rs#L225-L242) maps project layers to their `.codex` folder and exposes that folder for hook discovery.
2. [Hook discovery, lines 176–196](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/hooks/src/engine/discovery.rs#L176-L196) loads JSON hooks from each configuration layer's hook folder.
3. [Session-start handling, lines 305–313](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/hooks/src/events/session_start.rs#L305-L313) appends successful plain stdout as additional model context.
4. [Hook trust, lines 836–882](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/hooks/src/engine/discovery.rs#L836-L882) computes declaration hashes and checks trusted hashes. Installation does not approve these definitions.
5. [Official hook documentation](https://learn.chatgpt.com/docs/hooks) also documents project files and SessionStart context. [Configuration guidance](https://learn.chatgpt.com/docs/config-file/config-advanced) states that project trust applies.

The installer therefore merges project `.codex/hooks.json`. It never writes user-level settings.
Human acceptance of a new Claude or Codex session remains deferred as AC14. Source confirmation does not establish that acceptance.

## 2026-11-01: documentation impact audit

The checkout started at `31011e8` on the requested new branch. The reflog later recorded commit `d4ec1a0` at 12:17:24 local time.
This turn issued no repository commit or push command. The commit is retained because its creation was outside this turn's commands.
It includes the initial implementation and the previously untracked scope file. Later corrections remain in the working tree.
The scope content digest remains `84963a703949246b1021aa16f1ba9da2d1b32d3f89112d960830dc111d578a2c`.

| Document | Previous gap | Action |
| --- | --- | --- |
| `lib/cli-help.mjs` | No index command discovery | Add exactly nine command lines and the budget option |
| `AI-AGENT-USE.md` | No compact navigation workflow | Add freshness, lookups, refresh and hook guidance |
| `skills/code-map/SKILL.md` | No trigger for navigation questions | Extend description and add a short section |
| `skills/code-map/references/index.md` | Missing | Add portable agent instructions |
| `docs/codebase-index.md` | Missing | Add commands, facts, storage, freshness, recovery and hooks |
| `CHANGELOG.md` | No phase 1 entry | Add the visible feature and header-reader correction |
| `docs/status.md` | No phase 1 evidence home | Record checks and remaining acceptance work |

Existing inspection, verification and map-page interfaces are unchanged. Their reference pages need no feature changes.
No new irreversible architecture choice requires an ADR. The approved scope already selects the storage and parser approach.
