import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPlan, validateChannelPlan, verifyRemotePlan, sourcePath, git, digest, artifactVersion } from '../contract.mjs';
import { createTag } from '../tags.mjs';
import { artifacts, command, inside } from './files.mjs';
import { publishAssets } from './assets.mjs';
import { publishNpm, publishPython, releaseImage, releaseWorker, workerArgs } from './adapters.mjs';
import { imageGitopsPolicy, updateImageGitops } from './image-gitops.mjs';
import { rustPolicy, rustAssets, prepareRustRegistry, publishRustRegistry } from './rust.mjs';
import { githubGitopsApi } from './gitops-api.mjs';

export function workerTargets(policy) {
  const targets = policy.workers ?? [{ name: 'default', directory: policy.directory, config: policy.config, environment: policy.environment }];
  if (!Array.isArray(targets) || !targets.length || targets.length > 32 || new Set(targets.map(row => row?.name)).size !== targets.length
      || targets.some(row => !/^[a-z][a-z0-9-]*$/.test(row?.name ?? '') || typeof row.directory !== 'string' || !/^[\w-]+$/.test(row.environment ?? ''))) throw new Error('Worker delivery requires named targets with explicit directories and environments');
  return targets;
}
export function deliveryPolicy(unit, plan) {
  const channel = plan.channel === 'prerelease' ? 'preview' : 'stable';
  const policy = unit.delivery?.[channel];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('Source unit must declare the delivery policy for this channel');
  if (unit.type === 'cloudflare-worker') {
    const targets = workerTargets(policy), other = unit.delivery[channel === 'preview' ? 'stable' : 'preview'];
    if (other && targets.some(row => workerTargets(other).some(peer => resolve(peer.directory) === resolve(row.directory) && (peer.config ? resolve(peer.directory, peer.config) : '') === (row.config ? resolve(row.directory, row.config) : '') && peer.environment === row.environment))) throw new Error('Worker preview and stable require distinct explicit environments');
  }
  if (unit.type === 'npm' && (policy.dist_tag === 'latest' && channel === 'preview' || !policy.dist_tag)) throw new Error('Preview cannot update the npm latest channel');
  return policy;
}
function writeReceipt(receipt, file, env) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  if (env.GITHUB_OUTPUT) for (const [key, value] of Object.entries({ status: receipt.status, receipt: file, tag: receipt.tag, version: receipt.version, 'source-sha': receipt.source_sha, 'image-ref': receipt.target?.image_ref ?? '' })) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Release ${receipt.unit}: ${receipt.status}; source \`${receipt.source_sha}\`; channel ${receipt.channel}.\n`);
  console.log(JSON.stringify({ unit: receipt.unit, status: receipt.status, receipt: file }));
}
export function runHook(phase, script, { cwd, plan, planFile, targetFile, receiptFile, env = process.env }) {
  sourcePath(script);
  const file = inside(cwd, script);
  if (!/\.m?js$/.test(file) || !lstatSync(resolve(cwd, script)).isFile()) throw new Error('Delivery hook must be a regular source-owned Node script');
  const committed = command(['git', 'show', `${plan.source_sha}:${script}`], { cwd, raw: true });
  if (digest(readFileSync(file)) !== digest(committed)) throw new Error('Delivery hook differs from the release source');
  if (existsSync(receiptFile)) throw new Error('Hook receipt path must be fresh');
  command([process.execPath, file], { cwd, env: { ...env, RELEASE_HOOK_PHASE: phase, RELEASE_PLAN: resolve(planFile), RELEASE_TARGET: targetFile, RELEASE_HOOK_RECEIPT: receiptFile, RELEASE_CHANNEL: plan.channel === 'prerelease' ? 'preview' : 'stable' } });
  const result = JSON.parse(readFileSync(receiptFile, 'utf8'));
  if (result.schema !== 1 || result.source_sha !== plan.source_sha || result.unit !== plan.unit || result.tag !== plan.tag || result.version !== plan.version
      || !['prepared', 'submitted', 'deployed', 'verified'].includes(result.status)) throw new Error('Delivery hook returned another release identity');
  if (phase === 'verify' && (result.status !== 'verified' || typeof result.revision !== 'string' || !result.revision
      || !Array.isArray(result.checks) || !result.checks.length || result.checks.some(row => typeof row.name !== 'string' || !row.name || row.passed !== true))) throw new Error('Runtime verification requires an observed revision and passing business checks');
  return result;
}
export async function deliver({ type, planFile, planHash, files: selectedFiles, buildReceipts, dryRun = true, token = '', sourceToken = token, gitopsToken = '', receiptFile, cwd = process.cwd(), env = process.env, fetchImpl = fetch, publishers = {} }) {
  if (type === 'git') throw new Error('Tag-only distribution is handled by the release flow');
  const plan = readPlan(planFile, planHash), unit = validateChannelPlan(plan, { cwd, env, dryRun, type });
  const policy = deliveryPolicy(unit, plan);
  if (type === 'rust') rustPolicy(policy);
  const workers = type === 'cloudflare-worker' ? workerTargets(policy).map(row => ({ ...row, directory: inside(cwd, row.directory), root: cwd, config: row.config ?? '', dryRun })) : [];
  workers.forEach(workerArgs);
  const imagePolicy = type === 'image' ? imageGitopsPolicy(policy.gitops, plan, policy.image) : null;
  if (!dryRun && imagePolicy?.enabled && !gitopsToken) throw new Error('Image GitOps requires its explicit token before publication');
  const file = resolve(receiptFile || resolve(env.RUNNER_TEMP || cwd, `release-${type}-${plan.unit}-${plan.source_sha}-${digest(plan.tag).slice(0, 16)}.json`)), targetFile = file + '.target.json';
  const value = { ...plan, artifact_version: artifactVersion(plan), status: 'verified', artifacts: [], target: {}, stages: [], dry_run: dryRun,
    workflow_sha: env.GITHUB_WORKFLOW_SHA ?? '', run_id: env.GITHUB_RUN_ID ?? '', run_attempt: env.GITHUB_RUN_ATTEMPT ?? '' };
  mkdirSync(dirname(file), { recursive: true });
  let published = false, writeAttempted = false;
  const hook = phase => {
    if (!policy[phase] || dryRun) return;
    const path = file + `.${phase}.${env.GITHUB_RUN_ID ?? 'local'}.${env.GITHUB_RUN_ATTEMPT ?? '1'}.json`;
    if (phase !== 'verify') writeAttempted = !dryRun;
    writeFileSync(targetFile, JSON.stringify(value.target, null, 2) + '\n');
    value.stages.push({ phase, ...runHook(phase, policy[phase], { cwd, plan, planFile, targetFile, receiptFile: path, env }) });
  };
  try {
    if (!dryRun) {
      await verifyRemotePlan(plan, { token: sourceToken, apiUrl: env.GITHUB_API_URL, fetchImpl });
      if (plan.channel === 'prerelease') {
        writeAttempted = true;
        try {
          const result = await createTag(plan, { token: sourceToken, apiUrl: env.GITHUB_API_URL, fetchImpl });
          value.tag_write = { tag: plan.tag, status: result.status, created: result.created };
          writeAttempted = result.created;
        } catch (error) {
          value.tag_write = error.tag_write ?? { tag: plan.tag, status: 'unknown' };
          writeAttempted = !['not-created', 'rejected'].includes(value.tag_write.status);
          throw error;
        }
      }
    }
    // Preparation belongs to the same product delivery (resources, migrations,
    // bindings, domains). Read-only validation never executes these hooks.
    hook('prepare');
    if (!dryRun) await verifyRemotePlan(plan, { token: sourceToken, apiUrl: env.GITHUB_API_URL, fetchImpl });
    const names = selectedFiles ?? policy.files;
    const files = ['assets', 'npm', 'python'].includes(type) ? artifacts(names, cwd) : [];
    value.artifacts = files.map(({ path, ...entry }) => entry);
    writeAttempted = !dryRun;
    if (type === 'assets') {
      const repository = policy.repository ?? plan.repository;
      // Public cross-repository releases require a source-owned public notes file.
      if (repository !== plan.repository && !policy.notes_file) throw new Error('Public distribution requires explicit public notes');
      const notes = policy.notes_file ? git(cwd, 'show', `${plan.source_sha}:${sourcePath(policy.notes_file)}`) : plan.notes;
      value.target = dryRun ? { repository, published: false } : await (publishers.assets ?? publishAssets)({ plan, files, token, repository, notes, apiUrl: env.GITHUB_API_URL, fetchImpl });
    } else if (type === 'npm') {
      if (files.length !== 1 || !files[0].name.endsWith('.tgz')) throw new Error('npm delivery requires one packed tarball');
      value.target = await (publishers.npm ?? publishNpm)({ file: files[0], version: value.artifact_version, registry: policy.registry, access: policy.access, distTag: policy.dist_tag, expectedName: policy.package, dryRun });
    } else if (type === 'python') {
      value.target = await (publishers.python ?? publishPython)({ files, version: value.artifact_version, expectedName: policy.package, repositoryUrl: policy.repository_url, indexJsonUrl: policy.index_json_url?.replaceAll('{version}', value.artifact_version), dryRun, fetchImpl });
    } else if (type === 'rust') {
      if (policy.distribution === 'assets') {
        const rustFiles = rustAssets({ plan, planHash, policy, buildReceipts, cwd });
        value.artifacts = rustFiles.map(({ path, ...row }) => row);
        const repository = policy.repository ?? plan.repository;
        if (repository !== plan.repository && !policy.notes_file) throw new Error('Public Rust distribution requires explicit public notes');
        const notes = policy.notes_file ? git(cwd, 'show', `${plan.source_sha}:${sourcePath(policy.notes_file)}`) : plan.notes;
        value.target = dryRun ? { distribution: 'assets', repository, published: false } : await (publishers.assets ?? publishAssets)({ plan, files: rustFiles, token, repository, notes, apiUrl: env.GITHUB_API_URL, fetchImpl });
      } else {
        const prepared = prepareRustRegistry({ plan, policy, cwd, env });
        value.artifacts = [{ name: prepared.file.name, size: prepared.file.size, sha256: prepared.file.sha256 }];
        value.target = { distribution: 'registry', registry: policy.registry, package: policy.package, version: plan.version, sha256: prepared.file.sha256 };
        Object.assign(value.target, await (publishers.rust ?? publishRustRegistry)({ prepared, policy, dryRun, env, fetchImpl }));
      }
    } else if (type === 'image') {
      inside(cwd, policy.context); if (policy.dockerfile) inside(cwd, policy.dockerfile);
      // Version projections are substitutions, never another version calculator.
      const buildArgs = (policy.build_args ?? []).map(arg => arg.replaceAll('{version}', plan.version).replaceAll('{source_sha}', plan.source_sha));
      value.target = await (publishers.image ?? releaseImage)({ image: policy.image, context: policy.context, dockerfile: policy.dockerfile, platforms: policy.platforms, buildArgs, version: plan.version, sourceSha: plan.source_sha, push: !dryRun, output: policy.output ?? resolve(env.RUNNER_TEMP || cwd, `${plan.unit}.image.tar`) });
      published = !dryRun;
      if (imagePolicy) {
        value.target.gitops = await (publishers.gitops ?? updateImageGitops)({ policy: imagePolicy, plan, target: value.target, dryRun, api: !dryRun && imagePolicy.enabled ? githubGitopsApi(gitopsToken, { refUpdates: true }) : undefined });
        value.target.runtime_pending = true;
      }
    } else if (type === 'cloudflare-worker') {
      value.target = { workers: [] };
      for (const worker of workers) {
        const attempt = { name: worker.name, environment: worker.environment, config: worker.config, status: 'pending' };
        value.target.workers.push(attempt);
        try {
          Object.assign(attempt, await (publishers.worker ?? releaseWorker)(worker), { status: dryRun ? 'verified' : 'published' });
        } catch (error) {
          Object.assign(attempt, { status: dryRun ? 'failed' : 'unknown', ...(!dryRun ? { remote_outcome: 'unknown; inspect this Worker before retrying' } : {}) });
          throw error;
        }
        published = !dryRun;
      }
    } else throw new Error('Use the Apple Action for signed package delivery');
    published = !dryRun;
    value.status = dryRun ? 'verified' : 'published';
    hook('consume');
    hook('verify');
    if (!dryRun && policy.verify) value.status = 'deployed';
    writeReceipt(value, file, env);
    return value;
  } catch (error) {
    value.status = published || writeAttempted ? 'partial' : 'failed';
    if (writeAttempted && !published) value.remote_outcome = 'unknown; inspect remote state before retrying';
    value.error = error.message;
    writeReceipt(value, file, env);
    throw error;
  }
}
export async function main(env = process.env) {
  const dryRun = env.RELEASE_DRY_RUN || 'true';
  if (!['true', 'false'].includes(dryRun)) throw new Error('dry-run must be boolean');
  return deliver({ type: env.RELEASE_TYPE, planFile: env.RELEASE_PLAN_FILE, planHash: env.RELEASE_PLAN_SHA256,
    files: env.RELEASE_FILES ? JSON.parse(env.RELEASE_FILES) : undefined, buildReceipts: env.RELEASE_BUILD_RECEIPTS ? JSON.parse(env.RELEASE_BUILD_RECEIPTS) : undefined, dryRun: dryRun === 'true', token: env.RELEASE_TOKEN,
    sourceToken: env.RELEASE_SOURCE_TOKEN || env.RELEASE_TOKEN, gitopsToken: env.RELEASE_GITOPS_TOKEN, receiptFile: env.RELEASE_RECEIPT_FILE, env });
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
