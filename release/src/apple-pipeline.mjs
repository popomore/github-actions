import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyArtifactReceipt } from './apple.mjs';
import { CONTRACT, readUnit, readPlan, samePlan, digest, validateChannelPlan, verifyRemotePlan, git } from './contract.mjs';
import { createTag } from './tags.mjs';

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
export function validateFlowPlan(semantic, env, cwd = process.cwd()) {
  if (semantic.schema !== 1 || semantic.kind !== 'semantic-release' || semantic.contract !== CONTRACT
      || semantic.repository !== env.GITHUB_REPOSITORY || semantic.type !== 'apple' || semantic.manifest_path !== env.APPLE_MANIFEST
      || !sha.test(env.GITHUB_SHA ?? '') || env.GITHUB_EVENT_NAME !== 'push'
      || git(cwd, 'rev-parse', `${env.GITHUB_SHA}^{commit}`) !== semantic.source_sha || git(cwd, 'rev-parse', 'HEAD') !== semantic.source_sha
      || !allowedBranch(semantic.source_branch, env.APPLE_PROFILE)) throw new Error('Apple requires the unified flow plan at its triggering source');
  const { unit, manifestSha } = readUnit(cwd, semantic.source_sha, semantic.manifest_path);
  if (unit.unit !== semantic.unit || unit.type !== 'apple' || semantic.manifest_sha !== manifestSha && semantic.status !== 'disabled') throw new Error('Unified flow plan differs from its Apple unit');
  if (semantic.tag) validateChannelPlan(semantic, { cwd, env, type: 'apple' });
  else if (!['disabled', 'unchanged'].includes(semantic.status) || semantic.source_branch !== 'main' || env.GITHUB_REF !== 'refs/heads/main') throw new Error('Invalid no-release flow plan');
  return semantic;
}
export function platformPlanFromFlow(semantic, env, flowPlanSha256) {
  validateFlowPlan(semantic, env);
  if (!/^[a-f0-9]{64}$/.test(flowPlanSha256 ?? '')) throw new Error('Original unified flow plan checksum is required');
  const preview = semantic.source_branch === 'main';
  return { schema: 1, contract: CONTRACT, repository: semantic.repository, sourceSha: semantic.source_sha, branch: semantic.source_branch,
    runId: env.GITHUB_RUN_ID, ciRunId: '', release: Boolean(semantic.tag), tag: semantic.tag ?? '', version: semantic.version ?? '', notes: semantic.notes ?? '',
    channel: preview ? 'preview' : 'stable', signingMode: preview ? env.APPLE_PREVIEW_SIGNING : 'developer-id',
    flowPlanSha256, semanticPlanDigest: digest(JSON.stringify(semantic)), semanticPlan: semantic };
}
export function validatePlan(plan, env) {
  if (!['preview-only', 'preview-stable', 'maintenance'].includes(env.APPLE_PROFILE)
      || plan.schema !== 1 || typeof plan.release !== 'boolean' || !sha.test(plan.sourceSha)
      || plan.sourceSha !== env.SOURCE_SHA || String(plan.runId) !== env.GITHUB_RUN_ID
      || String(plan.ciRunId ?? '') !== env.CI_RUN_ID || plan.branch !== env.RELEASE_BRANCH
      || (plan.contract === CONTRACT ? env.GITHUB_REF !== (plan.branch === 'main' ? 'refs/heads/main' : `refs/tags/${plan.tag}`) : env.GITHUB_REF !== `refs/heads/${plan.branch}`) || !allowedBranch(plan.branch, env.APPLE_PROFILE)
      || (plan.repository !== undefined && plan.repository !== env.GITHUB_REPOSITORY)) {
    throw new Error('Apple release plan provenance mismatch');
  }
  if (!plan.release) return plan;
  if (env.APPLE_MANIFEST) {
    if (plan.contract !== CONTRACT || plan.signingMode !== signingPolicy(plan, env)) throw new Error('Channel Apple signing policy differs from the saved plan');
    const semantic = plan.semanticPlan;
    if (!/^[a-f0-9]{64}$/.test(plan.flowPlanSha256 ?? '') || plan.semanticPlanDigest !== digest(JSON.stringify(semantic))) throw new Error('Apple platform record lost its unified flow plan binding');
    validateChannelPlan(semantic, { env, type: 'apple' });
    if (semantic.source_sha !== plan.sourceSha || semantic.source_branch !== plan.branch || semantic.tag !== plan.tag || semantic.version !== plan.version
        || semantic.notes !== plan.notes || (semantic.channel === 'prerelease' ? 'preview' : 'stable') !== plan.channel || semantic.manifest_path !== env.APPLE_MANIFEST) throw new Error('Apple plan differs from the shared semantic plan');
  } else if (plan.contract !== undefined) throw new Error('A channel plan requires its source manifest');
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
export async function main(mode, env = process.env) {
  if (!repository.test(env.GITHUB_REPOSITORY) || !env.GH_TOKEN) throw new Error('Explicit workflow token and repository are required');
  if (mode === 'source') {
    if (!['preview-only', 'preview-stable', 'maintenance'].includes(env.APPLE_PROFILE)) throw new Error('Invalid Apple profile');
    if (env.APPLE_SOURCE_MODE === 'channels') {
      const semantic = validateFlowPlan(readPlan(env.APPLE_SEMANTIC_PLAN, env.APPLE_SEMANTIC_PLAN_SHA256), env);
      if (semantic.tag) await verifyRemotePlan(semantic, { token: env.GH_TOKEN, apiUrl: env.GITHUB_API_URL });
      output({ branch: semantic.source_branch, 'source-sha': semantic.source_sha }, env);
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
  } else if (mode === 'retain-input') {
    const bytes = readFileSync(env.APPLE_FLOW_PLAN_FILE);
    readPlan(env.APPLE_FLOW_PLAN_FILE, env.APPLE_FLOW_PLAN_SHA256);
    const directory = resolve(env.RUNNER_TEMP, 'apple-flow-plans'); mkdirSync(directory, { recursive: true });
    const file = resolve(directory, `${env.APPLE_FLOW_PLAN_SHA256}.json`); writeFileSync(file, bytes, { mode: 0o600 });
    appendFileSync(env.GITHUB_ENV, `APPLE_SEMANTIC_PLAN=${file}\nAPPLE_SEMANTIC_PLAN_SHA256=${env.APPLE_FLOW_PLAN_SHA256}\n`);
  } else if (mode === 'plan-from-flow') {
    if (!env.APPLE_MANIFEST || env.APPLE_SOURCE_MODE !== 'channels') throw new Error('A unified flow plan is required');
    const semantic = readPlan(env.APPLE_SEMANTIC_PLAN, env.APPLE_SEMANTIC_PLAN_SHA256);
    const plan = platformPlanFromFlow(semantic, env, env.APPLE_SEMANTIC_PLAN_SHA256);
    mkdirSync(resolve(env.RELEASE_PLAN, '..'), { recursive: true });
    writeFileSync(env.RELEASE_PLAN, JSON.stringify(plan, null, 2) + '\n');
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
    const plan = validatePlan(JSON.parse(readFileSync(env.RELEASE_PLAN, 'utf8')), env);
    if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== plan.sourceSha) throw new Error('Checkout differs from tested source');
    if (mode === 'plan') {
      if (env.APPLE_COMPARE_FLOW_PLAN === 'true') {
        const current = validateFlowPlan(readPlan(env.APPLE_SEMANTIC_PLAN, env.APPLE_SEMANTIC_PLAN_SHA256), env);
        if (!samePlan(current, plan.semanticPlan)) throw new Error('Retained Apple record differs from the unified flow identity');
      }
      output({ release: plan.release, tag: plan.tag ?? '', version: plan.version ?? '', channel: plan.channel ?? '' }, env);
    } else if (mode === 'guard') {
      if (plan.contract === CONTRACT && plan.channel === 'stable') {
        const access = await api('', env);
        if (access.full_name !== env.GITHUB_REPOSITORY || access.permissions?.push !== true) throw new Error('Stable signing requires a token with push access to inspect draft candidates');
        // The stable trigger tag must already exist. A prior draft/published
        // candidate still prohibits a second signing build without retained bytes.
        for (let page = 1; ; page++) {
          const releases = await api(`releases?per_page=100&page=${page}`, env);
          if (!Array.isArray(releases)) throw new Error('Invalid release candidate list');
          if (releases.some(row => row.tag_name === plan.tag)) throw new Error('Recover the original signed packages for the existing release candidate');
          if (releases.length < 100) break;
        }
        await verifyRemotePlan(plan.semanticPlan, { token: env.GH_TOKEN, apiUrl: env.GITHUB_API_URL });
      } else if (await api(`git/ref/tags/${encodeURIComponent(plan.tag)}`, env, true)) throw new Error('Refuse to rebuild an existing tag; recover the original signed packages');
    } else if (mode === 'authorize') {
      if (plan.contract !== CONTRACT) throw new Error('Channel authorization requires the shared plan');
      await verifyRemotePlan(plan.semanticPlan, { token: env.GH_TOKEN, apiUrl: env.GITHUB_API_URL });
      if (plan.channel === 'preview') await createTag(plan.semanticPlan, { token: env.GH_TOKEN, apiUrl: env.GITHUB_API_URL });
    } else if (mode === 'verify') {
      const paths = verifyPackages(plan, env);
      appendFileSync(env.GITHUB_OUTPUT, `paths<<APPLE_SIGNED_PATHS\n${paths.join('\n')}\nAPPLE_SIGNED_PATHS\n`);
    } else throw new Error('Unknown Apple release phase');
  }
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
