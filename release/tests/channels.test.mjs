import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { channelPlan, channelAction } from '../src/channel-plan.mjs';
import { CONTRACT, validateChannelPlan, verifyRemotePlan, annotatedPlan, digest, readPlan, artifactVersion } from '../src/contract.mjs';
import { validatePlan as validateApplePlan, platformPlanFromFlow } from '../src/apple-pipeline.mjs';
import { deliver, deliveryPolicy, runHook } from '../src/delivery/action.mjs';
import { imageGitopsPolicy, prepareImageGitopsChange, submitImageGitopsCommit } from '../src/delivery/image-gitops.mjs';
import { compareVersions, imageArgs, workerArgs } from '../src/delivery/adapters.mjs';

function fixture(t, { type = 'assets', preview = true, stable = true, delivery } = {}) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'channel-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(resolve(cwd, '.release')); mkdirSync(resolve(cwd, 'app'));
  const unit = { schema: 1, unit: 'app', type, versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: preview, auto_on_release: stable,
    paths: ['app/**'], delivery: delivery ?? { preview: { files: ['app/file'] }, stable: { files: ['app/file'] } } };
  writeFileSync(resolve(cwd, '.release/app.json'), JSON.stringify(unit) + '\n');
  const commit = message => { writeFileSync(resolve(cwd, 'app/file'), message); git('add', '.'); git('commit', '-m', message); const sha = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', sha); git('update-ref', 'refs/remotes/origin/release', sha); return sha; };
  commit('chore: initialize'); git('tag', 'app-v1.0.0'); const sha = commit('feat(app): export data');
  const env = { ...process.env, GITHUB_REPOSITORY: 'fixture/app', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' };
  return { cwd, git, commit, unit, env, plan: (overrides = {}) => channelPlan({ cwd, manifestPath: '.release/app.json', env, dryRun: true, ...overrides }), save(plan) {
    const file = resolve(cwd, '.git/plan.json'), bytes = JSON.stringify(plan) + '\n'; writeFileSync(file, bytes); return { planFile: file, planHash: digest(bytes) };
  } };
}
function remote(plan) {
  const tags = new Map(), objects = new Map(), calls = [];
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname.replace('/repos/fixture/app', ''), method = options.method || 'GET'; calls.push([method, path]);
    const body = options.body ? JSON.parse(options.body) : null;
    const ok = value => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (path.startsWith('/git/ref/heads/')) return ok({ object: { type: 'commit', sha: plan.source_sha } });
    if (path.startsWith('/compare/')) return ok({ status: 'identical', merge_base_commit: { sha: plan.source_sha } });
    if (method === 'POST' && path === '/git/tags') { const sha = String(objects.size + 1).repeat(40); objects.set(sha, { ...body, object: { type: body.type, sha: body.object } }); return ok({ sha }); }
    if (method === 'POST' && path === '/git/refs') { tags.set(body.ref.slice(10), body.sha); return ok({ object: { type: 'tag', sha: body.sha } }); }
    if (path.startsWith('/git/ref/tags/')) { const sha = tags.get(decodeURIComponent(path.slice(14))); return sha ? ok({ object: { type: 'tag', sha } }) : new Response('{}', { status: 404 }); }
    if (path.startsWith('/git/tags/')) return ok(objects.get(path.slice(10)));
    throw new Error(`Unexpected test API ${method} ${path}`);
  };
  return { fetchImpl, calls, tags, objects };
}

test('main directly plans preview; release plans stable; tag consumes the same immutable plan', async t => {
  const f = fixture(t), preview = await f.plan();
  assert.equal(preview.version, '1.1.0-preview.1'); assert.equal(preview.contract, CONTRACT); assert.equal(preview.source_branch, 'main');
  validateChannelPlan(preview, { cwd: f.cwd, env: f.env });
  f.git('tag', '-a', preview.tag, '-m', JSON.stringify(preview));
  const stableEnv = { ...f.env, GITHUB_REF: 'refs/heads/release' };
  const stable = await f.plan({ env: stableEnv });
  assert.equal(stable.version, '1.1.0'); assert.equal(stable.source_branch, 'release');
  const api = remote(stable);
  const created = await f.plan({ env: stableEnv, dryRun: false, token: 'fixture-token', fetchImpl: api.fetchImpl });
  assert.equal(created.created, true); assert.equal(api.tags.size, 1);
  f.git('tag', '-a', stable.tag, '-m', JSON.stringify(stable));
  const tagEnv = { ...f.env, GITHUB_REF: `refs/tags/${stable.tag}`, GITHUB_SHA: f.git('rev-parse', stable.tag) };
  const consumed = await f.plan({ env: tagEnv, dryRun: false });
  assert.equal(consumed.version, stable.version); assert.equal(consumed.notes, stable.notes); assert.equal(consumed.source_sha, stable.source_sha);
  validateChannelPlan(consumed, { cwd: f.cwd, env: tagEnv });
  for (const change of [{ notes: 'substituted' }, { manifest_sha: 'a'.repeat(64) }, { source_branch: 'main' }, { version: '9.0.0' }, { type: 'cloudflare-worker' }]) assert.throws(() => validateChannelPlan({ ...consumed, ...change }, { cwd: f.cwd, env: tagEnv }));
  assert.throws(() => validateChannelPlan(consumed, { cwd: f.cwd, env: stableEnv }));
  await verifyRemotePlan({ ...consumed, tag_object_sha: api.tags.get(stable.tag) }, { token: 'fixture-token', fetchImpl: api.fetchImpl });
});
test('preview delivery refuses preview tag, manual and PR write events; source plan checksum binds exact bytes', async t => {
  const f = fixture(t), plan = await f.plan(), saved = f.save(plan);
  assert.equal(readPlan(saved.planFile, saved.planHash).tag, plan.tag);
  writeFileSync(saved.planFile, JSON.stringify({ ...plan, notes: 'tampered' })); assert.throws(() => readPlan(saved.planFile, saved.planHash), /checksum/);
  for (const changes of [{ GITHUB_REF: `refs/tags/${plan.tag}` }, { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_EVENT_NAME: 'pull_request' }]) assert.throws(() => validateChannelPlan(plan, { cwd: f.cwd, env: { ...f.env, ...changes } }));
  const api = remote(plan);
  await assert.rejects(deliver({ type: 'assets', ...f.save(plan), cwd: f.cwd, env: { ...f.env, GITHUB_EVENT_NAME: 'pull_request' }, dryRun: false, token: 'fixture-token', receiptFile: resolve(f.cwd, '.git/receipt.json'), fetchImpl: api.fetchImpl }));
  assert.deepEqual(api.calls, []);
});
test('paused automatic channels remain disabled without credentials or writes', async t => {
  const f = fixture(t, { preview: false, stable: false });
  assert.equal((await f.plan({ dryRun: false })).status, 'disabled');
  assert.equal((await f.plan({ dryRun: false, env: { ...f.env, GITHUB_REF: 'refs/heads/release' } })).status, 'disabled');
  assert.equal((await f.plan()).version, '1.1.0-preview.1');
});
test('modern action exports one checksum-bound plan and supports credential-free PR planning', async t => {
  const f = fixture(t), output = resolve(f.cwd, '.git/output'), file = resolve(f.cwd, '.git/batch.json');
  const receipt = await channelAction({ paths: ['.release/app.json'], cwd: f.cwd, env: { ...f.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output }, dryRun: true, receiptFile: file });
  assert.equal(receipt.plans.length, 1); assert.match(readFileSync(output, 'utf8'), /plan-sha256=[a-f0-9]{64}/);
  const plan = readPlan(receipt.plans[0].file, receipt.plans[0].sha256);
  validateChannelPlan(plan, { cwd: f.cwd, env: { ...f.env, GITHUB_EVENT_NAME: 'pull_request' }, dryRun: true });
});
test('same main run creates preview identity and delivers assets; retries reuse the identity', async t => {
  const f = fixture(t), plan = await f.plan(), api = remote(plan);
  const options = { type: 'assets', ...f.save(plan), cwd: f.cwd, env: f.env, dryRun: false, token: 'fixture-token', receiptFile: resolve(f.cwd, '.git/receipt.json'), fetchImpl: api.fetchImpl,
    publishers: { assets: async ({ files }) => { assert.equal(files[0].sha256, digest('feat(app): export data')); return { published: true, url: 'https://example.test/release' }; } } };
  assert.equal((await deliver(options)).status, 'published');
  assert.equal((await deliver(options)).status, 'published');
  assert.equal(api.calls.filter(([method, path]) => method === 'POST' && path === '/git/refs').length, 1);
});
test('dry-run does not run resource hooks; real runtime acceptance needs matching revision and business checks', async t => {
  const f = fixture(t, { delivery: { preview: { files: ['app/file'], prepare: 'app/prepare.mjs', verify: 'app/verify.mjs' } } });
  writeFileSync(resolve(f.cwd, 'app/prepare.mjs'), "throw new Error('resource mutation must not execute in dry-run');\n");
  writeFileSync(resolve(f.cwd, 'app/verify.mjs'), `import {readFileSync,writeFileSync} from 'node:fs'; const p=JSON.parse(readFileSync(process.env.RELEASE_PLAN)); writeFileSync(process.env.RELEASE_HOOK_RECEIPT, JSON.stringify({schema:1,unit:p.unit,source_sha:p.source_sha,tag:p.tag,version:p.version,status:'verified',revision:'observed-v1',checks:[{name:'business-read',passed:true}]}));\n`);
  f.env.GITHUB_SHA = f.commit('fix(app): verify runtime');
  const plan = await f.plan();
  const result = await deliver({ type: 'assets', ...f.save(plan), cwd: f.cwd, env: f.env, dryRun: true, receiptFile: resolve(f.cwd, '.git/receipt.json') });
  assert.equal(result.status, 'verified'); assert.equal(result.stages.length, 0);
  const verified = runHook('verify', 'app/verify.mjs', { cwd: f.cwd, plan, planFile: f.save(plan).planFile, targetFile: resolve(f.cwd, '.git/target'), receiptFile: resolve(f.cwd, '.git/verified.json'), env: f.env });
  assert.equal(verified.revision, 'observed-v1');
  writeFileSync(resolve(f.cwd, 'app/verify.mjs'), '// changed after source\n');
  assert.throws(() => runHook('verify', 'app/verify.mjs', { cwd: f.cwd, plan, planFile: f.save(plan).planFile, targetFile: '', receiptFile: resolve(f.cwd, '.git/again.json'), env: f.env }), /differs/);
});
test('image publication retains its digest in a partial receipt when combined GitOps submission fails', async t => {
  const policy = { image: 'registry.example.test/app', context: 'app', gitops: { repository: 'fixture/deploy', branch: 'main', image: 'registry.example.test/app', channels: ['prerelease'], paths: [{ path: 'deploy/app.yaml', occurrences: 1 }] } };
  const f = fixture(t, { type: 'image', delivery: { preview: policy } }), plan = await f.plan(), api = remote(plan), file = resolve(f.cwd, '.git/receipt.json');
  const options = { type: 'image', ...f.save(plan), cwd: f.cwd, env: f.env, dryRun: false, token: 'fixture-token', receiptFile: file, fetchImpl: api.fetchImpl,
    publishers: { image: () => ({ published: true, image: policy.image, digest: 'sha256:' + 'b'.repeat(64), image_ref: policy.image + '@sha256:' + 'b'.repeat(64) }), gitops: async () => { throw new Error('GitOps unavailable'); } } };
  await assert.rejects(deliver(options), /explicit token/); assert.equal(api.calls.length, 0);
  await assert.rejects(deliver({ ...options, gitopsToken: 'fixture-gitops' }), /GitOps unavailable/);
  const receipt = JSON.parse(readFileSync(file)); assert.equal(receipt.status, 'partial'); assert.equal(receipt.target.digest, 'sha256:' + 'b'.repeat(64));
});
test('ecosystem policy and image changes do not reinterpret the semantic version', async t => {
  const f = fixture(t), plan = await f.plan(); assert.equal(artifactVersion(plan, 'python'), '1.1.0.dev1');
  assert.throws(() => deliveryPolicy({ type: 'npm', delivery: { preview: { dist_tag: 'latest' } } }, plan));
  assert.throws(() => deliveryPolicy({ type: 'cloudflare-worker', delivery: { preview: { workers: [{ name: 'preview-api', directory: 'app', environment: 'production' }] }, stable: { workers: [{ name: 'stable-api', directory: 'app', environment: 'production' }] } } }, plan));
  assert.equal(compareVersions('1.1.0', '1.1.0-preview.9'), 1);
  assert.deepEqual(workerArgs({ directory: f.cwd, root: f.cwd, config: '', environment: 'test', dryRun: true }).slice(-3), ['--env', 'test', '--dry-run']);
  assert(imageArgs({ image: 'registry.example.test/app', context: '.', platforms: 'linux/amd64,linux/arm64', sourceSha: plan.source_sha, version: plan.version, output: 'image.tar' }).some(arg => arg.startsWith('type=oci,')));
  const imagePlan = { ...plan, type: 'image', channel: 'stable' }, policy = imageGitopsPolicy({ repository: 'fixture/deploy', branch: 'main', image: 'registry.example.test/app', paths: [{ path: 'deploy/app.yaml', occurrences: 1 }] }, imagePlan, 'registry.example.test/app');
  const target = { published: true, image: policy.image, digest: 'sha256:' + 'b'.repeat(64), image_ref: policy.image + '@sha256:' + 'b'.repeat(64) };
  const change = prepareImageGitopsChange({ policy, plan: imagePlan, target, baseSha: 'a'.repeat(40), files: { 'deploy/app.yaml': 'spec:\n  image: &runtime registry.example.test/app:old # preserve\n  other: unchanged\n' } });
  assert.match(change.changes[0].content, /&runtime registry\.example\.test\/app@sha256:[b]{64} # preserve/);
  assert.match(change.changes[0].content, /other: unchanged/);
  assert.throws(() => prepareImageGitopsChange({ policy, plan: imagePlan, target, baseSha: 'a'.repeat(40), files: { 'deploy/app.yaml': 'image: another/app:old\n' } }), /occurrence/);
  await assert.rejects(submitImageGitopsCommit({ policy, plan: imagePlan, target, baseSha: 'a'.repeat(40), files: { 'deploy/app.yaml': 'image: registry.example.test/app:old\n' } }, { write: true, api: async () => ({ full_name: 'fixture/deploy', default_branch: 'other', node_id: 'fixture' }) }), /default branch/);
});
test('Apple stable accepts the trigger tag and shared plan, with Developer ID and retained artifact identity', async t => {
  const f = fixture(t, { type: 'apple' }), stable = await f.plan({ env: { ...f.env, GITHUB_REF: 'refs/heads/release' } });
  f.git('tag', '-a', stable.tag, '-m', JSON.stringify(stable));
  const previous = process.cwd(); process.chdir(f.cwd); t.after(() => process.chdir(previous));
  const env = { ...f.env, GITHUB_REF: `refs/tags/${stable.tag}`, SOURCE_SHA: stable.source_sha, RELEASE_BRANCH: 'release', CI_RUN_ID: '', APPLE_PROFILE: 'preview-stable', APPLE_MANIFEST: '.release/app.json', APPLE_PREVIEW_SIGNING: 'developer-id', APPLE_STABLE_SIGNING: 'developer-id' };
  const plan = platformPlanFromFlow(stable, env, f.save(stable).planHash);
  validateApplePlan(plan, env);
  assert.throws(() => validateApplePlan({ ...plan, notes: 'other plan' }, env), /differs/);
  assert.throws(() => validateApplePlan(plan, { ...env, GITHUB_REF: 'refs/heads/release' }));
  assert.throws(() => validateApplePlan({ ...plan, signingMode: 'ad-hoc' }, env));
});
test('one product plan delivers ordered Workers and retains earlier deployments on a later failure', async t => {
  const f = fixture(t, { type: 'cloudflare-worker', delivery: { preview: { workers: [
    { name: 'api', directory: 'app', environment: 'test' },
    { name: 'site', directory: 'app', environment: 'test' },
  ] }, stable: { workers: [
    { name: 'api', directory: 'app', environment: 'production' },
    { name: 'site', directory: 'app', environment: 'production' },
  ] } } });
  const plan = await f.plan(), api = remote(plan), file = resolve(f.cwd, '.git/receipt.json'), called = [];
  await assert.rejects(deliver({ type: 'cloudflare-worker', ...f.save(plan), cwd: f.cwd, env: f.env, dryRun: false, token: 'fixture-token', receiptFile: file, fetchImpl: api.fetchImpl,
    publishers: { worker: ({ name }) => { called.push(name); if (name === 'site') throw new Error('site deployment failed'); return { operations: [{ type: 'deploy', version_id: 'api-version' }] }; } },
  }), /site deployment failed/);
  assert.deepEqual(called, ['api', 'site']);
  const receipt = JSON.parse(readFileSync(file)); assert.equal(receipt.status, 'partial'); assert.equal(receipt.target.workers[0].operations[0].version_id, 'api-version');
  assert.equal(receipt.target.workers[1].name, 'site'); assert.equal(receipt.target.workers[1].status, 'unknown'); assert.match(receipt.target.workers[1].remote_outcome, /inspect/);
});
test('tag-only distribution finishes in the release flow and retries without another publisher', async t => {
  const f = fixture(t, { type: 'git' }), plan = await f.plan(), api = remote(plan);
  const options = { paths: ['.release/app.json'], cwd: f.cwd, env: f.env, dryRun: false, token: 'fixture-token', receiptFile: resolve(f.cwd, '.git/tag-flow.json'), fetchImpl: api.fetchImpl };
  const first = await channelAction(options); assert.equal(first.results[0].created, true); assert.equal(first.results[0].type, 'git');
  const second = await channelAction(options); assert.equal(second.results[0].created, false); assert.equal(second.results[0].status, 'exists');
  assert.equal(api.calls.filter(([method, path]) => method === 'POST' && path === '/git/refs').length, 1);
});
test('concrete delivery refuses tag-only units before opening a plan or contacting GitHub', async () => {
  let calls = 0;
  await assert.rejects(deliver({ type: 'git', planFile: 'not-a-publisher-plan', planHash: '', dryRun: false, fetchImpl: () => { calls++; } }), /handled by the release flow/);
  assert.equal(calls, 0);
});
test('the unified flow retains the same plan checksum after Preview identity tag creation', async t => {
  const f = fixture(t), options = { paths: ['.release/app.json'], cwd: f.cwd, env: f.env, dryRun: true, receiptFile: resolve(f.cwd, '.git/portable.json') };
  const first = await channelAction(options), original = readPlan(first.plans[0].file, first.plans[0].sha256);
  f.git('tag', '-a', original.tag, '-m', JSON.stringify(original));
  const retry = await channelAction(options);
  assert.equal(retry.results[0].status, 'exists');
  assert.equal(retry.plans[0].sha256, first.plans[0].sha256);
  assert.equal(readPlan(retry.plans[0].file, retry.plans[0].sha256).status, 'verified');
});
test('a Stable flow transports the commit SHA rather than its annotated tag object', async t => {
  const f = fixture(t), stable = await f.plan({ env: { ...f.env, GITHUB_REF: 'refs/heads/release' } });
  f.git('tag', '-a', stable.tag, '-m', JSON.stringify(stable));
  const env = { ...f.env, GITHUB_REF: `refs/tags/${stable.tag}`, GITHUB_SHA: f.git('rev-parse', stable.tag), GITHUB_OUTPUT: resolve(f.cwd, '.git/output') };
  const result = await channelAction({ paths: ['.release/app.json'], cwd: f.cwd, env, dryRun: false, receiptFile: resolve(f.cwd, '.git/stable-flow.json') });
  assert.equal(result.source_sha, stable.source_sha);
  assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), new RegExp(`source-sha=${stable.source_sha}`));
  assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /unit-type=assets/);
});

test('Preview tag writes are retained after local validation fails and rejected writes stay distinct', async t => {
  for (const mode of ['created', 'source-rejected', 'tag-rejected']) {
    const f = fixture(t), plan = await f.plan(), api = remote(plan), file = resolve(f.cwd, '.git/failed.json');
    const fetchImpl = (url, options = {}) => {
      if (mode === 'source-rejected' && url.includes('/git/ref/heads/')) return new Response('{}', { status: 404 });
      if (mode === 'tag-rejected' && options.method === 'POST' && url.endsWith('/git/tags')) return new Response('{}', { status: 403 });
      return api.fetchImpl(url, options);
    };
    await assert.rejects(deliver({ type: 'assets', ...f.save(plan), files: ['missing-file'], cwd: f.cwd, env: f.env, dryRun: false, token: 'fixture-token', receiptFile: file, fetchImpl }));
    const receipt = JSON.parse(readFileSync(file));
    assert.equal(receipt.status, mode === 'created' ? 'partial' : 'failed');
    if (mode === 'created') { assert.equal(receipt.tag_write.status, 'created'); assert.equal(receipt.tag_write.created, true); }
    if (mode === 'tag-rejected') assert.equal(receipt.tag_write.status, 'not-created');
    if (mode === 'source-rejected') assert.equal(receipt.tag_write, undefined);
  }
});
test('default receipt and hook namespaces keep two units in one job independent', async t => {
  const first = fixture(t), second = fixture(t), paths = [];
  for (const [f, name] of [[first, 'app'], [second, 'other']]) {
    f.unit.unit = name; f.unit.tag_prefix = `${name}-v`;
    f.unit.delivery.preview.prepare = 'app/prepare.mjs';
    writeFileSync(resolve(f.cwd, '.release/app.json'), JSON.stringify(f.unit));
    writeFileSync(resolve(f.cwd, 'app/prepare.mjs'), "import {readFileSync,writeFileSync} from 'node:fs';const p=JSON.parse(readFileSync(process.env.RELEASE_PLAN));writeFileSync(process.env.RELEASE_HOOK_RECEIPT,JSON.stringify({schema:1,unit:p.unit,source_sha:p.source_sha,tag:p.tag,version:p.version,status:'prepared'}));\n");
    const source = f.commit('fix(app): prepare resources'), env = { ...f.env, GITHUB_SHA: source, RUNNER_TEMP: first.cwd, GITHUB_OUTPUT: resolve(f.cwd, '.git/output') };
    const plan = await f.plan({ env }), api = remote(plan);
    await deliver({ type: 'assets', ...f.save(plan), cwd: f.cwd, env, dryRun: false, token: 'fixture-token', fetchImpl: api.fetchImpl, publishers: { assets: () => ({ published: true }) } });
    const receipt = /^receipt=(.*)$/m.exec(readFileSync(env.GITHUB_OUTPUT, 'utf8'))[1]; paths.push(receipt);
    assert.equal(JSON.parse(readFileSync(receipt)).unit, name);
  }
  assert.notEqual(paths[0], paths[1]);
});
test('image GitOps never replaces block or quoted scalar text masquerading as image fields', async t => {
  const f = fixture(t), plan = { ...await f.plan(), type: 'image', channel: 'stable' }, image = 'registry.example.test/app';
  const policy = imageGitopsPolicy({ repository: 'fixture/deploy', branch: 'main', image, paths: [{ path: 'deploy/app.yaml', occurrences: 1 }] }, plan, image);
  const target = { image, published: true, digest: `sha256:${'d'.repeat(64)}`, image_ref: `${image}@sha256:${'d'.repeat(64)}` };
  const prepare = text => prepareImageGitopsChange({ policy, plan, target, baseSha: 'a'.repeat(40), files: { 'deploy/app.yaml': text } });
  for (const header of ['|', '>-', '|2-', '!text &example >+']) {
    const literal = `data:\n  example: ${header}\n    image: ${image}:old\n`;
    assert.throws(() => prepare(literal), /occurrence/);
    const real = `spec:\n  image: '${image}:old' # actual field\n`, changed = prepare(literal + real).changes[0].content;
    assert.ok(changed.startsWith(literal)); assert.ok(changed.includes(`image: '${target.image_ref}' # actual field`));
  }
  const quoted = `data:\n  example: "text\n    image: ${image}:old\n    end"\n`;
  assert.throws(() => prepare(quoted), /occurrence/);
  assert.ok(prepare(quoted + `image: ${image}:old\n`).changes[0].content.startsWith(quoted));
  assert.throws(() => prepare(`data: {\n  image: ${image}:old\n}\n`), /occurrence/);
});

test('source provenance and Preview tags use their own credential before cross-repository publication', async t => {
  const f = fixture(t, { delivery: { preview: { files: ['app/file'], repository: 'fixture/distribution', notes_file: 'app/public-notes.md' } } });
  writeFileSync(resolve(f.cwd, 'app/public-notes.md'), 'Public installation notes');
  const source = f.commit('docs(app): add public release notes'), env = { ...f.env, GITHUB_SHA: source };
  const plan = await f.plan({ env }), api = remote(plan), file = resolve(f.cwd, '.git/receipt.json'); let published = false;
  const result = await deliver({ type: 'assets', ...f.save(plan), cwd: f.cwd, env, dryRun: false, sourceToken: 'fixture-source-credential', token: 'fixture-distribution-credential', receiptFile: file,
    fetchImpl: (url, options = {}) => { assert.equal(options.headers.Authorization, 'Bearer fixture-source-credential'); return api.fetchImpl(url, options); },
    publishers: { assets: options => { assert.equal(options.repository, 'fixture/distribution'); assert.equal(options.token, 'fixture-distribution-credential'); assert.equal(options.notes, 'Public installation notes'); published = true; return { published: true }; } } });
  assert.equal(result.status, 'published'); assert.equal(published, true); assert.equal(api.tags.size, 1);
  const receipt = readFileSync(file, 'utf8'); assert.ok(!receipt.includes('fixture-source-credential')); assert.ok(!receipt.includes('fixture-distribution-credential'));
});
