import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { planUnit } from '../src/planner.mjs';
import { resolveSource, verifyCheckout, validatePlan, readUnit, verifyRemoteSource, parseSemanticTag, digest } from '../src/contract.mjs';

function fixture(t) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'release-contract-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Release fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(resolve(cwd, '.release')); mkdirSync(resolve(cwd, 'app'));
  writeFileSync(resolve(cwd, '.release/app.json'), JSON.stringify({ schema: 1, unit: 'app', type: 'assets', versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: false, paths: ['app/**'] }) + '\n');
  const commit = message => { writeFileSync(resolve(cwd, 'app/file'), message); git('add', '.'); git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  commit('chore: initialize'); git('tag', 'app-v1.0.0');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const plan = async () => planUnit({ cwd, manifestPath: '.release/app.json', sourceSha: git('rev-parse', 'HEAD'), repository: 'fixture/app', preview: false });
  // Record the plan in an annotated tag exactly as createTag does.
  const tag = async plan => { git('tag', '-a', plan.tag, '-m', JSON.stringify({ ...plan, kind: 'semantic-release', status: 'verified', created: false })); git('update-ref', 'refs/remotes/origin/main', 'HEAD'); return git('rev-parse', 'HEAD'); };
  return { cwd, git, commit, plan, tag };
}

test('parseSemanticTag accepts stable and preview identities for the unit prefix', () => {
  assert.deepEqual(parseSemanticTag('app-v1.2.3', 'app-v'), { tag: 'app-v1.2.3', base_version: '1.2.3', timestamp: '', short_sha: '', tag_version: '1.2.3', version: '1.2.3', channel: 'stable', automatic: false });
  const preview = parseSemanticTag('app-v1.2.3-preview.4', 'app-v');
  assert.equal(preview.version, '1.2.3-preview.4'); assert.equal(preview.channel, 'prerelease'); assert.equal(preview.automatic, true);
  for (const bad of ['v1.2.3', 'app-v1.2', 'app-v1.2.3.4', 'app-v01.2.3', 'app-v1.2.3-preview.0', 'app-v1.2.3-preview']) assert.throws(() => parseSemanticTag(bad, 'app-v'), /Semantic release tag must be/);
});

test('resolveSource re-derives the plan from the annotated tag and rejects any drift', async t => {
  const f = fixture(t);
  f.commit('fix(app): preserve state');
  const planned = await f.plan();
  assert.equal(planned.tag, 'app-v1.0.1');
  const sha = await f.tag(planned);
  const { unit, manifestSha } = readUnit(f.cwd, sha, '.release/app.json');
  const env = { event: 'push', refType: 'tag', refName: 'app-v1.0.1', sha, cwd: f.cwd };
  const plan = resolveSource({ manifest: { ...unit, manifestSha }, manifestPath: '.release/app.json', tag: 'app-v1.0.1', ...env });
  assert.equal(plan.source_sha, sha); assert.equal(plan.version, '1.0.1'); assert.equal(plan.channel, 'stable'); assert.equal(plan.type, 'assets');
  assert.equal(plan.tag_object_sha, f.git('rev-parse', 'refs/tags/app-v1.0.1')); assert.equal(plan.repository, 'fixture/app');
  // The checkout check binds the runner event SHA and the manifest bytes, not HEAD.
  assert.equal(verifyCheckout(plan, f.cwd, { GITHUB_SHA: sha }), plan);
  assert.throws(() => verifyCheckout(plan, f.cwd, { GITHUB_SHA: '0'.repeat(40) }), /GITHUB_SHA differs/);
  writeFileSync(resolve(f.cwd, '.release/app.json'), '{}\n');
  assert.throws(() => verifyCheckout(plan, f.cwd, { GITHUB_SHA: sha }), /Workspace manifest differs/);
  // Drift between the tag and the event, manifest or tag object fails closed.
  assert.throws(() => resolveSource({ manifest: { ...unit, manifestSha }, manifestPath: '.release/app.json', tag: 'app-v1.0.1', ...env, sha: '0'.repeat(40) }), /Tag moved from the workflow event source SHA/);
  assert.throws(() => resolveSource({ manifest: { ...unit, manifestSha: '0'.repeat(64) }, manifestPath: '.release/app.json', tag: 'app-v1.0.1', ...env }), /differs from its source policy/);
  assert.throws(() => resolveSource({ manifest: { ...unit, manifestSha }, manifestPath: '.release/app.json', tag: 'app-v1.0.1', ...env, refName: 'app-v9.9.9' }), /triggering tag push/);
  assert.throws(() => resolveSource({ manifest: { ...unit, manifestSha }, manifestPath: '.release/app.json', tag: 'app-v1.0.0', ...env, refName: 'app-v1.0.0' }), /Expected an annotated tag/);
  assert.throws(() => validatePlan({ ...plan, source_sha: 'abc' }), /full source SHA/);
  assert.throws(() => validatePlan({ ...plan, unit: 'Bad Unit' }), /Invalid release plan/);
});

test('verifyRemoteSource accepts the recorded tag object and rejects a moved tag', async t => {
  const f = fixture(t); f.commit('feat(app): export'); const planned = await f.plan(); const sha = await f.tag(planned);
  const { unit, manifestSha } = readUnit(f.cwd, sha, '.release/app.json');
  const plan = resolveSource({ manifest: { ...unit, manifestSha }, manifestPath: '.release/app.json', tag: planned.tag, event: 'push', refType: 'tag', refName: planned.tag, sha, cwd: f.cwd });
  const tagObject = { tag: plan.tag, object: { type: 'commit', sha }, message: JSON.stringify({ source_sha: sha, tag: plan.tag, version: plan.version, manifest_sha: plan.manifest_sha }) };
  const remote = { ref: { object: { type: 'tag', sha: plan.tag_object_sha } }, tag: tagObject };
  const api = (r) => async url => { const path = new URL(url).pathname; if (path.endsWith(`/git/ref/tags/${plan.tag}`)) return new Response(JSON.stringify(r.ref)); if (path.endsWith(`/git/tags/${plan.tag_object_sha}`)) return new Response(JSON.stringify(r.tag)); throw new Error(`unexpected ${path}`); };
  assert.equal(await verifyRemoteSource(plan, { token: 't', apiUrl: 'https://api.example.test', fetchImpl: api(remote) }), undefined);
  await assert.rejects(verifyRemoteSource(plan, { token: 't', apiUrl: 'https://api.example.test', fetchImpl: api({ ...remote, ref: { object: { type: 'tag', sha: 'f'.repeat(40) } } }) }), /Remote release tag object moved/);
  await assert.rejects(verifyRemoteSource(plan, { token: 't', apiUrl: 'https://api.example.test', fetchImpl: api({ ...remote, tag: { ...tagObject, object: { type: 'commit', sha: 'e'.repeat(40) } } }) }), /no longer identifies/);
  await assert.rejects(verifyRemoteSource(plan, { token: 't', apiUrl: 'https://api.example.test', fetchImpl: api({ ...remote, tag: { ...tagObject, object: { type: 'commit', sha }, message: JSON.stringify({ source_sha: sha, tag: plan.tag, version: '9.9.9', manifest_sha: plan.manifest_sha }) } }) }), /Remote release tag plan differs/);
  assert.equal(readFileSync(resolve(f.cwd, '.release/app.json'), 'utf8').includes('"app"'), true);
});

test('deliver publishes a draft for the resolved plan with runtime overrides', async t => {
  const { deliver } = await import('../src/delivery/action.mjs');
  const { execFileSync } = await import('node:child_process');
  const cwd = mkdtempSync(resolve(tmpdir(), 'release-deliver-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Release fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(resolve(cwd, '.release'));
  writeFileSync(resolve(cwd, '.release/app.json'), JSON.stringify({ schema: 1, unit: 'app', type: 'assets', versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: false, delivery: { stable: {} } }) + '\n');
  writeFileSync(resolve(cwd, 'asset.bin'), 'bytes');
  git('add', '.'); git('commit', '-m', 'chore: initialize'); git('tag', 'app-v1.0.0'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const sha = git('rev-parse', 'HEAD'), manifestSha = digest(readFileSync(resolve(cwd, '.release/app.json')));
  git('tag', '-a', 'app-v1.0.1', '-m', JSON.stringify({ schema: 1, kind: 'semantic-release', unit: 'app', type: 'assets', tag: 'app-v1.0.1', version: '1.0.1', channel: 'stable', source_sha: sha, manifest_path: '.release/app.json', manifest_sha: manifestSha, repository: 'fixture/app', notes: 'planned notes', status: 'verified', created: false }));
  const calls = [];
  const planTagObject = JSON.parse(git('for-each-ref', '--format=%(contents)', 'refs/tags/app-v1.0.1'));
  const fetchImpl = async (url, options = {}) => { const path = new URL(url).pathname, method = options.method ?? "GET";
    if (path.endsWith('/fixture/dist/releases') && (method ?? 'GET') === 'POST') return new Response(JSON.stringify({ id: 1, upload_url: 'https://uploads.github.com/assets{?name}', html_url: 'https://github.com/fixture/dist/releases/tag/app-v1.0.1', draft: true }), { status: 201 }); if (path.endsWith('/fixture/dist')) return new Response(JSON.stringify({ default_branch: 'main' }));
    if (path.endsWith('/fixture/app/git/ref/tags/app-v1.0.1')) return new Response(JSON.stringify({ object: { type: 'tag', sha: git('rev-parse', 'refs/tags/app-v1.0.1') } }));
    if (path.endsWith(`/fixture/app/git/tags/${git('rev-parse', 'refs/tags/app-v1.0.1')}`)) return new Response(JSON.stringify({ object: { type: 'commit', sha }, message: git('for-each-ref', '--format=%(contents)', 'refs/tags/app-v1.0.1') }));
    throw new Error('unexpected ' + path); };
  const result = await deliver({ type: 'assets', plan: { schema: 1, unit: 'app', type: 'assets', tag: 'app-v1.0.1', version: '1.0.1', channel: 'stable', source_sha: sha, manifest_path: '.release/app.json', manifest_sha: manifestSha, repository: 'fixture/app', notes: 'planned notes', status: 'verified' },
    files: ['asset.bin'], repository: 'fixture/dist', notes: 'runtime notes', dryRun: false, draftOnly: true, cwd, token: 'fixture-token',
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/app-v1.0.1', GITHUB_SHA: sha, GITHUB_API_URL: 'https://api.github.com', RUNNER_TEMP: '/tmp' }, fetchImpl,
    publishers: { assets: async req => { calls.push({ repository: req.repository, notes: req.notes, draftOnly: req.draftOnly, files: req.files.map(f => f.name) }); return { draft: true, published: false }; } } });
  assert.equal(result.status, 'partial'); assert.equal(calls.length, 1);
  assert.equal(calls[0].repository, 'fixture/dist'); assert.equal(calls[0].notes, 'runtime notes'); assert.equal(calls[0].draftOnly, true); assert.deepEqual(calls[0].files, ['asset.bin']);
  const manual = {
    type: 'assets', plan: { ...planTagObject, status: 'verified' }, files: ['asset.bin'], cwd, dryRun: true,
    env: { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: 'e'.repeat(40), RUNNER_TEMP: cwd },
    fetchImpl: async () => assert.fail('A manual dry-run must not access the remote release'),
  };
  assert.equal((await deliver(manual)).status, 'verified');
  await assert.rejects(deliver({ ...manual, dryRun: false }), /GITHUB_SHA differs/);
  await assert.rejects(deliver({ ...manual, repository: 'fixture/dist' }), /requires explicit public notes/);
  // check-existing inspects without publishing.
  const inspect = await deliver({ type: 'assets', plan: { schema: 1, unit: 'app', type: 'assets', tag: 'app-v1.0.1', version: '1.0.1', channel: 'stable', source_sha: sha, manifest_path: '.release/app.json', manifest_sha: manifestSha, repository: 'fixture/app', notes: 'planned notes', status: 'verified' },
    checkExisting: true, repository: 'fixture/dist', dryRun: false, token: 'fixture-token', cwd,
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/app-v1.0.1', GITHUB_SHA: sha, GITHUB_API_URL: 'https://api.github.com', RUNNER_TEMP: '/tmp' },
    fetchImpl: async (url) => { const path = new URL(url).pathname; if (path.endsWith('/releases/tags/app-v1.0.1')) return new Response('{}', { status: 404 }); if (path.endsWith('/fixture/dist/releases')) return new Response(JSON.stringify([])); throw new Error('unexpected ' + path); }, publishers: {} });
  assert.equal(inspect.exists, false); assert.equal(inspect.complete, false);
});
