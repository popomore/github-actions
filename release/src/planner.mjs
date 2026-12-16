import semanticRelease from 'semantic-release';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { generateNotes } from '@semantic-release/release-notes-generator';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { git, digest, sourcePath } from './contract.mjs';
import { canonicalPreview, previewCompatibilityPlan } from './tags.mjs';
export { git, digest };
import { validateUnit, matchPaths } from './unit.mjs';

export function scopedCommits(cwd, commits, unit) {
  const matches = matchPaths(unit.paths ?? ['**'], unit.ignore ?? []);
  return commits.filter(commit => {
    if (!/^[a-f0-9]{40}$/.test(commit.hash)) throw new Error('Invalid commit identity');
    return git(cwd, 'diff-tree', '--root', '--diff-merges=first-parent', '--no-commit-id', '--name-only', '-r', '--no-renames', '-z', commit.hash).split('\0').filter(Boolean).some(matches);
  });
}


function recordedRelease(cwd, base, unit, preview) {
  const candidates = [];
  const tags = git(cwd, 'tag', '--points-at', base.source_sha, '--list', unit.tag_prefix + '*').split('\n').filter(Boolean);
  for (const tag of tags) {
    if (git(cwd, 'cat-file', '-t', `refs/tags/${tag}`) !== 'tag') continue;
    let saved;
    try { saved = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`)); }
    catch { continue; } // Legacy tags without a stored plan remain history.
    if (saved?.kind !== 'semantic-release') continue;
    const version = tag.slice(unit.tag_prefix.length);
    const parsed = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-preview\.[1-9]\d*)?$/.exec(version);
    if (!parsed || Boolean(parsed[4]) !== preview) continue;
    if (saved.schema !== 1 || saved.versioning !== 'semantic-release' || saved.unit !== base.unit
        || saved.repository !== base.repository || saved.source_sha !== base.source_sha || saved.tag !== tag || saved.version !== version
        || saved.channel !== (preview ? 'prerelease' : 'stable') || saved.manifest_path !== base.manifest_path
        || saved.manifest_sha !== base.manifest_sha || saved.type !== base.type || typeof saved.notes !== 'string') throw new Error('Existing release tag has conflicting release provenance');
    candidates.push(saved);
  }
  if (candidates.length > 1) throw new Error('Multiple release plans at the source; cannot recover a unique identity');
  return candidates[0];
}

// Core runs against a disposable local mirror. Its permission probe and fetches
// cannot write to GitHub or the consumer checkout, including credential-free PRs.
export async function planUnit({ cwd = process.cwd(), manifestPath, sourceSha = process.env.GITHUB_SHA, repository, preview = false }) {
  if (!/^[a-f0-9]{40}$/.test(sourceSha ?? '') || git(cwd, 'rev-parse', 'HEAD') !== sourceSha) throw new Error('GITHUB_SHA differs from source SHA');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid source repository');
  sourcePath(manifestPath);
  const bytes = execFileSync('git', ['show', `${sourceSha}:${manifestPath}`], { cwd });
  let unit = validateUnit(JSON.parse(bytes));
  if (preview && unit.prerelease !== 'preview') throw new Error('Unit does not declare a preview channel');
  const root = mkdtempSync(resolve(tmpdir(), 'semantic-release-plan-'));
  const mirror = resolve(root, 'origin.git'), work = resolve(root, 'work');
  const quiet = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  try {
    git(root, 'clone', '--mirror', '--shared', resolve(cwd), mirror);
    git(mirror, 'update-ref', `refs/heads/${unit.branch}`, sourceSha);
    git(mirror, 'symbolic-ref', 'HEAD', `refs/heads/${unit.branch}`);
    const publicTags = new Map();
    // Annotated plans are the durable channel record. Rehydrate core's channel
    // notes and explicitly declared legacy preview projections only in this mirror.
    for (const tag of git(mirror, 'tag', '--list', unit.tag_prefix + '*').split('\n').filter(Boolean)) {
      const canonical = tag.includes('-preview.');
      const projected = unit.preview_tag_compatibility === 'timestamp' &&
        /^\d+\.\d+\.\d+\.[1-9]\d{0,11}-[0-9a-f]{7}$/.test(tag.slice(unit.tag_prefix.length));
      if (!canonical && !projected) continue;
      let saved;
      try { saved = JSON.parse(git(mirror, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`)); }
      catch { if (canonical) throw new Error('Preview tag lacks a semantic-release plan'); else continue; }
      if (projected && saved?.kind !== 'semantic-release-compatibility') continue;
      const source = git(mirror, 'rev-parse', `refs/tags/${tag}^{commit}`);
      const manifest = execFileSync('git', ['show', `${source}:${sourcePath(saved.manifest_path)}`], { cwd: mirror });
      if (saved.unit !== unit.unit || saved.tag !== tag || saved.repository !== repository || saved.source_sha !== source
          || saved.manifest_sha !== digest(manifest)) throw new Error('Preview tag has conflicting release provenance');
      let semanticTag = tag;
      if (projected) {
        const historical = JSON.parse(manifest);
        if (historical.preview_tag_compatibility !== 'timestamp' || historical.type !== 'assets' ||
            historical.unit !== unit.unit || historical.tag_prefix !== unit.tag_prefix ||
            (saved.type !== undefined && saved.type !== 'assets')) throw new Error('Unexpected historical preview policy');
        const original = canonicalPreview(saved, git(mirror, 'log', '-1', '--format=%ct', source));
        semanticTag = original.tag;
        publicTags.set(semanticTag, tag);
        if (git(mirror, 'tag', '--list', semanticTag)) throw new Error('Conflicting semantic preview tags');
        // Old annotations omitted the type. Only the verified historical manifest can supply it.
        git(mirror, '-c', 'user.name=Release planner', '-c', 'user.email=planner@example.invalid',
          'tag', '--no-sign', '-a', semanticTag, source, '-m', JSON.stringify({ ...original, type: historical.type }));
      } else if (saved.kind !== 'semantic-release' || saved.channel !== 'prerelease') {
        throw new Error('Preview tag has conflicting release provenance');
      }
      git(mirror, '-c', 'user.name=Release planner', '-c', 'user.email=planner@example.invalid',
        'notes', '--ref', `semantic-release-${semanticTag}`, 'add', '-f', '-m', JSON.stringify({ channels: ['preview'] }), source);
    }
    // A local stable reference gives core its required stable line while existing
    // products keep their approved real branches and promotion controls.
    const stable = '__semantic_release_stable__';
    if (preview) git(mirror, 'update-ref', `refs/heads/${stable}`, sourceSha);
    git(root, 'clone', '--shared', '--branch', unit.branch, mirror, work);
    // Core discovers configuration even when API options override it. Give the
    // disposable worktree an explicit empty package config so it never executes
    // the product's release.config.* or needs its application dependencies.
    const packageFile = resolve(work, 'package.json');
    let packageStat;
    try { packageStat = lstatSync(packageFile); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (packageStat?.isSymbolicLink()) throw new Error('Package configuration must stay inside the planning checkout');
    const metadata = packageStat ? JSON.parse(readFileSync(packageFile, 'utf8')) : { private: true };
    writeFileSync(packageFile, JSON.stringify({ ...metadata, release: {} }) + '\n');

    const plugin = {
      async analyzeCommits(_config, context) {
        return analyzeCommits({ preset: 'conventionalcommits' }, { ...context, commits: scopedCommits(work, context.commits, unit) });
      },
      async generateNotes(_config, context) {
        // Only the release-note generator sees public tags. Core keeps semantic history.
        const { lastRelease, nextRelease } = context;
        const currentTag = preview && unit.preview_tag_compatibility === 'timestamp'
          ? previewCompatibilityPlan({ tag: nextRelease.gitTag, version: nextRelease.version,
            channel: 'prerelease', source_sha: sourceSha }, git(mirror, 'log', '-1', '--format=%ct', sourceSha)).tag
          : nextRelease.gitTag;
        return generateNotes({ preset: 'conventionalcommits' }, { ...context,
          lastRelease: { ...lastRelease, gitTag: publicTags.get(lastRelease.gitTag) ?? lastRelease.gitTag },
          nextRelease: { ...nextRelease, gitTag: currentTag },
          commits: scopedCommits(work, context.commits, unit),
          options: { ...context.options, repositoryUrl: `https://github.com/${repository}.git` } });
      },
    };
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GITHUB_|GH_|CI$|GIT_CONFIG_)/.test(key)));
    const result = await semanticRelease({ ci: false, dryRun: true, repositoryUrl: pathToFileURL(mirror).href,
      branches: preview ? [{ name: stable, channel: false }, { name: unit.branch, channel: 'preview', prerelease: 'preview' }] : [{ name: unit.branch, channel: false }],
      tagFormat: unit.tag_prefix + '${version}', plugins: [plugin] }, { cwd: work, env, stdout: quiet, stderr: quiet });
    const base = { schema: 1, unit: unit.unit, type: unit.type, source_sha: sourceSha, repository, manifest_path: manifestPath, manifest_sha: digest(bytes), versioning: 'semantic-release' };
    if (!result?.nextRelease) {
      const saved = recordedRelease(mirror, base, unit, preview);
      return saved ? { ...saved, ...base, status: 'exists', created: false } : { ...base, status: 'unchanged', tag: '', created: false };
    }
    const next = result.nextRelease;
    return { ...base, status: 'verified', tag: next.gitTag, version: next.version,
      channel: preview ? 'prerelease' : 'stable', notes: next.notes, previous_tag: result.lastRelease.gitTag ?? '', created: false };
  } finally { quiet.end(); rmSync(root, { recursive: true, force: true }); }
}
