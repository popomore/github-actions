import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverNpmGroup } from '../src/delivery/action.mjs';

function pair({ fail = '', dryRun = false } = {}) {
  const calls = [], records = [];
  const input = {
    files: [{ name: 'sdk.tgz' }, { name: 'cli.tgz' }],
    policy: { packages: ['@demo/sdk', '@demo/cli'] },
    common: { version: '1.2.3-preview.1', distTag: 'preview', dryRun },
    records,
    beforeWrite() { calls.push('write'); },
    publish({ expectedName, inspectOnly, version, distTag }) {
      assert.equal(version, '1.2.3-preview.1');
      assert.equal(distTag, 'preview');
      const call = (inspectOnly ? 'check ' : 'publish ') + expectedName;
      calls.push(call);
      if (fail === call) throw new Error('conflict');
      return { integrity: expectedName, reused: expectedName.endsWith('/sdk') };
    },
  };
  return { input, calls, records };
}
test('a conflict on the second package prevents every write', async () => {
  const { input, calls } = pair({ fail: 'check @demo/cli' });
  await assert.rejects(deliverNpmGroup(input), /conflict/);
  assert.deepEqual(calls, ['check @demo/sdk','check @demo/cli']);
});
test('resume a matching SDK before publishing the CLI and retain partial evidence on interruption', async () => {
  const partial = pair({ fail: 'publish @demo/cli' });
  await assert.rejects(deliverNpmGroup(partial.input), /conflict/);
  assert.deepEqual(partial.records.map(r => r.status), ['reused', 'unknown']);
  const { input, records, calls } = pair();
  await deliverNpmGroup(input);
  assert.deepEqual(calls, ['check @demo/sdk','check @demo/cli','write','publish @demo/sdk','write','publish @demo/cli']);
  assert.deepEqual(records.map(r => r.status), ['reused', 'published']);
});
test('dry runs remain read-only and malformed paired manifests fail closed', async () => {
  const { input, calls } = pair({ dryRun: true });
  await deliverNpmGroup(input);
  assert.equal(calls.length, 2);
  for (const packages of [[], ['demo'], ['demo','demo'], ['../bad','demo']]) {
    await assert.rejects(deliverNpmGroup({ ...input, policy: { packages } }), /ordered tarball/);
  }
  assert.equal(calls.length, 2);
});

test('restricted access rejects a later unscoped dependency before the first operation', async () => {
  const { input, calls } = pair();
  input.policy = { access: 'restricted', packages: ['@demo/sdk','demo-cli'] };
  await assert.rejects(deliverNpmGroup(input), /ordered tarball/);
  assert.deepEqual(calls, []);
});

test('a registry conflict preserves preparation evidence for an inline plan', async t => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { git, digest } = await import('../src/contract.mjs');
  const { deliver } = await import('../src/delivery/action.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'paired-hook-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const manifest = JSON.stringify({ schema: 1, unit: 'demo', type: 'npm', branch: 'main',
    tag_prefix: 'v', versioning: 'semantic-release', auto_on_main: false,
    delivery: { stable: { prepare: 'prepare.mjs', packages: ['@demo/sdk', '@demo/cli'], dist_tag: 'latest' } } });
  writeFileSync(join(cwd,'unit.json'), manifest);
  writeFileSync(join(cwd,'prepare.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    const plan = JSON.parse(readFileSync(process.env.RELEASE_PLAN, 'utf8'));
    writeFileSync(process.env.RELEASE_HOOK_RECEIPT, JSON.stringify({ ...plan, status: 'prepared' }));
  `);
  git(cwd, 'init', '-q');
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'init');
  const sha = git(cwd,'rev-parse','HEAD');
  const receiptFile = join(cwd,'receipt.json');
  const files = ['sdk.tgz','cli.tgz'];
  for (const name of files) writeFileSync(join(cwd,name),name);
  await assert.rejects(deliver({ cwd, type:'npm', dryRun:false, files, token:'fixture', receiptFile,
    plan:{ schema:1, unit:'demo', type:'npm', version:'1.0.0', tag:'v1.0.0', channel:'stable',
      repository:'fixture/app', source_sha:sha, manifest_path:'unit.json', manifest_sha:digest(manifest) },
    env:{ GITHUB_EVENT_NAME:'push', GITHUB_REF:'refs/tags/v1.0.0', GITHUB_SHA:sha },
    fetchImpl:async () => Response.json({object:{ type:'commit', sha }}),
    publishers:{npm:() => { throw new Error('conflict'); }},
  }), /conflict/);
  const receipt = JSON.parse(readFileSync(receiptFile));
  assert.equal(receipt.status,'partial');
  assert.equal(receipt.stages[0].status,'prepared');
  assert.match(receipt.remote_outcome,/inspect/);
});
