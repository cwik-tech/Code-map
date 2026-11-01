// The shared AGENTS block is a byte-for-byte contract with an agent harness.

/** Replaces only the block between these markers. Keep the text identical to the approved scope. */
export const agentsBlock = `<!-- code-map:index:start -->
## Codebase index

1. At session start, read the index brief. If a hook did not load it, read \`.code-map/index/brief.md\`. If that file does not exist, run \`code-map index --worktree\` and then read it.
2. Read the "Updated" line of the brief. Then run the check command that the brief header gives.
3. If the check exits with 1, run \`code-map index --worktree\` before you use the index.
4. Find code with \`code-map index symbol\`, \`index file\`, \`index folder\`, \`index route\` or \`index channel\` before you search with grep or open many files.
5. Use the index to find code. The code is the source of truth. Read a file before you change it.
6. If a lookup says UNKNOWN or "not found", search the code. The index does not prove that something is absent.
7. Before you end a task, run \`code-map index --worktree\`. If an end-of-task hook does this for you, skip this step.

## Code annotation

1. Start every source file with a header comment of one or two sentences. Say what the file does, not how.
2. Give every exported function, component, class and type a doc comment: JSDoc in TypeScript and JavaScript, a docstring in Python.
3. Comment a local helper function only when its name and its code do not show why it exists.
4. When you change what a file or an export does, change its comment in the same commit.
<!-- code-map:index:end -->`;
