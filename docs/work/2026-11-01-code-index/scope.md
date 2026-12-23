# Scope of work: the Code-map codebase index

**Status:** draft for review, written on 2026-11-01 and revised on the same day after an independent Codex review (section 15). Section 3 records the decisions that Tomasz made on 2026-11-01, in three rounds. Section 12 gives each decision with its reasons. No decision is open. Implementation of phase 1 started on 2026-11-01. All statements about current Code-map behavior were checked in the source at commit `31011e8` on `main` and carry `file:line` references. Text marked **Proposal** is a suggestion of the author of this document. It is not a decision.

## 1. Purpose and the problem

### 1.1 Why this feature exists

Coding agents spend many tokens to find their way in a codebase before they can start the real task. Most agent harnesses have a "scout" for this work: an agent that runs searches, opens files and follows dead ends. Tomasz builds such harnesses and uses Claude Code, Codex, OpenCode and Kimi as agents.

Tomasz asked whether a mechanical script, started by a hook at the end of agent work, can write an index of the codebase. The goal is that agents spend fewer tokens on exploration. A Claude Desktop chat discussed the idea (appendix A). Its conclusion has two parts:

- A plain file list saves little. An agent gets a file list with one command, and a list cannot answer "where is X handled?"
- The value is a symbol-level map in three tiers: a small brief that agents always load, a detail for each folder on demand, and lookup commands that print only a few lines.

Code-map already collects most of the facts for such a map, with real parsers. It does not give these facts to an agent in a small form. This document defines the scope of work to add that form: the codebase index.

### 1.2 Terms

| Term | Meaning |
| --- | --- |
| Token | The unit of text that a language model reads and that the provider bills. In English text and code, one token is about 3 to 4 bytes |
| AST (abstract syntax tree) | The tree of named parts (declarations, imports, calls) that a parser builds from source text. A tool that reads the tree sees structure, not text, so comments and strings do not confuse it |
| Hook | A command that a program runs automatically at a fixed event. Claude Code and Codex run hooks at session start and when the agent stops. Git runs a pre-commit hook before each commit |
| Scout | An agent, or the first part of an agent's work, that explores the codebase before the real task |
| Index | The new Code-map output that this document defines: the brief, the folder details and the lookups. It is not the Git index (the staging area) |
| Brief | The first tier of the index: a small text (target 1,000 to 2,000 tokens) that a hook loads at session start. `code-map index brief` prints it |
| Folder detail | The second tier: one entry for each file of one folder. `code-map index folder <path>` prints it |
| Lookup | The third tier: `index file`, `index symbol`, `index route` and `index channel`. Each one prints a few lines about one item |
| Generation | One complete set of index files that one refresh wrote |
| Stored analysis | The analysis that `code-map inspect --summary` saves, so that later commands read it without a new scan |
| Store | A private folder on the developer's computer, outside every repository, where Code-map keeps its working data for all repositories: stored analyses, the file cache, keys and run records. The default is `~/.cache/code-map`. `--store` or `CODE_MAP_STORE` selects another folder (`lib/store.mjs:21-27`). Agents do not read the store |
| Index folder | The folder in the repository that holds the index files, if decision D1 selects option C: `.code-map/index/`, ignored by Git |
| Stale | Not in agreement with the current code |
| Importers | The source files that import a given file. Code-map uses this term in its reports |
| Consumers | The files that import a given export |
| UNKNOWN | Code-map's state for a fact that its static analysis cannot decide. The index keeps this state and does not guess |

In Code-map, "the overview" already means the output of `inspect --summary` (`lib/overview.mjs:2`, `lib/cli-help.mjs:10`). This document uses "brief" for the first tier of the index, so that the two outputs keep different names.

### 1.3 What Code-map gives an agent today

Today, Code-map outputs serve code-health checks and change verification. A first session measured them on Code-map itself on 2026-11-01 (commit `31011e8`, 387 source files). The token numbers divide the size in bytes by 3 and by 4. No real tokenizer was used.

| Output | Size | Tokens (estimate) |
| --- | --- | --- |
| `code-map inspect --summary --ref HEAD` (mostly code-health findings) | 44 KB | about 11,000 |
| `code-map inspect --ref HEAD --file lib/file-cache.mjs` (one file of 118 lines) | 94 KB | about 23,000 |
| `code-map inspect --analysis <id> --full` | 24.8 MB | not usable by an agent |

The summary lists mostly findings. The file report holds the complete record of the selected file, together with its test units and test cases (`lib/analysis.mjs:173-190`). Neither output is small enough to load at each session start. Neither output answers "where is X defined?" by name.

These parts of an index do not exist in Code-map today:

- There is no small Markdown text about the whole codebase.
- There is no token budget, and no ranking that decides what to cut.
- There is no lookup by symbol name. `inspect` selects files by path only (`lib/cli-help.mjs:57`).
- There is no token count for each file. Code-map counts lines (`lib/analysis.mjs:72`).
- There is no automatic hook. `code-map init` only writes `.code-map.json` and adds `"map": "code-map"` to the `package.json` scripts (`bin/code-map.mjs:269-288`).

## 2. Users and use

### 2.1 How agents run the index

Claude Code and Codex already run Code-map as a command-line tool. The `code-map` skill (`skills/code-map/SKILL.md`) tells them when and how. The index commands work in the same way: the agent runs a command in its shell and reads the printed text. The index needs no new tool protocol.

Two places enforce the use of the index:

1. The `AGENTS.md` file of each project. A rule tells every agent to load the brief, to check freshness and to use the lookups before it searches.
2. The agent roles. Each role definition names the index commands for its work.

### 2.2 Commands for each role

| Role | Work | Index commands |
| --- | --- | --- |
| Every agent | Starts a session | `index brief`, which a hook loads |
| Coordinator | Starts tasks, gives work to other agents, closes tasks | `index`, `index check`, `index brief` |
| Architect | Plans a change across folders | `index brief`, `index folder` |
| Builder | Finds and changes code | `index file`, `index symbol`, `index route` (Next.js), `index channel` (Electron) |
| Reviewer | Checks the consumers and the tests of changed files | `index file`, `index symbol` |

### 2.3 Rule text for `AGENTS.md` (proposal)

The rule also serves agents without hooks, for example OpenCode and Kimi (decision 13). Steps 1 and 7 do the work of the hooks for them. The block also holds the annotation rule of decision D3.

Two programs write this block into the `AGENTS.md` of a target repository: `code-map index hooks` and Tomasz's agent harness (decision 17). Both write the same text between the same two marker lines. A second write replaces only the text between the markers, so the rest of `AGENTS.md` stays unchanged.

```markdown
<!-- code-map:index:start -->
## Codebase index

1. At session start, read the index brief. If a hook did not load it, read `.code-map/index/brief.md`. If that file does not exist, run `code-map index --worktree` and then read it.
2. Read the "Updated" line of the brief. Then run the check command that the brief header gives.
3. If the check exits with 1, run `code-map index --worktree` before you use the index.
4. Find code with `code-map index symbol`, `index file`, `index folder`, `index route` or `index channel` before you search with grep or open many files.
5. Use the index to find code. The code is the source of truth. Read a file before you change it.
6. If a lookup says UNKNOWN or "not found", search the code. The index does not prove that something is absent.
7. Before you end a task, run `code-map index --worktree`. If an end-of-task hook does this for you, skip this step.

## Code annotation

1. Start every source file with a header comment of one or two sentences. Say what the file does, not how.
2. Give every exported function, component, class and type a doc comment: JSDoc in TypeScript and JavaScript, a docstring in Python.
3. Comment a local helper function only when its name and its code do not show why it exists.
4. When you change what a file or an export does, change its comment in the same commit.
<!-- code-map:index:end -->
```

## 3. Decisions taken (Tomasz, 2026-11-01)

1. **One tool.** Build the index inside Code-map. Do not build a separate tool or a second parser.
2. **Languages.** Start with Next.js and Electron projects in TypeScript. Python comes next and is important, so the design must not block it. Code-map already scans Python.
3. **Use.** Claude and Codex use the index commands through the `code-map` skill, in the same way as they use Code-map today. Each project's `AGENTS.md` and each agent role (for example architect, builder, reviewer and coordinator) enforce the use.
4. **Command names.** The command names in section 5.1 are approved. Section 5.3 gives the names that were avoided and the reasons.
5. **Freshness.** Every index file carries a last-updated date. The skill and the `AGENTS.md` rule tell the agent to read that date and to run `code-map index check` before it trusts the index. When the index is stale, the agent runs `code-map index`. The recommended header holds the date and time of the last update for people, plus the commit and a digest of uncommitted changes for an exact check. A date alone is not sufficient, because a file can change minutes after the update.
6. **Parsers.** Keep the current parsers. Code-map already uses ASTs: the TypeScript compiler for JS, TS, TSX and JSX, the Python standard `ast` module, and its own shell parser (section 4.1). tree-sitter, which Aider uses, was considered and not chosen. It gives syntax only, without types or import resolution, and it needs new native or WebAssembly packages. It is better only when many more languages are necessary. Regular expressions were rejected, because they break on comments, strings, multi-line signatures and re-exports.

Second round, after the review (section 12 gives the details of each decision):

7. **No budget by default.** The outputs are not cut unless the agent gives `--budget`. The brief stays small, because its lists have a fixed maximum length.
8. **Ranking (D2).** When `--budget` is given, the importer count ranks the files, with entry points first.
9. **Signatures (D4).** Signatures appear in `index file` and `index symbol` only.
10. **Token count (D5).** An estimate from the size in bytes, with ratios from the measurement. No new package.
11. **Measurement (D6).** Two real repositories, one Next.js app and one Electron app, test the index and set the limits. Tomasz names them when the measurement starts.
12. **Check exit codes (D7) and commits (D8).** As recommended: exit 1 for a missing or damaged index, exit 2 when the check cannot run. A commit alone does not make the structural facts stale.
13. **Hooks (D9).** As recommended, and agents without hooks, for example OpenCode and Kimi, get the same steps from the `AGENTS.md` rule.
14. **Skill (D10).** The existing `code-map` skill gets the index.

Third round:

15. **Index location (D1).** Option C: the index files live in the repository in `.code-map/index/`, which Git ignores. The store keeps only Code-map's working data.
16. **Annotation (D3).** The `AGENTS.md` block holds an annotation rule for every source file and every export, not for every function. The header comment is the first source of the purpose.
17. **Harness.** Tomasz's agent harness creates or updates the `AGENTS.md` block of section 2.3 in each repository where the harness runs. The harness team was informed on 2026-11-01.
18. **Implementation.** Codex implements phase 1 in the Code-map repository.

Fourth round, after the first measurement:

19. **Electron reference (D6).** Tomasz's Electron companion app is the Electron reference repository. Section 9.6 gives the first measurement. The Next.js reference is still to be named.

## 4. Scope by phase

### 4.1 What Code-map already has

The index builds on facts that Code-map collects today. The table gives each fact and its place in the source.

| Fact | What Code-map has today |
| --- | --- |
| Parsers | TypeScript 6.0.3 is the only package dependency (`package.json:16-17`). TypeScript parses each JS or TS file and binds its names (`lib/analyze.mjs:1-2`). Python files go through `ast.parse` (`lib/python/facts.py:33`, `docs/python.md:3-5`). Code-map's own parser builds a syntax tree for sh, bash and zsh (`lib/shell/parse.mjs:1-3`) |
| File cache | The store caches the facts of each file. Keys cover content, path, analyzer source, parser version and settings (`lib/file-cache.mjs:1-4`, `lib/file-cache.mjs:28-30`). An unchanged file is parsed again when the answers of the import resolver or the cache inputs change (`lib/file-cache.mjs:36-38`). Cross-file analysis always runs again (`lib/file-cache.mjs:3`) |
| File record | `path`, `contentDigest`, `lines`, `commits`, `hotspotScore`, `imports`, `importers`, `tests` (direct and transitive), `exports` (name, category, line, consumers, usage), `declarations`, `syntax`, `patterns` and `coChanges` (`lib/analysis.mjs:60-65`, `lib/analysis.mjs:72-79`, `lib/analysis.mjs:93-94`) |
| Export signatures | The declared signature of each export, from syntax only, cut to 300 characters, with `inferred`, `documented` and `arity` (`lib/api-signatures.mjs:1-11`, `lib/api-signatures.mjs:138-140`). The analysis stores them under `api.files` (`lib/build.mjs:201`, `lib/api-surface.mjs:70`). The `inspect --file` report does not include them (`lib/analysis.mjs:173-190`). Local declarations have no signature records |
| Re-exports | A helper follows re-exports to the declaring file, for the export comparison (`lib/api-compare.mjs:22-30`) |
| Declared names | All declarations of each file with their line ranges (`lib/analysis.mjs:68-70`), and a name list for each file with its references inside the file under `api.symbols` (`lib/build.mjs:207-210`) |
| References and calls | Binding-aware references inside a file, without a type check (`lib/source-metrics.mjs:1`). Syntax-based call sites of changed exports, for the change impact (`lib/impact/calls.mjs:1-4`). `--types` adds bounded compiler evidence (`lib/cli-help.mjs:51`) |
| Entry points | One record `{ path, via, reason }` for each file that starts another file (`lib/path-entries.mjs:10`), stored as `entryPoints` (`lib/analysis.mjs:34`) |
| Orphans | The finding `FILE-ORPHANED`: no file imports the file, and it is not an entry point (`lib/findings.mjs:49`) |
| Git churn | The commit count of each file in the last 3,000 non-merge commits (`lib/changes.mjs:87-89`). The hotspot score is commits times lines (`lib/analysis.mjs:71-72`). The last 30 first-parent commits with date, subject and files (`lib/changes.mjs:8`, `lib/changes.mjs:29-35`) |
| Next.js | The route inventory with router, kind, URL pattern, groups, slots, parameters (also optional catch-all) and interception (`lib/frameworks/next-routes.mjs:35-38`, `lib/frameworks/next-routes.mjs:64`, `lib/frameworks/next-routes.mjs:85-88`, `lib/frameworks/next-routes.mjs:107`). Client and server modules from `'use client'` and the import graph (`lib/frameworks/next-report.mjs:7`, `lib/frameworks/next-report.mjs:33`). Pages Router modules are not classified, and the methods of a Pages Router API route are UNKNOWN (`lib/frameworks/next-report.mjs:8`). Code-map lists route files outside the source roots but does not analyze them (`lib/frameworks/nextjs.mjs:27`, `lib/frameworks/nextjs.mjs:51-56`). It does not read `next.config`, so rewrites and redirects are not known (`lib/frameworks/next-report.mjs:13`). `--part nextjs.routes` and `--part nextjs.modules` print the lists (`lib/cli-help.mjs:64-66`) |
| Electron | IPC channels with their producers and consumers, also through wrapper functions (`lib/frameworks/electron-ipc.mjs:81-83`, `lib/frameworks/electron-ipc.mjs:99`). Calls with a channel that Code-map cannot resolve are kept as UNKNOWN (`lib/frameworks/electron-ipc.mjs:1`, `lib/frameworks/electron-ipc.mjs:80`). The main and preload entry files, and the entries that Code-map cannot resolve (`lib/frameworks/electron.mjs:57-60`, `lib/frameworks/electron.mjs:63`, `lib/frameworks/electron.mjs:165-175`). `--part electron.ipc` prints the channels (`lib/frameworks/electron-ipc-report.mjs:16`). Refer to `docs/electron.md` |
| Configuration surface | `process.env` reads and the names in env template files, never secret values (`lib/frameworks/env.mjs:1-3`). The Prisma, Drizzle and JSON Schema inventory (`lib/cli-help.mjs:86`). The commands of `package.json` scripts, without the script names (`lib/packages/manifests.mjs:44`) |
| Descriptions | One plain-language sentence for each file, and texts for folders, in `docs/code-map/descriptions.json` (`lib/project.mjs:21`, `lib/descriptions.mjs:17-18`). `code-map stamp` records a fingerprint of the export names. A description is stale when that fingerprint differs. A description without a fingerprint counts as current (`lib/descriptions.mjs:21-28`). `code-map todo` lists missing and stale descriptions and shows the file header comment as input for the writer (`lib/cli-help.mjs:39-40`, `lib/descriptions.mjs:54`) |
| Stored analysis content | The stored analysis keeps the project, ref, commit, recent changes, roots, the analysis and the schemas (`lib/inspect.mjs:257`). Descriptions, header comments and source text are collected for the map page (`lib/build.mjs:153-162`), but the stored analysis does not keep them |
| Freshness | A stored analysis is `current`, `stale` or `unknown` (`lib/inspect.mjs:265-278`). The summary shows the state (`lib/overview.mjs:37`, `lib/overview.mjs:152`) |

### 4.2 Phase 1: Next.js and Electron (TypeScript)

Phase 1 builds all nine commands of section 5.1 for TypeScript and JavaScript repositories:

- The brief, the folder detail and the file lookup for every mapped source file
- The symbol lookup for exported and declared names
- The route lookup for Next.js App Router and Pages Router routes
- The channel lookup for Electron IPC channels
- `index check` and `index hooks`, including the `AGENTS.md` block of section 2.3
- The purpose and annotation reports of decision D3 (items 1 to 4 of its Code-map work)
- Updates to the `code-map` skill and to the agent documentation (`AI-AGENT-USE.md`)
- The measurement of section 9

Phase 1 also includes new collection work that the outputs need, because the stored analysis does not keep these facts (section 4.1):

- The purpose of each file (decision D3)
- The size of each file in bytes, for the token estimate
- The names of `package.json` scripts

**Proposal: where the code goes.** A new folder `lib/codebase-index/` holds the index modules. `bin/code-map.mjs` gets only the dispatch of the `index` command, because it already has 288 lines and the project keeps each module at 300 lines or fewer (`docs/status.md:208`). The folder name avoids `index`, because `index` reads like the name of a barrel file.

### 4.3 Phase 2: Python

Code-map scans Python only when a Python 3.8 or later interpreter is available (`docs/python.md:7-10`). Without one, it collects no Python file facts and reports the Python stack as a gap (`lib/python/collect.mjs:17-18`). With an interpreter, Code-map already has these Python facts:

- Imports, importers and the file record, as for TypeScript (`lib/analysis.mjs:72` keeps `language` and `python` for each file)
- Public names: a literal `__all__`, or else the top-level names without a leading underscore. A computed `__all__` or an unresolved name leaves the public names UNKNOWN (`docs/python.md:245-254`)
- Signatures with parameters, defaults, annotations and decorators (`docs/python.md:256-260`), stored for each file in `python.publicApi` (`lib/python/collect.mjs:85`)
- Entry points: `__main__.py`, `manage.py`, `wsgi.py`, `asgi.py`, Django and Alembic files, and declared entry points (`lib/python/entries.mjs:8-20`)

The index parts change as follows in phase 2:

| Index part | Change for Python |
| --- | --- |
| Brief, folder detail, file | Python files appear with the same fields. The purpose needs new work: Code-map sets an empty header for each Python file (`lib/python/collect.mjs:82`), so the module docstring must become the source of the purpose. Without an interpreter, the brief says that Python facts are not available |
| `symbol` | Covers Python public names and their signatures from `python.publicApi`. When the public names are UNKNOWN, the lookup says so and does not give a complete list |
| `route` | Later covers Python web frameworks. This part is new work. Code-map has no route inventory for Python, and it knows Django only as a set of entry-point file names (`lib/python/entries.mjs:19`). The frameworks and their order are decided when phase 2 starts |
| `channel` | Stays Electron only |

### 4.4 Rules for phase 1 that keep Python open (proposal)

- Each record of the index carries the `language` of its file, as the analysis does.
- The symbol lookup reads names from one internal name table. Phase 1 fills it from TypeScript exports and declarations. Phase 2 adds Python public names.
- Framework sections (routes, IPC channels) appear only when Code-map detects the framework.
- One function selects the purpose of a file, with one branch for each language.
- Phase 1 lists Python files of a mixed repository with lines, imports and importers, when an interpreter is available. These files are already part of the analysis. This listing is a check that the phase 1 design does not block phase 2 (AC13).

## 5. Commands and options

### 5.1 Commands (approved)

| Command | What it does | Main users |
| --- | --- | --- |
| `code-map index` | Writes or refreshes the index: the brief and one detail for each folder. Reuses the file cache, so only changed files are parsed again | Hooks, coordinator |
| `code-map index brief` | Prints the brief (target about 1,000 to 2,000 tokens) for a hook to load at session start | Every agent, through a hook |
| `code-map index folder <path>` | Prints the detail of one folder: each file with purpose, lines, tokens, exports, importers and tests | Architect, builder |
| `code-map index file <path>` | Prints one file: exports with signatures, imports, importers, test files, recent changes | Builder, reviewer |
| `code-map index symbol <name>` | Prints where a function, component, type or class is defined and which files use it | Builder |
| `code-map index route <url or path>` | Prints which files handle a route: page, layout or route handler, client or server. Later also Python web routes | Builder on Next.js |
| `code-map index channel <name>` | Prints the handler and the callers of one Electron IPC channel, with main, preload or renderer | Builder on Electron |
| `code-map index check` | Says whether the index agrees with the code. Exit 0 = current, exit 1 = stale | Hooks, coordinator, CI |
| `code-map index hooks` | Installs the hooks: refresh at the end of a task, load the brief at session start, Git pre-commit | The user, one time for each repository |

"Only changed files are parsed again" is the normal case. Section 4.1 gives the cases where the cache parses an unchanged file again.

### 5.2 Options

- `--budget <tokens>` cuts the output to a token budget, most important files first. Without `--budget`, an output is not cut (decision 7). Decision D2 in section 12 covers the ranking.
- `--worktree` or `--ref <ref>` selects the code version, as in all other Code-map commands (`lib/cli-help.mjs:50`, `lib/cli-help.mjs:52`).
- **Proposal:** `--offset <n>` prints the next part of a cut output, as the pages of other commands do (`lib/cli-help.mjs:67`, `lib/overview.mjs:32-34`).
- **Proposal:** `--store <folder>` selects the store, as in other commands (`lib/cli-help.mjs:87`).
- **Proposal:** `--json` prints JSON for programs, as `--json` does for other commands (`lib/cli-help.mjs:56`). Markdown text is the default, because an agent reads it with fewer tokens.

**Proposal: minimum budget.** When `--budget` is given, the header and the continuation line need space. A budget that is smaller than the header and the continuation line together is refused with an error that gives the minimum. The measurement in section 9.5 sets the minimum.

Exit codes: `index check` exits with 0 when the index is current and with 1 when it is stale. Decision D7 covers a missing index, a damaged index and a failed check. **Proposal:** the other index commands exit with 0 on success and with 1 on an error, as the other Code-map commands do (for example `bin/code-map.mjs:105`, `bin/code-map.mjs:125`).

### 5.3 Names that were avoided

- `overview`: the output of `inspect --summary` already has the name "the overview" (`lib/overview.mjs:2`).
- `deps`: `--dependencies` already means the packages of the lockfile (`lib/cli-help.mjs:85`).
- `file` and `symbol` keep the Code-map terms "imports", "importers" and "exports".

## 6. Content of each output

### 6.1 Chat items and their sources

The chat (appendix A) listed what a useful map contains. The table connects each item to the Code-map fact that supplies it and to the output that shows it. "Stored" means that the stored analysis keeps the fact. "Collected" means that Code-map collects the fact during a scan but does not store it, so the index must keep it itself.

| Item from the chat | Code-map fact today | Output (proposal) | Index work |
| --- | --- | --- | --- |
| Exports with signatures | Exports with category and line (`lib/analysis.mjs:60-65`). Signatures in `api.files` (`lib/build.mjs:201`). Stored | `index file`, `index symbol`. Names only in the folder detail (D4) | Read the stored facts |
| Import graph, hubs (fan-in) | Importers of each file (`lib/analysis.mjs:59`, `lib/analysis.mjs:74`). Stored | Brief (hubs), folder detail, `index file` | Count and rank. Small new work |
| Entry points | `entryPoints` records (`lib/analysis.mjs:34`, `lib/path-entries.mjs:10`). Stored | Brief, folder detail mark | Remove repeats of the same path (section 9.4) |
| Orphans | `FILE-ORPHANED` findings (`lib/findings.mjs:49`). Stored | Folder detail mark | Read the findings |
| Next.js route tree, client or server | Routes (`lib/frameworks/next-routes.mjs:107`) and module sides (`lib/frameworks/next-report.mjs:33`). Stored | Brief (bounded), `index route` | Match a URL to its route files. New work (section 6.6) |
| Electron main, preload, renderer and IPC map | Channels with producers and consumers (`lib/frameworks/electron-ipc.mjs:81-83`). Main and preload entries (`lib/frameworks/electron.mjs:63`, `lib/frameworks/electron.mjs:165-175`). Stored | Brief (bounded), `index channel` | Label each IPC call with its process. New work (section 6.7) |
| Size of each file in lines | `lines` (`lib/analysis.mjs:72`). Stored | Folder detail, `index file` | Read the stored facts |
| Size of each file in tokens | None. The stored record has lines and a content digest, but no byte size | Folder detail, `index file` | New: collect the byte size and estimate (D5) |
| `package.json` scripts | Script commands without script names (`lib/packages/manifests.mjs:44`) | Brief (bounded list of script names) | Collect the names. Small new work |
| `process.env` references | Env reads (`lib/frameworks/env.mjs:1-3`) | Brief (count), `index file` (names that the file reads) | Read the facts |
| Prisma and database models | Schema inventory (`lib/cli-help.mjs:86`). Stored | Brief (bounded list of model names) | Read the stored facts |
| Test mapping | Direct and transitive tests of each file (`lib/analysis.mjs:93-94`). Stored | Folder detail (count), `index file` (names) | Read the stored facts |
| Git churn | Commit counts, co-changes and the last 30 commits (`lib/analysis.mjs:71-79`, `lib/changes.mjs:29-35`). Stored | `index file` | Read the stored facts |
| One-line purpose | Descriptions (`lib/descriptions.mjs:9-19`) and the file header comment (`lib/analyze.mjs:87`, `lib/analyze.mjs:288-292`). Collected, not stored | Brief (folders), folder detail, `index file` | Keep the purpose in the index, and select the source (D3) |
| Token budget and ranking | None | All outputs | New (D2, D5) |
| Lookup by name | None | `index symbol` | New: a name table from exports and declarations |

### 6.2 Brief

**Proposal.** The brief holds these parts, in this order:

1. The header (section 7.2).
2. One project line: name, detected languages and frameworks, and the counts of source files, test files, folders and exports. When Python files exist but no interpreter is available, the line says so.
3. A folder table: folder, files, total lines, largest file with its lines, and the folder purpose from the descriptions file.
4. Entry points: each distinct path one time, with its reason.
5. Hubs: the files with the most importers.
6. Largest files: the files with the most lines.
7. Framework sections, only when Code-map detects the framework: Next.js routes grouped by URL, and Electron IPC channel names.
8. Configuration: `package.json` script names, the number of environment variable names, and the database model names.
9. A footer: the lookup commands and the rule "The index helps you find code. The code is the source of truth."

Each list in parts 4 to 8 has a fixed maximum length. When a list is longer, the brief gives the number of items that it left out and the command that prints them (for example `index route` or `index channel`).

### 6.3 Folder detail

**Proposal.** For each file of the folder, the folder detail gives the file name, purpose, lines, estimated tokens, export names, importer count and direct test count. Marks show an entry point, an orphan, and a client or server module on Next.js. A module that Code-map did not classify shows that state, not a guess. The files of subfolders are not part of the folder: each subfolder has its own detail. The ranking of decision D2 sets the order. Without `--budget`, the folder detail lists all files of the folder. When the output is larger than a given budget, the last line gives the number of files that were left out and the `--offset` command for the next part (decision D11).

### 6.4 File lookup

The file lookup gives one file: exports with signatures, imports, importers, test files and recent changes (decision 4). **Proposal** for the parts:

- Purpose, lines and estimated tokens
- Each export with its signature (`api.files`), its line and its number of consumers
- Imports: internal paths and the names of external packages
- Importers
- Direct test files, and the number of transitive test files
- Recent changes: the commits among the last 30 that touched the file, with date, short commit and subject (`lib/changes.mjs:29-35`), and the commit count in the history window
- Files that often change together with this file (`coChanges`, `lib/analysis.mjs:77-79`)
- The environment variable names that the file reads

### 6.5 Symbol lookup

The symbol lookup takes a name and searches two groups of names. The two groups give different facts:

| Group | Source | What the lookup prints |
| --- | --- | --- |
| Exported names | `exports` and `api.files` | Path, line, kind, signature, and the consumer files: source files first, then test files |
| Local declarations | `declarations` (`lib/analysis.mjs:68-70`) | Path, line range and kind. No signature and no users, because Code-map keeps neither for a local name |

When several files define the name, the lookup prints each definition. When a file re-exports the name, the lookup follows the re-export to the declaring file. The existing re-export helper is the candidate for reuse (`lib/api-compare.mjs:22-30`). The design must define the match rules for aliases, default exports, duplicate names, nested names (for example `Class.method`) and re-export cycles, each with a fixture and its expected result.

Consumers are files that import the name, not call sites. Code-map has call sites and references from syntax and name binding, without a type check (`lib/impact/calls.mjs:1-4`, `lib/source-metrics.mjs:1`). `--types` adds bounded compiler evidence (`lib/cli-help.mjs:51`). **Proposal:** phase 1 prints importer files only. Call sites can follow later, because the syntax-based call-site code exists.

Example of the format (**proposal**, not real output):

```text
openFileCache  function  exported  lib/file-cache.mjs:33
  export function openFileCache(root, { limits, inputs } = {})
Source users: lib/inspect.mjs
Test users: test/file-cache.test.mjs and 3 more
```

### 6.6 Route lookup

The route lookup takes a URL, such as `/settings/billing`, or a file path. It prints the static route candidates that handle the route. It does not run the app, so it does not apply rewrites, redirects or middleware decisions. Code-map does not read `next.config` (`lib/frameworks/next-report.mjs:13`).

For each candidate, the lookup prints:

- The page or the route handler, with its router (App Router or Pages Router)
- The layout files of the parent segments
- **Proposal:** the template, loading and error files of the parent segments (`lib/frameworks/next-routes.mjs:9`), and the Pages Router special files `_app` and `_document` (`lib/frameworks/next-routes.mjs:10`)
- Client or server for each file (`lib/frameworks/next-report.mjs:33`). A Pages Router module shows "not classified", because Code-map does not classify it (`lib/frameworks/next-report.mjs:8`)
- The HTTP methods of an App Router route handler (`lib/frameworks/next-report.mjs:7`). The methods of a Pages Router API route show UNKNOWN (`lib/frameworks/next-report.mjs:8`)
- "Not analyzed" for a route file outside the source roots (`lib/frameworks/nextjs.mjs:27`, `lib/frameworks/nextjs.mjs:51-56`)

The URL match is new work. It must handle dynamic segments (`[id]`), catch-all segments (`[...slug]`), optional catch-all segments (`[[...slug]]`), route groups (`(group)`), parallel slots (`@slot`) and intercepting routes. Code-map already stores these parts of each route (`lib/frameworks/next-routes.mjs:35-38`, `lib/frameworks/next-routes.mjs:64`). When several routes match a URL, for example in two Next.js roots or in two slots, the lookup prints all candidates with their root, group, slot and interception.

### 6.7 Channel lookup

The channel lookup takes a channel name. It prints each matching channel, and then each call with its path and line, kind, direction and wrapper (`lib/frameworks/electron-ipc.mjs:77`). A channel name that Code-map knows only as a prefix pattern, for example from a template literal, is marked as a pattern match. The lookup also gives the number of IPC calls whose channel is UNKNOWN. A channel without a known handler is not proof that the app has none, because Code-map can miss dynamic wiring (`lib/frameworks/electron-ipc.mjs:1`).

**Proposal:** the lookup also prints the IPC leads for the channel, for example a call without a handler (`lib/frameworks/electron-ipc.mjs:84-97`).

The process label (main, preload or renderer) is new work, because Code-map does not label each call with its process. **Proposal** for the rule. The lookup keeps the endpoint kind of each call (`lib/frameworks/electron-ipc.mjs:6-7`, `lib/frameworks/electron-ipc.mjs:35-40`) and adds a label from the import graph:

| Label | Condition |
| --- | --- |
| main | The main entry file reaches the file through imports, and no preload entry does |
| preload | A preload entry file reaches the file, and the main entry does not |
| shared | Both reach the file, for example a wrapper module that main and preload import |
| page, process not proven | An `ipcRenderer` call in a file that no preload entry reaches. Code-map knows no renderer entry, so the label does not say "renderer" |
| unknown | The main or preload entry is not resolved (`lib/frameworks/electron.mjs:57-60`), or no entry reaches the file |

### 6.8 Check

`index check` prints one line and sets the exit code. It does not print the header of section 7.2. The line gives the state and the time of the last update. For a stale index, it also gives the kinds of input that changed and the refresh command, with the same selector and store. The stale state of a stored analysis already gives a refresh command in the same way (`lib/inspect.mjs:272-275`).

## 7. Output files, headers and freshness

### 7.1 Where the index lives

Decision D1 selects option C: the index files live in the repository, in a folder that Git ignores, and Code-map's heavy working data stays in the store. The index thus uses two places:

| Place | What it holds | Who reads it |
| --- | --- | --- |
| `.code-map/index/` in the repository, ignored by Git | The brief, the folder details and the name table for the lookups | Agents, with a plain file read or with the index commands |
| The store, outside the repository (default `~/.cache/code-map`) | Stored analyses and the file cache, which make a refresh fast | Code-map only |

**Proposal: rules for the index folder.**

1. `code-map index` writes the index folder with its own `.gitignore` that contains `*`. Git then ignores the folder and all files in it, and the project's own `.gitignore` stays unchanged. The folder `.code-map/` can also hold committed Code-map files, such as `.code-map/oracles.json` (`lib/cli-help.mjs:22`).
2. The index folder does not change the analysis that it describes. Code-map lists working-tree files with `git ls-files --cached --others --exclude-standard`, which leaves out ignored files (`lib/git.mjs:102`). The digest of uncommitted changes also leaves out ignored files (`lib/inputs.mjs:87`). Code-map refuses a store inside the repository only because a store there would change the working tree (`lib/inspect.mjs:167-169`). An ignored index folder does not.
3. Each checkout and each linked worktree has its own index, built from its own code.
4. Each refresh writes a new generation next to the current one, and then switches to it in one atomic step, for example with a pointer file that a rename replaces. The store already publishes analyses with a temporary file and a rename (`lib/store.mjs:69-81`).
5. Each command reads one generation from start to end, so that it never mixes a brief and a folder detail from two refreshes. When two refreshes run at the same time, the last switch wins, and both generations are complete.
6. After the switch, the refresh removes the older generations.
7. A generation that is missing or damaged counts as missing (decision D7).
8. The index files hold all facts that the outputs print, including the purposes and the byte sizes. Thus, a lookup works after the store removes the stored analysis. The store keeps the 20 most recently used analyses (`lib/store.mjs:12`, `lib/store.mjs:64-65`, `lib/store.mjs:183-188`).
9. A new clone or a new worktree has no index. The session-start hook, or step 1 of the `AGENTS.md` rule, runs `code-map index --worktree` when the index is missing.

### 7.2 Header

Decision 5 gives the recommended content of the header. Example (**proposal** for the format):

```text
Code-map index, brief
Updated: 2026-11-01 10:42 (local time)
Code: commit 31011e8 on main, uncommitted changes: 3 files, digest 9c1e4f20 (or: clean)
Code-map: 1.0.0, analyzer 4be1c0d2
Size: about 1,450 tokens (estimate)
Before you trust this index, run: code-map index check --worktree
```

The check command in the header repeats the selector (`--worktree` or `--ref <ref>`) and the `--store` option that the refresh used. The analyzer digest is necessary, because the Code-map version can stay the same while its source changes. Code-map already hashes its own source for this purpose (`lib/inputs.mjs:218-225`).

Code-map already computes a digest of the uncommitted changes. It lists each path that differs from the commit and hashes the contents (`lib/inputs.mjs:81-134`). A clean working tree has no digest, because it is equal to its commit (`lib/inputs.mjs:133-134`). Thus, this digest describes the difference from the commit. It is not a list of all file contents.

### 7.3 How `index check` decides

**Proposal.** `index check` compares the inputs that change the index content. It reuses the input functions of stored analyses where it can: `analysisInputs` (`lib/inputs.mjs:46-66`) and `changedInputs` (`lib/inputs.mjs:230-235`). The table connects each part of the index to its inputs. The design confirms the list with one freshness test for each row.

| Index facts | Inputs that change them |
| --- | --- |
| Files, lines, exports, signatures, declarations, imports, importers | Source files (also add, delete and rename), settings (`.code-map.json`), import resolution inputs (`tsconfig.json`, `package.json`), the analyzer source and the parser versions |
| Tests of a file, test users of a symbol | Test files |
| Purposes | The descriptions file and the header comments of source files |
| Routes and client or server modules | Route files, also outside the source roots, and the `package.json` files that list `next` |
| IPC channels and process labels | Source files, the `main` field of `package.json` and the preload paths |
| Configuration | `package.json` scripts, env template files and schema files |
| Recent changes, commit counts, co-changes | The commit and the Git history inputs (shallow boundary, grafts, replace refs, `lib/inputs.mjs:190-195`) |
| Python facts | The Python interpreter and its version, and Python packaging files |

Inputs of stored analyses that the index does not use do not make it stale: coverage, test labels, the bounded type check and the base branch.

Decision D8 is open: whether a new commit alone makes the structural facts stale.

### 7.4 Instructions to the agent

The skill and the `AGENTS.md` rule (section 2.3) tell the agent to read the update time, to run the check and to refresh a stale index. The footer of the brief repeats the rule that the code is the source of truth.

## 8. Hooks

`code-map index hooks` installs three hooks:

| Hook | Event | Command (proposal) |
| --- | --- | --- |
| End of task | Claude Code `Stop` and Codex `Stop` | `code-map index --worktree` |
| Session start | Claude Code `SessionStart` and Codex `SessionStart` | `code-map index brief --worktree` |
| Git pre-commit | Git `pre-commit` | `code-map index --worktree` |

Facts and limits for each program:

- **Claude Code** reads hooks from `.claude/settings.json` in the project. It adds the printed text of a `SessionStart` hook to the session context. Its `Stop` event occurs each time the agent ends a response, not only at the end of a task.
- **Codex** (codex-cli 0.166.0 on this machine) reads hooks from `~/.codex/hooks.json`, with the events `SessionStart`, `Stop`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `PermissionRequest`. The installed binary contains a trust state for each hook (`trusted_hash`) and an `additionalContext` output field. The Codex reviewer reported more facts from the Codex source at tag `rust-v0.166.0` and from the Codex documentation: Codex also reads a project file `.codex/hooks.json`, it adds the printed text of a successful `SessionStart` hook to the model context, and the user must trust each hook definition that a project adds. The author of this document did not confirm these three facts (decision D9).
- **Git** runs `pre-commit` before each commit. With the recommended header of decision 5, an index that the hook writes before the commit names the parent commit (decision D8).

A refresh can run many times in one session, because `Stop` occurs after each response. A refresh that finds the index current must thus end quickly. Section 9 measures the time.

**Agents without hooks (decision 13).** Tomasz also uses OpenCode and Kimi. For each agent without session-start and end-of-task hooks, the `AGENTS.md` rule gives the same steps: read the brief at session start, and refresh the index before the end of a task (section 2.3, steps 1 and 7). The Git pre-commit hook works for every agent, because Git runs it, not the agent. The design confirms which of these agents read `AGENTS.md`, and whether OpenCode or Kimi have hooks that `index hooks` can use later.

`code-map index hooks` also writes the block of section 2.3 into `AGENTS.md`, between its two marker lines (decision 17). A second run replaces only the text between the markers. Without an `AGENTS.md`, it creates the file with the block only. The agent harness writes the same block in the same way.

**Proposal: rules for `index hooks` and for the hooks.**

1. Do not overwrite an existing hook or an existing setting. If a pre-commit hook exists, print the line to add, and keep the exit behavior of the existing hook.
2. Ask Git for the hooks folder. Write the Git hook only when the folder is inside the repository or its Git folders. Code-map already finds these folders for its store check (`lib/inspect.mjs:144-150`). When `core.hooksPath` or a linked worktree puts the hooks folder anywhere else, print the hook instead of writing it.
3. Do not edit files outside the repository. For a user-level file, such as `~/.codex/hooks.json`, print the entries to add.
4. Make a second run change nothing.
5. Give each hook a time limit. The measurement in section 9.5 sets the value.
6. Never block a commit or a session. When Code-map fails, is missing or passes its time limit, the hook prints one line with the reason and exits with 0.
7. When no store is writable, for example in an agent sandbox that allows writes only in the workspace, the refresh hook prints one line and exits with 0. The agent then works without the index, and `index check` reports a missing or stale index.

## 9. Size targets and measurement plan

### 9.1 Measurement on Code-map itself

A first session measured these numbers on 2026-11-01, on Code-map at commit `31011e8`: 387 source files, 279 test files, 22 folders and 1,027 exports. The token numbers divide the size in bytes by 3 and by 4. No real tokenizer was used. The sample rows come from a temporary script that read the stored analysis.

| Output | Size | Tokens (estimate) |
| --- | --- | --- |
| Today: `code-map inspect --summary --ref HEAD` (mostly code-health findings) | 44 KB | about 11,000 |
| Today: `code-map inspect --ref HEAD --file lib/file-cache.mjs` (one file of 118 lines) | 94 KB | about 23,000 |
| Today: `inspect --analysis <id> --full` | 24.8 MB | not usable by an agent |
| Sample brief (folders, hubs, entry points, largest files) | 2.2 KB | 550 to 740 |
| Sample detail of all folders (each file: lines, importers, number of tests, export names) | 35 KB, about 91 bytes for each file | 9,000 to 12,000 |
| Sample detail of one folder | median 1.1 KB, largest 12 KB (`lib`, 110 files) | median about 300, largest 3,000 to 4,000 |
| Sample symbol lookup of `openFileCache` (definition and users) | 183 bytes | 50 to 60 |
| Sample dependency list of the largest hub (`bin/code-map.mjs`) | 1.7 KB | 420 to 570 |

### 9.2 What the sample left out

The sample sizes are a lower bound, because the sample left out these parts:

- One-line purposes. Code-map has no descriptions file for itself (`docs/code-map/` holds only `code-map.html`). Expect about 20 more tokens for each file.
- Next.js routes and Electron IPC channels. Code-map has neither. Expect a few hundred to about 1,500 more tokens in the brief of a large app.
- Full signatures. They can make the folder detail two to three times larger. This factor is not measured.
- Tokens for each file, test file names, imports for each file, orphans, the configuration surface and Git churn.

### 9.3 Growth

The hub list and the largest-file list have a fixed length. The entry-point, route, channel and configuration lists of the brief also need a fixed maximum length (section 6.2), because these lists grow with files and channels, not with folders. With these limits, the brief grows mainly with the number of folders. The folder detail grows with each file. Without `--budget`, a large folder prints in full (decision 7). With `--budget`, it is cut (decision D11).

### 9.4 Lessons from the sample

- In the sample folder table, Tomasz read the column "Lines" as a file size. It was the total of all files in the folder. The largest single file had 300 lines, and no file had more than 300 lines. The brief must use the column name "Total lines" and add a "Largest file" column.
- Code-map stores one entry-point record for each file that starts a given file (`lib/path-entries.mjs:10`). On Code-map, the 115 records have 45 distinct paths. The brief must remove the repeats.

### 9.5 Measurement plan

The chat estimated token savings of 50 to 80 percent on "find where X is" tasks and 10 to 30 percent on "change the logic" tasks. These numbers are estimates, not measurements. The default budgets must come from a measurement on a real Next.js or Electron repository:

1. Select the reference repositories (decision D6). Include one app with many routes or channels in few folders.
2. Build the index on each repository with `code-map index --worktree`.
3. Record the size in bytes of each output: the brief, each folder detail, the file lookups of the 10 largest hubs, 20 symbol lookups, and all route and channel lookups.
4. Count the real tokens of each output with a Claude tokenizer and with the tokenizer of the Codex model. Record the name and version of each tokenizer. Do this outside Code-map, so that Code-map gets no new dependency.
5. Calculate the bytes-per-token ratio for each kind of output. Use these ratios for the estimate (decision D5).
6. Measure the refresh time three times: with an empty store, with a warm store and no change, and with a warm store after an edit of one file.
7. Measure the time of `index check` on a clean working tree and with uncommitted changes.
8. Set the default budgets, the minimum budget, the hook time limit and the size and time limits of section 13 from these numbers.
9. **Proposal, optional:** run the same 10 "find where X is" tasks and 5 "change the logic" tasks with and without the index. Compare the tokens.

### 9.6 First measurement on the Electron reference app (2026-11-01)

The app has a React renderer, 243 source files, 317 test files, 26 Python files, 16 folders, 1,751 exports and 127 IPC channels. The runs used a private clone, so the app's own repository stayed unchanged. The token numbers are estimates (bytes divided by 4). No real tokenizer was used. "Before" is the merged phase 1 code (commit `e09a914`). "After" includes the fixes that this measurement caused.

| Output | Before | After |
| --- | --- | --- |
| Brief | 3,117 bytes | 2,948 bytes |
| Folder detail, median of 16 | 3,784 bytes | 3,310 bytes |
| Folder detail `electron` (81 files) | 38,224 bytes | 33,712 bytes |
| All 16 folder details | 113,758 bytes | 99,946 bytes |
| `index file src/types.ts` (105 exports, 87 importers) | 32,385 bytes | 24,633 bytes |
| `index file electron/main.ts` | 4,316 bytes | 3,496 bytes |
| `index symbol cn` | 1,289 bytes | 1,183 bytes |
| `index channel brain:ask-stream` | 647 bytes | 648 bytes |

| Step | Time |
| --- | --- |
| First build with an empty store | 43 s |
| `index check` | 0.7 s |
| Refresh without a change | 0.7 to 3 s |
| Refresh after a one-line edit | 5 to 19.5 s, depending on the load of the computer |
| End-of-task hook, after the fixes | 0.07 s (the refresh runs in the background) |
| Session-start hook without an index, after the fixes | 0.35 s (the first build runs in the background) |
| Commit with the pre-commit hook, after the fixes | 0.14 s |

The fixes that this measurement caused:

1. The folder detail and the file lookup printed JSON. They now print text lines. This change saved only 12 to 24 percent, because the size comes from the export names and the signatures, not from JSON syntax.
2. The brief showed 20 files that only tests start as entry points, and it did not show the renderer start file. It now ranks the Electron main and preload files, then the module scripts of HTML pages, then package scripts, and it leaves out files that only tests start.
3. The brief's folder table was not valid Markdown, and its Purpose column said "no purpose" in every row.
4. `index check` showed UTC time, and the brief showed local time.
5. The end-of-task hook made the agent wait for the refresh, and the session-start hook timed out on a missing index.
6. A doc comment on the first export of a file became the purpose of the file. In this app, 7 files had such a wrong purpose.

The folder detail of a large folder and the file lookup of a file with many exports stay large, because no budget applies by default (decision 7).

## 10. Out of scope

- A purpose for each file written by a language model. Tomasz can decide otherwise later. The pipeline stays free of model calls.
- tree-sitter, and new languages other than TypeScript, JavaScript and Python (decision 6).
- Parsers based on regular expressions (decision 6).
- A separate tool or a second parser (decision 1).
- **Proposal:** call sites in the symbol lookup in phase 1 (section 6.5).
- **Proposal:** runtime route resolution: Next.js rewrites, redirects and middleware decisions (section 6.6).
- **Proposal:** shell-specific content. Code-map scans shell scripts (`lib/shell/`) and keeps a separate shell section in the analysis (`lib/build.mjs:190`), but the index adds no shell facts.
- **Proposal:** changes to the outputs of `inspect`, `verify` and the map page.
- **Proposal:** a server for the Model Context Protocol (MCP). The commands are the tool.

## 11. Risks

| Risk | Result | Mitigation |
| --- | --- | --- |
| A hook does not run | The index is stale, and the agent reads wrong facts | The header and `index check` (decision 5) |
| Agents trust the index too much | The agent changes code that it did not read, or concludes that something does not exist | Rules 5 and 6 in section 2.3, the footer of the brief, and UNKNOWN states in the lookups |
| A refresh is slow | Each response or each commit waits. Cross-file analysis always runs again (`lib/file-cache.mjs:3`), so the chat target "under a second" is not certain | A fast exit when the index is current, a time limit for each hook, and the time measurement in section 9.5 |
| No store is writable | `code-map index` cannot write. Code-map refuses a store inside the repository (`lib/inspect.mjs:167-169`). `inspect --summary` has the same need today | `--store` or `CODE_MAP_STORE` selects another folder (`lib/store.mjs:21-27`). When no folder is writable, the agent works without the index (section 8, rule 7) |
| Two refreshes run at the same time | A reader mixes files from two refreshes | Generations with one rename, and reads from one generation (section 7.1) |
| The token estimate is wrong | An output is larger than its budget | Ratios from real tokenizers (section 9.5, decision D5) |
| A header comment is a license text | The purpose shows the license, not the job of the file | Skip comments with copyright or license words (decision D3) |
| No Python interpreter is available | Python files have no facts in the index | The brief says that Python facts are not available (section 4.3) |
| An agent has no hooks (OpenCode, Kimi) | The agent does not load the brief, or ends a task without a refresh | Steps 1 and 7 of the `AGENTS.md` rule, and the Git pre-commit hook (section 8) |
| Code-map is not installed where the agent runs, for example in a cloud agent | No refresh is possible, and a Git-ignored index does not exist in a new clone | The agent works without the index. Option B of D1 (committed files) is the only answer to this case, at the cost given in D1 |
| An agent's search shows index files as results | Search results get noise | Most agent search tools skip Git-ignored files by default. The index files are ignored (section 7.1) |
| The savings are smaller than the chat estimates | The work costs more than it saves | The optional task comparison in section 9.5 |

## 12. Decisions

Tomasz decided all items on 2026-11-01. Each decision keeps its options and reasons for later readers.

### D1. Where do the index files live?

**Decision (2026-11-01):** option C, as recommended (decision 15).

Tomasz wants the index in the repository, because agents work in the repository and must have the index at hand. He accepts another place only for a technical reason.

- **Option A:** in the store only. The store is a private folder on the developer's computer, outside every repository (default `~/.cache/code-map`, `lib/store.mjs:21-27`). Code-map already keeps the stored analyses and the file cache there, for all repositories together. Agents can get the index only through the index commands.
- **Option B:** committed in the repository.
- **Option C:** in the repository, in the folder `.code-map/index/`, which Git ignores. Code-map keeps only its heavy working data in the store (section 7.1).
- **Recommended:** option C.
- **Reasons for "in the repository":** every agent finds the index with a plain file read, also an agent without the index commands or without hooks. Each checkout and each linked worktree has an index of its own code.
- **Reasons against committed files (option B):**
  1. The index changes with almost every commit, because it holds line counts, importers and tests. Tomasz runs up to four agents in parallel worktrees. Each branch then changes the same index files, and each merge has conflicts in them.
  2. The pre-commit hook must add the generated files to the commit. Each commit then contains index changes that a reviewer must skip.
  3. A committed index in a branch is stale as soon as the branch gets new code without a refresh. A Git-ignored index has the same risk, but `index check` finds it in both cases.
- **Reason against the store only (option A):** agents cannot see the index without a command, so an agent without the index commands or hooks has no index.
- **Cost of option C:** a new clone has no index until `code-map index` runs. Option B is better only where Code-map is not installed, for example in a cloud agent (section 11).
- **Evidence that option C is safe for the analysis:** Code-map does not see Git-ignored files in the working tree (`lib/git.mjs:102`, `lib/inputs.mjs:87`). Thus, the index folder does not change the analysis that it describes. A committed index, in contrast, is an input of the analysis when it is Markdown below `docs/` or JSON (`lib/inputs.mjs:97`, `lib/contracts/inputs.mjs:7`).

### D2. Which ranking does `--budget` use?

**Decision (2026-11-01):** option A, as recommended (decision 8). `--budget` is not used by default (decision 7).

- **Option A:** importer count. Simple, and the facts exist (`lib/analysis.mjs:59`).
- **Option B:** a PageRank-style rank, as in Aider.
- **Reasons:** A count is easy to explain ("12 importers") and stays stable after small changes. Code-map already has all edges of the import graph (`lib/analysis.mjs:28-29`), so a PageRank-style rank needs no new facts. It can follow later, if the measurement shows that the count cuts important files.

### D3. What is the source of the one-line purpose?

**Decision (2026-11-01):** option C with the annotation rule for files and exports, as recommended (decision 16).

Tomasz asked whether a separate rule must require a description of every file or every function, so that all future code is annotated.

- **Option A:** `descriptions.json` only.
- **Option B:** the file header comment only.
- **Option C:** both.
- **Recommended:** option C with the header comment first, and an annotation rule in `AGENTS.md`:

  ```markdown
  ## Code annotation

  1. Start every source file with a header comment of one or two sentences. Say what the file does, not how.
  2. Give every exported function, component, class and type a doc comment: JSDoc in TypeScript and JavaScript, a docstring in Python.
  3. Comment a local helper function only when its name and its code do not show why it exists.
  4. When you change what a file or an export does, change its comment in the same commit.
  ```

- **Order of the sources:** the header comment, then a description in `descriptions.json` that `code-map todo` does not report as missing or stale, then a "no purpose" mark. `descriptions.json` stays useful for folder texts and for old files without a header.
- **Code-map work (proposal):**
  1. Read the header comment before any first statement, not only before a first import (`lib/analyze.mjs:288-292`).
  2. Skip a comment that contains copyright or license words.
  3. Mark files without a purpose in the folder detail, and give their number in the brief.
  4. Give the number of exports without a doc comment in the brief, and list them in `index file`. Code-map already records whether each export has a JSDoc comment (`documented`, `lib/api-signatures.mjs:4-5`, `lib/api-signatures.mjs:140`). `--undocumented` lists only the public exports at package entry points (`lib/cli-help.mjs:79`).
  5. In phase 2, read the Python module docstring and the docstrings of public names.
- **Reasons:** A header comment changes in the same diff as the code, so a reviewer sees both. A separate descriptions file can go wrong without a sign, because its stale mark follows only the export names (`lib/descriptions.mjs:21-28`). Code-map's own files already use header comments (for example `lib/analyze.mjs:1-2`, `lib/file-cache.mjs:1-4`). Comments on every local function cost tokens and go out of date, and the index does not show local functions.
- **Scope of the rule:** files and exports only, not every function.

### D4. Do full signatures go into the folder detail?

**Decision (2026-11-01):** option A, as recommended (decision 9).

- **Option A:** only into `index file` and `index symbol`.
- **Option B:** also into the folder detail.
- **Reasons:** Signatures can make the folder detail two to three times larger (section 9.2). Each stored signature has up to 300 characters (`lib/api-signatures.mjs:11`). An agent that needs a signature can run one lookup.

### D5. How are tokens counted?

**Decision (2026-11-01):** option A, as recommended (decision 10).

- **Option A:** an estimate from the size in bytes, with ratios from the measurement in section 9.5. Each output says "estimate".
- **Option B:** a real tokenizer inside Code-map.
- **Reasons:** Claude and the Codex model use different tokenizers, so no single real count fits both. A tokenizer package is a new dependency, and today TypeScript is the only one (`package.json:16-17`).

### D6. Which repositories does the measurement use?

**Decision (2026-11-01):** as recommended (decision 11). The Electron reference is Tomasz's Electron companion app (decision 19). Tomasz names the Next.js reference later.

- **Purpose:** the measurement shows that the index works on real Next.js and Electron code, sets the size and time limits of section 13, and shows how many tokens the index saves.
- **Recommended:** the Electron app that the Electron design examined (`docs/work/2026-10-24-electron/design.md:28`), and one active Next.js App Router app with at least 300 source files.
- **Reasons:** The measurement must include routes and IPC channels, and Code-map itself has neither.

### D7. Which exit code does `index check` give for a missing index or a failed check?

**Decision (2026-11-01):** as recommended (decision 12).

- Exit 1 when no index exists or when the index is damaged, because the agent then does the same action: it runs `code-map index`. Exit 2 when the check cannot run, for example outside a Git repository.
- **Reasons:** Decision 4 sets only 0 and 1. The freshness check of stored analyses already has a third state, `unknown`, for a check that fails (`lib/inspect.mjs:276-277`).

### D8. Does a new commit alone make the index stale?

**Decision (2026-11-01):** option B, as recommended (decision 12).

The index holds two kinds of facts. Structural facts (files, exports, imports, tests, routes, channels) depend on file contents. History facts (recent changes, commit counts, co-changes) depend on the commit and the Git history.

- **Option A:** yes. `index check` compares the commit and the digest of uncommitted changes. Any new commit makes the whole index stale.
- **Option B:** no. `index check` compares a list of the contents of all mapped inputs. Exit 0 when the contents are equal. History facts carry the commit that they come from, and the line of `index check` says when they come from an older commit.
- **Reasons:** With option A, the index that the pre-commit hook writes is stale right after the commit, although no file changed. The pre-commit hook of decision 4 is then useless. The current digest of uncommitted changes cannot do the content comparison alone, because it describes only the difference from the commit, and two clean commits both have no digest (`lib/inputs.mjs:133-134`). Option B thus needs a new content list in the index: one hash for each mapped input.
- **Tests:** an empty commit, a commit with an amended message, a rebase without content change, and a commit of content that the index already describes, each with its expected result.

### D9. Where does `index hooks` write the agent hooks?

**Decision (2026-11-01):** as recommended, with the `AGENTS.md` rule as the fallback for agents without hooks, for example OpenCode and Kimi (decision 13, section 8).

- **Claude Code:** `.claude/settings.json` in the repository. A local settings file is not tracked, so a new linked worktree does not have it.
- **Codex:** the project file `.codex/hooks.json`, after the design confirms the three facts that the Codex reviewer reported (section 8). The user must then trust the hook in Codex. If Codex does not read a project file, print the entries for `~/.codex/hooks.json` and do not edit that file.
- **OpenCode, Kimi and other agents:** steps 1 and 7 of the `AGENTS.md` rule (section 2.3), and the Git pre-commit hook.
- **Acceptance:** in Claude Code and in Codex, a new session shows the brief in its context. A person checks this one time for each program (AC14).
- **Reasons:** Tomasz uses linked worktrees for agents. Files outside the repository belong to the user.

### D10. Does the index go into the existing `code-map` skill or into a new skill?

**Decision (2026-11-01):** the existing skill, as recommended (decision 14).

- Add words for the index use to its description, a short section, and the details in `skills/code-map/references/index.md`.
- **Reasons:** Decision 3 says that agents use the index through the `code-map` skill. Today, the description of the skill names only structural checks, verification and impact review (`skills/code-map/SKILL.md:3`). Thus, it does not trigger for "where is X?" questions. The skill already has 314 lines, so the details go into a reference file.

### D11. How does a large folder fit a budget?

**Decision (2026-11-01):** not needed by default, because no budget applies by default (decision 7). With `--budget`, the recommended behavior applies.

- With `--budget`, the folder detail is cut in ranking order. The last line gives the number of files that were left out and the `--offset` command for the next part.
- **Reasons:** Code-map pages already work this way, with a `next` command (`lib/overview.mjs:32-34`). Subfolders already have their own detail (section 6.3). The largest folder of Code-map, `lib`, has 110 files and about 3,000 to 4,000 tokens (section 9.1).

## 13. Acceptance criteria

The size limits are provisional. The measurement in section 9.5 sets the final values. Final acceptance needs the approved reference repositories (D6), the names and versions of the tokenizers, and numeric time limits.

| ID | Criterion |
| --- | --- |
| AC1 | `index brief` with default settings is at most 2,000 estimated tokens on each reference repository and on Code-map |
| AC2 | With `--budget N` at or above the minimum budget, no output is larger than N estimated tokens, including the header and the continuation line. A budget below the minimum gives an error that names the minimum. A cut output gives the number of items that were left out and the `--offset` command for the rest. The parts that `--offset` prints together give each item exactly one time |
| AC3 | `index file` is at most 1,500 estimated tokens for a file with up to 30 exports. Today, `inspect --file` gives about 23,000 tokens for a file of 118 lines |
| AC4 | `index symbol`, `index route` and `index channel` are each at most 500 estimated tokens for an item with up to 20 users |
| AC5 | In the measurement, each estimate is within 15 percent of the real token count of both tokenizers |
| AC6 | `index check` exits with 0 right after `code-map index`. It exits with 1 after each of these changes: an edit, an addition, a deletion and a rename of a source file, an edit of a test file, an edit of the descriptions file, a change of the settings, and a change of a route, `package.json` or schema file. It exits with 1 for a missing or damaged index (D7). The cases of D8 give their expected results |
| AC7 | Each output except `index check` starts with the header of section 7.2. The check command in the header repeats the selector and the store of the refresh |
| AC8 | For one stored analysis, each fact that the index copies from that analysis is equal to the fact in the analysis. A test compares them. A test checks each derived fact (purpose, byte size, token estimate, script names) against its source input |
| AC9 | Fixtures give the expected output of each lookup: a symbol (exported, local, duplicate, re-exported, default export, not found), a route (each segment kind of section 6.6, several candidates, Pages Router, outside the roots), and a channel (exact, pattern, shared module, unresolved entry, unknown channels, not found) |
| AC10 | The refresh times, the check times and the hook time limit of section 9.5 are measured and recorded. Each one is below the limit that the measurement sets |
| AC11 | A second run of `index hooks` changes nothing. It never overwrites an existing hook or setting. In `AGENTS.md`, it changes only the text between its markers. It prints, and does not write, a hook outside the repository and its Git folders. A failed or slow hook never blocks a commit or a session |
| AC12 | Code-map gets no new package dependency, unless Tomasz approves one. Each new or changed module has at most 300 lines. `bin/code-map.mjs` stays at 300 lines or fewer (288 today) |
| AC13 | **Proposal.** With a Python interpreter, phase 1 lists the Python files of a mixed repository in the brief and in the folder detail, with lines and importers, without errors. Without an interpreter, the brief says that Python facts are not available |
| AC14 | In Claude Code and in Codex, a new session in a repository with installed hooks shows the brief in its context. A person checks this one time for each program and records the program version |
| AC15 | Each command has tests on fixture repositories: a Next.js app, an Electron app and a mixed TypeScript and Python repository |
| AC16 | With option C of D1: after `code-map index`, `git status` shows no index file, and the ID of the working-tree analysis is the same as before the refresh. An agent without the index commands can read the brief as a plain file |
| AC17 | Without `--budget`, no output is cut, and the brief stays at or below the limit of AC1 through its lists of fixed length |

## 14. References

- Appendix A: the Claude Desktop chat "Codebase Index for Agent Harness".
- Aider repository map: <https://aider.chat/docs/repomap.html>. Source: `aider/repomap.py`. The tree-sitter tag query files are in `aider/queries/` under the Apache 2.0 license. The author of this document did not open these pages.
- Hermes Agent issue #535, a proposal to port the Aider repository map (named in the chat, not opened).
- Codex hooks, as reported by the Codex reviewer and not opened by the author: the Codex source at tag `rust-v0.166.0`, `codex-rs/hooks/src/engine/discovery.rs` lines 176 to 196 and `codex-rs/hooks/src/events/session_start.rs` lines 305 to 313, and the Codex hooks documentation (<https://learn.chatgpt.com/docs/hooks>).
- Code-map documents: `AI-AGENT-USE.md`, `docs/inspection.md`, `docs/python.md`, `docs/electron.md`, `docs/work/2026-10-24-electron/design.md`, `docs/work/2026-10-24-python/design.md`, `skills/code-map/SKILL.md`.
- Code-map source files cited in this document: `package.json`, `bin/code-map.mjs`, `lib/analysis.mjs`, `lib/analyze.mjs`, `lib/api-compare.mjs`, `lib/api-signatures.mjs`, `lib/api-surface.mjs`, `lib/build.mjs`, `lib/changes.mjs`, `lib/cli-help.mjs`, `lib/contracts/inputs.mjs`, `lib/descriptions.mjs`, `lib/file-cache.mjs`, `lib/findings.mjs`, `lib/frameworks/electron.mjs`, `lib/frameworks/electron-ipc.mjs`, `lib/frameworks/electron-ipc-report.mjs`, `lib/frameworks/env.mjs`, `lib/frameworks/next-report.mjs`, `lib/frameworks/next-routes.mjs`, `lib/frameworks/nextjs.mjs`, `lib/impact/calls.mjs`, `lib/inputs.mjs`, `lib/inspect.mjs`, `lib/overview.mjs`, `lib/packages/manifests.mjs`, `lib/path-entries.mjs`, `lib/project.mjs`, `lib/python/collect.mjs`, `lib/python/entries.mjs`, `lib/python/facts.py`, `lib/shell/parse.mjs`, `lib/source-metrics.mjs`, `lib/store.mjs`, `docs/status.md`.

## 15. Review record

On 2026-11-01, an independent Codex session (codex-cli 0.166.0) reviewed the first draft of this document against the code and the requirements. It gave 16 findings. The author checked each finding in the source. All findings were accepted, two of them in part.

| No. | Finding | Result |
| --- | --- | --- |
| 1 | A content-only check (D8) can report history facts as current after a commit | Accepted. D8 now separates structural facts and history facts, and needs a new content list |
| 2 | The input list of `index check` missed test files, descriptions, configuration and the analyzer source | Accepted. Section 7.3 has an input table, and AC6 covers each kind |
| 3 | The symbol lookup promised signatures and users for local declarations | Accepted. Section 6.5 separates exported names and local declarations |
| 4 | The route lookup ignored UNKNOWN and unclassified states and ambiguous URLs | Accepted. Section 6.6 keeps these states and prints all candidates |
| 5 | The process label "any other call is renderer" can mislabel shared modules | Accepted. Section 6.7 uses reachability from the entries, with "shared" and "unknown" |
| 6 | The acceptance criteria conflicted (budget and header, check and header) and missed lookup results | Accepted. The provisional size limits stay, because the requirements ask for measurable criteria |
| 7 | Descriptions, header comments and source sizes are collected but not stored | Accepted. Sections 4.1, 4.2, 6.1 and 7.1 now say so |
| 8 | Configuration items had no output | Accepted. The brief and `index file` now show them (proposal) |
| 9 | Some additions were not marked as proposals, and decision 5 lost the word "recommended" | Accepted |
| 10 | The Codex hook facts can be answered from the Codex source | Accepted in part. The installed binary agrees on hook trust and `additionalContext`. The project file and the context injection stay unconfirmed by the author |
| 11 | Hook installation needs a boundary for hooks outside the repository, a time limit and a fallback without a writable store | Accepted. Section 8 has rules 2, 5, 6 and 7 |
| 12 | The index in the store needs generations, retention and the selector in its commands | Accepted. Section 7.1 and section 7.2 |
| 13 | Python facts need an interpreter and can be UNKNOWN | Accepted. Section 4.3 and AC13 |
| 14 | The brief can grow with routes, channels and entry points | Accepted. Section 6.2 and section 9.3 |
| 15 | The claim that calls and references need `--types` was wrong | Accepted. Section 6.5 and section 4.1 corrected |
| 16 | Four statements needed narrower wording or a corrected line | Accepted. The file cache, descriptions, store retention and IPC lines are corrected. The reviewer suggested not to set unmeasured limits, and this part was not accepted |

## Appendix A. The chat "Codebase Index for Agent Harness"

Tomasz started the idea in a Claude Desktop chat. The first question, word for word:

> I'm just thinking how to improve my organic harness, and I wonder in most of the harnesses there's always a scout, so a model that scans the code base for certain things and brings overview. Would it not make sense to actually in my code bases, which are typically next JS electron type script, would it not make sense to have a script that runs automatically or is triggered automatically, like a hook by an agent at the end of the work that creates an index file that has all the files in the codebase? It's like a map, like a table of contents, so that and it would be mechanistic, it would be done by it would be a Python script or a shell script, whatever that would be, and it would just have this list of files and maybe some additional things, but generally like that to save a bit of tokens and if this does make sense, what else could we add and how much tokens would it actually save? Does it make sense at all

Summary of the answers:

- **The idea makes sense, but a file list saves little.** A path costs about 10 to 15 tokens, so 500 files cost about 5,000 to 7,000 tokens, and the agent still opens files to learn anything.
- **What to add:** exports and signatures from an AST (not from regular expressions), the import graph with hubs, entry points and orphans, the Next.js route tree with client or server, the Electron main, preload and renderer boundaries with the IPC channel map, the size of each file in lines and tokens, the configuration surface (`package.json` scripts, `process.env`, Prisma models), the test mapping, Git churn, and a one-line purpose for each file.
- **Structure:** tier 1 is a brief of about 1,000 to 2,000 tokens that is always loaded. Tier 2 is a detail for each folder, read on demand. Lookup commands are the most token-efficient option. An end-of-task hook and a Git pre-commit hook refresh the map, and a cache by file hash keeps the refresh fast.
- **Savings (estimates, not measured):** a scout pass uses 20,000 to 80,000 tokens. "Find" tasks can drop 50 to 80 percent, and "change the logic" tasks 10 to 30 percent. The larger gain is often fewer turns and fewer wrong files. A full symbol map of 500 files can reach 15,000 to 30,000 tokens, so tiers are necessary.
- **Risks:** a skipped hook makes the map wrong, so the header must hold a hash or a time stamp. Agents must treat the map as a navigation aid and the code as the source of truth.
- **Generation costs no tokens.** The script runs without a language model. Only the agent that reads the output spends tokens. The only optional model part was a cached purpose for each file, and the purpose can come from header comments instead.
- **Prior art:** the Aider repository map uses tree-sitter and a PageRank ranking, and it fits the map to a token budget with a binary search. Its default budget is about 1,000 tokens (`--map-tokens`).

In two further questions, Tomasz asked what an AST is, and asked for the link to the Aider repository map (section 14).
