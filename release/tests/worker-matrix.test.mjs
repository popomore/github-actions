import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deliver, deliveryPolicy, selectWorkers } from '../src/delivery/action.mjs';
import { readUnit } from '../src/contract.mjs';

const targets = environment => ['api', 'web'].map(name => ({ name, directory: name, environment }));
const named = { worker_mode: 'named', workers: targets('test') };

test('selection is explicit and cannot silently widen a matrix job', () => {
  for (const name of ['', 'unknown', '../api', 'API', 'api ', 'api,web']) {
    assert.throws(() => selectWorkers(named, name), /exact target/);
  }
  assert.deepEqual(selectWorkers({ workers: named.workers }), named.workers);
  assert.throws(() => selectWorkers({ workers: named.workers }, 'web'), /Batch/);
  assert.throws(() => selectWorkers({ ...named, worker_mode: 'typo' }, 'web'), /mode/);
  assert.throws(() => selectWorkers({ ...named, workers: [...named.workers, ...named.workers] }, 'api'), /named targets/);
  for (const hook of ['prepare', 'verify', 'consume']) {
    assert.throws(() => selectWorkers({ ...named, [hook]: 'hook.mjs' }, 'web'), /group hooks/);
  }
  assert.throws(() => deliveryPolicy({ type: 'cloudflare-worker', delivery: { preview: named, stable: named } },
    { channel: 'prerelease' }), /distinct/);
});

test('one immutable source plan routes only the selected Worker and preserves sibling receipts', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-matrix-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const manifest = '.release/units/product.json';
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  for (const row of named.workers) mkdirSync(join(cwd, row.directory));
  const unit = { schema: 1, unit: 'product', type: 'cloudflare-worker', branch: 'main', tag_prefix: 'product-v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview', auto_on_main: true,
    delivery: { preview: named, stable: { ...named, workers: targets('production') } } };
  writeFileSync(join(cwd, manifest), JSON.stringify(unit));
  git('add', manifest);
  git('-c', 'user.email=ci@example.com', '-c', 'user.name=CI', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  const plan = { schema: 1, type: unit.type, unit: unit.unit, source_sha: sha, manifest_path: manifest,
    manifest_sha: readUnit(cwd, sha, manifest).manifestSha, version: '1.0.0-preview.1', channel: 'prerelease', tag: 'product-v1.0.0-preview.1' };
  const calls = [];
  const options = { cwd, type: unit.type, plan, dryRun: true, env: { GITHUB_SHA: sha, RUNNER_TEMP: cwd },
    publishers: { worker: row => { calls.push([row.name, row.environment, row.dryRun]); return {}; } } };
  await assert.rejects(deliver(options), /exact target/);
  for (const workerName of ['web', 'api']) await deliver({ ...options, workerName });
  assert.deepEqual(calls, [['web', 'test', true], ['api', 'test', true]]);
  const { readdirSync } = await import('node:fs');
  for (const name of ['api', 'web']) {
    const path = readdirSync(cwd).find(path => path.endsWith('-' + name + '.json'));
    const receipt = JSON.parse(readFileSync(join(cwd, path)));
    assert.deepEqual(receipt.target.workers.map(row => row.name), [name]);
  }
});
