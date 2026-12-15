import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPreview } from './tags.mjs';
import { verifyArtifactReceipt } from './apple.mjs';

import { digest, git, readUnit, parseSemanticTag, verifyCheckout, verifyRemoteSource, inside } from './contract.mjs';

const sha = /^[a-f0-9]{40}$/;
const repository = /^[\w.-]+\/[\w.-]+$/;
const identifier = /^[1-9]\d*$/;
export function validateSource(run, workflow, env, tip) {
  const branch = run.head_branch;
  if (String(run.id) !== env.CI_RUN_ID || run.workflow_id !== workflow.id
      || run.path !== `.github/workflows/${env.APPLE_CI_WORKFLOW}`
      || run.event !== 'push' || run.status !== 'completed' || run.conclusion !== 'success'
      || run.repository?.full_name !== env.GITHUB_REPOSITORY
      || run.head_repository?.full_name !== env.GITHUB_REPOSITORY || !sha.test(run.head_sha)
      || env.GITHUB_REF !== `refs/heads/${branch}` || !allowedBranch(branch, env.APPLE_PROFILE)
      || (tip !== run.head_sha && Number(env.GITHUB_RUN_ATTEMPT || 1) === 1)) {
    throw new Error('Release requires official successful push CI at the selected branch tip');
  }
  return { branch, 'source-sha': run.head_sha };
}
export function allowedBranch(branch, profile) {
  return branch === 'main' || profile !== 'preview-only' && (branch === 'release'
    || profile === 'maintenance' && /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?\.x$/.test(branch));
}
export function validatePush(env, tip) {
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main' || !sha.test(env.GITHUB_SHA)
      || tip.object?.type !== 'commit' || (tip.object.sha !== env.GITHUB_SHA && Number(env.GITHUB_RUN_ATTEMPT || 1) === 1)) {
    throw new Error('Preview requires an official main push at the branch tip');
  }
  return { branch: 'main', 'source-sha': env.GITHUB_SHA };
}
function signingPolicy(plan, env) {
  const mode = plan.channel === 'stable' ? env.APPLE_STABLE_SIGNING : env.APPLE_PREVIEW_SIGNING;
  if (typeof mode !== 'string' || !/^[a-z]+(?:-[a-z]+)*$/.test(mode)) throw new Error('The platform Action must declare its signing policy');
  return mode;
}
// Channel delivery consumes the exact planner output. The platform projection
// can identify a signed build but never allocates a new version or writes tags.
export function projectChannel(raw, env, unit, commitTime) {
  const plan = JSON.parse(raw);
  const timestamp = plan.channel === 'timestamp';
  const preview = timestamp || plan.channel === 'prerelease';
  if (preview && timestamp !== (unit.preview_tag_compatibility === 'timestamp')) {
    throw new Error('Preview format differs from the source manifest');
  }
  const semantic = timestamp ? canonicalPreview(plan, commitTime) : plan;
  const identity = parseSemanticTag(semantic.tag, unit.tag_prefix);
  const branch = preview ? 'main' : 'release';
  if (!['preview-only', 'preview-stable', 'maintenance'].includes(env.APPLE_PROFILE)
      || env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== (preview ? 'refs/heads/main' : 'refs/tags/' + plan.tag)
      || env.GITHUB_SHA !== plan.source_sha || plan.repository !== env.GITHUB_REPOSITORY
      || unit.flow !== 'channels' || unit.type !== 'assets' || unit.unit !== plan.unit || plan.type !== unit.type
      || !sha.test(plan.tag_object_sha) || identity.channel !== semantic.channel || identity.version !== semantic.version
      || (preview && !unit.auto_on_main) || !allowedBranch(branch, env.APPLE_PROFILE)
      || (env.APPLE_PLAN_DIGEST && env.APPLE_PLAN_DIGEST !== digest(raw))) {
    throw new Error('Unexpected Apple channel identity');
  }
  const signingMode = preview ? env.APPLE_PREVIEW_SIGNING : 'developer-id';
  if (!['developer-id', 'ad-hoc'].includes(signingMode)) throw new Error('Unsupported signing policy');
  return { schema: 1, release: true, branch, repository: plan.repository, sourceSha: plan.source_sha,
    runId: env.GITHUB_RUN_ID, ciRunId: '', version: plan.version, tag: plan.tag, notes: plan.notes,
    channel: timestamp ? 'timestamp' : preview ? 'preview' : 'stable', signingMode, planSha256: digest(raw), semantic: plan };
}

async function verifyChannel(env) {
  if (env.CI_RUN_ID || (env.SOURCE_SHA && env.SOURCE_SHA !== env.GITHUB_SHA))
    throw new Error('Channels require the original event source');
  const raw = env.APPLE_CHANNEL_PLAN;
  const plan = JSON.parse(raw);
  const cwd = process.cwd();
  verifyCheckout(plan, cwd, env);
  const { unit, manifestSha } = readUnit(cwd, plan.source_sha, plan.manifest_path);
  if (manifestSha !== plan.manifest_sha) throw new Error('Apple manifest changed');
  const commitTime = plan.channel === 'timestamp' ? git(cwd, 'log', '-1', '--format=%ct', plan.source_sha) : undefined;
  const projection = projectChannel(raw, env, unit, commitTime);
  if (projection.branch === 'release') git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, 'refs/remotes/origin/release');
  await verifyRemoteSource({ ...plan, flow: 'channels' }, { token: env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, cwd, timestampPreview: projection.channel === 'timestamp' });
  return projection;
}

export function validatePlan(plan, env) {
  if (!['preview-only', 'preview-stable', 'maintenance'].includes(env.APPLE_PROFILE)
      || plan.schema !== 1 || typeof plan.release !== 'boolean' || !sha.test(plan.sourceSha)
      || plan.sourceSha !== env.SOURCE_SHA || String(plan.runId) !== env.GITHUB_RUN_ID
      || String(plan.ciRunId ?? '') !== env.CI_RUN_ID || plan.branch !== env.RELEASE_BRANCH
      || env.GITHUB_REF !== (env.APPLE_SOURCE_MODE === 'channels' && plan.branch === 'release' ? `refs/tags/${plan.tag}` : `refs/heads/${plan.branch}`) || !allowedBranch(plan.branch, env.APPLE_PROFILE)
      || (plan.repository !== undefined && plan.repository !== env.GITHUB_REPOSITORY)) {
    throw new Error('Apple release plan provenance mismatch');
  }
  if (!plan.release) return plan;
  const preview = plan.branch === 'main';
  if (plan.signingMode !== undefined && plan.signingMode !== signingPolicy(plan, env)) throw new Error('Signing policy changed after planning');
  if (!/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v\d+\.\d+\.\d+(?:-preview\.[1-9]\d*|\.[1-9]\d{0,11}-[a-f0-9]{7})?$/.test(plan.tag)
      || !/^\d+\.\d+\.\d+(?:-preview\.[1-9]\d*|-[1-9]\d*\.g[a-f0-9]{7})?$/.test(plan.version)
      || !['preview', 'timestamp', 'stable'].includes(plan.channel)
      || preview === (plan.channel === 'stable') || typeof plan.notes !== 'string' || !plan.notes.trim()
      || preview !== (/-preview\./.test(plan.tag) || /\.\d+-[a-f0-9]{7}$/.test(plan.tag))) {
    throw new Error('Apple release channel or version differs from policy');
  }
  const rawVersion = plan.tag.replace(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v/, '');
  if (plan.channel === 'timestamp') {
    const projection = /^(\d+\.\d+\.\d+)\.([1-9]\d{0,11})-([a-f0-9]{7})$/.exec(rawVersion);
    if (!projection || plan.version !== `${projection[1]}-${projection[2]}.g${projection[3]}`
        || projection[3] !== plan.sourceSha.slice(0, 7)) throw new Error('Preview projection differs from the planned source');
  } else if (rawVersion !== plan.version) throw new Error('Tag differs from the planned version');
  return plan;
}
export function selectArtifact(artifacts, name) {
  const matches = artifacts.filter(artifact => artifact.name === name);
  if (matches.length > 1 || matches.some(artifact => artifact.expired || !identifier.test(String(artifact.id)))) {
    throw new Error('Expected one unexpired artifact from the original run; refuse to rebuild');
  }
  return matches[0];
}
export function verifyPackages(plan, env) {
  const directory = realpathSync(resolve(env.APPLE_ARTIFACT_DIRECTORY));
  const receipt = JSON.parse(readFileSync(resolve(directory, 'validated-artifacts.json'), 'utf8'));
  const names = Object.keys(receipt.files ?? {});
  if (!names.length) throw new Error('No signed release assets');
  for (const name of [...names, 'validated-artifacts.json']) {
    if (/[\r\n]/.test(name)) throw new Error('Invalid release asset name');
    const path = resolve(directory, name);
    if (!lstatSync(path).isFile() || relative(directory, realpathSync(path)) !== name) throw new Error('Release assets must be regular files within the artifact directory');
  }
  verifyArtifactReceipt({ plan, directory, planFile: env.RELEASE_PLAN, assetNames: names,
    signingMode: signingPolicy(plan, env) });
  return [...names, 'validated-artifacts.json'].map(name => resolve(directory, name));
}
function output(values, env) {
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(String(value))) throw new Error('Invalid workflow output');
    appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}
async function api(path, env, optional = false) {
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`, {
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`Release API failed (${response.status}); refusing to continue`);
  return response.json();
}
// Called only when the original run has no signed artifact to restore.
export async function guardBuild(plan, env, request = api) {
  if (env.APPLE_SOURCE_MODE === 'channels') {
    if (env.GITHUB_RUN_ATTEMPT !== '1' ||
        (plan.branch === 'main' && JSON.parse(env.APPLE_CHANNEL_PLAN).created !== true)) {
      throw new Error('Refuse to rebuild a channel release; recover the original signed packages');
    }
    const destination = env.APPLE_DISTRIBUTION_REPOSITORY;
    let target = env;
    if (destination && destination !== env.GITHUB_REPOSITORY) {
      if (!repository.test(destination) || destination.split('/').some(part => /^\.{1,2}$/.test(part))) {
        throw new Error('Invalid Apple distribution repository');
      }
      target = { ...env, GITHUB_REPOSITORY: destination, GH_TOKEN: env.APPLE_DISTRIBUTION_TOKEN || env.GH_TOKEN };
      // A private destination without read access can also return 404 for the tag.
      await request('releases?per_page=1', target);
    }
    if (await request(`releases/tags/${encodeURIComponent(plan.tag)}`, target, true)) {
      throw new Error('Refuse to rebuild a channel release; recover the original signed packages');
    }
  } else if (await request(`git/ref/tags/${encodeURIComponent(plan.tag)}`, env, true)) {
    throw new Error('Refuse to rebuild an existing tag; recover the original signed packages');
  }
}
export async function main(mode, env = process.env) {
  if (!repository.test(env.GITHUB_REPOSITORY) || !env.GH_TOKEN) throw new Error('Explicit workflow token and repository are required');
  if (mode === 'source') {
    if (!['preview-only', 'preview-stable', 'maintenance'].includes(env.APPLE_PROFILE)) throw new Error('Invalid Apple profile');
    if (env.APPLE_SOURCE_MODE === 'channels') {
      const projected = await verifyChannel(env);
      output({ branch: projected.branch, 'source-sha': projected.sourceSha }, env);
    } else if (env.APPLE_SOURCE_MODE === 'push') {
      const tip = await api('git/ref/heads/main', env);
      output(validatePush(env, tip), env);
    } else {
      if (env.APPLE_SOURCE_MODE !== 'ci' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || !identifier.test(env.CI_RUN_ID)
          || !/^[\w-]+\.ya?ml$/.test(env.APPLE_CI_WORKFLOW)) throw new Error('CI release requires a tested branch dispatch');
      const run = await api(`actions/runs/${env.CI_RUN_ID}`, env);
      const workflow = await api(`actions/workflows/${env.APPLE_CI_WORKFLOW}`, env);
      if (!allowedBranch(run.head_branch, env.APPLE_PROFILE)) throw new Error('Not a configured release branch');
      const tip = await api(`git/ref/heads/${encodeURIComponent(run.head_branch)}`, env);
      output(validateSource(run, workflow, env, tip.object?.sha), env);
    }
  } else if (mode === 'find') {
    if (!identifier.test(env.GITHUB_RUN_ID)) throw new Error('Invalid original run');
    const artifacts = [];
    for (let page = 1; ; page++) {
      const result = await api(`actions/runs/${env.GITHUB_RUN_ID}/artifacts?per_page=100&page=${page}`, env);
      artifacts.push(...result.artifacts);
      if (result.artifacts.length < 100) break;
    }
    const artifact = selectArtifact(artifacts, env.APPLE_FIND_ARTIFACT);
    output({ exists: Boolean(artifact), ...(artifact ? { id: artifact.id } : {}) }, env);
  } else {
    const channel = env.APPLE_SOURCE_MODE === 'channels' ? await verifyChannel(env) : null;
    if (channel && mode === 'plan' && env.APPLE_INITIALIZE === 'true') {
      mkdirSync(dirname(env.RELEASE_PLAN), { recursive: true });
      inside(process.cwd(), dirname(env.RELEASE_PLAN));
      writeFileSync(env.RELEASE_PLAN, JSON.stringify(channel) + '\n', { flag: 'wx' });
    }
    const plan = validatePlan(JSON.parse(readFileSync(env.RELEASE_PLAN, 'utf8')), env);
    if (channel && JSON.stringify(channel) !== JSON.stringify(plan)) throw new Error('Retained plan differs from original Apple channel');
    if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== plan.sourceSha) throw new Error('Checkout differs from tested source');
    if (mode === 'plan') output({ release: plan.release, tag: plan.tag ?? '', version: plan.version ?? '', channel: plan.channel ?? '' }, env);
    else if (mode === 'guard') {
      await guardBuild(plan, env);
    } else if (mode === 'verify') {
      const paths = verifyPackages(plan, env);
      appendFileSync(env.GITHUB_OUTPUT, `paths<<APPLE_SIGNED_PATHS\n${paths.join('\n')}\nAPPLE_SIGNED_PATHS\n`);
    } else throw new Error('Unknown Apple release phase');
  }
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
