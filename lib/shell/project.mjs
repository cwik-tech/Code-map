// Which files are shell scripts, which dialect each one uses, and which shell scripts are tests. Text rules only.
import { posix } from 'node:path';
import { ignored } from '../project.mjs';

export const shellExtension = /\.(?:sh|bash|zsh|ksh|bats)$/;
const fixtureFolder = /(^|\/)(__)?fixtures?(__)?\//;
const testFolder = /(^|\/)(__tests__|tests?|e2e|spec|specs|smoke)\//;
const testName = /(?:^|\/)(?:test_[^/]*|[^/]*[._-]test|[^/]*[._-]spec|[^/]*[a-z0-9]Test)\.(?:sh|bash|zsh|ksh)$|\.bats$/;
// Extensionless files with these names are never scripts, so Code-map does not read them.
const notScripts = new Set(['LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'AUTHORS', 'CONTRIBUTORS', 'CHANGELOG', 'CHANGES', 'README', 'Makefile', 'GNUmakefile',
  'Dockerfile', 'Containerfile', 'Procfile', 'Gemfile', 'Rakefile', 'Brewfile', 'Vagrantfile', 'Jenkinsfile', 'Pipfile', 'CODEOWNERS', 'OWNERS', 'VERSION', 'Caddyfile']);

/** A path that can hold a shell script: a shell extension, or no extension at all. Fixture folders hold test data, not scripts. */
export function shellCandidate(path) {
  if (ignored(path) || fixtureFolder.test(path)) return false;
  const name = posix.basename(path);
  if (shellExtension.test(name)) return true;
  return !name.includes('.') && !notScripts.has(name);
}

/** The dialect from the first line ("#!/usr/bin/env zsh", "#!/bin/bash -e"), or null when the line names no shell. */
export function shebangDialect(text) {
  const first = /^#![ \t]*(\S+)(?:[ \t]+(.*))?/.exec(text.slice(0, 256));
  if (!first) return null;
  let program = posix.basename(first[1]);
  if (program === 'env') {
    const args = (first[2] ?? '').split(/\s+/).filter((arg) => arg && !/^-/.test(arg) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg));
    program = posix.basename(args[0] ?? '');
  }
  if (program === 'zsh') return 'zsh';
  if (program === 'bash' || program === 'ksh' || program === 'mksh') return 'bash';
  if (program === 'bats') return 'bats';
  if (program === 'sh' || program === 'dash' || program === 'ash' || program === 'busybox') return 'sh';
  return null;
}

/** The dialect of a shell file: the extension for .zsh, .bash and .bats, else the first line, else POSIX sh for .sh. */
export function shellDialect(path, text) {
  if (path.endsWith('.bats')) return 'bats';
  const fromLine = shebangDialect(text);
  if (path.endsWith('.zsh')) return 'zsh';
  if (path.endsWith('.bash') || path.endsWith('.ksh')) return 'bash';
  if (fromLine) return fromLine;
  return shellExtension.test(path) ? 'sh' : null;
}

/** A shell test: a script in a test folder, or a file with a test name such as `parse_test.sh` or `cli.bats`. */
export function isShellTest(path) {
  return !fixtureFolder.test(path) && (testFolder.test(path) || testName.test(path));
}
