// Source-bound release contract. A plan is the JSON recorded in an annotated
// release tag by the planner; every consumer re-derives it from the tag and the
// source manifest instead of trusting a transported copy.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { GitHub } from './delivery/github.mjs';
import { validateUnit } from './unit.mjs';

export const TYPES = ['assets', 'npm', 'python', 'image', 'cloudflare-worker'];
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function gitRaw(cwd, ...args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { throw new Error(`Git operation failed: ${args[0]}${error.stderr ? `\n${String(error.stderr).trim().slice(-2048)}` : ''}`); }
}
export function git(cwd, ...args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd(); }
  catch (error) { const detail = String(error.stderr || '').trim().slice(-2048); throw new Error(`Git operation failed: ${args[0]}${detail ? `\n${detail}` : ''}`); }
}
export function sourcePath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.split('/').some(p => !p || p === '.' || p === '..') || /[\r\n:\\]/.test(value)) throw new Error('Invalid source path: must be a relative path without ..');
  return value;
}
export function fullSha(value) {
  if (!/^[a-f0-9]{40}$/.test(value ?? '')) throw new Error('A full source SHA is required');
  return value;
}
export function safeTag(value) {
  if (!value || value.startsWith('-') || /[\s~^:?*\[\\\x00-\x1f]/.test(value) || value.includes('..') || value.includes('@{') || value.endsWith('/') || value.endsWith('.')) throw new Error('Invalid release tag');
  return value;
}
// Semantic tags are <prefix>x.y.z; a -preview.N suffix marks the preview channel.
export function parseSemanticTag(tag, prefix = 'v') {
  const match = new RegExp(`^${prefix}(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-preview\\.([1-9]\\d*))?$`).exec(tag ?? '');
  if (!match) throw new Error(`Semantic release tag must be ${prefix}x.y.z or ${prefix}x.y.z-preview.N`);
  const [, major, minor, patch, preview] = match, base = `${major}.${minor}.${patch}`;
  return { tag, base_version: base, timestamp: '', short_sha: '', tag_version: preview ? `${base}-preview.${preview}` : base,
    version: preview ? `${base}-preview.${preview}` : base, channel: preview ? 'prerelease' : 'stable', automatic: Boolean(preview) };
}
export function readUnit(cwd, sourceSha, manifestPath) {
  fullSha(sourceSha);
  const bytes = gitRaw(cwd, 'show', `${sourceSha}:${sourcePath(manifestPath)}`);
  let unit;
  try { unit = JSON.parse(bytes); } catch { throw new Error(`Invalid JSON in ${manifestPath} at ${sourceSha}`); }
  validateUnit(unit);
  if (!TYPES.includes(unit.type)) throw new Error(`Unsupported release unit type: ${unit.type}`);
  return { unit, manifestSha: digest(bytes) };
}
// Only a source-bound historical manifest can supply an omitted asset type.
export function historicalPreviewType(saved, cwd) {
  const { unit, manifestSha } = readUnit(cwd, saved.source_sha, saved.manifest_path);
  if (unit.preview_tag_compatibility !== 'timestamp' || unit.type !== 'assets' ||
      unit.unit !== saved.unit || manifestSha !== saved.manifest_sha ||
      saved.kind !== 'semantic-release-compatibility' || saved.channel !== 'timestamp' ||
      saved.semantic_tag !== unit.tag_prefix + saved.semantic_version ||
      (saved.type !== undefined && saved.type !== unit.type)) throw new Error('Unexpected historical preview policy');
  return unit.type;
}
export function validatePlan(plan) {
  if (plan.schema !== 1 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plan.unit ?? '')) throw new Error('Invalid release plan');
  fullSha(plan.source_sha);
  if (plan.tag_object_sha) fullSha(plan.tag_object_sha);
  if (plan.tag) safeTag(plan.tag);
  if (!/^[a-zA-Z0-9.+-]+$/.test(plan.version ?? '')) throw new Error('Invalid release version');
  return plan;
}
// Resolve the release identity for a tag push from the annotated tag and the
// source manifest. The tag message is the immutable record written by the planner.
export function resolveSource({ manifest, manifestPath, tag, sha, event, refType, refName, dryRun = false, repository, cwd = process.cwd() }) {
  const requestedSha = fullSha(sha);
  const tagPush = event === 'push' && refType === 'tag' && tag === refName;
  const inspection = dryRun === true && !tagPush;
  const manual = inspection && event === 'workflow_dispatch';
  if (!tag || (!inspection && !tagPush)) throw new Error('Publication requires the triggering tag push');
  const identity = parseSemanticTag(safeTag(tag), manifest.tag_prefix ?? 'v');
  const preview = identity.channel === 'prerelease';
  const branch = manifest.flow === 'channels' && !preview ? 'release' : manifest.branch ?? 'main';
  if (manifest.flow === 'channels' && preview && !manual) throw new Error('Preview identity tags are not delivery events');
  if (identity.channel === 'prerelease' && manifest.prerelease !== 'preview') throw new Error('Unit does not declare a preview channel');
  if (git(cwd, 'cat-file', '-t', `refs/tags/${tag}`) !== 'tag') throw new Error('Expected an annotated tag');
  const sourceSha = fullSha(git(cwd, 'rev-parse', `refs/tags/${tag}^{commit}`));
  if (sourceSha !== requestedSha) throw new Error('Tag moved from the workflow event source SHA');
  if (git(cwd, 'cat-file', '-t', requestedSha) === 'tag' && git(cwd, 'rev-parse', `refs/tags/${tag}`) !== requestedSha) throw new Error('Tag object moved from the workflow event source SHA');
  git(cwd, 'merge-base', '--is-ancestor', sourceSha, `refs/remotes/origin/${branch}`);
  const saved = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`));
  if (inspection && (!repository || saved.repository !== repository)) throw new Error('Unexpected tag repository');
  if (saved.kind !== 'semantic-release' || saved.unit !== manifest.unit || saved.tag !== tag || saved.version !== identity.version
      || saved.channel !== identity.channel || saved.source_sha !== sourceSha || saved.manifest_sha !== manifest.manifestSha
      || saved.manifest_path !== manifestPath || (saved.type !== undefined && saved.type !== manifest.type)) throw new Error('Semantic release tag differs from its source policy');
  return { schema: 1, ...identity, unit: manifest.unit, type: manifest.type, source_sha: sourceSha, repository: saved.repository,
    tag_object_sha: fullSha(git(cwd, 'rev-parse', `refs/tags/${tag}`)), manifest_path: manifestPath, manifest_sha: manifest.manifestSha,
    versioning: 'semantic-release', notes: typeof saved.notes === 'string' ? saved.notes : '' };
}
// Publication is bound to the event SHA. A manual verification can select a
// historical tag, so its source SHA comes from that tag instead.
export function verifyCheckout(plan, root = process.cwd(), env = process.env, { dryRun = false } = {}) {
  validatePlan(plan);
  if (dryRun && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && plan.tag) {
    if (git(root, 'rev-parse', `refs/tags/${plan.tag}^{commit}`) !== plan.source_sha) throw new Error('Selected tag differs from release source SHA');
  } else if (env.GITHUB_SHA !== plan.source_sha) throw new Error('GITHUB_SHA differs from release source SHA');
  if (plan.manifest_path && digest(readFileSync(inside(root, plan.manifest_path))) !== plan.manifest_sha) throw new Error('Workspace manifest differs from release source');
  return plan;
}
export async function verifyRemoteSource(plan, { token, apiUrl, timestampPreview = false, fetchImpl = fetch, cwd = process.cwd() } = {}) {
  if (!plan.tag) return;
  const api = new GitHub({ token, repository: plan.repository, apiUrl, fetchImpl });
  let object = (await api.request('GET', api.repo(`/git/ref/tags/${encodeURIComponent(plan.tag)}`))).object;
  if (plan.tag_object_sha && object.sha !== plan.tag_object_sha) throw new Error('Remote release tag object moved or changed its immutable plan');
  for (let n = 0; object.type === 'tag' && n < 5; n++) object = (await api.request('GET', api.repo(`/git/tags/${fullSha(object.sha)}`))).object;
  if (object.type !== 'commit' || object.sha !== plan.source_sha) throw new Error('Remote release tag moved or no longer identifies the planned source');
  // Re-read the plan from the remote tag so a local checkout cannot vouch for itself.
  if (plan.tag_object_sha) {
    const saved = JSON.parse((await api.request('GET', api.repo(`/git/tags/${plan.tag_object_sha}`))).message);
    if (timestampPreview && (plan.channel !== 'timestamp' || plan.kind !== 'semantic-release-compatibility' ||
        saved.semantic_tag !== plan.semantic_tag || saved.semantic_version !== plan.semantic_version)) {
      throw new Error('Remote compatibility projection differs');
    }
    if (timestampPreview && saved.type === undefined) saved.type = historicalPreviewType(saved, cwd);
    const expectedKind = timestampPreview ? 'semantic-release-compatibility' : 'semantic-release';
    if (plan.flow === 'channels' && (saved.kind !== expectedKind || ['repository', 'unit', 'type', 'manifest_path', 'channel', 'notes'].some(key => saved[key] !== plan[key]))) throw new Error('Remote channel plan differs');
    if (saved.source_sha !== plan.source_sha || saved.tag !== plan.tag || saved.version !== plan.version || saved.manifest_sha !== plan.manifest_sha) throw new Error('Remote release tag plan differs');
  }
  void cwd;
}
export function inside(root, path, { existing = true } = {}) {
  root = realpathSync(root);
  const value = resolve(root, path);
  const actual = existing ? realpathSync(value) : value;
  const rel = relative(root, actual);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Release path escapes the workspace');
  return actual;
}
export function artifactVersion(plan, type = plan.type) {
  return type === 'python' ? plan.version.replace(/-preview\.(\d+)$/, '.dev$1') : plan.version;
}
export { basename };
