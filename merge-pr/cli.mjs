import { readFileSync } from 'node:fs';
import { run } from './index.mjs';

try {
  const [file, ...args] = process.argv.slice(2);
  if (!file) throw new Error('Usage: node merge-pr/cli.mjs POLICY.json PR [--json]');
  process.exitCode = run(JSON.parse(readFileSync(file, 'utf8')), args);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
