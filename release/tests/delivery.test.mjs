import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifacts, command, fileHash } from '../src/delivery/files.mjs';
import { publishNpm } from '../src/delivery/adapters.mjs';
import { publishAssets, inspectRelease } from '../src/delivery/assets.mjs';
import { GitHub, formatError } from '../src/delivery/github.mjs';
import { imageGitopsPolicy } from '../src/delivery/image-gitops.mjs';
function fixture() { const root = mkdtempSync(join(tmpdir(), 'release-assets-')); return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }; }
test('draft release resumes missing uploads, verifies all bytes and never overwrites conflicts', async () => {
  const f = fixture();
  let release, remote = [], id = 0, failOnce = true, patches = 0, posts = 0;
  const payloads = new Map();
  const respond = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname, method = options.method ?? 'GET';
    if (path === '/repos/fixture/distribution') return respond({ default_branch: 'public-main' });
    if (path.endsWith('/releases/tags/fixture-v1.2.3')) return release && !release.draft ? respond(release) : respond({}, 404);
    if (path.endsWith('/releases') && method === 'GET') return respond(release ? [release] : []);
    if (path.endsWith('/releases') && method === 'POST') { posts++; release = { ...JSON.parse(options.body), id: 1, upload_url: 'https://uploads.github.com/assets{?name}', html_url: 'https://github.com/fixture/source/releases/tag/fixture-v1.2.3' }; return respond(release); }
    if (path.endsWith('/assets') && method === 'GET') return respond(remote);
    if (/\/releases\/assets\/\d+$/.test(path)) { const assetId = Number(path.split('/').at(-1)); if (method === 'DELETE') { remote = remote.filter(a => a.id !== assetId); return new Response(null, { status: 204 }); } return new Response(payloads.get(assetId)); }
    if (path === '/assets' && method === 'POST') {
      const name = new URL(url).searchParams.get('name');
      if (name === 'pkg.tgz' && failOnce) { failOnce = false; remote.push({ id: ++id, name, size: 0, state: 'starter' }); return respond({}, 503); }
      const bytes = Buffer.isBuffer(options.body) ? options.body : Buffer.from(await options.body.arrayBuffer());
      const { sha256 } = await import('../src/delivery/files.mjs');
      remote.push({ id: ++id, name, size: bytes.length, digest: `sha256:${sha256(bytes)}` }); payloads.set(id, bytes); return respond({});
    }
    if (path.endsWith('/releases/1') && method === 'PATCH') { patches++; release.draft = false; return respond(release); }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  try {
    writeFileSync(join(f.root, 'pkg.tgz'), 'checked bytes');
    const plan = { schema: 1, unit: 'fixture', tag: 'fixture-v1.2.3', version: '1.2.3', channel: 'stable', source_sha: 'a'.repeat(40), manifest_sha: 'b'.repeat(64), repository: 'fixture/source' };
    const request = { plan, files: artifacts(['pkg.tgz'], f.root), repository: 'fixture/source', token: 'fixture-token', fetchImpl };
    await assert.rejects(publishAssets(request), /upload failed/);
    assert.equal(remote.length, 2); assert.equal(remote[1].state, 'starter'); assert.equal(patches, 0);
    const result = await publishAssets(request); assert.equal(result.draft, false); assert.equal(posts, 1); assert.equal(patches, 1);
    assert.equal((await inspectRelease(request)).complete, true);
    const saved = remote.find(file => file.name === 'pkg.tgz').digest;
    remote.find(file => file.name === 'pkg.tgz').digest = `sha256:${'0'.repeat(64)}`;
    await assert.rejects(inspectRelease(request), /digest mismatch/);
    remote.find(file => file.name === 'pkg.tgz').digest = saved;
    await publishAssets(request); assert.equal(posts, 1); assert.equal(patches, 1);
    writeFileSync(join(f.root, 'pkg.tgz'), 'different bytes');
    await assert.rejects(publishAssets({ ...request, files: artifacts(['pkg.tgz'], f.root) }), /conflict/);
    release.body = 'manually created'; await assert.rejects(publishAssets(request), /not owned/);
    release = undefined; remote = []; payloads.clear();
    writeFileSync(join(f.root, 'pkg.tgz'), 'checked bytes');
    await publishAssets({ ...request, plan: { ...plan, channel: 'qa' }, repository: 'fixture/distribution' });
    assert.equal(release.target_commitish, 'public-main');
    assert.equal(release.prerelease, true);
    assert.ok(!release.body.includes(plan.source_sha));
    assert.ok(!payloads.get(remote.find(file => file.name === 'release-manifest.json').id).toString().includes(plan.source_sha));
  } finally { f.cleanup(); }
});
test('npm retries verify requested channel and reject unresolved peers before publication', () => {
  const f = fixture(), previousPath = process.env.PATH;
  try {
    mkdirSync(join(f.root, 'package')); mkdirSync(join(f.root, 'bin'));
    const metadata = { name: '@fixture/pkg', version: '1.2.3' };
    const pack = value => { writeFileSync(join(f.root, 'package/package.json'), JSON.stringify(value)); command(['tar', '-czf', 'pkg.tgz', 'package'], { cwd: f.root }); return artifacts(['pkg.tgz'], f.root)[0]; };
    let file = pack(metadata);
    const config = join(f.root, 'npmrc'); writeFileSync(config, '@fixture:registry=https://other.example.invalid/\n');
    assert.equal(command(['npm', 'config', 'get', '@fixture:registry', '--@fixture:registry=https://registry.npmjs.org', '--registry', 'https://registry.npmjs.org', '--userconfig', config]), 'https://registry.npmjs.org');
    writeFileSync(join(f.root, 'bin/npm'), `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);if(!a.includes('--@fixture:registry=https://registry.npmjs.org'))process.exit(8);if(a[0]!=='view')process.exit(9);if(a.includes('dist.integrity'))console.log(JSON.stringify(process.env.FIXTURE_INTEGRITY));else console.log(JSON.stringify({latest:process.env.FIXTURE_CHANNEL}));\n`);
    chmodSync(join(f.root, 'bin/npm'), 0o755); process.env.PATH = `${join(f.root, 'bin')}:${previousPath}`;
    process.env.FIXTURE_INTEGRITY = `sha512-${fileHash(file.path, 'sha512', 'base64')}`;
    const request = { file, version: '1.2.3', expectedName: metadata.name, registry: 'https://registry.npmjs.org', access: 'public', distTag: 'latest', dryRun: false };
    process.env.FIXTURE_CHANNEL = '2.0.0'; assert.throws(() => publishNpm(request), /distribution tag/);
    process.env.FIXTURE_CHANNEL = '1.2.3'; assert.equal(publishNpm(request).reused, true);
    file = pack({ ...metadata, peerDependencies: { other: 'workspace:*' } });
    assert.throws(() => publishNpm({ ...request, file, dryRun: true }), /Unresolved workspace/);
  } finally { process.env.PATH = previousPath; delete process.env.FIXTURE_INTEGRITY; delete process.env.FIXTURE_CHANNEL; f.cleanup(); }
});

test('failed command diagnostics retain bounded stdout/stderr while redacting credentials', () => {
  const secret = 'fixture-sensitive-value-123';
  assert.throws(() => command([process.execPath, '-e', 'console.log("packing failed");console.error("registry rejected",process.env.FIXTURE_TOKEN);process.exit(7)'], { env: { ...process.env, FIXTURE_TOKEN: secret } }), error => {
    assert.match(error.message, /packing failed/); assert.match(error.message, /registry rejected/); assert.ok(!error.message.includes(secret)); assert.match(error.message, /REDACTED/); return true;
  });
});

test('GitHub client retries transient network errors on idempotent methods and preserves error causes', async () => {
  const networkError = () => new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  assert.equal(formatError(networkError()), 'fetch failed: Connect Timeout Error [UND_ERR_CONNECT_TIMEOUT]');
  let getAttempts = 0, postAttempts = 0;
  const api = new GitHub({
    token: 'fixture-token',
    repository: 'fixture/source',
    sleep: async () => {},
    fetchImpl: async (_url, options = {}) => {
      if (options.method === 'GET') {
        if (++getAttempts < 3) throw networkError();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      postAttempts++;
      throw networkError();
    },
  });
  assert.deepEqual(await api.request('GET', '/repos/fixture/source'), { ok: true });
  assert.equal(getAttempts, 3);
  await assert.rejects(api.request('POST', '/repos/fixture/source/releases', { tag_name: 'v1' }), /GitHub POST \/repos\/fixture\/source\/releases failed: fetch failed: Connect Timeout Error \[UND_ERR_CONNECT_TIMEOUT\]/);
  assert.equal(postAttempts, 1);
});

test('asset uploads retry transient fetch errors, clean starter remnants, and report causes on exhaustion', async () => {
  const f = fixture();
  let release, remote = [], id = 0, uploadAttempts = 0, deletes = 0;
  const payloads = new Map();
  const respond = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const networkError = () => new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  const makeFetch = failLimit => async (url, options = {}) => {
    const path = new URL(url).pathname, method = options.method ?? 'GET';
    if (path.endsWith('/releases/tags/fixture-v1.2.3')) return release && !release.draft ? respond(release) : respond({}, 404);
    if (path.endsWith('/releases') && method === 'GET') return respond(release ? [release] : []);
    if (path.endsWith('/releases') && method === 'POST') { release = { ...JSON.parse(options.body), id: 1, upload_url: 'https://uploads.github.com/assets{?name}', html_url: 'https://github.com/fixture/source/releases/tag/fixture-v1.2.3' }; return respond(release); }
    if (path.endsWith('/assets') && method === 'GET') return respond(remote);
    if (/\/releases\/assets\/\d+$/.test(path)) {
      const assetId = Number(path.split('/').at(-1));
      if (method === 'DELETE') { deletes++; remote = remote.filter(a => a.id !== assetId); return new Response(null, { status: 204 }); }
      return new Response(payloads.get(assetId));
    }
    if (path === '/assets' && method === 'POST') {
      const name = new URL(url).searchParams.get('name');
      if (name === 'pkg.tgz' && ++uploadAttempts <= failLimit) {
        if (uploadAttempts === 1) remote.push({ id: ++id, name, size: 0, state: 'starter' });
        throw networkError();
      }
      const bytes = Buffer.isBuffer(options.body) ? options.body : Buffer.from(await options.body.arrayBuffer());
      const { sha256 } = await import('../src/delivery/files.mjs');
      remote.push({ id: ++id, name, size: bytes.length, digest: `sha256:${sha256(bytes)}` }); payloads.set(id, bytes); return respond({});
    }
    if (path.endsWith('/releases/1') && method === 'PATCH') { release.draft = false; return respond(release); }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  try {
    writeFileSync(join(f.root, 'pkg.tgz'), 'checked bytes');
    const plan = { schema: 1, unit: 'fixture', tag: 'fixture-v1.2.3', version: '1.2.3', channel: 'stable', source_sha: 'a'.repeat(40), manifest_sha: 'b'.repeat(64), repository: 'fixture/source' };
    const result = await publishAssets({ plan, files: artifacts(['pkg.tgz'], f.root), repository: 'fixture/source', token: 'fixture-token', fetchImpl: makeFetch(2), sleep: async () => {} });
    assert.equal(result.draft, false);
    assert.equal(uploadAttempts, 3);
    assert.equal(deletes, 1);

    release = undefined; remote = []; payloads.clear(); uploadAttempts = 0; deletes = 0;
    await assert.rejects(
      publishAssets({ plan, files: artifacts(['pkg.tgz'], f.root), repository: 'fixture/source', token: 'fixture-token', fetchImpl: makeFetch(3), sleep: async () => {} }),
      /Asset upload failed for pkg\.tgz \(https:\/\/uploads\.github\.com\/assets\): fetch failed: Connect Timeout Error \[UND_ERR_CONNECT_TIMEOUT\]/
    );
    assert.equal(uploadAttempts, 3);
  } finally { f.cleanup(); }
});

test('imageGitopsPolicy accepts companion assets plans only when explicitly authorized', () => {
  const policy = {
    repository: 'fixture/homelab',
    branch: 'main',
    image: 'registry.example.com/fixture/app',
    paths: [{ path: 'deploy/k3s/app.yaml', occurrences: 1 }],
    channels: ['stable'],
  };
  const basePlan = { schema: 1, unit: 'fixture', tag: 'fixture-v1.2.3', version: '1.2.3', channel: 'stable', source_sha: 'a'.repeat(40), manifest_sha: 'b'.repeat(64), repository: 'fixture/source' };
  const assetsPlan = { ...basePlan, type: 'assets' };
  const npmPlan = { ...basePlan, type: 'npm' };
  assert.throws(() => imageGitopsPolicy(policy, assetsPlan, policy.image), /requires an image release plan/);
  const allowed = imageGitopsPolicy(policy, assetsPlan, policy.image, { allowCompanion: true });
  assert.equal(allowed.enabled, true);
  assert.equal(assetsPlan.type, 'assets');
  assert.throws(() => imageGitopsPolicy(policy, npmPlan, policy.image, { allowCompanion: true }), /requires an image release plan/);
});
