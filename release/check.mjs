import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { validateActionDefinitions, validateWorkflowNaming } from '../workflow-check/naming.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function walk(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walk(full));
    else if (entry.name.endsWith('.mjs')) results.push(full);
  }
  return results;
}

for (const file of walk(root)) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const errors = [
  ...validateActionDefinitions(root),
  ...(existsSync(join(root, '.github/workflows')) ? validateWorkflowNaming(join(root, '.github/workflows')) : []),
];
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
