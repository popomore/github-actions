import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { selectChanges } from './selector.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const ciConfig = '.github/change-scope.json';
const manifestDirectory = '.release/units';
const both = ['ubuntu-latest', 'macos-15'];

function fixture(t, { preview = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'change-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, content = 'changed\n') => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const writeJson = (path, value) => write(path, JSON.stringify(value));
  const commit = message => {
    git('add', '-A');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');

  writeJson(ciConfig, {
    schema: 1,
    ignore: ['docs/**', '**/*.md'],
    shared: ['shared/**'],
    targets: { 'ubuntu-latest': ['web/**', 'cli/**'], 'macos-15': ['desktop/**'] },
  });
  for (const unit of ['cli', 'desktop', 'web']) {
    writeJson(`${manifestDirectory}/${unit}.json`, {
      schema: 1,
      unit,
      versioning: 'semantic-release',
      branch: 'main',
      tag_prefix: `${unit}-v`,
      auto_on_main: unit !== 'cli',
      paths: [`${unit}/**`, 'shared/**'],
      ignore: ['**/*.md'],
      ...(unit === 'web' && preview ? { prerelease: 'preview' } : {}),
    });
    write(`${unit}/app.txt`, 'original\n');
  }
  const initial = commit('chore: set up fixture');
  for (const unit of ['desktop', 'web']) git('tag', `${unit}-v1.0.0`);
  function select(eventName, event, overrides = {}) {
    return selectChanges({
      cwd, ciConfig, manifestDirectory, sourceSha: git('rev-parse', 'HEAD'), eventName, event, ...overrides,
    });
  }
  function push(before, ref = 'refs/heads/main') {
    return select('push', { before, after: git('rev-parse', 'HEAD'), ref });
  }
  return { cwd, git, initial, write, writeJson, commit, select, push };
}

test('PR selection uses the whole topic diff against its merge base', t => {
  const f = fixture(t);
  f.git('switch', '-c', 'topic');
  f.write('web/first commit.txt');
  f.commit('feat: edit web first');
  f.write('README.md');
  const head = f.commit('docs: edit readme in the last commit');
  f.git('switch', 'main');
  f.write('desktop/app.txt');
  const base = f.commit('feat: edit target branch independently');
  f.git('merge', '--no-ff', 'topic');
  const result = f.select('pull_request', { pull_request: { base: { sha: base }, head: { sha: head } } });
  assert.deepEqual(result.ci, ['ubuntu-latest']);
  assert.deepEqual(result.release, []);
});

test('a push selects only affected automatic units and preserves both sides of a rename', t => {
  const f = fixture(t);
  const oldPath = join(f.cwd, 'web', 'app.txt');
  const newPath = join(f.cwd, 'desktop', 'renamed\tapp.txt');
  renameSync(oldPath, newPath);
  f.write('cli/app.txt');
  f.commit('feat: move web file and update manual unit');
  const result = f.push(f.initial);
  assert.deepEqual(result.ci, both);
  assert.deepEqual(result.release, ['desktop', 'web']);
  assert.deepEqual(result.excluded, ['cli']);
  assert.deepEqual(f.push(f.initial, 'refs/heads/topic').release, []);
  assert.deepEqual(f.push(f.initial, 'refs/tags/web-v1.0.1').release, []);
});

test('documentation skips both families when there is no unreleased code', t => {
  const f = fixture(t);
  f.write('README.md');
  f.write('web/README.md');
  f.commit('docs: update readmes');
  assert.deepEqual(f.push(f.initial).ci, []);
  assert.deepEqual(f.push(f.initial).release, []);
});

test('shared and unclassified inputs widen CI, and shared code selects both eligible releases', t => {
  const f = fixture(t);
  f.write('workflow-tool');
  const unknown = f.commit('ci: add new build input');
  assert.deepEqual(f.push(f.initial).ci, both);
  assert.deepEqual(f.push(f.initial).release, []);
  f.write('shared/tool');
  f.commit('fix: update shared input');
  assert.deepEqual(f.push(unknown).ci, both);
  assert.deepEqual(f.push(unknown).release, ['desktop', 'web']);
});

test('relative CI config paths select every target when only the config changes', t => {
  const f = fixture(t);
  f.writeJson(ciConfig, {
    schema: 1,
    targets: { 'ubuntu-latest': ['**'], 'macos-15': ['desktop/**'] },
  });
  const after = f.commit('ci: update target rules');
  const event = { before: f.initial, after, ref: 'refs/heads/main' };
  for (const prefix of ['./', '././', './/']) {
    assert.deepEqual(f.select('push', event, { ciConfig: prefix + ciConfig }).ci, both);
  }
});

test('relative manifest paths select a release unit for current and pending manifest changes', t => {
  const f = fixture(t);
  const path = `${manifestDirectory}/web.json`;
  const manifest = { manifest: `./${path}`, manifestDirectory: undefined };
  f.write(path, readFileSync(join(f.cwd, path), 'utf8') + '\n');
  const changed = f.commit('chore: update web manifest');
  const ref = 'refs/heads/main';
  assert.deepEqual(f.select('push', { before: f.initial, after: changed, ref }, manifest).release, ['web']);

  f.write('README.md');
  const docs = f.commit('docs: update readme');
  assert.deepEqual(f.select('push', { before: changed, after: docs, ref }, manifest).release, ['web']);
});

test('release planning covers pending changes within or before a later push', t => {
  const f = fixture(t);
  f.write('web/app.txt');
  f.commit('feat: update web');
  f.git('checkout', f.initial, '--', 'web/app.txt');
  const reverted = f.commit('revert: restore previous content');
  assert.deepEqual(f.push(f.initial).ci, []);
  assert.deepEqual(f.push(f.initial).release, ['web']);

  f.write('README.md');
  const docs = f.commit('docs: update readme after the code push');
  assert.deepEqual(f.push(reverted).release, ['web']);

  f.git('tag', 'web-v1.1.0', reverted);
  assert.deepEqual(f.push(reverted).release, []);
  assert.deepEqual(f.push(docs).release, []);
});

test('release scope uses the highest reachable recorded Preview tag in its channel', t => {
  const f = fixture(t, { preview: true });
  f.write('web/app.txt');
  const changed = f.commit('feat: update web');
  const tag = 'web-v1.1.0-preview.10';
  f.git('tag', '-a', tag, '-m', JSON.stringify({ kind: 'semantic-release', channel: 'prerelease', tag, unit: 'web' }));
  f.write('README.md');
  f.commit('docs: update after preview');
  const older = 'web-v1.1.0-preview.9';
  f.git('tag', '-a', older, f.initial, '-m', JSON.stringify({ kind: 'semantic-release', channel: 'prerelease', tag: older, unit: 'web' }));
  assert.deepEqual(f.push(changed).release, []);
});

test('manual dispatch includes manually released units and missing push history expands the scope', t => {
  const f = fixture(t);
  const manual = f.select('workflow_dispatch', {});
  assert.deepEqual(manual.ci, both);
  assert.deepEqual(manual.release, ['cli', 'desktop', 'web']);
  for (const before of ['0'.repeat(40), '2'.repeat(40)]) {
    const result = f.push(before);
    assert.deepEqual(result.ci, both);
    assert.deepEqual(result.release, ['desktop', 'web']);
  }
});

test('the GitHub Action reads committed policy and emits JSON outputs for consumers', t => {
  const f = fixture(t);
  f.write('web/app.txt');
  const head = f.commit('fix: update web');
  f.write(ciConfig, 'uncommitted invalid policy');
  const output = join(f.cwd, 'output');
  const summary = join(f.cwd, 'summary');
  const event = join(f.cwd, 'event.json');
  f.writeJson('event.json', { before: f.initial, after: head, ref: 'refs/heads/main' });
  execFileSync(process.execPath, [join(repo, 'change-scope/action.mjs')], {
    cwd: repo,
    env: {
      ...process.env,
      GITHUB_WORKSPACE: f.cwd,
      GITHUB_SHA: head,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      'INPUT_CI-CONFIG': ciConfig,
      'INPUT_MANIFEST-DIRECTORY': manifestDirectory,
    },
  });
  assert.equal(readFileSync(output, 'utf8'), 'ci=["ubuntu-latest"]\nrelease=["web"]\nexclude-units=["cli","desktop"]\n');
  assert.match(readFileSync(summary, 'utf8'), /Release: `web`/);
});

test('invalid committed policy and a mismatched checkout fail selection', t => {
  const f = fixture(t);
  assert.throws(() => f.select('workflow_dispatch', {}, { sourceSha: 'a'.repeat(40) }), /Checkout differs/);
  for (const prefix of ['/', './.github/../']) {
    assert.throws(() => f.select('workflow_dispatch', {}, { ciConfig: prefix + ciConfig }), /Invalid repository path/);
    assert.throws(() => f.select('workflow_dispatch', {}, {
      manifest: `${prefix}${manifestDirectory}/web.json`,
      manifestDirectory: undefined,
    }), /Invalid repository path/);
  }
  f.writeJson(ciConfig, { schema: 1, targets: { linux: [] } });
  f.commit('test: invalid CI rule');
  assert.throws(() => f.select('workflow_dispatch', {}), /nonempty paths/);
});

test('channels units with auto_on_main false and auto_on_release true are selected on main push when unit paths change', t => {
  const f = fixture(t);
  f.writeJson(`${manifestDirectory}/studio.json`, {
    schema: 1,
    unit: 'studio',
    type: 'image',
    branch: 'main',
    flow: 'channels',
    prerelease: 'preview',
    auto_on_main: false,
    auto_on_release: true,
    versioning: 'semantic-release',
    tag_prefix: 'studio-v',
    paths: ['studio/**'],
  });
  f.writeJson(`${manifestDirectory}/manual-channels.json`, {
    schema: 1,
    unit: 'manual-channels',
    type: 'image',
    branch: 'main',
    flow: 'channels',
    prerelease: 'preview',
    auto_on_main: false,
    auto_on_release: false,
    versioning: 'semantic-release',
    tag_prefix: 'manual-v',
    paths: ['manual/**'],
  });
  const tagged = f.commit('chore: add channel units');
  f.git('tag', '-a', 'studio-v1.0.0', tagged, '-m', 'stable');
  f.write('studio/app.ts');
  f.write('manual/app.ts');
  const changed = f.commit('feat: update studio and manual');
  assert.deepEqual(f.push(tagged).release, ['studio']);
  f.git('tag', '-a', 'studio-v1.1.0', changed, '-m', 'stable');
  f.write('README.md');
  f.commit('docs: update readme');
  assert.deepEqual(f.push(changed).release, []);
});

test('supports PR files API fast path, target-level ignore overrides, inline ci-config-json, and exclude-units routing', async t => {
  const { changedPathsFromGitHubApi, selectChanges } = await import('./selector.mjs');
  const f = fixture(t);
  const head = f.git('rev-parse', 'HEAD');
  // 1. PR files API fast path (handles renames and falls back on >= 300 files or HTTP error)
  const apiPaths = await changedPathsFromGitHubApi({
    repository: 'fixture/repo',
    prNumber: 7,
    token: 'tok',
    fetchImpl: async () => new Response(JSON.stringify([
      { filename: 'site/guide.md', previous_filename: 'docs/old.md' },
    ])),
  });
  assert.deepEqual(apiPaths, ['site/guide.md', 'docs/old.md']);
  assert.equal(await changedPathsFromGitHubApi({
    repository: 'fixture/repo',
    prNumber: 7,
    token: 'tok',
    fetchImpl: async () => new Response('{}', { status: 500 }),
  }), null);
  // 2. Inline ci-config-json + object target overriding top-level ignore
  const inlinePolicy = JSON.stringify({
    schema: 1,
    ignore: ['**/*.md'],
    targets: {
      site: { paths: ['site/**'], ignore: ['site/drafts/**'] },
      web: ['web/**'],
    },
  });
  const selected = selectChanges({
    cwd: f.cwd,
    sourceSha: head,
    eventName: 'pull_request',
    event: { pull_request: { base: { sha: f.initial }, head: { sha: head } } },
    ciConfigJson: inlinePolicy,
    apiPaths,
  });
  assert.deepEqual(selected.ci, ['site']);
  assert.equal(selected.reason, 'GitHub PR files API');
  const draftOnly = selectChanges({
    cwd: f.cwd,
    sourceSha: head,
    eventName: 'pull_request',
    event: { pull_request: { base: { sha: f.initial }, head: { sha: head } } },
    ciConfigJson: inlinePolicy,
    apiPaths: ['site/drafts/wip.md'],
  });
  assert.deepEqual(draftOnly.ci, []);
  // 3. exclude-units reserves separately gated units
  const routed = selectChanges({
    cwd: f.cwd,
    sourceSha: head,
    eventName: 'workflow_dispatch',
    event: {},
    manifestDirectory,
    excludeUnits: '["web"]',
  });
  assert.ok(!routed.release.includes('web'));
  assert.ok(routed.excluded.includes('web'));
  assert.throws(() => selectChanges({
    cwd: f.cwd,
    sourceSha: head,
    eventName: 'workflow_dispatch',
    event: {},
    manifestDirectory,
    excludeUnits: '["unknown"]',
  }), /Unknown reserved release unit/);
});
