import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { artifacts, command, fileHash, inside } from './files.mjs';
import { digest, readPlan, sourcePath } from '../contract.mjs';

const need = (condition, message) => { if (!condition) throw new Error(message); };
const list = (value, pattern) => Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(item => typeof item === 'string' && pattern.test(item));
export function rustPolicy(policy) {
  need(policy && ['assets', 'registry'].includes(policy.distribution), 'Rust distribution must explicitly select assets or registry');
  sourcePath(policy.cargo_manifest);
  need(basename(policy.cargo_manifest) === 'Cargo.toml' && /^[a-zA-Z0-9][\w-]*$/.test(policy.package ?? ''), 'Rust requires an exact Cargo manifest and package');
  need(policy.features === undefined || Array.isArray(policy.features) && new Set(policy.features).size === policy.features.length && policy.features.every(item => typeof item === 'string' && /^[a-zA-Z0-9_+.-]+$/.test(item)), 'Rust features must be explicit unique feature names');
  for (const key of ['all_features', 'no_default_features', 'offline']) need(policy[key] === undefined || typeof policy[key] === 'boolean', `Rust ${key} must be boolean`);
  need(!(policy.all_features && (policy.features?.length || policy.no_default_features)), 'Choose all_features or explicit/default feature selection');
  if (policy.finalize !== undefined) sourcePath(policy.finalize);
  if (policy.distribution === 'assets') {
    need(list(policy.targets, /^[a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+){2,}$/) && list(policy.bins, /^[a-zA-Z0-9_][\w-]*$/), 'Rust assets require explicit unique targets and binaries');
  } else {
    need(/^[a-z][a-z0-9_-]*$/.test(policy.registry ?? ''), 'Rust registry must be explicitly named');
    const url = new URL(policy.index_url);
    need(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'Rust index_url must be an explicit HTTPS sparse index root');
    need(policy.registry !== 'crates-io' || url.href === 'https://index.crates.io/', 'crates-io must use its official sparse index; name alternative registries explicitly');
    need(policy.index_token_env === undefined || /^[A-Z][A-Z0-9_]*$/.test(policy.index_token_env), 'Invalid Rust index credential environment name');
  }
  return policy;
}
function features(policy) {
  return [...(policy.all_features ? ['--all-features'] : []), ...(policy.no_default_features ? ['--no-default-features'] : []), ...(policy.features ?? []).flatMap(value => ['--features', value])];
}
function localOptions(policy, cwd) {
  const manifest = inside(cwd, sourcePath(policy.cargo_manifest));
  need(lstatSync(manifest).isFile(), 'Cargo manifest must be a regular file');
  return { directory: dirname(manifest), manifest, args: ['--manifest-path', manifest, '--locked', ...(policy.offline ? ['--offline'] : [])] };
}
export function cargoPackage(plan, policy, cwd = process.cwd()) {
  rustPolicy(policy);
  const options = localOptions(policy, cwd);
  const metadata = JSON.parse(command(['cargo', 'metadata', '--format-version', '1', '--no-deps', ...options.args], { cwd: options.directory }));
  const pkg = metadata.packages?.find(row => row.name === policy.package && metadata.workspace_members?.includes(row.id));
  need(pkg && pkg.version === plan.version, 'Cargo package/version differs from the semantic plan; inject the planned version before building');
  inside(cwd, pkg.manifest_path); inside(cwd, metadata.workspace_root);
  return { ...options, pkg, metadata, lock: inside(cwd, join(metadata.workspace_root, 'Cargo.lock')) };
}
function buildPolicyHash(policy) {
  return digest(JSON.stringify({ cargo_manifest: policy.cargo_manifest, package: policy.package, targets: policy.targets, bins: policy.bins,
    finalize: policy.finalize ?? '', features: policy.features ?? [], all_features: policy.all_features ?? false, no_default_features: policy.no_default_features ?? false }));
}
const identity = plan => ({ repository: plan.repository, unit: plan.unit, source_sha: plan.source_sha, manifest_sha: plan.manifest_sha, tag: plan.tag, version: plan.version });
function validateBuild(row, plan, policy, planHash) {
  need(row.schema === 1 && row.kind === 'rust-build' && row.plan_sha256 === planHash && row.policy_sha256 === buildPolicyHash(policy)
    && Object.entries(identity(plan)).every(([key, value]) => row[key] === value) && row.package === policy.package && policy.targets.includes(row.target)
    && /^[a-f0-9]{64}$/.test(row.cargo_lock_sha256 ?? '') && typeof row.cargo_version === 'string' && typeof row.rustc_version === 'string', 'Rust build receipt differs from the source, plan or target policy');
  need(Array.isArray(row.assets) && row.assets.length > 0 && new Set(row.assets.map(file => file.name)).size === row.assets.length && row.assets.every(file => /^[\w.+-]+$/.test(file.name ?? '') && !['rust-build.json', 'release-manifest.json'].includes(file.name) && /^[a-f0-9]{64}$/.test(file.sha256 ?? '') && Number.isSafeInteger(file.size) && file.size > 0), 'Rust build receipt needs explicit final distribution assets');
  need(Array.isArray(row.files) && row.files.length === policy.bins.length && new Set(row.files.map(file => file.bin)).size === policy.bins.length
    && row.files.every(file => policy.bins.includes(file.bin) && file.target === row.target && ['', '.exe', '.wasm'].some(extension => file.name === `${file.bin}-${plan.version}-${row.target}${extension}`) && /^[a-f0-9]{64}$/.test(file.sha256 ?? '') && Number.isSafeInteger(file.size) && file.size > 0), 'Rust build receipt must cover every declared binary exactly once');
}
export function buildRust({ plan, planHash, planFile, policy, target, outputDirectory, cwd = process.cwd(), env = process.env }) {
  rustPolicy(policy); need(policy.distribution === 'assets' && policy.targets.includes(target), 'Rust build target is outside the source delivery policy');
  sourcePath(outputDirectory);
  const directory = resolve(cwd, outputDirectory);
  // Resolve existing ancestors before creating directories through a symlink.
  let parent = directory; while (!existsSync(parent)) parent = dirname(parent); inside(cwd, parent);
  mkdirSync(directory, { recursive: true }); inside(cwd, directory);
  const receiptFile = join(directory, 'rust-build.json');
  if (existsSync(receiptFile)) {
    const saved = JSON.parse(readFileSync(receiptFile, 'utf8')); validateBuild(saved, plan, policy, planHash);
    need(saved.target === target, 'Retained Rust artifact has another target');
    for (const file of [...saved.files, ...saved.assets]) need(fileHash(inside(directory, file.name)) === file.sha256, 'Retained Rust binary checksum mismatch');
    return { ...saved, file: receiptFile, sha256: fileHash(receiptFile), reused: true };
  }
  const { pkg, metadata, directory: cargoCwd, args, lock } = cargoPackage(plan, policy, cwd);
  need(policy.bins.every(name => pkg.targets.some(row => row.name === name && row.kind.includes('bin'))), 'Declared Rust binary is not in the selected Cargo package');
  const output = command(['cargo', 'build', '--release', '--message-format=json', '--package', policy.package, '--target', target,
    ...policy.bins.flatMap(name => ['--bin', name]), ...features(policy), ...args], { cwd: cargoCwd, raw: true });
  const messages = output.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const binaryFiles = policy.bins.map(bin => {
    const matches = messages.filter(row => row.reason === 'compiler-artifact' && row.package_id === pkg.id && row.target?.name === bin && row.target.kind?.includes('bin') && row.executable && !row.profile?.test);
    need(matches.length === 1, 'Cargo did not return one executable for each selected binary');
    const executable = inside(metadata.target_directory, matches[0].executable);
    need(lstatSync(executable).isFile(), 'Cargo executable must be a regular file');
    const name = `${bin}-${plan.version}-${target}${extname(executable)}`, destination = join(directory, name);
    if (existsSync(destination)) need(fileHash(destination) === fileHash(executable), 'Existing Rust artifact has different bytes');
    else copyFileSync(executable, destination);
    return { bin, target, name, size: lstatSync(destination).size, sha256: fileHash(destination), features: matches[0].features ?? [] };
  });
  let assetNames = binaryFiles.map(file => file.name);
  if (policy.finalize) {
    need(planFile && digest(readFileSync(planFile)) === planHash, 'Rust finalization requires the original plan file');
    const script = inside(cwd, policy.finalize);
    need(/\.m?js$/.test(script) && lstatSync(script).isFile() && digest(readFileSync(script)) === digest(command(['git', 'show', `${plan.source_sha}:${policy.finalize}`], { cwd, raw: true })), 'Rust finalizer differs from the source script');
    const resultFile = join(directory, '.rust-finalize.json');
    need(!existsSync(resultFile), 'Rust finalizer receipt must be fresh');
    command([process.execPath, script], { cwd, env: { ...env, RELEASE_PLAN: resolve(planFile), RELEASE_RUST_DIRECTORY: directory, RELEASE_RUST_TARGET: target, RELEASE_RUST_OUTPUT_MANIFEST: resultFile } });
    const output = JSON.parse(readFileSync(resultFile, 'utf8'));
    need(output.schema === 1 && output.status === 'packaged' && Object.entries(identity(plan)).filter(([key]) => ['unit', 'source_sha', 'tag', 'version'].includes(key)).every(([key, value]) => output[key] === value)
      && list(output.files, /^[\w.+-]+$/) && output.files.every(name => !['rust-build.json', 'release-manifest.json'].includes(name)), 'Rust finalizer must declare same-identity final assets');
    assetNames = output.files;
  }
  // Signing and product packaging finish before either binary or asset digests
  // are sealed. Retained receipts are never rewritten by a publish retry.
  const files = binaryFiles.map(file => {
    const path = inside(directory, file.name); need(lstatSync(join(directory, file.name)).isFile(), 'Final Rust binary must remain a regular file');
    return { ...file, size: lstatSync(path).size, sha256: fileHash(path) };
  });
  const assets = artifacts(assetNames.map(name => inside(directory, name)), cwd).map(({ path, ...row }) => row);
  const result = { schema: 1, kind: 'rust-build', ...identity(plan), package: policy.package, target, plan_sha256: planHash, policy_sha256: buildPolicyHash(policy),
    cargo_lock_sha256: fileHash(lock), cargo_version: command(['cargo', '--version'], { cwd: cargoCwd }), rustc_version: command(['rustc', '--version'], { cwd: cargoCwd }), files, assets,
    run_id: env.GITHUB_RUN_ID ?? '', run_attempt: env.GITHUB_RUN_ATTEMPT ?? '' };
  writeFileSync(receiptFile, JSON.stringify(result, null, 2) + '\n');
  return { ...result, file: receiptFile, sha256: fileHash(receiptFile), reused: false };
}
export function rustAssets({ plan, planHash, policy, buildReceipts, cwd = process.cwd() }) {
  rustPolicy(policy); need(policy.distribution === 'assets' && Array.isArray(buildReceipts) && buildReceipts.length === policy.targets.length, 'Rust publication requires a checksum-bound build receipt for every target');
  const targets = new Set(), paths = [];
  for (const input of buildReceipts) {
    const receiptFile = inside(cwd, input.file), row = readPlan(receiptFile, input.sha256);
    validateBuild(row, plan, policy, planHash); need(!targets.has(row.target), 'Duplicate Rust build target'); targets.add(row.target);
    for (const expected of [...row.files, ...row.assets]) {
      const file = inside(dirname(receiptFile), expected.name);
      const actual = artifacts([file], cwd)[0];
      need(actual.sha256 === expected.sha256 && actual.size === expected.size, 'Rust artifact bytes differ from the original build receipt');
    }
    for (const expected of row.assets) { paths.push(inside(dirname(receiptFile), expected.name));
    }
  }
  need(policy.targets.every(target => targets.has(target)), 'Rust build target matrix is incomplete');
  return artifacts(paths, cwd);
}
export function registryEnv(policy, env) {
  // crates.io is a Cargo builtin: its protocol is configurable, its index URL
  // is not an ordinary named-registry override. Keep verification at that same
  // official index; alternative registries use an explicit name/index binding.
  return policy.registry === 'crates-io' ? { ...env, CARGO_REGISTRIES_CRATES_IO_PROTOCOL: 'sparse' }
    : { ...env, [`CARGO_REGISTRIES_${policy.registry.toUpperCase().replaceAll('-', '_')}_INDEX`]: `sparse+${policy.index_url.replace(/\/$/, '')}/` };
}
export function prepareRustRegistry({ plan, policy, cwd = process.cwd(), env = process.env }) {
  rustPolicy(policy); need(policy.distribution === 'registry', 'Rust registry preparation requires registry distribution');
  const selected = cargoPackage(plan, policy, cwd);
  need(selected.pkg.publish === null || Array.isArray(selected.pkg.publish) && selected.pkg.publish.includes(policy.registry), 'Cargo package.publish does not allow the selected registry');
  command(['cargo', 'package', '--allow-dirty', '--package', policy.package, '--registry', policy.registry, ...features(policy), ...selected.args], { cwd: selected.directory, env: registryEnv(policy, env) });
  const file = artifacts([join(selected.metadata.target_directory, 'package', `${policy.package}-${plan.version}.crate`)], cwd)[0];
  return { ...selected, file, registry: policy.registry, index_url: policy.index_url, version: plan.version, package: policy.package };
}
export function crateIndexPath(name) {
  need(/^[a-zA-Z0-9][\w-]*$/.test(name), 'Invalid crate index name'); const lower = name.toLowerCase();
  return lower.length === 1 ? `1/${lower}` : lower.length === 2 ? `2/${lower}` : lower.length === 3 ? `3/${lower[0]}/${lower}` : `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}
export async function publishRustRegistry({ prepared, policy, dryRun = true, env = process.env, fetchImpl = fetch, run = command }) {
  rustPolicy(policy);
  need(prepared.file.sha256 === fileHash(prepared.file.path), 'Prepared crate bytes changed before publication');
  const summary = { registry: policy.registry, index_url: policy.index_url, package: policy.package, version: prepared.version, sha256: prepared.file.sha256 };
  if (dryRun) return { ...summary, published: false, checked: true };
  const inspect = async () => {
    const token = policy.index_token_env ? env[policy.index_token_env] : '';
    need(!policy.index_token_env || token, 'Explicit Rust index credential is missing');
    const response = await fetchImpl(`${policy.index_url.replace(/\/$/, '')}/${crateIndexPath(policy.package)}`, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache', ...(token ? { Authorization: token } : {}) } });
    if (response.status === 404) return false;
    need(response.ok, `Cannot inspect Rust registry index (${response.status}); refusing unverified publication`);
    const text = await response.text(); need(Buffer.byteLength(text) <= 8 * 1024 * 1024, 'Rust index record is too large');
    const records = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.vers === prepared.version);
    need(records.length <= 1, 'Rust registry index has duplicate versions');
    if (!records.length) return false;
    const row = records[0];
    need(row.name === policy.package && row.cksum === prepared.file.sha256 && row.yanked === false, 'Rust registry version has conflicting bytes, identity or yanked state');
    return true;
  };
  if (await inspect()) return { ...summary, published: true, reused: true };
  let uncertain = false;
  try {
    run(['cargo', 'publish', '--locked', '--allow-dirty', '--manifest-path', prepared.manifest, '--package', policy.package, '--registry', policy.registry, ...features(policy)], { cwd: prepared.directory, env: registryEnv(policy, env) });
  } catch { uncertain = true; }
  need(fileHash(prepared.file.path) === prepared.file.sha256, 'Cargo publish repackaged different bytes; inspect the registry before retrying');
  need(await inspect(), 'Rust registry publication is unconfirmed; inspect the index before retrying');
  return { ...summary, published: true, reused: false, recovered_after_command_error: uncertain };
}
export function rustBuildOutputs(result, env = process.env) {
  if (env.GITHUB_OUTPUT) for (const [key, value] of Object.entries({ status: 'built', 'build-receipt': result.file, 'build-sha256': result.sha256, files: JSON.stringify(result.assets.map(file => join(dirname(result.file), file.name))), target: result.target })) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  console.log(JSON.stringify({ status: 'built', target: result.target, receipt: result.file }));
}
