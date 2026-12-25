import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { planUnit } from '../src/planner.mjs';

function fixture(t) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'release-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Release fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(resolve(cwd, '.release')); mkdirSync(resolve(cwd, 'app'));
  writeFileSync(resolve(cwd, '.release/app.json'), JSON.stringify({ schema: 1, unit: 'app', type: 'assets', versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: false, paths: ['app/**'] }) + '\n');
  const commit = message => { writeFileSync(resolve(cwd, 'app/file'), message); git('add', '.'); git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  commit('chore: initialize'); git('tag', 'app-v1.0.0'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const run = env => spawnSync(process.execPath, [fileURLToPath(new URL('../src/source.mjs', import.meta.url))], { cwd, encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: 'fixture/app', GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_OUTPUT: resolve(cwd, '.git/out'), ...env } });
  const output = () => Object.fromEntries(readFileSync(resolve(cwd, '.git/out'), 'utf8').trim().split('\n').map(l => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  return { cwd, git, commit, run, output };
}

test('a tag push resolves the annotated plan and writes the plan for delivery', async t => {
  const f = fixture(t); f.commit('feat(app): export');
  const plan = await planUnit({ cwd: f.cwd, manifestPath: '.release/app.json', sourceSha: f.git('rev-parse', 'HEAD'), repository: 'fixture/app', preview: false });
  f.git('tag', '-a', plan.tag, '-m', JSON.stringify({ ...plan, kind: 'semantic-release', status: 'verified', created: false }));
  f.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const sha = f.git('rev-parse', 'HEAD');
  const result = f.run({ GITHUB_SHA: sha, GITHUB_REF_NAME: plan.tag, RELEASE_MANIFEST: '.release/app.json', RELEASE_DRY_RUN: 'false' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const out = f.output();
  assert.equal(out.tag, 'app-v1.1.0'); assert.equal(out.version, '1.1.0'); assert.equal(out.channel, 'stable'); assert.equal(out['source-sha'], sha);
  assert.equal(out['tag-object-sha'], f.git('rev-parse', 'refs/tags/app-v1.1.0'));
  const parsed = JSON.parse(out.plan); assert.equal(parsed.unit, 'app'); assert.equal(parsed.manifest_sha, plan.manifest_sha);
  assert.equal(JSON.parse(readFileSync(out.receipt, 'utf8')).tag, 'app-v1.1.0');
  // A drifted event SHA fails closed.
  const bad = f.run({ GITHUB_SHA: '0'.repeat(40), GITHUB_REF_NAME: plan.tag, RELEASE_MANIFEST: '.release/app.json', RELEASE_DRY_RUN: 'false' });
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /Git operation failed|Expected an annotated tag|Tag moved|differs/);
});

test('a branch dry-run reports the current identity without creating a tag', t => {
  const f = fixture(t); const sha = f.commit('docs(app): notes');
  const result = f.run({ GITHUB_SHA: sha, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main', RELEASE_MANIFEST: '.release/app.json', RELEASE_DRY_RUN: 'true' });
  assert.equal(result.status, 0, result.stderr);
  const out = f.output(); assert.equal(out.tag, ''); assert.equal(out.version, '1.0.0'); assert.equal(out.channel, 'qa'); assert.equal(out['source-sha'], sha);
  const real = f.run({ GITHUB_SHA: sha, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main', RELEASE_MANIFEST: '.release/app.json', RELEASE_DRY_RUN: 'false' });
  assert.notEqual(real.status, 0); assert.match(real.stderr, /requires its planned tag/);
});

test('a manual dry-run resolves the selected tag using its historical manifest', async t => {
  const f = fixture(t);
  const taggedSha = f.commit('fix(app): repair export');
  const plan = await planUnit({ cwd: f.cwd, manifestPath: '.release/app.json', sourceSha: taggedSha, repository: 'fixture/app', preview: false });
  f.git('tag', '-a', plan.tag, '-m', JSON.stringify({ ...plan, kind: 'semantic-release' }));
  const path = resolve(f.cwd, '.release/app.json');
  const currentUnit = JSON.parse(readFileSync(path, 'utf8'));
  currentUnit.delivery = { stable: { files: ['app/file'] } };
  writeFileSync(path, JSON.stringify(currentUnit));
  const branchSha = f.commit('chore: update delivery policy');
  f.git('update-ref', 'refs/remotes/origin/main', branchSha);
  const result = f.run({
    GITHUB_SHA: branchSha, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main',
    RELEASE_MANIFEST: '.release/app.json', RELEASE_TAG: plan.tag, RELEASE_DRY_RUN: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  const output = f.output();
  assert.equal(output['source-sha'], taggedSha);
  assert.equal(output['manifest-sha'], plan.manifest_sha);
  const pr = f.run({ GITHUB_SHA: branchSha, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF_TYPE: 'branch',
    RELEASE_MANIFEST: '.release/app.json', RELEASE_TAG: plan.tag, RELEASE_DRY_RUN: 'true' });
  assert.equal(pr.status, 0, pr.stderr);
});

test('the composite leaves an omitted tag empty on a branch', () => {
  const action = readFileSync(new URL('../../release-source/action.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(action, /default: .*github\.ref_name/);
  assert.match(action, /RELEASE_TAG: \$\{\{ inputs.tag \}\}/);
});

for (const timestamp of [false, true]) {
  test(`manual verification checks the original ${timestamp ? 'timestamp' : 'semantic'} preview without enabling tag delivery`, async t => {
    const f = fixture(t), manifestPath = '.release/app.json', path = resolve(f.cwd, manifestPath);
    const unit = { ...JSON.parse(readFileSync(path)), flow: 'channels', prerelease: 'preview', auto_on_main: true };
    if (timestamp) unit.preview_tag_compatibility = 'timestamp';
    writeFileSync(path, JSON.stringify(unit));
    const sha = f.commit('fix(app): restore preview');
    const planned = await planUnit({ cwd: f.cwd, manifestPath, sourceSha: sha, repository: 'fixture/app', preview: true });
    const { previewCompatibilityPlan } = await import('../src/tags.mjs');
    const plan = timestamp ? previewCompatibilityPlan(planned, f.git('log', '-1', '--format=%ct', sha))
      : { ...planned, kind: 'semantic-release' };
    f.git('tag', '-a', plan.tag, '-m', JSON.stringify(plan));
    const tip = f.commit('docs: update guide');
    const env = { GITHUB_SHA: tip, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main', RELEASE_MANIFEST: manifestPath, RELEASE_TAG: plan.tag, RELEASE_DRY_RUN: 'true' };
    assert.notEqual(f.run(env).status, 0, 'preview outside main ancestry');
    f.git('update-ref', 'refs/remotes/origin/main', tip);
    const result = f.run(env);
    assert.equal(result.status, 0, result.stderr);
    const out = f.output();
    assert.equal(out['source-sha'], sha);
    assert.equal(out['tag-object-sha'], f.git('rev-parse', plan.tag));
    assert.equal(out.version, plan.version);
    assert.equal(out.channel, plan.channel);
    assert.equal(JSON.parse(out.plan).created, false);
    assert.notEqual(f.run({ ...env, GITHUB_REPOSITORY: 'other/app' }).status, 0);
    assert.notEqual(f.run({ ...env, RELEASE_DRY_RUN: 'false' }).status, 0);
    for (const dry of ['true', 'false']) {
      const push = f.run({ ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: plan.tag,
        GITHUB_SHA: sha, RELEASE_DRY_RUN: dry });
      if (timestamp) assert.notEqual(push.status, 0);
      else assert.equal(push.status, 0, push.stderr);
    }
  });
}
