import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GitHub } from './delivery/github.mjs';

export const CONTRACT = 'main-preview-release-stable-v1';
export const TYPES = ['assets', 'npm', 'python', 'rust', 'image', 'cloudflare-worker', 'apple', 'git'];
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function git(cwd, ...args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd(); }
  catch { throw new Error(`Git operation failed: ${args[0]}`); }
}
export function sourcePath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.split('/').some(p => !p || p === '.' || p === '..') || /[\r\n:\\]/.test(value)) throw new Error('Invalid source path');
  return value;
}
export function readUnit(cwd, sourceSha, manifestPath) {
  if (!/^[a-f0-9]{40}$/.test(sourceSha ?? '')) throw new Error('A full source SHA is required');
  const bytes = execFileSync('git', ['show', `${sourceSha}:${sourcePath(manifestPath)}`], { cwd });
  const unit = JSON.parse(bytes);
  if (unit.schema !== 1 || unit.versioning !== 'semantic-release' || !TYPES.includes(unit.type)
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(unit.unit ?? '') || unit.branch !== 'main'
      || !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v$/.test(unit.tag_prefix ?? '')
      || typeof unit.auto_on_main !== 'boolean' || (unit.auto_on_release !== undefined && typeof unit.auto_on_release !== 'boolean')) throw new Error('Invalid channel release unit');
  return { unit, manifestSha: digest(bytes) };
}
const identityKeys = ['schema', 'kind', 'contract', 'unit', 'type', 'repository', 'source_sha', 'source_branch', 'manifest_path', 'manifest_sha', 'versioning', 'tag', 'version', 'channel', 'notes', 'previous_tag'];
export function samePlan(a, b) { return identityKeys.every(key => a[key] === b[key]); }
export function annotatedPlan(cwd, tag) {
  if (!/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v\d+\.\d+\.\d+$/.test(tag ?? '') || git(cwd, 'cat-file', '-t', `refs/tags/${tag}`) !== 'tag') throw new Error('Stable requires an annotated semantic release tag');
  let plan;
  try { plan = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`)); }
  catch { throw new Error('Tag lacks its immutable semantic release plan'); }
  if (plan.tag !== tag || git(cwd, 'rev-parse', `refs/tags/${tag}^{commit}`) !== plan.source_sha) throw new Error('Tag differs from the recorded source');
  return { ...plan, tag_object_sha: git(cwd, 'rev-parse', `refs/tags/${tag}`) };
}
export function readPlan(file, expectedHash) {
  const bytes = readFileSync(file);
  if (!/^[a-f0-9]{64}$/.test(expectedHash ?? '') || digest(bytes) !== expectedHash) throw new Error('Release plan checksum mismatch');
  return JSON.parse(bytes);
}
export function validateChannelPlan(plan, { cwd = process.cwd(), env = process.env, dryRun = false, type } = {}) {
  if (plan.schema !== 1 || plan.kind !== 'semantic-release' || plan.contract !== CONTRACT || plan.versioning !== 'semantic-release'
      || !['verified', 'created', 'exists'].includes(plan.status) || !/^[\w.-]+\/[\w.-]+$/.test(plan.repository ?? '')
      || plan.repository !== env.GITHUB_REPOSITORY || typeof plan.notes !== 'string' || !plan.notes.trim()) throw new Error('Invalid semantic channel plan');
  const { unit, manifestSha } = readUnit(cwd, plan.source_sha, plan.manifest_path);
  const preview = plan.channel === 'prerelease';
  if (!['prerelease', 'stable'].includes(plan.channel) || plan.source_branch !== (preview ? 'main' : 'release')
      || plan.type !== unit.type || type && type !== plan.type || plan.unit !== unit.unit || plan.manifest_sha !== manifestSha
      || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-preview\.[1-9]\d*)?$/.test(plan.version ?? '')
      || preview !== /-preview\./.test(plan.version) || plan.tag !== unit.tag_prefix + plan.version) throw new Error('Plan differs from its source unit or channel');
  if (git(cwd, 'rev-parse', '--is-shallow-repository') !== 'false' || git(cwd, 'rev-parse', 'HEAD') !== plan.source_sha) throw new Error('Plan requires full history at its exact source');
  if (dryRun && env.GITHUB_EVENT_NAME === 'pull_request' && preview) git(cwd, 'merge-base', '--is-ancestor', 'refs/remotes/origin/main', plan.source_sha);
  else git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, `refs/remotes/origin/${plan.source_branch}`);
  if (!preview) {
    const saved = annotatedPlan(cwd, plan.tag);
    if (!samePlan(saved, plan) || plan.tag_object_sha && plan.tag_object_sha !== saved.tag_object_sha) throw new Error('Stable plan differs from its annotated tag');
  }
  if (!dryRun) {
    if (env.GITHUB_EVENT_NAME !== 'push') throw new Error('Delivery requires the original push event');
    if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '')) throw new Error('Invalid triggering source');
    const ref = preview ? 'refs/heads/main' : `refs/tags/${plan.tag}`;
    if (env.GITHUB_REF !== ref || git(cwd, 'rev-parse', `${env.GITHUB_SHA}^{commit}`) !== plan.source_sha) throw new Error('Delivery source differs from its triggering event');
    if (preview && !unit.auto_on_main) throw new Error('Automatic preview is paused');
    if (!preview && git(cwd, 'cat-file', '-t', env.GITHUB_SHA) === 'tag' && env.GITHUB_SHA !== git(cwd, 'rev-parse', ref)) throw new Error('Triggering tag object moved');
  }
  return unit;
}
export async function verifyRemotePlan(plan, { token, apiUrl, fetchImpl = fetch } = {}) {
  const api = new GitHub({ token, repository: plan.repository, apiUrl, fetchImpl });
  const branch = await api.request('GET', api.repo(`/git/ref/heads/${plan.source_branch}`));
  if (branch.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(branch.object.sha ?? '')) throw new Error('Invalid release branch reference');
  if (plan.channel === 'prerelease') {
    if (branch.object.sha !== plan.source_sha) throw new Error('Main advanced; use the newer preview source');
  } else {
    const compare = await api.request('GET', api.repo(`/compare/${plan.source_sha}...${branch.object.sha}`));
    if (!['ahead', 'identical'].includes(compare.status) || compare.merge_base_commit?.sha !== plan.source_sha) throw new Error('Stable source is outside release history');
    const ref = await api.request('GET', api.repo(`/git/ref/tags/${encodeURIComponent(plan.tag)}`));
    if (ref.object?.type !== 'tag' || plan.tag_object_sha && ref.object.sha !== plan.tag_object_sha) throw new Error('Remote stable tag object differs');
    const tag = await api.request('GET', api.repo(`/git/tags/${ref.object.sha}`));
    let saved; try { saved = JSON.parse(tag.message); } catch { throw new Error('Remote tag plan is invalid'); }
    if (tag.object?.type !== 'commit' || tag.object.sha !== plan.source_sha || !samePlan(saved, plan)) throw new Error('Remote stable plan differs');
  }
}
export function artifactVersion(plan, type = plan.type) {
  return type === 'python' ? plan.version.replace(/-preview\.(\d+)$/, '.dev$1') : plan.version;
}
