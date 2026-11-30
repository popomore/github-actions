import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = fileURLToPath(new URL('./src/', import.meta.url));
for (const file of readdirSync(root, { recursive: true }).filter(path => path.endsWith('.mjs'))) {
  const result = spawnSync(process.execPath, ['--check', root + file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
