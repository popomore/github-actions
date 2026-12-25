import test from 'node:test';
import assert from 'node:assert/strict';
import { createTag } from '../src/tags.mjs';
const plan = { schema: 1, unit: 'app', tag: 'app-v1.1.0-preview.1', version: '1.1.0-preview.1', channel: 'prerelease', source_sha: 'a'.repeat(40), repository: 'fixture/app', manifest_path: '.release/app.json', manifest_sha: 'b'.repeat(64), notes: 'Release notes' };
function server() {
  let ref, object, writes = 0;
  return { get writes() { return writes; }, corrupt() { object.object.sha = 'c'.repeat(40); },
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname, method = options.method;
      const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
      if (path.includes('/git/ref/tags/')) return ref ? response(ref) : response({}, 404);
      if (path.endsWith('/git/tags') && method === 'POST') { writes++; const request = JSON.parse(options.body); object = { message: request.message, object: { type: request.type, sha: request.object } }; return response({ sha: 'd'.repeat(40) }); }
      if (path.endsWith('/git/refs') && method === 'POST') { writes++; ref = { object: { type: 'tag', sha: 'd'.repeat(40) } }; return response(ref); }
      if (path.includes('/git/tags/')) return response(object);
      throw new Error('Unexpected request');
    } };
}
test('annotated tags preserve the full plan and retries never overwrite a ref', async () => {
  const api = server(), options = { ...api, token: 'fixture-token' };
  assert.equal((await createTag(plan, options)).status, 'created'); assert.equal(api.writes, 2);
  assert.equal((await createTag(plan, options)).status, 'exists'); assert.equal(api.writes, 2);
  api.corrupt(); await assert.rejects(createTag(plan, options), /different source/); assert.equal(api.writes, 2);
  await assert.rejects(createTag(plan, { fetchImpl: api.fetchImpl }), /dedicated/);
});
test('branch provenance uses authenticated API reads when checkout credentials are not persisted', async () => {
  const { verifyBranchTip } = await import('../src/tags.mjs');
  const fetchImpl = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-token'); assert.match(url, /\/git\/ref\/heads\/main$/);
    return new Response(JSON.stringify({ object: { type: 'commit', sha: 'a'.repeat(40) } }));
  };
  await verifyBranchTip({ repository: 'fixture/app', branch: 'main', sourceSha: 'a'.repeat(40) }, { token: 'fixture-token', fetchImpl });
  await assert.rejects(verifyBranchTip({ repository: 'fixture/app', branch: 'main', sourceSha: 'b'.repeat(40) }, { token: 'fixture-token', fetchImpl }), /Branch advanced/);
});

test('compatibility annotation retains canonical version and remote verification rejects drift', async () => {
  const { previewCompatibilityPlan } = await import('../src/tags.mjs');
  const { verifyRemoteSource } = await import('../src/contract.mjs');
  const api = server(), options = { ...api, token: 'fixture-token' };
  const projected = previewCompatibilityPlan({ ...plan, type: 'assets' }, '1793840000');
  const result = await createTag(projected, options);
  assert.equal((await createTag(projected, options)).created, false);
  assert.equal(api.writes, 2);
  const source = { ...result, flow: 'channels' };
  await verifyRemoteSource(source, { ...options, timestampPreview: true });
  await assert.rejects(verifyRemoteSource(source, options), /Remote channel plan/);
  const changed = { ...source, semantic_tag: 'app-v1.1.0-preview.2', semantic_version: '1.1.0-preview.2' };
  await assert.rejects(verifyRemoteSource(changed, { ...options, timestampPreview: true }), /compatibility projection/);
  await assert.rejects(createTag(changed, options), /conflicting semantic_tag/);
  await assert.rejects(createTag({ ...projected, channel: 'stable' }, options), /projection/);
  assert.equal(api.writes, 2);
});

test('fastForwardBranch creates, fast-forwards, and stays idempotent without force push', async () => {
  const { fastForwardBranch } = await import('../src/tags.mjs');
  const { shouldPromoteRelease, validateUnit } = await import('../src/unit.mjs');
  let headSha = null;
  let forceFlags = [];
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method || 'GET';
    if (path.endsWith('/git/ref/heads/release') && method === 'GET') {
      return headSha ? new Response(JSON.stringify({ object: { type: 'commit', sha: headSha } }), { status: 200 }) : new Response('{}', { status: 404 });
    }
    if (path.endsWith('/git/refs') && method === 'POST') {
      const body = JSON.parse(options.body);
      headSha = body.sha;
      return new Response(JSON.stringify({ ref: body.ref, object: { sha: headSha } }), { status: 201 });
    }
    if (path.endsWith('/git/refs/heads/release') && method === 'PATCH') {
      const body = JSON.parse(options.body);
      forceFlags.push(body.force);
      headSha = body.sha;
      return new Response(JSON.stringify({ object: { sha: headSha } }), { status: 200 });
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40);
  assert.deepEqual(await fastForwardBranch({ repository: 'fixture/app', sourceSha: sha1 }, { token: 't', fetchImpl }), { status: 'created', branch: 'release', sha: sha1 });
  assert.deepEqual(await fastForwardBranch({ repository: 'fixture/app', sourceSha: sha1 }, { token: 't', fetchImpl }), { status: 'unchanged', branch: 'release', sha: sha1 });
  assert.deepEqual(await fastForwardBranch({ repository: 'fixture/app', sourceSha: sha2 }, { token: 't', fetchImpl }), { status: 'fast-forwarded', branch: 'release', from: sha1, sha: sha2 });
  assert.deepEqual(forceFlags, [false]);
  // Concurrent branch creation race (POST 422 -> re-read matches sourceSha -> unchanged)
  let raceReads = 0;
  const raceFetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    if (method === 'GET') {
      raceReads++;
      return raceReads === 1 ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ object: { type: 'commit', sha: sha1 } }));
    }
    if (method === 'POST') return new Response('{}', { status: 422 });
    throw new Error('Unexpected ' + method);
  };
  assert.deepEqual(await fastForwardBranch({ repository: 'fixture/app', sourceSha: sha1 }, { token: 't', fetchImpl: raceFetch }), { status: 'unchanged', branch: 'release', sha: sha1 });
  await assert.rejects(fastForwardBranch({ repository: 'fixture/app', sourceSha: sha2 }, { token: '', fetchImpl }), /RELEASE_TAG_TOKEN/);
  // Orthogonal promote_to_release policy
  const baseUnit = { schema: 1, unit: 'app', type: 'assets', versioning: 'semantic-release', branch: 'main', tag_prefix: 'v', flow: 'channels', prerelease: 'preview', auto_on_main: true, auto_on_release: true };
  assert.equal(shouldPromoteRelease(validateUnit({ ...baseUnit, promote_to_release: 'manual' })), false);
  assert.equal(shouldPromoteRelease(validateUnit({ ...baseUnit, promote_to_release: 'auto' })), true);
  assert.equal(shouldPromoteRelease(validateUnit({ ...baseUnit, auto_on_main: false })), true);
  assert.throws(() => validateUnit({ ...baseUnit, promote_to_release: 'always' }), /promote_to_release/);
});
