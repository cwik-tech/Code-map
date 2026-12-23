# Codebase index

The index gives people and agents compact navigation facts without model calls or source execution.
It reuses the stored analysis and file cache. The code remains the source of truth.

## Commands

Run these commands inside the target Git repository:

| Command | Output or action |
| --- | --- |
| `code-map index --worktree` | Refresh the brief, folder details and lookup records |
| `code-map index brief` | Print the brief |
| `code-map index folder lib` | List direct children of a folder, without subfolders |
| `code-map index file lib/analyze.mjs` | Print purpose, size, export signatures, imports, importers, tests and history |
| `code-map index symbol analyzeFile` | Find exact exported or declared names across TS/JS, Python, Shell and Rust |
| `code-map index callers analyzeFile` | Find static source and test callers of a symbol |
| `code-map index route /settings` | List static Next.js route candidates, their parents and Playwright E2E candidate links |
| `code-map index channel open-file` | List matching Electron IPC calls and Tauri command handlers paired with `invoke` calls |
| `code-map index check` | Check structural freshness with one line and an exit code |
| `code-map index hooks --worktree` | Merge repository agent hooks and offer a Git hook |

`index route` and `index channel` without a value list all their candidates.
`index file` also accepts a package manifest or schema path to retrieve script names or model names.
A missing file, symbol, route or channel produces "not found" with an UNKNOWN warning.

## Options and headers

| Option | Behavior |
| --- | --- |
| `--worktree` | Refresh from current files. This is the refresh default |
| `--ref <ref>` | Refresh from a commit, branch or tag |
| `--store <folder>` | Select the existing analysis store outside the repository and its Git folders |
| `--json` | Return structured records instead of Markdown |
| `--budget <tokens>` | Bound the complete output by an estimated token count |
| `--offset <n>` | Continue from an item position |

Lookups read one stored generation. A conflicting explicit selector requires a refresh.
Each output except `index check` has a header, also as a structured object in JSON.
The header gives the update time, commit, branches, uncommitted digest, Code-map version and analyzer source digest.
The header also gives the history commit, estimated output size and the exact freshness command.
That command retains the refresh selector and explicit store selection, including environment-selected stores.

No budget applies by default. File, folder and lookup outputs keep every record.
The brief bounds its entry, hub, largest-file, route, channel, script and model lists, and reports omitted counts.
Its folder table is one Markdown table with total lines and the largest individual file as separate columns.
The table has a Purpose column only when at least one folder has a purpose in the descriptions file.
Entry points appear once per path, best reason first: the Electron main file, Electron preload files, the module scripts of HTML pages such as `index.html`, package scripts, then other starts.
A file that only a test starts is not an entry point.
Folder details give one line for each file, with its export names on a second line, and omit signatures.
They mark entry points, orphans, files without a purpose and Next.js classification.
The file lookup gives one line for each export, with "no doc" for an export without a doc comment.
Text output contains no JSON. Use `--json` for structured records.

The provisional estimate is UTF-8 bytes divided by four, rounded up.
Budgets include the header, JSON syntax and continuation command.
The minimum floor is 256 estimated tokens. A larger complete record raises the minimum for that page.
A smaller budget gives an error with the required minimum. Records are never cut in the middle.
A cut page gives an omitted count and an exact continuation command.
Use the same budget and format with that command. The pages contain each selected record once.
Folder ranking puts entry points first, then files with more importers, then path order.
Real tokenizer calibration and reference-repository timing measurements remain deferred.

## Facts and their limits

Purposes come from leading source comments, then current descriptions, then an explicit "no purpose" mark.
Copyright and license comments are skipped. A description with a changed export fingerprint is stale.
The brief counts missing purposes and undocumented exports. File lookups list undocumented export names.
Signatures come from syntax and retain the analyzer's existing signature limits.

Symbol names are case-sensitive. Aliases retain their declaring file and declared name.
`default` finds default exports. Nested local names use `Class.method`.
Re-export cycles use the existing bounded surface resolver. External or unresolved declarations remain uncertain.
Export consumers are importer files, with source users before test users. They are not call sites.
Local declarations have kind and line range, without signature or consumer claims.

Routes retain router, root, groups, slots, dynamic parameters, catch-all parameters and interception.
Every matching candidate appears. Parent layout, template, loading and error files retain their own classification.
Pages Router candidates include `_app` and `_document` when present.
Pages Router modules stay "not classified", API methods stay UNKNOWN, and outside-root files stay "not analyzed".
No lookup applies runtime rewrites, redirects or middleware decisions.

Channel lookups retain exact and prefix-pattern matches, call locations, kind, direction, wrappers and static leads.
Each lookup also reports the number of UNKNOWN channel calls.
Process labels come from value-import reachability from resolved main and preload entries.
Both entries reaching a file gives "shared". Unresolved entries give "unknown".
An unreached page endpoint gets "page, process not proven". A missing handler is not proof of runtime absence.

Python and shell source files, symbols and test files are included in the index.
Rust crates, items and `#[tauri::command]` handlers are indexed for navigation only and emit zero lint findings.
"Not found" messages list the searched languages and indexed file counts.

## Storage and recovery

Each checkout stores its index outside the repository under `<store>/indexes/<worktree-hash>/` (default `~/.cache/code-map/indexes/<worktree-hash>/`).
No files or symlinks are written inside the working tree during `code-map index`.
The store honors `--store`, `CODE_MAP_STORE` and `XDG_CACHE_HOME`.
The heavy analysis store stays separate in `<store>/analyses/`. Lookups continue after that store removes an analysis.

Each refresh writes a complete generation with lookup records, a brief, folder details and content checksums.
One atomic symlink replacement selects the current generation.
`<store>/indexes/<worktree-hash>/brief.md` and `folders/` resolve through that pointer.
Folder filenames use path digests. The records in `current/index.json` retain the original folder and file paths.
CLI readers load one validated generation into memory. A concurrent removal causes a retry from the current pointer.
Only previously published generations can be pruned. An overlapping writer's incomplete generation is retained until publication.
A missing file or a checksum failure makes the generation missing.

Run `code-map index --worktree` to recover a missing or damaged generation.
The ignored index does not change the working-tree analysis identity.

## Freshness

`index check` exits with 0 for current structural contents, 1 for stale or missing contents, and 2 when checking fails.
It prints one line without a header. With `--json`, that line is a JSON state record.
The stale line names changed input kinds and gives the refresh command.
Coverage reports, intent labels, optional compiler evidence and the base branch do not invalidate navigation facts.
Mapped input hashes, settings, installed resolution state, analyzer source, parser versions and Python identity do invalidate them.
Input hashes cover source and test files, descriptions, routes outside roots, manifests, resolver configuration, templates and schemas.
Other paths retain presence hashes for import resolution. Extended JSON configurations in dot folders retain content hashes.

A commit alone does not invalidate structure. History facts retain their own commit.
The check warns when history comes from an older commit or history snapshot, while preserving exit 0.
An unchanged refresh reuses the current generation without parsing files again.

## Hooks

The installer preserves existing Claude and Codex settings and appends missing `SessionStart` and `Stop` entries.
The session-start runner loads `code-map index brief --worktree`.
When the index is missing or damaged, it starts a background refresh and prints one line about it, so the session does not wait for the first build.
The Stop runner and the Git pre-commit hook start `code-map index --worktree` in a detached background worker and return at once.
The worker holds `refresh.lock` inside `<store>/indexes/<worktree-hash>/`. A refresh request during a running refresh writes `refresh.pending`, and the worker then refreshes again, up to three times.
A lock whose process has ended, or that is older than the refresh time limit, is replaced.
The installer also creates or replaces only the marked codebase-index block in `AGENTS.md`.
The annotation rules require a source header and a doc comment for each exported declaration.
Agents without hooks use the same start and end steps from `AGENTS.md`.

Codex 0.166.0 supports project `.codex/hooks.json` and model context from successful `SessionStart` stdout.
Project trust and hook-definition trust still apply. Trust the definitions in Codex before use.
Refer to [the implementation notes](work/2026-11-01-code-index/implementation-notes.md) for version-specific source evidence.

Git selects its hooks folder. The installer writes only inside the repository or its Git folders, including linked worktrees.
For an existing pre-commit hook, the installer prints an extra command and preserves the existing hook's exit behavior.
For an external hooks folder or external settings symlink, the installer prints entries without writing outside the repository.
No user-level Codex or Claude file is edited.

The standalone Node runner gives the brief a provisional 30-second timeout and a 1 MiB stdout limit.
A background refresh has a 10-minute time limit.
Failure, missing tools, timeout and unavailable stores produce one reason and exit zero.
The Git wrapper also exits zero if Node is unavailable. No installed Code-map hook blocks a commit or session.

See [agent use](../AI-AGENT-USE.md), [the skill reference](../skills/code-map/references/index.md) and [current verification status](status.md).
