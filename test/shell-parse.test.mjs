// Shell parser, facts and static path values (lib/shell/). The parser runs no shell, so these tests need none.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShell, shellLimits, staticText } from '../lib/shell/parse.mjs';
import { scriptUnit, shellFacts } from '../lib/shell/facts.mjs';
import { createEvaluator, repositoryCandidates } from '../lib/shell/evaluate.mjs';
import { isShellTest, shellCandidate, shellDialect } from '../lib/shell/project.mjs';

const facts = (text, dialect = 'bash') => { const tree = parseShell(text, { dialect }); return { tree, ...shellFacts(tree) }; };
const names = (text, dialect) => facts(text, dialect).functions.map((unit) => unit.name);

test('every function form of sh, bash and zsh gives a function with its lines', () => {
  const text = 'a() { echo a; }\nfunction b { echo b; }\nfunction c() {\n  echo c\n}\nd () ( echo d )\n';
  assert.deepEqual(names(text), ['a', 'b', 'c', 'd']);
  const { functions } = facts(text);
  assert.deepEqual(functions.map((unit) => [unit.line, unit.end]), [[1, 1], [2, 2], [3, 5], [6, 6]]);
  // zsh: several names for one body, and a "}" without a ";" before it.
  assert.deepEqual(names('function x y { print hi }\ndie() { print -u2 -r -- "$*"; exit 1 }\n', 'zsh'), ['x', 'die']);
  assert.deepEqual(facts('function x y { print hi }\n', 'zsh').functions[0].aliases, ['y']);
  assert.deepEqual(facts('die() { print "$*"; exit 1 }\nwarn() { print "$*" }\n', 'zsh').tree.errors, []);
});

test('quotes, expansions, substitutions and here-documents keep the commands inside them', () => {
  const text = [
    'out=$(case "$1" in a) echo "$(date)" ;; esac)',
    'n=$(( 2 + $(count) ))',
    'x=`git rev-parse HEAD`',
    'y=${CF_BASE:-"$(mktemp -d)"}',
    'cat <<EOF',
    'echo not-a-command $(inside)',
    'EOF',
    'cat <<-\'END\'',
    '\tliteral $(no)',
    '\tEND',
    'diff <(sort a) <(sort b)',
    'echo "it\'s $HOME" \'single $x\' $\'tab\\t\'',
    '[[ $x =~ ^(a|b)$ && -n $y ]] || fail',
  ].join('\n');
  const result = facts(text);
  assert.deepEqual(result.tree.errors, []);
  assert.equal(result.tree.heredocs, 2);
  const commands = result.commands.map((command) => staticText(command.words[0])).filter(Boolean);
  for (const name of ['echo', 'date', 'count', 'git', 'mktemp', 'cat', 'sort', 'diff', 'fail']) assert.ok(commands.includes(name), name);
  // An unquoted here-document body expands $(...), but the body of a quoted delimiter is text.
  assert.ok(commands.includes('inside') && !commands.includes('no'));
  assert.ok(!commands.includes('not-a-command'));
});

test('zsh globs, arrays and subscripts are words, not syntax errors', () => {
  const text = [
    'for f in "$dir"/*.md(N) "$dir"/$1-r<->(N); do print $f; done',
    'agents=( ${@:-claude codex kimi} )',
    'typeset -A handle; handle[$a]=${${out##*handle=}%% *}',
    'have() { (( $+commands[$1] )) || [[ -x $1 ]] }',
    'for m in ${(f)"$(print -r -- $j | jq -c .x)"}; do :; done',
  ].join('\n');
  const result = facts(text, 'zsh');
  assert.deepEqual(result.tree.errors, []);
  assert.deepEqual(result.functions.map((unit) => unit.name), ['have']);
});

test('syntax errors name their line, and the parse goes on after them', () => {
  const missing = parseShell('if true; then\n  echo a\n\nrun() { echo b; }\n');
  assert.ok(missing.errors.some((error) => /"if" command has no "fi"/.test(error.message)));
  const quote = parseShell('echo "open\nf() { :; }\n');
  assert.ok(quote.errors.some((error) => error.line === 1 && /double quote/.test(error.message)));
  const doc = parseShell('cat <<EOF\nno end\n');
  assert.ok(doc.errors.some((error) => /here-document "EOF" has no end line/.test(error.message)));
  const stray = parseShell('echo a\nfi\necho b\n');
  assert.deepEqual(stray.errors.map((error) => [error.line, error.message]), [[2, 'Unexpected "fi".']]);
  assert.equal(shellFacts(stray).commands.length, 2);
});

test('the parser limits give one error and no facts, never a crash', () => {
  const big = parseShell('#'.repeat(shellLimits.bytes + 1));
  assert.equal(big.limited, true);
  assert.match(big.errors[0].message, /byte parser limit/);
  const deep = parseShell('echo ' + '$('.repeat(shellLimits.depth + 5) + 'x' + ')'.repeat(shellLimits.depth + 5));
  assert.equal(deep.limited, true);
  assert.match(deep.errors.at(-1).message, /nesting limit/);
});

test('complexity counts branches, loops, case arms and && and || per function', () => {
  const text = [
    'work() {',
    '  if [[ -n $a && -n $b ]]; then',
    '    for x in 1 2; do echo $x; done',
    '  elif [[ -z $a ]]; then',
    '    echo none',
    '  else',
    '    case $a in',
    '      one) echo 1 ;;',
    '      two|three) echo 2 ;;',
    '      *) echo other ;;',
    '    esac',
    '  fi',
    '  true && echo ok || echo bad',
    '}',
  ].join('\n');
  const [unit] = facts(text).functions;
  // 1 + if + elif + for + 2 case arms ("*" does not count) + one && in [[ ]] + && and ||.
  assert.equal(unit.cyclomatic, 9);
  assert.equal(unit.nesting, 2);
  assert.ok(unit.cognitive >= 7);
});

test('failure exits are exit and return with a status other than 0, and calls of a function that exits', () => {
  const text = 'die() { echo "$*" >&2; exit 1; }\nok() { return 0; }\ncheck() {\n  [[ -f $1 ]] || die "missing $1"\n  [[ -r $1 ]] || return 2\n  exit 0\n}\n';
  const units = new Map(facts(text).functions.map((unit) => [unit.name, unit]));
  assert.deepEqual(units.get('die').exits.map((exit) => exit.kind), ['exit']);
  assert.deepEqual(units.get('ok').exits, []);
  assert.deepEqual(units.get('check').exits, [{ line: 4, kind: 'exit', via: 'die' }, { line: 5, kind: 'return' }]);
});

test('a top-level case on $1, directly or through a variable, is the subcommand dispatch', () => {
  const direct = facts('setup() { :; }\nlint() { :; }\nusage() { :; }\ncase "$1" in\n  setup) setup "$@" ;;\n  lint|check) lint ;;\n  *) usage; exit 1 ;;\nesac\n');
  assert.deepEqual(direct.dispatch.arms.map((arm) => [arm.words, arm.functions]), [[['setup'], ['setup']], [['lint', 'check'], ['lint']], [[], ['usage']]]);
  assert.deepEqual(direct.dispatch.arms[2].patterns, [{ tokens: [{ star: true }] }]);
  const variable = facts('cmd_main() { :; }\ncmd=${1:-}\nshift\ncase $cmd in\n  "") cmd_main ;;\nesac\n', 'zsh');
  assert.deepEqual(variable.dispatch.arms[0].words, ['']);
  assert.equal(facts('f() { :; }\ncase $OTHER in a) f ;; esac\n').dispatch, null);
  assert.ok(direct.script.statements > 0);
  assert.equal(scriptUnit, '(script)');
});

test('static values follow the script location, defaults and folder commands, and stay unknown otherwise', () => {
  const text = [
    'here=${0:A:h}',
    'CF="$here/../bin/cf"',
    'ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
    'LIB=${0%/*}/lib.sh',
    'FACTORY=${CF_FACTORY:-$here/factory}',
    'TOP=$(git rev-parse --show-toplevel)',
    'echo "$CF" "$ROOT" "$LIB" "$FACTORY" "$TOP/x" "$UNKNOWN/y" "$(pwd)/z" ~/w',
  ].join('\n');
  const result = facts(text, 'zsh');
  const evaluate = createEvaluator({ path: 'test/cf.sh', dialect: 'zsh', assignments: result.assignments });
  const echo = result.commands.find((command) => staticText(command.words[0]) === 'echo');
  const values = echo.words.slice(1).map((word) => repositoryCandidates(evaluate(word, { seq: echo.seq, unit: null }), 'test/cf.sh'));
  assert.deepEqual(values, [['bin/cf'], [''], ['test/lib.sh'], ['test/factory'], ['x'], [], [], []]);
  // zsh gives $0 the function name inside a function, so ${0:A:h} is unknown there.
  const inside = facts('f() { local d=${0:A:h}; source "$d/lib.sh"; }\n', 'zsh');
  const source = inside.commands.find((command) => staticText(command.words[0]) === 'source');
  assert.equal(createEvaluator({ path: 'bin/x', dialect: 'zsh', assignments: inside.assignments })(source.words[1], { seq: source.seq, unit: 'f' }), null);
  // A relative path depends on the working folder: the script folder first, then the repository root.
  assert.deepEqual(repositoryCandidates('lib/common.sh', 'bin/tool'), ['bin/lib/common.sh', 'lib/common.sh']);
});

test('file rules: shell extensions, a shell first line, test folders and fixture folders', () => {
  assert.equal(shellDialect('test/cf.sh', '#!/usr/bin/env zsh\n'), 'zsh');
  assert.equal(shellDialect('bin/cf', '#!/usr/bin/env -S bash -eu\n'), 'bash');
  assert.equal(shellDialect('bin/tool', '#!/usr/bin/env node\n'), null);
  assert.equal(shellDialect('run.sh', 'echo hi\n'), 'sh');
  assert.equal(shellDialect('x.bats', ''), 'bats');
  assert.ok(shellCandidate('bin/cf') && shellCandidate('scripts/build.sh'));
  assert.ok(!shellCandidate('LICENSE') && !shellCandidate('node_modules/x/run.sh') && !shellCandidate('test/fixtures/run.sh') && !shellCandidate('src/app.ts'));
  assert.ok(isShellTest('test/cf.sh') && isShellTest('scripts/parse_test.sh') && isShellTest('cli.bats') && isShellTest('spec/tool_spec.sh'));
  assert.ok(!isShellTest('scripts/test.sh') && !isShellTest('bin/cf'));
});
