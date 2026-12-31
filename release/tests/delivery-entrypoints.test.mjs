import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/contract.mjs';
import { previewCompatibilityPlan } from '../src/tags.mjs';
import { envFromInputs } from '../src/delivery/action.mjs';
import { envFromAppleInputs } from '../src/delivery/apple.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DELIVERY_ACTIONS = [
  'release-action',
  'release-assets',
  'release-npm',
  'release-python',
  'release-image',
  'release-worker',
  'release-apple',
];

test('all seven zero-dependency delivery Actions run natively on node24 without setup-node', () => {
  for (const dir of DELIVERY_ACTIONS) {
    const yaml = readFileSync(join(root, dir, 'action.yml'), 'utf8');
    assert.match(yaml, /^runs:\n\s+using: node24\n\s+main: action\.mjs$/m, `${dir}/action.yml must use node24`);
    assert.doesNotMatch(yaml, /actions\/setup-node@/, `${dir}/action.yml must not install setup-node`);
    assert.doesNotMatch(yaml, /\$\{\{\s*github\.action_path/, `${dir}/action.yml must not inline github.action_path`);
    assert.ok(existsSync(join(root, dir, 'action.mjs')), `${dir}/action.mjs must exist`);
  }
});

test('INPUT_* mapping preserves every documented input for delivery and Apple actions', () => {
  const mapped = envFromInputs('image', {
    INPUT_PLAN: '{}',
    INPUT_MANIFEST: '.release/units/app.json',
    INPUT_TAG: 'v1.0.0',
    'INPUT_DRY-RUN': 'true',
    'INPUT_PREFLIGHT-ONLY': 'true',
    'INPUT_GITOPS-SCOPE': 'registry-only',
    'INPUT_GITOPS-TOKEN': 'gtok',
    'INPUT_SOURCE-TOKEN': 'stok',
    INPUT_TOKEN: 'tok',
    'INPUT_RECEIPT-FILE': '/tmp/r.json',
  });
  assert.equal(mapped.RELEASE_TYPE, 'image');
  assert.equal(mapped.RELEASE_IMAGE_PREFLIGHT, 'true');
  assert.equal(mapped.RELEASE_IMAGE_SCOPE, 'registry-only');
  assert.equal(mapped.RELEASE_GITOPS_TOKEN, 'gtok');
  assert.equal(mapped.RELEASE_SOURCE_TOKEN, 'stok');
  assert.equal(mapped.RELEASE_TOKEN, 'tok');
  assert.equal(mapped.RELEASE_RECEIPT_FILE, '/tmp/r.json');

  const apple = envFromAppleInputs({
    INPUT_PLATFORM: 'ios',
    'INPUT_CHANNEL-MODE': 'testflight',
    'INPUT_APPLE-API-KEY': 'K',
    'INPUT_APPLE-API-ISSUER': 'I',
    'INPUT_APPLE-API-PRIVATE-KEY': 'P',
    'INPUT_SOURCE-TOKEN': 'stok',
    INPUT_TOKEN: 'tok',
  });
  assert.equal(apple.APPLE_PLATFORM, 'ios');
  assert.equal(apple.APPLE_CHANNEL_MODE, 'testflight');
  assert.equal(apple.APPLE_API_KEY, 'K');
  assert.equal(apple.APPLE_API_ISSUER, 'I');
  assert.equal(apple.APPLE_API_PRIVATE_KEY, 'P');
  assert.equal(apple.SOURCE_TOKEN, 'stok');
  assert.equal(apple.GH_TOKEN, 'tok');
});

test('release-assets and release-apple node24 entrypoints run end-to-end from INPUT_* environment variables', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'node24-delivery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  const manifestRel = '.release/units/app.json';
  const manifestBytes = JSON.stringify({
    schema: 1, unit: 'app', type: 'assets', branch: 'main', tag_prefix: 'v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview',
    auto_on_main: true, auto_on_release: true, delivery: { preview: { files: ['App.ipa'] }, stable: { files: ['App.ipa'] } },
  });
  writeFileSync(join(cwd, manifestRel), manifestBytes);
  git('add', '.');
  git('commit', '-qm', 'init');
  const sha = git('rev-parse', 'HEAD');
  const plan = {
    schema: 1, kind: 'semantic-release', repository: 'example/app', unit: 'app', type: 'assets',
    channel: 'prerelease', tag: 'v1.0.0-preview.1', version: '1.0.0-preview.1',
    source_sha: sha, manifest_path: manifestRel, manifest_sha: digest(manifestBytes), notes: 'preview',
  };
  writeFileSync(join(cwd, 'App.ipa'), 'ipa-bytes');

  const assetsOut = join(cwd, 'assets-out');
  const assetsReceipt = join(cwd, 'assets-receipt.json');
  writeFileSync(assetsOut, '');
  const assetsRun = spawnSync(process.execPath, [join(root, 'release-assets/action.mjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'example/app',
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: assetsOut,
      INPUT_PLAN: JSON.stringify(plan),
      'INPUT_DRY-RUN': 'true',
      'INPUT_RECEIPT-FILE': assetsReceipt,
    },
  });
  assert.equal(assetsRun.status, 0, assetsRun.stdout + assetsRun.stderr);
  assert.match(readFileSync(assetsOut, 'utf8'), /status=verified/);
  assert.equal(JSON.parse(readFileSync(assetsReceipt, 'utf8')).status, 'verified');

  const appleOut = join(cwd, 'apple-out');
  const appleReceipt = join(cwd, 'apple-receipt.json');
  writeFileSync(appleOut, '');
  const appleRun = spawnSync(process.execPath, [join(root, 'release-apple/action.mjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'example/app',
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: appleOut,
      INPUT_PLATFORM: 'ios',
      INPUT_PLAN: JSON.stringify(plan),
      INPUT_FILES: JSON.stringify([join(cwd, 'App.ipa')]),
      'INPUT_DRY-RUN': 'true',
      'INPUT_RECEIPT-FILE': appleReceipt,
    },
  });
  assert.equal(appleRun.status, 0, appleRun.stdout + appleRun.stderr);
  assert.match(readFileSync(appleOut, 'utf8'), /status=verified/);
  assert.match(readFileSync(appleOut, 'utf8'), /target=testflight/);
  assert.equal(JSON.parse(readFileSync(appleReceipt, 'utf8')).kind, 'release-apple');
});

test('workflow_dispatch dry-run resolves a historical tag when GITHUB_SHA is a later branch commit', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'node24-dispatch-tag-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  const manifestRel = '.release/units/app.json';
  const manifestV1 = JSON.stringify({
    schema: 1, unit: 'app', type: 'assets', branch: 'main', tag_prefix: 'v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview',
    auto_on_main: false, auto_on_release: true, delivery: { stable: { files: ['app.bin'] } },
  });
  writeFileSync(join(cwd, manifestRel), manifestV1);
  writeFileSync(join(cwd, 'app.bin'), 'v1-bytes');
  git('add', '.');
  git('commit', '-qm', 'feat: initial release');
  const taggedSha = git('rev-parse', 'HEAD');
  const tagPlan = {
    schema: 1, kind: 'semantic-release', repository: 'example/app', unit: 'app', type: 'assets',
    channel: 'stable', tag: 'v1.0.0', version: '1.0.0',
    source_sha: taggedSha, manifest_path: manifestRel, manifest_sha: digest(manifestV1), notes: 'v1.0.0',
  };
  git('tag', '-a', 'v1.0.0', '-m', JSON.stringify(tagPlan));
  git('update-ref', 'refs/remotes/origin/release', taggedSha);

  // Advance main past the tagged commit (including a manifest change) so GITHUB_SHA differs from taggedSha.
  const manifestV2 = JSON.stringify({ ...JSON.parse(manifestV1), auto_on_main: true });
  writeFileSync(join(cwd, manifestRel), manifestV2);
  git('add', '.');
  git('commit', '-qm', 'chore: advance main');
  const laterBranchSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', laterBranchSha);

  // Workflow checks out ref: inputs.tag while GITHUB_SHA remains laterBranchSha.
  git('checkout', '-q', 'v1.0.0');
  const out = join(cwd, 'dispatch-out');
  const receipt = join(cwd, 'dispatch-receipt.json');
  writeFileSync(out, '');
  const run = spawnSync(process.execPath, [join(root, 'release-assets/action.mjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main',
      GITHUB_REPOSITORY: 'example/app',
      GITHUB_SHA: laterBranchSha,
      GITHUB_OUTPUT: out,
      INPUT_MANIFEST: manifestRel,
      INPUT_TAG: 'v1.0.0',
      'INPUT_DRY-RUN': 'true',
      'INPUT_RECEIPT-FILE': receipt,
    },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(readFileSync(out, 'utf8'), /status=verified/);
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).source_sha, taggedSha);

  // Live publication from workflow_dispatch must still fail closed.
  const live = spawnSync(process.execPath, [join(root, 'release-assets/action.mjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main',
      GITHUB_REPOSITORY: 'example/app',
      GITHUB_SHA: laterBranchSha,
      INPUT_MANIFEST: manifestRel,
      INPUT_TAG: 'v1.0.0',
      'INPUT_DRY-RUN': 'false',
    },
  });
  assert.notEqual(live.status, 0);
});

test('workflow_dispatch dry-run inspects timestamp compatibility preview tags and fails closed on drift or live publish', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'node24-dispatch-ts-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  const manifestRel = '.release/units/app.json';
  const manifestBytes = JSON.stringify({
    schema: 1, unit: 'app', type: 'assets', branch: 'main', tag_prefix: 'v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview',
    preview_tag_compatibility: 'timestamp', auto_on_main: true, auto_on_release: false,
    delivery: { preview: { files: ['app.bin'] } },
  });
  writeFileSync(join(cwd, manifestRel), manifestBytes);
  writeFileSync(join(cwd, 'app.bin'), 'preview-bytes');
  git('add', '.');
  git('commit', '-qm', 'feat: preview build');
  const taggedSha = git('rev-parse', 'HEAD');
  const commitTime = git('log', '-1', '--format=%ct', taggedSha);
  const compatPlan = previewCompatibilityPlan({
    schema: 1, repository: 'example/app', unit: 'app', type: 'assets',
    channel: 'prerelease', tag: 'v1.0.0-preview.1', version: '1.0.0-preview.1',
    source_sha: taggedSha, manifest_path: manifestRel, manifest_sha: digest(manifestBytes), notes: 'preview',
  }, commitTime);
  git('tag', '-a', compatPlan.tag, '-m', JSON.stringify(compatPlan));

  writeFileSync(join(cwd, 'README.md'), 'later commit\n');
  git('add', '.');
  git('commit', '-qm', 'docs: advance main');
  const laterSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', compatPlan.tag);

  const runDispatch = extraEnv => spawnSync(process.execPath, [join(root, 'release-assets/action.mjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main',
      GITHUB_REPOSITORY: 'example/app',
      GITHUB_SHA: laterSha,
      INPUT_MANIFEST: manifestRel,
      INPUT_TAG: compatPlan.tag,
      'INPUT_DRY-RUN': 'true',
      ...extraEnv,
    },
  });

  // Fails before origin/main ancestry is established.
  assert.notEqual(runDispatch({}).status, 0);

  git('update-ref', 'refs/remotes/origin/main', laterSha);
  const out = join(cwd, 'ts-out');
  const receipt = join(cwd, 'ts-receipt.json');
  writeFileSync(out, '');
  const ok = runDispatch({ GITHUB_OUTPUT: out, 'INPUT_RECEIPT-FILE': receipt });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(readFileSync(out, 'utf8'), /status=verified/);
  const parsedReceipt = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(parsedReceipt.channel, 'timestamp');
  assert.equal(parsedReceipt.source_sha, taggedSha);

  // Wrong repository or dry-run=false must fail closed.
  assert.notEqual(runDispatch({ GITHUB_REPOSITORY: 'other/app' }).status, 0);
  assert.notEqual(runDispatch({ 'INPUT_DRY-RUN': 'false' }).status, 0);
});
