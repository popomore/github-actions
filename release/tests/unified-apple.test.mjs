import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, unlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { channelPlan } from '../src/channel-plan.mjs';
import { digest } from '../src/contract.mjs';
import { platformPlanFromFlow, validateFlowPlan, main as appleMain } from '../src/apple-pipeline.mjs';

async function fixture(t) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'one-flow-')); t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(resolve(cwd, '.release')); mkdirSync(resolve(cwd, 'app')); mkdirSync(resolve(cwd, 'target')); mkdirSync(resolve(cwd, '.git/runner'));
  writeFileSync(resolve(cwd, '.release/app.json'), JSON.stringify({ schema: 1, unit: 'app', type: 'apple', versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: true, paths: ['app/**'] }) + '\n');
  writeFileSync(resolve(cwd, 'app/file'), 'initial'); git('add', '.'); git('commit', '-m', 'chore: initialize'); git('tag', 'app-v1.0.0');
  writeFileSync(resolve(cwd, 'app/file'), 'export'); git('add', '.'); git('commit', '-m', 'feat(app): add export');
  const source = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', source);
  const env = { ...process.env, GH_TOKEN: 'fixture-read-token', GITHUB_REPOSITORY: 'fixture/app', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: source, GITHUB_RUN_ID: '42',
    APPLE_PROFILE: 'preview-stable', APPLE_MANIFEST: '.release/app.json', APPLE_SOURCE_MODE: 'channels', APPLE_PREVIEW_SIGNING: 'developer-id', APPLE_STABLE_SIGNING: 'developer-id',
    SOURCE_SHA: source, RELEASE_BRANCH: 'main', CI_RUN_ID: '', RELEASE_PLAN: resolve(cwd, 'target/platform-plan.json'), RUNNER_TEMP: resolve(cwd, '.git/runner'), GITHUB_ENV: resolve(cwd, '.git/env') };
  const semantic = await channelPlan({ cwd, manifestPath: '.release/app.json', env, dryRun: true });
  const input = resolve(cwd, 'target/common-plan.json'), bytes = JSON.stringify(semantic, null, 2) + '\n'; writeFileSync(input, bytes);
  return { cwd, env, git, semantic, input, hash: digest(bytes) };
}
test('Apple consumes the one flow plan without an engine and retains it across checkout cleanup', async t => {
  const f = await fixture(t), source = resolve(dirname(fileURLToPath(import.meta.url)), '../src'), isolated = resolve(f.cwd, '.git/no-engine');
  for (const name of ['apple-pipeline.mjs', 'apple.mjs', 'contract.mjs', 'tags.mjs', 'delivery/github.mjs']) {
    mkdirSync(dirname(resolve(isolated, name)), { recursive: true }); copyFileSync(resolve(source, name), resolve(isolated, name));
  }
  const cli = resolve(isolated, 'apple-pipeline.mjs');
  execFileSync(process.execPath, [cli, 'retain-input'], { cwd: f.cwd, stdio: 'pipe', env: { ...f.env, APPLE_FLOW_PLAN_FILE: f.input, APPLE_FLOW_PLAN_SHA256: f.hash } });
  const retained = Object.fromEntries(readFileSync(f.env.GITHUB_ENV, 'utf8').trim().split('\n').map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
  unlinkSync(f.input);
  execFileSync(process.execPath, [cli, 'plan-from-flow'], { cwd: f.cwd, stdio: 'pipe', env: { ...f.env, ...retained } });
  const platform = JSON.parse(readFileSync(f.env.RELEASE_PLAN));
  for (const key of ['tag', 'version', 'notes']) assert.equal(platform[key], f.semantic[key]);
  assert.deepEqual(platform.semanticPlan, f.semantic); assert.equal(platform.flowPlanSha256, f.hash); assert.equal(platform.semanticPlanDigest, digest(JSON.stringify(f.semantic)));
});
test('Apple flow adoption rejects a substituted plan, wrong operation and a mismatched input checksum', async t => {
  const f = await fixture(t), previous = process.cwd(); process.chdir(f.cwd); t.after(() => process.chdir(previous));
  assert.equal(platformPlanFromFlow(f.semantic, f.env, f.hash).version, f.semantic.version);
  for (const change of [{ repository: 'other/repo' }, { type: 'rust' }, { manifest_sha: '0'.repeat(64) }, { source_sha: 'a'.repeat(40) }]) assert.throws(() => validateFlowPlan({ ...f.semantic, ...change }, f.env));
  assert.throws(() => platformPlanFromFlow(f.semantic, f.env, ''), /checksum/);
  const cli = new URL('../src/apple-pipeline.mjs', import.meta.url).pathname;
  assert.throws(() => execFileSync(process.execPath, [cli, 'retain-input'], { cwd: f.cwd, stdio: 'pipe', env: { ...f.env, APPLE_FLOW_PLAN_FILE: f.input, APPLE_FLOW_PLAN_SHA256: '0'.repeat(64) } }));
});

test('Stable signing rejects invisible drafts and requires recovery of an existing candidate', async t => {
  const f = await fixture(t), previous = process.cwd(), originalFetch = globalThis.fetch;
  t.after(() => { process.chdir(previous); globalThis.fetch = originalFetch; });
  const stable = await channelPlan({ cwd: f.cwd, manifestPath: '.release/app.json', env: { ...f.env, GITHUB_REF: 'refs/heads/release' }, dryRun: true });
  f.git('update-ref', 'refs/remotes/origin/release', stable.source_sha);
  f.git('-c', 'tag.gpgsign=false', 'tag', '-a', stable.tag, '-m', JSON.stringify(stable));
  const env = { ...f.env, GITHUB_REF: `refs/tags/${stable.tag}`, RELEASE_BRANCH: 'release' };
  process.chdir(f.cwd); writeFileSync(env.RELEASE_PLAN, JSON.stringify(platformPlanFromFlow(stable, env, f.hash)));
  let push = false, lists = 0;
  globalThis.fetch = async url => {
    if (url.endsWith('/repos/fixture/app/')) return new Response(JSON.stringify({ full_name: 'fixture/app', permissions: { push } }));
    if (url.includes('/releases?')) { lists++; return new Response(JSON.stringify([{ tag_name: stable.tag, draft: true }])); }
    throw new Error(`Unexpected request ${url}`);
  };
  await assert.rejects(appleMain('guard', env), /push access/); assert.equal(lists, 0);
  push = true; await assert.rejects(appleMain('guard', env), /original signed packages/); assert.equal(lists, 1);
});
