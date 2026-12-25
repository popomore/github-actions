import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareChecks, runChecks } from './checks.mjs';

test('prepareChecks builds preset pipelines via structured preset-options', () => {
  const node = prepareChecks({ preset: 'node', presetOptions: '{"package-filter":"@app/web","build-command":"pnpm build"}' });
  assert.equal(node.setup[0].command, 'pnpm install --frozen-lockfile');
  assert.ok(node.checks.some(c => c.command.includes("--filter '@app/web'")));
  assert.equal(node.checks.at(-1).name, 'build');

  const rust = prepareChecks({ preset: 'rust', presetOptions: '{"task":"lint","clippy-args":"--all"}' });
  assert.deepEqual(rust.checks.map(c => c.name), ['fmt', 'clippy']);
  assert.throws(() => prepareChecks({ preset: 'unknown' }), /Unknown check preset/);
});

test('runChecks runs setup then bounded concurrent checks and writes schema 1 report + summary', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-run-checks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'report.json');
  const summaryPath = join(dir, 'summary.md');
  const ok = await runChecks({
    setup: [{ name: 'prep', command: 'true' }],
    checks: [{ name: 'a', command: 'echo ok-a' }, { name: 'b', command: 'echo ok-b' }],
    cwd: dir,
    parallelism: 2,
    reportPath,
    summary: summaryPath,
  });
  assert.equal(ok.code, 0);
  const saved = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(saved.schema, 1);
  assert.equal(saved.results.length, 3);
  assert.match(readFileSync(summaryPath, 'utf8'), /\| a \| success \|/);

  const failSetup = await runChecks({
    setup: [{ name: 'prep', command: 'exit 2' }],
    checks: [{ name: 'a', command: 'echo should-not-run' }],
    cwd: dir,
    summary: '',
  });
  assert.equal(failSetup.code, 1);
  assert.equal(failSetup.report.results[1].status, 'skipped');
});
