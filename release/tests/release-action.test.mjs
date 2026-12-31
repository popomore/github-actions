import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/contract.mjs';
import { deliver } from '../src/delivery/action.mjs';
import { majorTagForPlan, findHigherStableTag, publishMajorTag } from '../src/delivery/action-release.mjs';
import { planUnit } from '../src/planner.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function git(cwd, ...args) {
  return execFileSync('git', [
    '-c', 'commit.gpgsign=false',
    '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid',
    ...args,
  ], { cwd, encoding: 'utf8' }).trim();
}

function createRepo(t, unitOverride = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-action-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, 'init', '-q', '-b', 'main');
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  const manifestRel = '.release/units/actions.json';
  const manifest = {
    schema: 1,
    unit: 'actions',
    type: 'action',
    branch: 'main',
    tag_prefix: 'v',
    versioning: 'semantic-release',
    flow: 'channels',
    prerelease: 'preview',
    auto_on_main: false,
    auto_on_release: false,
    paths: ['**'],
    ignore: ['**/*.md'],
    delivery: {
      preview: { major_tag: false, publish_release: true },
      stable: { major_tag: true, publish_release: true },
    },
    ...unitOverride,
  };
  const manifestBytes = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(cwd, manifestRel), manifestBytes);
  writeFileSync(join(cwd, 'index.mjs'), 'export const ok = true;\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'feat: initial action release');
  const sha = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', sha);
  git(cwd, 'update-ref', 'refs/remotes/origin/release', sha);
  return { cwd, sha, manifestRel, manifestBytes, manifest };
}

function makePlan({ sha, manifestRel, manifestBytes, tag = 'v1.0.0', version = '1.0.0', channel = 'stable' }) {
  return {
    schema: 1,
    kind: 'semantic-release',
    repository: 'example/actions',
    unit: 'actions',
    type: 'action',
    channel,
    tag,
    version,
    source_sha: sha,
    manifest_path: manifestRel,
    manifest_sha: digest(manifestBytes),
    notes: `Release ${tag}`,
  };
}

function createFakeGitHub({ initialRefs = {}, initialTags = {} } = {}) {
  const refs = new Map(Object.entries(initialRefs));
  const tags = new Map(Object.entries(initialTags));
  const calls = [];
  let seq = 1;
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path, body });
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

    const matchingRefMatch = /\/repos\/[^/]+\/[^/]+\/git\/matching-refs\/tags\/([^/]+)$/.exec(path);
    if (matchingRefMatch && method === 'GET') {
      const prefix = decodeURIComponent(matchingRefMatch[1]);
      const matched = [...refs.entries()]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, object]) => ({ ref: `refs/tags/${name}`, object }));
      return json(200, matched);
    }
    const refMatch = /\/repos\/[^/]+\/[^/]+\/git\/ref\/tags\/([^/]+)$/.exec(path);
    if (refMatch && method === 'GET') {
      const name = decodeURIComponent(refMatch[1]);
      if (!refs.has(name)) return json(404, { message: 'Not Found' });
      return json(200, { ref: `refs/tags/${name}`, object: refs.get(name) });
    }
    const patchRefMatch = /\/repos\/[^/]+\/[^/]+\/git\/refs\/tags\/([^/]+)$/.exec(path);
    if (patchRefMatch && method === 'PATCH') {
      const name = decodeURIComponent(patchRefMatch[1]);
      refs.set(name, { type: 'tag', sha: body.sha });
      return json(200, { ref: `refs/tags/${name}`, object: refs.get(name) });
    }
    if (/\/repos\/[^/]+\/[^/]+\/git\/refs$/.test(path) && method === 'POST') {
      const name = body.ref.replace(/^refs\/tags\//, '');
      if (refs.has(name)) return json(422, { message: 'Reference already exists' });
      refs.set(name, { type: 'tag', sha: body.sha });
      return json(201, { ref: body.ref, object: refs.get(name) });
    }
    if (/\/repos\/[^/]+\/[^/]+\/git\/tags$/.test(path) && method === 'POST') {
      const sha = String(seq++).padStart(40, 'a');
      tags.set(sha, { sha, tag: body.tag, message: body.message, object: { type: body.type, sha: body.object } });
      return json(201, tags.get(sha));
    }
    const getTagMatch = /\/repos\/[^/]+\/[^/]+\/git\/tags\/([a-f0-9]{40})$/.exec(path);
    if (getTagMatch && method === 'GET') {
      const obj = tags.get(getTagMatch[1]);
      if (!obj) return json(404, { message: 'Not Found' });
      return json(200, obj);
    }
    return json(500, { message: `Unhandled ${method} ${path}` });
  };
  return { fetchImpl, refs, tags, calls };
}

test('majorTagForPlan derives floating major tags and rejects preview writes', () => {
  assert.deepEqual(
    majorTagForPlan({ tag: 'v1.2.3', version: '1.2.3' }, 'v'),
    { majorTag: 'v1', major: 1, minor: 2, patch: 3, channel: 'stable' },
  );
  assert.deepEqual(
    majorTagForPlan({ tag: 'meta-v2.0.1', version: '2.0.1' }, 'meta-v'),
    { majorTag: 'meta-v2', major: 2, minor: 0, patch: 1, channel: 'stable' },
  );
  assert.equal(majorTagForPlan({ tag: 'v1.0.0-preview.1', version: '1.0.0-preview.1' }, 'v').channel, 'prerelease');
});

test('publishMajorTag creates, updates, stays idempotent, and skips older backports', async t => {
  const { cwd, sha, manifestRel, manifestBytes } = createRepo(t);
  const plan = makePlan({ sha, manifestRel, manifestBytes, tag: 'v1.0.0', version: '1.0.0' });

  // Preview rejected
  await assert.rejects(
    () => publishMajorTag({ plan: makePlan({ sha, manifestRel, manifestBytes, tag: 'v1.0.0-preview.1', version: '1.0.0-preview.1', channel: 'prerelease' }), cwd, token: 'tok', dryRun: true }),
    /Preview cannot update a floating major Action tag/,
  );

  // Dry run verifies without touching remote
  const dry = await publishMajorTag({ plan, cwd, token: 'tok', dryRun: true, fetchImpl: () => { throw new Error('must not fetch'); } });
  assert.equal(dry.major_tag, 'v1');
  assert.equal(dry.major_tag_status, 'verified');

  // Create new floating major tag v1
  const api = createFakeGitHub();
  const created = await publishMajorTag({ plan, cwd, token: 'tok', dryRun: false, fetchImpl: api.fetchImpl });
  assert.equal(created.major_tag, 'v1');
  assert.equal(created.major_tag_status, 'created');
  assert.ok(api.refs.has('v1'));

  // Re-running same plan is idempotent (unchanged, no POST/PATCH)
  const beforeCalls = api.calls.length;
  const unchanged = await publishMajorTag({ plan, cwd, token: 'tok', dryRun: false, fetchImpl: api.fetchImpl });
  assert.equal(unchanged.major_tag_status, 'unchanged');
  assert.equal(api.calls.slice(beforeCalls).filter(c => c.method !== 'GET').length, 0);

  // Updating v1 to v1.1.0 patches ref with force: true
  const plan110 = makePlan({ sha, manifestRel, manifestBytes, tag: 'v1.1.0', version: '1.1.0' });
  const updated = await publishMajorTag({ plan: plan110, cwd, token: 'tok', dryRun: false, fetchImpl: api.fetchImpl });
  assert.equal(updated.major_tag_status, 'updated');
  const patchCall = api.calls.find(c => c.method === 'PATCH');
  assert.equal(patchCall.body.force, true);

  // Out-of-order older run (local git lacks v1.1.0, but remote v1 alias already targets v1.1.0) must NOT downgrade remote v1
  const beforeOutOfOrder = api.calls.length;
  const staleAliasGuard = await publishMajorTag({ plan, cwd, token: 'tok', dryRun: false, fetchImpl: api.fetchImpl });
  assert.equal(staleAliasGuard.major_tag_status, 'skipped-older');
  assert.equal(staleAliasGuard.higher_tag, 'v1.1.0');
  assert.equal(api.calls.slice(beforeOutOfOrder).filter(c => c.method !== 'GET').length, 0);

  // Out-of-order older run when remote matching-refs already contains a newer v1.2.0 tag must also skip without writing
  const apiWithRemoteTag = createFakeGitHub({
    initialRefs: { 'v1.2.0': { type: 'tag', sha: 'b'.repeat(40) } },
  });
  const staleRemoteTagGuard = await publishMajorTag({ plan, cwd, token: 'tok', dryRun: false, fetchImpl: apiWithRemoteTag.fetchImpl });
  assert.equal(staleRemoteTagGuard.major_tag_status, 'skipped-older');
  assert.equal(staleRemoteTagGuard.higher_tag, 'v1.2.0');
  assert.equal(apiWithRemoteTag.calls.filter(c => c.method !== 'GET').length, 0);

  // Backport v1.0.1 when v1.1.0 already exists in git skips moving v1 backwards (and ignores v1.2.0-preview.1)
  git(cwd, 'tag', '-a', 'v1.1.0', sha, '-m', 'stable');
  git(cwd, 'tag', '-a', 'v1.2.0-preview.1', sha, '-m', 'preview');
  assert.equal(findHigherStableTag({ cwd, tagPrefix: 'v', major: 1, minor: 0, patch: 1 }), 'v1.1.0');
  assert.equal(findHigherStableTag({ cwd, tagPrefix: 'v', major: 1, minor: 1, patch: 0 }), '');
  const backport = await publishMajorTag({
    plan: makePlan({ sha, manifestRel, manifestBytes, tag: 'v1.0.1', version: '1.0.1' }),
    cwd,
    token: 'tok',
    dryRun: false,
    fetchImpl: () => { throw new Error('backport must not write'); },
  });
  assert.equal(backport.major_tag_status, 'skipped-older');
  assert.equal(backport.higher_tag, 'v1.1.0');
});

test('deliver action enforces preview major_tag prohibition and runs end-to-end via release-action/action.mjs', async t => {
  const bad = createRepo(t, { delivery: { preview: { major_tag: true }, stable: { major_tag: true } } });
  const badPlan = makePlan({ sha: bad.sha, manifestRel: bad.manifestRel, manifestBytes: bad.manifestBytes, tag: 'v1.0.0-preview.1', version: '1.0.0-preview.1', channel: 'prerelease' });
  await assert.rejects(
    () => deliver({ type: 'action', plan: badPlan, dryRun: true, cwd: bad.cwd, env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'example/actions', GITHUB_SHA: bad.sha } }),
    /Preview cannot update a floating major Action tag/,
  );

  // Full live flow with annotated tag resolution + fake GitHub API
  const repo = createRepo(t);
  const plan = makePlan({ sha: repo.sha, manifestRel: repo.manifestRel, manifestBytes: repo.manifestBytes, tag: 'v1.0.0', version: '1.0.0' });
  git(repo.cwd, 'tag', '-a', 'v1.0.0', repo.sha, '-m', JSON.stringify(plan));
  const tagObjectSha = git(repo.cwd, 'rev-parse', 'refs/tags/v1.0.0');

  const api = createFakeGitHub({
    initialRefs: { 'v1.0.0': { type: 'tag', sha: tagObjectSha } },
    initialTags: { [tagObjectSha]: { sha: tagObjectSha, tag: 'v1.0.0', message: JSON.stringify(plan), object: { type: 'commit', sha: repo.sha } } },
  });
  let releasedTag = '';
  const result = await deliver({
    type: 'action',
    manifest: repo.manifestRel,
    tag: 'v1.0.0',
    dryRun: false,
    token: 'tok',
    sourceToken: 'tok',
    cwd: repo.cwd,
    env: {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF_NAME: 'v1.0.0',
      GITHUB_REF: 'refs/tags/v1.0.0',
      GITHUB_REPOSITORY: 'example/actions',
      GITHUB_SHA: repo.sha,
    },
    fetchImpl: api.fetchImpl,
    publishers: {
      assets: async ({ plan: p, files }) => {
        releasedTag = p.tag;
        assert.deepEqual(files, []);
        return { repository: p.repository, url: `https://example.invalid/releases/${p.tag}`, release_id: 42, draft: false };
      },
    },
  });
  assert.equal(result.status, 'published');
  assert.equal(releasedTag, 'v1.0.0');
  assert.equal(result.target.major_tag, 'v1');
  assert.equal(result.target.major_tag_status, 'created');
  assert.equal(result.target.url, 'https://example.invalid/releases/v1.0.0');

  // Verify node24 CLI entrypoint emits major-tag outputs
  const outFile = join(repo.cwd, 'gh-output');
  const receiptFile = join(repo.cwd, 'action-receipt.json');
  writeFileSync(outFile, '');
  const run = spawnSync(process.execPath, [join(root, 'release-action/action.mjs')], {
    cwd: repo.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REPOSITORY: 'example/actions',
      GITHUB_SHA: repo.sha,
      GITHUB_OUTPUT: outFile,
      INPUT_MANIFEST: repo.manifestRel,
      INPUT_TAG: 'v1.0.0',
      'INPUT_DRY-RUN': 'true',
      'INPUT_RECEIPT-FILE': receiptFile,
    },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const outputs = readFileSync(outFile, 'utf8');
  assert.match(outputs, /status=verified/);
  assert.match(outputs, /major-tag=v1/);
  assert.match(outputs, /major-tag-status=verified/);

  // Verify planner ignores the action-major-alias annotated tag v1 on next release
  git(repo.cwd, 'tag', '-a', 'v1', repo.sha, '-m', JSON.stringify({ schema: 1, kind: 'action-major-alias', major_tag: 'v1', target_tag: 'v1.0.0', source_sha: repo.sha }));
  writeFileSync(join(repo.cwd, 'index.mjs'), 'export const ok = 2;\n');
  git(repo.cwd, 'add', 'index.mjs');
  git(repo.cwd, 'commit', '-qm', 'fix: patch action behavior');
  const nextSha = git(repo.cwd, 'rev-parse', 'HEAD');
  const planned = await planUnit({ cwd: repo.cwd, manifestPath: repo.manifestRel, sourceSha: nextSha, repository: 'example/actions', preview: false });
  assert.equal(planned.tag, 'v1.0.1');
  assert.equal(planned.version, '1.0.1');
});
