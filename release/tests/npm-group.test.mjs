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
