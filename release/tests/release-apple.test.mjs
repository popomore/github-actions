import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAppleTarget, runAppleDelivery, uploadToAppStoreConnect, notarizeAndStaple } from '../src/delivery/apple.mjs';
import { digest } from '../src/contract.mjs';

test('resolveAppleTarget maps preview and stable channels per Apple dual-channel standard', () => {
  assert.deepEqual(resolveAppleTarget('macos', 'prerelease'), { channel: 'preview', target: 'testflight' });
  assert.deepEqual(resolveAppleTarget('ios', 'prerelease'), { channel: 'preview', target: 'testflight' });
  assert.deepEqual(resolveAppleTarget('ios', 'stable'), { channel: 'stable', target: 'app-store' });
  assert.deepEqual(resolveAppleTarget('macos', 'stable'), { channel: 'stable', target: 'github-release' });
  assert.deepEqual(resolveAppleTarget('macos', 'prerelease', 'github-release'), { channel: 'preview', target: 'github-release' });
  assert.throws(() => resolveAppleTarget('ios', 'stable', 'github-release'), /cannot target github-release/);
  assert.throws(() => resolveAppleTarget('tvos', 'stable'), /Unsupported Apple platform/);
});

test('uploadToAppStoreConnect validates extension and invokes xcrun altool with disposable key', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-apple-asc-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ipa = join(dir, 'App.ipa');
  const pkg = join(dir, 'App.pkg');
  writeFileSync(ipa, 'fake-ipa');
  writeFileSync(pkg, 'fake-pkg');
  const creds = { key: 'KEY123', issuer: 'ISSUER456', privateKey: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----' };

  const calls = [];
  const fakeExec = (cmd, args, opts) => {
    calls.push({ cmd, args, keyDir: opts.env.API_PRIVATE_KEYS_DIR });
  };
  const res = uploadToAppStoreConnect([ipa], 'ios', 'testflight', creds, fakeExec);
  assert.equal(res.uploaded, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'xcrun');
  assert.deepEqual(calls[0].args.slice(0, 6), ['altool', '--upload-app', '--type', 'ios', '--file', ipa]);

  assert.throws(() => uploadToAppStoreConnect([pkg], 'ios', 'testflight', creds, fakeExec), /requires an \.ipa/);
  assert.throws(() => uploadToAppStoreConnect([ipa], 'macos', 'testflight', creds, fakeExec), /requires a \.pkg/);
  assert.throws(() => uploadToAppStoreConnect([ipa], 'ios', 'testflight', { key: '', issuer: '', privateKey: '' }, fakeExec), /API credentials/);
});

test('notarizeAndStaple submits, staples, and validates macOS dmg while skipping stapler for zip', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-apple-notary-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dmg = join(dir, 'App.dmg');
  const zip = join(dir, 'App.zip');
  writeFileSync(dmg, 'fake-dmg');
  writeFileSync(zip, 'fake-zip');
  const creds = { key: 'KEY123', issuer: 'ISSUER456', privateKey: 'KEYDATA' };
  const calls = [];
  notarizeAndStaple(dmg, creds, (cmd, args) => calls.push([cmd, args[0], args[1]]));
  assert.deepEqual(calls, [
    ['xcrun', 'notarytool', 'submit'],
    ['xcrun', 'stapler', 'staple'],
    ['xcrun', 'stapler', 'validate'],
  ]);
  const zipCalls = [];
  const zipRes = notarizeAndStaple(zip, creds, (cmd, args) => zipCalls.push([cmd, args[0], args[1]]));
  assert.equal(zipRes.stapled, false);
  assert.deepEqual(zipCalls, [['xcrun', 'notarytool', 'submit']]);
});

test('runAppleDelivery dry-run verifies iOS preview plan and writes schema-1 receipt without uploading', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-apple-repo-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, '.release/units'), { recursive: true });
  const manifestRel = '.release/units/app.json';
  const manifestBytes = JSON.stringify({
    schema: 1, unit: 'app', type: 'assets', branch: 'main', tag_prefix: 'v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview',
    auto_on_main: true, auto_on_release: true, delivery: { preview: {}, stable: {} },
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
  const ipa = join(cwd, 'App.ipa');
  const dmg = join(cwd, 'App.dmg');
  writeFileSync(ipa, 'fake-ipa');
  writeFileSync(dmg, 'fake-dmg');
  const receiptFile = join(cwd, 'receipt.json');
  const result = await runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha,
    APPLE_PLATFORM: 'ios',
    APPLE_PLAN: JSON.stringify(plan),
    APPLE_FILES: JSON.stringify([ipa]),
    APPLE_DRY_RUN: 'true',
    APPLE_RECEIPT_FILE: receiptFile,
  }, cwd);
  assert.equal(result.status, 'verified');
  assert.equal(result.channel, 'preview');
  assert.equal(result.target, 'testflight');
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  assert.equal(receipt.kind, 'release-apple');
  assert.equal(receipt.target, 'testflight');

  // Dry-run rejects wrong package format or missing files for App Store targets.
  await assert.rejects(() => runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha,
    APPLE_PLATFORM: 'macos',
    APPLE_PLAN: JSON.stringify(plan),
    APPLE_FILES: JSON.stringify([dmg]),
    APPLE_DRY_RUN: 'true',
  }, cwd), /requires a \.pkg installer/);
  await assert.rejects(() => runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha,
    APPLE_PLATFORM: 'ios',
    APPLE_PLAN: JSON.stringify(plan),
    APPLE_DRY_RUN: 'true',
  }, cwd), /requires exactly one package file/);

  // Dry-run validates source unit delivery policy for the selected channel.
  const missingPolicyPlan = { ...plan, channel: 'stable', tag: 'v1.0.0', version: '1.0.0' };
  const noStableManifest = JSON.stringify({
    schema: 1, unit: 'app', type: 'assets', branch: 'main', tag_prefix: 'v',
    versioning: 'semantic-release', flow: 'channels', prerelease: 'preview',
    auto_on_main: true, auto_on_release: false, delivery: { preview: {} },
  });
  writeFileSync(join(cwd, manifestRel), noStableManifest);
  git('add', manifestRel);
  git('commit', '-qm', 'drop stable delivery policy');
  const sha2 = git('rev-parse', 'HEAD');
  await assert.rejects(() => runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha2,
    APPLE_PLATFORM: 'ios',
    APPLE_PLAN: JSON.stringify({ ...missingPolicyPlan, source_sha: sha2, manifest_sha: digest(noStableManifest) }),
    APPLE_FILES: JSON.stringify([ipa]),
    APPLE_DRY_RUN: 'true',
  }, cwd), /Source unit must declare the delivery policy/);
  git('checkout', '-q', sha);

  // check-existing reports verified status even when dry-run is false.
  const inspectRes = await runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha,
    APPLE_PLATFORM: 'macos',
    APPLE_CHANNEL_MODE: 'github-release',
    APPLE_PLAN: JSON.stringify(plan),
    APPLE_CHECK_EXISTING: 'true',
    APPLE_DRY_RUN: 'false',
  }, cwd, {
    deliver: async () => ({ exists: false, complete: false }),
  });
  assert.equal(inspectRes.status, 'verified');
  assert.equal(inspectRes.exists, 'false');
  assert.equal(inspectRes.complete, 'false');

  // Live notarization refuses to run if publication provenance fails (e.g. workflow_dispatch).
  let notaryCalled = false;
  await assert.rejects(() => runAppleDelivery({
    GITHUB_REPOSITORY: 'example/app',
    GITHUB_SHA: sha,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    APPLE_PLATFORM: 'macos',
    APPLE_CHANNEL_MODE: 'github-release',
    APPLE_PLAN: JSON.stringify(plan),
    APPLE_NOTARIZE_FILE: dmg,
    APPLE_API_KEY: 'K',
    APPLE_API_ISSUER: 'I',
    APPLE_API_PRIVATE_KEY: 'P',
    APPLE_DRY_RUN: 'false',
  }, cwd, {
    exec: () => { notaryCalled = true; },
    deliver: async () => ({ status: 'published' }),
  }), /Invalid channel identity|original tag push/);
  assert.equal(notaryCalled, false);
});
