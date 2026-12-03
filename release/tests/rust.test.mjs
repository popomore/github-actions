import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { channelPlan } from '../src/channel-plan.mjs';
import { digest } from '../src/contract.mjs';
import { fileHash } from '../src/delivery/files.mjs';
import { buildRust, rustAssets, prepareRustRegistry, publishRustRegistry, crateIndexPath, rustPolicy, registryEnv } from '../src/delivery/rust.mjs';
import { deliver } from '../src/delivery/action.mjs';

const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)[1];
async function fixture(t, distribution = 'assets', { finalize = false } = {}) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'rust-release-')); t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(cwd, '.release')); mkdirSync(join(cwd, 'app/src'), { recursive: true });
  writeFileSync(join(cwd, '.gitignore'), 'target/\ndist/\n');
  writeFileSync(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["app"]\nresolver = "2"\n[workspace.package]\nversion = "0.0.0"\n');
  writeFileSync(join(cwd, 'app/Cargo.toml'), `[package]\nname = "fixture-cli"\nversion.workspace = true\nedition = "2021"\nlicense = "MIT"\ndescription = "Release fixture"\npublish = ${distribution === 'assets' ? 'false' : '["crates-io"]'}\n[features]\nflavor = []\n`);
  writeFileSync(join(cwd, 'app/src/main.rs'), 'fn main() { println!("fixture-cli {} {}", env!("CARGO_PKG_VERSION"), cfg!(feature = "flavor")); }\n');
  const policy = { distribution, cargo_manifest: 'app/Cargo.toml', package: 'fixture-cli', features: ['flavor'], offline: true,
    ...(distribution === 'assets' ? { targets: [host], bins: ['fixture-cli'] } : { registry: 'crates-io', index_url: 'https://index.crates.io/' }) };
  if (finalize) {
    policy.finalize = 'app/finalize.mjs';
    writeFileSync(join(cwd, policy.finalize), `import {readFileSync,writeFileSync,readdirSync} from 'node:fs'; import {join} from 'node:path'; import {execFileSync} from 'node:child_process';
const p=JSON.parse(readFileSync(process.env.RELEASE_PLAN)),d=process.env.RELEASE_RUST_DIRECTORY,name='fixture-'+process.env.RELEASE_RUST_TARGET+'.tar.gz';
execFileSync('tar',['-czf',join(d,name),'-C',d,...readdirSync(d)]);
writeFileSync(process.env.RELEASE_RUST_OUTPUT_MANIFEST,JSON.stringify({schema:1,status:'packaged',unit:p.unit,source_sha:p.source_sha,tag:p.tag,version:p.version,files:[name]}));\n`);
  }
  const unit = { schema: 1, unit: 'app', type: 'rust', versioning: 'semantic-release', branch: 'main', tag_prefix: 'app-v', auto_on_main: true, auto_on_release: false, paths: ['app/**'], delivery: { preview: policy, stable: policy } };
  writeFileSync(join(cwd, '.release/app.json'), JSON.stringify(unit) + '\n');
  execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd, stdio: 'pipe' });
  git('add', '.'); git('commit', '-m', 'chore: initialize'); git('tag', 'app-v1.0.0');
  writeFileSync(join(cwd, 'app/src/lib.rs'), 'pub fn export() -> bool { true }\n'); git('add', '.'); git('commit', '-m', 'feat(app): export data');
  const sha = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', sha); git('update-ref', 'refs/remotes/origin/release', sha);
  const env = { ...process.env, GITHUB_REPOSITORY: 'fixture/app', GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' };
  const plan = await channelPlan({ cwd, manifestPath: '.release/app.json', env, dryRun: true });
  const planFile = join(cwd, '.git/plan.json'), bytes = JSON.stringify(plan) + '\n', planHash = digest(bytes); writeFileSync(planFile, bytes);
  return { cwd, plan, planHash, planFile, env, policy, inject() {
    writeFileSync(join(cwd, 'Cargo.toml'), readFileSync(join(cwd, 'Cargo.toml'), 'utf8').replace('version = "0.0.0"', `version = "${plan.version}"`));
    execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd, stdio: 'pipe' });
  }, build() { return buildRust({ plan, planHash, planFile, policy, target: host, outputDirectory: 'dist/rust', cwd, env }); } };
}
function remote(plan) {
  const tags = new Map(), objects = new Map(), calls = [];
  return { calls, fetchImpl: async (url, options = {}) => {
    const path = new URL(url).pathname.replace('/repos/fixture/app', ''), method = options.method || 'GET'; calls.push([method, path]);
    const body = options.body ? JSON.parse(options.body) : null; const ok = value => new Response(JSON.stringify(value), { status: 200 });
    if (path === '/git/ref/heads/main') return ok({ object: { type: 'commit', sha: plan.source_sha } });
    if (path.startsWith('/git/ref/tags/')) { const sha = tags.get(decodeURIComponent(path.slice(14))); return sha ? ok({ object: { type: 'tag', sha } }) : new Response('{}', { status: 404 }); }
    if (path === '/git/tags' && method === 'POST') { const sha = '1'.repeat(40); objects.set(sha, { ...body, object: { type: 'commit', sha: body.object } }); return ok({ sha }); }
    if (path === '/git/refs' && method === 'POST') { tags.set(body.ref.slice(10), body.sha); return ok({}); }
    if (path.startsWith('/git/tags/')) return ok(objects.get(path.slice(10)));
    throw new Error(`Unexpected fixture API ${method} ${path}`);
  } };
}

test('Rust build uses the selected workspace package, semantic version, target, features and locked dependencies', async t => {
  const f = await fixture(t); f.inject(); const built = f.build();
  assert.equal(built.version, '1.1.0-preview.1'); assert.equal(built.target, host); assert(built.files[0].features.includes('flavor'));
  const executable = join(f.cwd, 'dist/rust', built.files[0].name);
  assert.match(execFileSync(executable, ['--version'], { encoding: 'utf8' }), /fixture-cli 1\.1\.0-preview\.1 true/);
  assert.equal(f.build().reused, true);
  const files = rustAssets({ ...f, buildReceipts: [{ file: built.file, sha256: built.sha256 }] }); assert.equal(files[0].sha256, built.files[0].sha256);
  writeFileSync(executable, 'tampered'); assert.throws(() => rustAssets({ ...f, buildReceipts: [{ file: built.file, sha256: built.sha256 }] }), /bytes differ/);
  assert.throws(() => f.build(), /checksum mismatch/);
});
test('Rust build fails before compilation for the wrong version or undeclared target', async t => {
  const f = await fixture(t);
  assert.throws(() => f.build(), /package\/version differs/);
  assert.throws(() => buildRust({ ...f, target: 'unknown-vendor-system', outputDirectory: 'dist/other' }), /outside/);
  assert(!existsSync(join(f.cwd, 'dist/rust/rust-build.json')));
});
test('Rust assets reject incomplete matrices, duplicate targets and changed build receipts', async t => {
  const f = await fixture(t); f.inject(); f.policy.targets.push('unused-vendor-target'); const built = f.build(), input = { file: built.file, sha256: built.sha256 };
  assert.throws(() => rustAssets({ ...f, buildReceipts: [] }), /every target/);
  assert.throws(() => rustAssets({ ...f, policy: f.policy, buildReceipts: [input, input] }), /differs|Duplicate/);
  writeFileSync(built.file, readFileSync(built.file, 'utf8').replace(host, 'another-vendor-target'));
  assert.throws(() => rustAssets({ ...f, buildReceipts: [input] }), /checksum/);
});
test('actual Rust Action build CLI exports a checksum-bound retained artifact; publication rejects PR writes', async t => {
  const f = await fixture(t); f.inject(); const output = join(f.cwd, '.git/output');
  execFileSync(process.execPath, [new URL('../src/delivery/rust-action.mjs', import.meta.url).pathname], { cwd: f.cwd, stdio: 'pipe', env: { ...f.env, RELEASE_PHASE: 'build', RELEASE_PLAN_FILE: f.planFile, RELEASE_PLAN_SHA256: f.planHash, RELEASE_RUST_TARGET: host, GITHUB_OUTPUT: output } });
  assert.match(readFileSync(output, 'utf8'), /build-sha256=[a-f0-9]{64}/);
  const api = remote(f.plan);
  await assert.rejects(deliver({ ...f, type: 'rust', dryRun: false, env: { ...f.env, GITHUB_EVENT_NAME: 'pull_request' }, token: 'fixture-token', receiptFile: join(f.cwd, '.git/receipt.json'), fetchImpl: api.fetchImpl }));
  assert.equal(api.calls.length, 0);
});
test('Rust assets use the common publisher and keep runtime acceptance separate', async t => {
  const f = await fixture(t); f.inject(); const built = f.build(), api = remote(f.plan);
  const result = await deliver({ ...f, type: 'rust', buildReceipts: [{ file: built.file, sha256: built.sha256 }], dryRun: false, token: 'fixture-token', receiptFile: join(f.cwd, '.git/delivery.json'), fetchImpl: api.fetchImpl,
    publishers: { assets: async ({ files, plan }) => { assert.equal(plan.type, 'rust'); assert.equal(files.length, 1); return { published: true, release_id: 42 }; } } });
  assert.equal(result.status, 'published'); assert.equal(result.artifacts[0].sha256, built.files[0].sha256);
});
test('Rust registry dry-run verifies a real packaged crate and registry retries compare checksum without uploading', async t => {
  const f = await fixture(t, 'registry'); f.inject(); const prepared = prepareRustRegistry(f);
  assert(prepared.file.name.endsWith('.crate')); assert.equal(prepared.file.sha256, fileHash(prepared.file.path));
  let called = 0; const fetchImpl = async () => new Response(JSON.stringify({ name: f.policy.package, vers: f.plan.version, cksum: prepared.file.sha256, yanked: false }) + '\n');
  const dry = await publishRustRegistry({ prepared, policy: f.policy, dryRun: true, fetchImpl: () => { throw new Error('No network in registry dry-run'); } }); assert.equal(dry.published, false);
  const reused = await publishRustRegistry({ prepared, policy: f.policy, dryRun: false, fetchImpl, run: () => { called++; } }); assert.equal(reused.reused, true); assert.equal(called, 0);
  for (const change of [{ cksum: '0'.repeat(64) }, { yanked: true }]) await assert.rejects(publishRustRegistry({ prepared, policy: f.policy, dryRun: false,
    fetchImpl: async () => new Response(JSON.stringify({ name: f.policy.package, vers: f.plan.version, cksum: prepared.file.sha256, yanked: false, ...change }) + '\n'), run: () => { called++; } }), /conflicting/);
  assert.equal(called, 0);
});
test('Rust publish recovers an uploaded checksum after Cargo times out and rejects repackaged bytes', async t => {
  const f = await fixture(t, 'registry'); f.inject(); const prepared = prepareRustRegistry(f); let uploaded = false, commands = 0;
  const fetchImpl = async () => uploaded ? new Response(JSON.stringify({ name: f.policy.package, vers: f.plan.version, cksum: prepared.file.sha256, yanked: false }) + '\n') : new Response('', { status: 404 });
  const result = await publishRustRegistry({ prepared, policy: f.policy, dryRun: false, fetchImpl, run: (argv, options) => {
    commands++; assert.equal(argv[1], 'publish'); assert(argv.includes('--locked')); assert(argv.includes('--registry')); assert(!argv.includes('--no-verify')); assert.equal(options.env.CARGO_REGISTRIES_CRATES_IO_PROTOCOL, 'sparse');
    uploaded = true; throw new Error('Cargo index polling timed out after upload');
  } });
  assert.equal(result.recovered_after_command_error, true); assert.equal(commands, 1);
  uploaded = false;
  await assert.rejects(publishRustRegistry({ prepared, policy: f.policy, dryRun: false, fetchImpl, run: () => writeFileSync(prepared.file.path, 'repackaged') }), /different bytes/);
});
test('Rust registry publishing honors package.publish and index failure never starts Cargo upload', async t => {
  const f = await fixture(t, 'registry'); f.inject(); const prepared = prepareRustRegistry(f); let called = false;
  await assert.rejects(publishRustRegistry({ prepared, policy: f.policy, dryRun: false, fetchImpl: async () => new Response('', { status: 503 }), run: () => { called = true; } }), /Cannot inspect/); assert.equal(called, false);
  writeFileSync(join(f.cwd, 'app/Cargo.toml'), readFileSync(join(f.cwd, 'app/Cargo.toml'), 'utf8').replace('["crates-io"]', 'false'));
  assert.throws(() => prepareRustRegistry(f), /package.publish/);
  assert.deepEqual(['a', 'ab', 'abc', 'fixture-cli'].map(crateIndexPath), ['1/a', '2/ab', '3/a/abc', 'fi/xt/fixture-cli']);
});
test('Rust source-owned finalization preserves product archives and seals their final bytes', async t => {
  const f = await fixture(t, 'assets', { finalize: true }); f.inject(); const built = f.build();
  assert(built.assets[0].name.endsWith('.tar.gz')); assert.notEqual(built.assets[0].name, built.files[0].name);
  const files = rustAssets({ ...f, buildReceipts: [{ file: built.file, sha256: built.sha256 }] }); assert.equal(files[0].name, built.assets[0].name);
  assert.match(execFileSync('tar', ['-tf', files[0].path], { encoding: 'utf8' }), /fixture-cli-/);
  writeFileSync(files[0].path, 'changed archive'); assert.throws(() => rustAssets({ ...f, buildReceipts: [{ file: built.file, sha256: built.sha256 }] }), /bytes differ/);
});
test('Rust registry delivery keeps the expected crate checksum in a partial receipt after uncertain upload', async t => {
  const f = await fixture(t, 'registry'); f.inject(); const api = remote(f.plan), receiptFile = join(f.cwd, '.git/partial.json');
  await assert.rejects(deliver({ ...f, type: 'rust', dryRun: false, token: 'fixture-token', receiptFile, fetchImpl: api.fetchImpl,
    publishers: { rust: async ({ prepared }) => { assert(prepared.file.sha256); throw new Error('Upload outcome unconfirmed'); } } }), /unconfirmed/);
  const row = JSON.parse(readFileSync(receiptFile)); assert.equal(row.status, 'partial'); assert.equal(row.target.sha256, row.artifacts[0].sha256); assert(row.artifacts[0].name.endsWith('.crate'));
});

test('Cargo builtin crates.io and named registry indexes stay bound to the inspected destination', () => {
  const base = { distribution: 'registry', cargo_manifest: 'Cargo.toml', package: 'fixture', registry: 'crates-io', index_url: 'https://index.crates.io/' };
  assert.throws(() => rustPolicy({ ...base, index_url: 'https://other.example.test/' }), /official sparse index/);
  assert.equal(registryEnv(base, {}).CARGO_REGISTRIES_CRATES_IO_PROTOCOL, 'sparse');
  const policy = rustPolicy({ ...base, registry: 'internal', index_url: 'https://registry.example.test/index/' });
  assert.equal(registryEnv(policy, {}).CARGO_REGISTRIES_INTERNAL_INDEX, 'sparse+https://registry.example.test/index/');
});

test('Rust accepts supported two-component WASI targets without weakening declared membership', () => {
  const policy = { distribution: 'assets', cargo_manifest: 'Cargo.toml', package: 'fixture', targets: ['wasm32-wasip1'], bins: ['fixture'] };
  assert.deepEqual(rustPolicy(policy).targets, ['wasm32-wasip1']);
  assert.throws(() => rustPolicy({ ...policy, targets: ['wasm32-wasip1', 'wasm32-wasip1'] }));
  assert.throws(() => rustPolicy({ ...policy, targets: ['../escape'] }));
});
