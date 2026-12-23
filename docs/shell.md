# Scan shell scripts

Code-map reads POSIX sh, bash and zsh scripts, and shell tests in bats, shunit2, bashunit, ShellSpec and ad hoc styles.
It parses each script with a built-in parser in the Code-map process.
It never runs a script, a shell or a project command.

Before this support, Code-map listed shell test scripts as "unreadable".
That word meant missing language support, not a file permission problem.
Now a shell test is unreadable only when it has syntax errors, because the scan can then miss some of its cases.
For such a file, `code-map verify` gives no verdict about removed test cases.

## Which files are shell scripts

Code-map reads a file as a shell script in these cases:

- The file has the extension `.sh`, `.bash`, `.zsh`, `.ksh` or `.bats`.
- The file has no extension, and its first line names a shell, for example `#!/usr/bin/env zsh` or `#!/bin/bash -e`.

A launcher such as `bin/cf` has no extension, so its first line decides.
Code-map checks at most 2,000 files without an extension.
It skips names that are never scripts, such as `LICENSE`, `Makefile` and `Dockerfile`.
It does not read a symbolic link, also not a `.sh` link, because in the working tree a link can lead to any file of the computer. Git lists no file below a linked folder.
It skips files larger than 1 MiB before it reads them.
A skipped `.sh`, `.bash`, `.zsh`, `.ksh` or `.bats` file is in the `shell.skipped` list with the reason.
It also skips a file without an extension when its first 1,024 characters contain a NUL byte.

The dialect comes from the extension for `.zsh`, `.bash` and `.bats`.
For other files, the first line decides, and a `.sh` file without one is POSIX sh.
`ksh` and `mksh` scripts use the bash rules.

Code-map skips the folders that it skips for other languages, such as `node_modules`, `dist` and dot folders.
It also skips fixture folders (`fixtures/`, `__fixtures__/`), because they hold test data.

## Shell tests

A shell script is a test when it is in a test folder (`test/`, `tests/`, `spec/`, `specs/`, `e2e/`, `smoke/`, `__tests__/`).
A script with a test name is a test too: `test_parse.sh`, `parse_test.sh`, `parse.test.sh`, `parse_spec.sh`, `ParseTest.sh` or any `.bats` file.
A script named only `test.sh` is not a test, because such a script usually starts other test runs.

A shell test that has no cases is a helper when another test runs it, sources it or names it in a variable.
For example, `export CF_ORCA="$here/fake-orca"` makes `test/fake-orca` a helper of `test/cf.sh`.
A shell test without cases that no other test uses is "unrecognized".

## Functions and control flow

Each function is a declaration with its first and last line.
Code-map reads every function form: `name() { … }`, `function name { … }`, `function name() { … }`, a subshell body `name() ( … )`, zsh functions with several names, and zsh one-line bodies such as `die() { print "$*"; exit 1 }`.
A function inside another function is a child declaration.

The code outside the functions is the unit `(script)`, when it has statements other than definitions and settings.
A launcher's command dispatch is in this unit.

Each function and the `(script)` unit get complexity values:

| Value | What counts |
| --- | --- |
| Cyclomatic | 1, plus each `if` and `elif`, each loop, each `case` arm except a lone `*` arm, each `&&` and `\|\|`, and each `&&` and `\|\|` inside `[[ ]]` |
| Nesting | The deepest level of `if`, loop and `case` bodies |
| Cognitive | Each `if`, loop and `case` adds 1 plus its nesting level, each `elif` and `else` adds 1, and each change between `&&` and `\|\|` adds 1 |

A failure exit is `exit N` or `return N` with a literal status other than 0.
A call of a local function that exits with a failure status, such as `die "text"`, is a failure exit too.
The test analysis compares these exits with the failure checks of the tests, as it does for TypeScript and Python.

## Dependencies

Code-map makes a dependency edge for each of these commands:

| Command | Edge |
| --- | --- |
| `source file` and `. file` | `mode: "source"`. The names are the functions of that file that this file calls |
| `zsh script`, `bash script`, `sh script` and the other shells | `mode: "exec"`. The names are the functions that the subcommand dispatch of the script selects |
| `./script`, `"$DIR/script"` and other path commands | `mode: "exec"`, as above |
| `node file`, `python3 file`, `bun file`, `tsx file` | `mode: "exec"`, `kind: "side-effect"`. The code is a started path, so its exports are entry points |
| A variable whose value is a shell script of the repository | `mode: "path"`, `kind: "side-effect"`, for example a fake tool that a test passes to the code under test |

Wrappers do not hide the command: `exec`, `command`, `env`, `nohup`, `nice`, `timeout`, `sudo` and some others.
Code-map knows the options of each wrapper that take a value, for example `env -u NAME` and `timeout -s KILL 5`.
In a bats file, `run` is a wrapper too.
A shell with `-c` runs a command string, and a shell with `-s` reads standard input, also in combined flags such as `-ec`. Thus `sh -s bin/tool` gives no edge, because `bin/tool` is an argument there.

An unquoted here-document body expands `$(...)` and backquotes, so their commands count, as in this example:

```sh
cat <<EOF
$(./helper.sh)
EOF
```

A here-document with a quoted delimiter, such as `<<'EOF'`, is text.

Other programs, such as `git`, `jq` and `orca`, are tools, not files of the repository.
The `shell.tools` list of each file names them.
`shell.options` names the shell options that the script sets, for example `errexit`, `nounset` and `pipefail`.

### Static paths

A path counts only when its value is static.
These forms have a static value:

- Literal text, single quotes and double quotes without unknown expansions
- The script's own path: `$0` (not in a zsh function), `${BASH_SOURCE[0]}` and `${(%):-%x}`
- The zsh modifiers `:A`, `:a`, `:P`, `:h`, `:t`, `:r` and `:e`, for example `${0:A:h}`
- `${var%pattern}`, `${var%%pattern}`, `${var#pattern}` and `${var##pattern}`, for example `${0%/*}`
- Defaults: `${CF_FACTORY:-$CF_HOME/factory}` uses the default, because the environment is unknown
- `$(dirname X)`, `$(basename X)`, `$(realpath X)`, `$(readlink -f X)`, `$(cd X && pwd)` and `$(git rev-parse --show-toplevel)`
- A variable with one static value in the script

A variable has the value of its last assignment before the use, in source order, also within one line.
These rules make a value unknown:

- `read`, `getopts`, `mapfile`, `readarray`, `vared`, `printf -v` and `unset` set the variable at run time.
- A loop sets its variable at run time, also after the loop.
- An assignment under a condition, such as `[[ -n $x ]] || x=y`, can keep the earlier value. The value is known only when both values agree.
- In a function, an assignment that another function makes without `local` can come first.

A prefix assignment, such as `p=x cmd`, sets the variable for that command only.
An assignment in a command substitution or a subshell does not reach the script.

A value from an argument, the environment, the working folder or other command output is unknown.
A path in `$HOME` or `~`, an absolute path such as `/usr/bin/env` and a path that leaves the repository are outside the repository, so they give no edge.
A relative path depends on the working folder at run time.
Code-map tries the folder of the script first, then the repository root.

An edge whose path has no static value has no target and no specifier, so the completeness table counts it as dynamically unresolved.
A path from the script location that names no file gives an `IMPORT-UNRESOLVED` finding.
A relative path that names no file gives no finding, because the script can change its working folder first.

## Subcommand dispatch

A top-level `case` on `"$1"`, or on a variable that the script sets from `$1`, is the subcommand dispatch, when its arms call functions of the script.
For example:

```zsh
cmd=${1:-}
case $cmd in
  "")     cmd_main ;;
  setup)  cmd_setup "$@" ;;
  *)      usage >&2; exit 1 ;;
esac
```

A run of the script with a literal first argument reaches the `(script)` unit and the functions of the arm that the shell selects:

- The arms match in source order, and the first match wins. Thus with `s*)` before `setup)`, a run with `setup` selects the `s*` arm.
- `;&` also runs the next arm. `;;&` (bash) and `;|` (zsh) go on to test the next arms.
- A quoted pattern is literal, so `"[")` matches only `[`. `*`, `?` and closed bracket expressions are globs.
- A pattern with an expansion, an extended glob such as `@(a|b)`, or a character class such as `[[:alpha:]]` is unknown. When such an arm comes before the match, the run names no function.

A first argument that is not literal reaches only the `(script)` unit.
The `shell.subcommands` list of the file names each word and its functions.

## Test cases

Code-map finds the cases of these test styles:

| Style | Case | Assertions | Status |
| --- | --- | --- | --- |
| bats | Each `@test "name" { … }` block | `[`, `[[ ]]`, `test`, `assert_*` and `refute_*` commands | `skip` gives "skipped" |
| shunit2 and bashunit | Each top-level function whose name starts with `test` | `assert*` and `fail` commands, `[[ ]]` tests | `startSkipping` gives "skipped" |
| ShellSpec | Each `It`, `Example` and `Specify` block, with its `Describe` and `Context` names as the suite | `The …` and `Assert` lines | `xIt` gives "skipped", `fIt` gives "focused", `Skip` and `Pending` |
| Ad hoc check helpers | Each call of a check helper | 1 for each call | "active" |
| One-scenario script | The whole script, named after the file, when no other style gives a case | Each conditional failure exit, such as `cmd \|\| exit 1` | "active" |

A one-scenario script is a common style for end-to-end tests: the script runs one scenario and stops with a failure status when a check fails.
A script that another test sources or runs stays a helper, also when it has such checks.

### Bats and Node

A single dash tells Node to read standard input. Later arguments can name directories.
Code-map inspects quoted Node heredocs and direct JavaScript calls in the snapshot.
It follows local functions, immediate function calls and common array callbacks. It recognizes ES imports and literal CommonJS loads of Node assertions. It does not execute the selected case.
A computed dispatch or an unresolved helper can leave the case body unknown.
The scanner skips Node inputs longer than 262,144 characters.
A plain Bats `run` captures the status. The case still needs to check it.

Quiet grep commands and explicit conditional awk exits also count as checks.
The scanner recognizes polling when a loop increments a counter by one and tests it with `test` or `[` and a numeric upper bound.
Other forms, including arithmetic conditions, can still appear as fixed waits.

### Ad hoc check helpers

Many shell tests define their own helpers instead of a framework.
Code-map finds a helper from what it does:

- It counts passes or failures, for example `pass=$(( pass + 1 ))` or `(( fail++ ))`.
- It prints a result line that starts with "ok", "PASS", "FAIL", "not ok", "✓" or "✗".

A helper that reports a pass and a failure is a check helper, for example `check "name" 'condition'` or `expect pass "name" dir`.
A helper that reports only a pass, such as `ok "text"`, gives one case for each call.
A failure report in the same statement, such as `… && ok "x" || bad "y"`, belongs to the same case.
A function that wraps one check with one of its own arguments as the name is a check helper too.

The case name is the argument that the result line prints: `$1`, `$2`, or a local such as `local name=$2`.
When the helper prints `$*`, all arguments are the name.

The commands since the previous case in the same list are the action of the case.
A case without its own action uses the action before it, because consecutive checks usually read the output of one run.
The references of the case are the scripts and the functions that its action reaches.
Code-map follows local helper functions, with the arguments of the call, up to four calls deep.
For example, the helper `cf() { OUT=$(zsh "$CF" "$@") }` and the action `cf setup` reach `bin/cf#cmd_setup`.

A case is a failure check when it expects a nonzero exit status:

- An argument such as `fail`, `failure`, `error` or `nonzero`, as in `expect fail "name" dir`
- A condition such as `RC != 0`, `$status -ne 0`, `(( rc ))`, or an equality with a status other than 0, such as `$status -eq 2`
- In bats, `assert_failure` or `run !`

In a bats case, shunit2 function or bashunit function, a status check is about the last action before it, for example the last `run`.
Thus a case that runs `tool setup`, checks status 0, then runs `tool lint` and checks a nonzero status, has a failure check for `lint` only.

A check helper that runs its condition with `eval` checks nothing when the call gives no condition.
For example, `check "name"'[[ -f x ]]'` joins the name and the condition into one argument, so the condition is part of the name.
Code-map counts no assertion for that case, so it gets a `TEST-NO-ASSERTIONS` finding.

## Limits

- Code-map runs no script. Test links, case names and statuses are static inference, not observed runs.
- Paths from arguments, the environment and command output are unknown. Each such edge stays dynamically unresolved.
- `eval` text and `bash -c` text are not parsed, except the condition text of an ad hoc check helper.
- A function that a script defines with a computed name, or calls with a computed name, is unknown.
- The zsh short form of `if` with a `{ … }` body, such as `if [[ -f x ]] { … }`, is a syntax error. The short loop forms `while [[ … ]] { … }`, `for x (a b) { … }` and `repeat 3 { … }` parse. zsh itself rejects `until false { … }` after a simple command.
- The case actions of ad hoc check helpers come from the order of the statements. A helper that sets up state in another way can give a case with the wrong references.
- The parser stops at 1 MiB per file, 64 levels of nesting and 200,000 syntax nodes. Nested expansions, such as `${a:-${b:-…}}`, count as nesting levels too. A file at a limit is in the `shell.skipped` list, and the shell state is UNKNOWN.
- A shell source that the working tree deleted since its commit stays in the change list. A shell source that an older commit deleted is in the history only when its path has a shell extension.
- On the zsh function library of macOS (1,203 files of completion code), 93% of the files parse without a syntax error. The rest use rare zsh pattern forms, such as `(#b)` flags and case patterns that contain blanks.

The top-level folders of the shell sources are in `shell.roots`, with the path of each script at the top level. They are not source roots, so a change that adds the first script in a new folder keeps the base and the head comparable.

The `shell` block of the analysis and of the summary gives the state, the number of source and test scripts, the dialects, the scripts with syntax errors, the number of unresolved paths and the skipped files.
