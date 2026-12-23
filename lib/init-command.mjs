// Adds `npm run map` and a default `.code-map.json` to the current repository.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaults } from './project.mjs';

/** Initializes `.code-map.json` and adds the `map` script to `package.json` when missing. */
export function initRepository(repository) {
  const configPath = join(repository, '.code-map.json');
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify({ descriptions: defaults.descriptions, out: defaults.out }, null, 2) + '\n');
    process.stdout.write('Created .code-map.json\n');
  }
  const packagePath = join(repository, 'package.json');
  if (!existsSync(packagePath)) { process.stdout.write('No package.json: run `code-map` directly.\n'); return; }
  const text = readFileSync(packagePath, 'utf8');
  const parsed = JSON.parse(text);
  if (parsed.scripts?.map) { process.stdout.write(`package.json already has "map": "${parsed.scripts.map}"\n`); return; }
  const scripts = /("scripts"\s*:\s*\{)(\s*)/.exec(text);
  const hasScripts = parsed.scripts && Object.keys(parsed.scripts).length > 0;
  const updated = scripts && hasScripts && scripts[2].includes('\n')
    ? text.replace(scripts[0], `${scripts[1]}${scripts[2]}"map": "code-map",${scripts[2]}`)
    : JSON.stringify({ ...parsed, scripts: { ...parsed.scripts, map: 'code-map' } }, null, 2) + '\n';
  writeFileSync(packagePath, updated);
  process.stdout.write('Added "map": "code-map" to package.json. Run: npm run map\n');
}
