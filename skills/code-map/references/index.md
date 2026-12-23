# Find code with the codebase index

1. Read `code-map index brief --worktree` at session start when no hook supplied it.
2. If the index is missing, run `code-map index --worktree` and read the brief again.
3. Read the update time and run the exact check command in the header.
4. If the check exits with 1, run the printed refresh command.
5. Use a lookup before broad searches, then read the source that it names.
6. Refresh with `code-map index --worktree` before ending a task, unless a hook does this.

| Question | Command |
| --- | --- |
| What does this folder hold? | `code-map index folder lib --worktree` |
| What imports, signatures and tests does a file have? | `code-map index file lib/analyze.mjs --worktree` |
| Where is a name declared, and which files import it? | `code-map index symbol analyzeFile --worktree` |
| Where is a symbol called or referenced statically? | `code-map index callers analyzeFile --worktree` |
| Which static Next.js files match a URL? | `code-map index route /settings --worktree` |
| Which Electron IPC or Tauri commands use a channel? | `code-map index channel open-file --worktree` |

Without a lookup value, `index route` lists route candidates and `index channel` lists channels.
`index file` shows source files, Rust files (navigation-only), tests, test helpers, and scaffold templates.
Symbols use exact, case-sensitive names. `default` finds a default export. Qualified local names include `Class.method`.
Re-exports show their declaring file. Consumers are importer files, not observed calls.
Local declarations have line ranges, without signatures or consumer claims.

## Select and page the output

Refresh with `--worktree` or `--ref HEAD`. The default refresh selects the working tree.
Lookups read the installed generation. An explicit conflicting selector requires a refresh.
The header retains the refresh selector and explicit `--store` path for later checks.
The store must be outside the repository and its Git folders.

No budget applies by default. The brief alone has bounded lists, with omitted counts and lookup guidance.
Use `--budget <tokens>` to request a smaller output. The estimate covers headers and continuation commands.
The command reports the minimum when a budget cannot hold the next complete record.
Use the printed `--offset` command to continue. Entry points rank before other files, then importer counts rank files.
`--json` returns a header, items, offset, omitted count and next command.
The check command instead returns one JSON state record without a header.

## Freshness and uncertainty

`index check` prints one line. Exit 0 means current structural contents, 1 means stale or missing, and 2 means the check failed.
A commit alone does not invalidate structural contents. History facts retain their original commit and the check flags older history.
Code-map keeps content hashes for inputs, including tests, descriptions, routes, configuration and schemas.
Coverage, test intent labels and type-check evidence do not determine index freshness.

UNKNOWN and "not found" state the indexed languages and file counts, and require a source search. Static routes do not apply rewrites, redirects or middleware.
Pages Router modules stay "not classified". Files outside the mapped roots stay "not analyzed".
IPC process labels include main, preload, shared, unknown and "page, process not proven".
Python (`def`/`class` signatures) and shell functions appear in `index symbol` and `index callers` when indexed.
Rust crates, items, and `#[tauri::command]` handlers paired with `invoke(...)` appear for navigation only and emit zero lint findings.

## Install hooks

Run `code-map index hooks --worktree` in the target repository.
The installer merges Claude and Codex hooks and updates only its marked `AGENTS.md` block.
Trust the project hook definitions in Codex before use.
The index lives outside the repository under `~/.cache/code-map/indexes/<worktree-hash>/` (or `$CODE_MAP_STORE` / `--store`), writing zero files into the checkout.
A session-start hook loads the brief. For a missing index, it starts a background build and prints one line, so run `code-map index brief --worktree` later.
A Stop hook and the Git pre-commit hook start the refresh in the background and return at once. No agent and no commit waits for a refresh.
Git gets a pre-commit hook only when none exists. Otherwise, the installer prints the line to add.
External settings and hook folders are never edited. The installer prints their entries instead.
The brief has a provisional 30-second timeout. Errors and timeouts print one reason and exit zero.
Without a writable store, agents continue without an index and use source searches.
