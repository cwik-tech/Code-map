// Dispatches the nine index commands while keeping the main CLI small and existing reports unchanged.
import { isAbsolute, posix } from 'node:path';
import { repositoryRoot, branchesAt } from '../git.mjs';
import { loadConfig } from '../project.mjs';
import { checkStore, ensure } from '../inspect.mjs';
import { storeLocation } from '../store.mjs';
import { canonical } from '../inputs.mjs';
import { collectIndex } from './collect.mjs';
import { indexInputs, inputChanges } from './inputs.mjs';
import { publishIndex, readIndex } from './storage.mjs';
import { renderOutput, indexCommand, localTime } from './format.mjs';
import { briefItems, fileItems, folderItems, notFoundMessage, symbolItems } from './views.mjs';
import { callerItems } from './callers.mjs';
import { routeItems, channelItems } from './frameworks.mjs';
import { installHooks } from './hooks.mjs';

const verbs = ['brief', 'folder', 'file', 'symbol', 'callers', 'route', 'channel', 'check', 'hooks'];
const message = (error) => (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ');

function optionsFor(options) {
  const allowed = ['budget', 'offset', 'worktree', 'ref', 'store', 'json'];
  const extra = Object.entries(options).filter(([key, value]) => !allowed.includes(key) && value !== undefined && value !== false && !(key === 'port' && value === '4477'));
  if (extra.length) throw new Error(`Unsupported index options: ${extra.map(([key]) => `--${key}`).join(', ')}.`);
  if (options.worktree && options.ref !== undefined) throw new Error('Use either --worktree or --ref.');
  if (options.ref?.startsWith('-') || options.ref === '') throw new Error('--ref must name a commit, branch or tag.');
  return { ...options, worktree: options.worktree || options.ref === undefined, store: options.store };
}

/** Handles check errors locally and flushes both output streams before the dispatch exits. */
export async function indexCli(positionals, rawOptions) {
  const verb = positionals[0] ?? '', query = positionals[1];
  try {
    const options = optionsFor(rawOptions), repository = repositoryRoot(process.cwd()), config = loadConfig(repository);
    if (verb && !verbs.includes(verb) || positionals.length > (verb ? 2 : 0)) throw new Error('Unknown index command or extra arguments.');
    if (['file', 'folder', 'symbol', 'callers'].includes(verb) && query === undefined) throw new Error(`index ${verb} needs a path or name.`);
    if (['brief', 'check', 'hooks'].includes(verb) && query !== undefined) throw new Error(`index ${verb} takes no positional argument.`);
    if (['file', 'folder'].includes(verb) && (isAbsolute(query) || posix.normalize(query).split('/').includes('..'))) throw new Error('Use a path inside the repository.');
    const location = storeLocation(options.store), current = readIndex(repository, location.root);
    if (verb === 'check') {
      const selector = rawOptions.worktree || rawOptions.ref !== undefined ? options : { ...options, worktree: current?.selector.worktree ?? true, ref: current?.selector.ref ?? undefined };
      const now = indexInputs(repository, config, selector);
      const refresh = indexCommand(current ?? { selector: now.selector, store: location.explicit ? location.root : null }, []);
      const changes = current ? inputChanges(current.inputs, now) : ['missing or damaged index'];
      if (current && canonical(current.selector) !== canonical(now.selector)) changes.push('selector');
      const history = current && (current.historyCommit !== now.sha || canonical(current.inputs.history) !== canonical(now.history));
      const state = changes.length ? 'stale' : 'current', updated = current?.updated ?? null;
      process.stdout.write(options.json ? JSON.stringify({ state, updated, changed: changes, historyCommit: current?.historyCommit ?? null,
        historyOlder: !!history, refresh: changes.length ? refresh : null }) + '\n'
        : `${state}; Updated: ${updated ? localTime(updated) : 'unknown'}${changes.length ? `; ${changes.join(', ')}; refresh: ${refresh}` : history ? '; history facts come from an older commit or history snapshot' : ''}\n`);
      process.exitCode = changes.length ? 1 : 0;
      return;
    }
    if (verb === 'hooks') {
      const inputs = indexInputs(repository, config, options);
      const metadata = { updated: new Date().toISOString(), inputs, selector: inputs.selector, store: location.explicit ? location.root : null,
        branches: branchesAt(repository, inputs.sha), historyCommit: inputs.sha };
      const items = installHooks(repository, metadata);
      process.stdout.write(renderOutput(metadata, 'hooks', items, ['hooks'], options));
      return;
    }
    let index = current;
    if (verb && index && (rawOptions.worktree || rawOptions.ref !== undefined)
      && canonical(index.selector) !== canonical({ worktree: options.worktree, ref: options.worktree ? null : options.ref })) {
      throw new Error('The index has a different selector. Refresh it with the requested --worktree or --ref selector.');
    }
    if (!verb) {
      const inputs = indexInputs(repository, config, options);
      if (!index || inputChanges(index.inputs, inputs).length || canonical(index.selector) !== canonical(inputs.selector)) {
        checkStore(repository, config, options, location);
        const { stored } = ensure(repository, config, { ...options, summary: true }, location);
        if (stored.inputs.sha !== inputs.sha) throw new Error('The commit changed during refresh. Run the refresh again.');
        index = collectIndex(repository, config, { ...options, store: location.explicit ? location.root : null }, stored, inputs, current);
        if (inputChanges(inputs, indexInputs(repository, config, options)).length) throw new Error('Index inputs changed during refresh. Run the refresh again.');
        const folders = [...new Set([...index.files, ...(index.rust?.files ?? [])].map((file) => posix.dirname(file.path)))];
        publishIndex(repository, index, renderOutput(index, 'brief', briefItems(index), ['brief']),
          folders.map((path) => [path, renderOutput(index, `folder ${path}`, folderItems(index, path), ['folder', path])]), location.root);
      }
    }
    if (!index) throw new Error('The index is missing or damaged. Run code-map index --worktree.');
    const args = verb ? [verb, ...(query === undefined ? [] : [query])] : [];
    const items = !verb || verb === 'brief' ? briefItems(index) : verb === 'folder' ? folderItems(index, query)
      : verb === 'file' ? fileItems(index, query) : verb === 'symbol' ? symbolItems(index, query)
        : verb === 'callers' ? callerItems(index, query, notFoundMessage(index))
          : verb === 'route' ? routeItems(index, query) : channelItems(index, query);
    process.stdout.write(renderOutput(index, verb || 'brief', items, args, rawOptions));
  } catch (error) {
    if (verb === 'check') { process.stdout.write(rawOptions.json ? JSON.stringify({ state: 'unknown', updated: null, error: message(error) }) + '\n' : `unknown; cannot check index: ${message(error)}\n`); process.exitCode = 2; }
    else { process.stderr.write(`code-map index: ${message(error)}\n`); process.exitCode = 1; }
  } finally {
    await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve) => stream.write('', resolve))));
  }
}
