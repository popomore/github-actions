// Resolve a release plan for a tag push from the annotated tag and the source
// manifest. A branch dry-run reports the current identity without a tag.
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalPreview } from './tags.mjs';
import { historicalPreviewType, readUnit, resolveSource, git, parseSemanticTag, safeTag } from './contract.mjs';
const input = (name, fallback = '') => process.env[`RELEASE_${name.toUpperCase().replaceAll('-', '_')}`] || fallback;
try {
  const cwd = process.cwd(), dryRun = input('dry-run', 'true');
  if (!['true', 'false'].includes(dryRun)) throw new Error('dry-run must be boolean');
  const manifestPath = input('manifest'), event = process.env.GITHUB_EVENT_NAME, refType = process.env.GITHUB_REF_TYPE;
  if (!manifestPath) throw new Error('manifest is required');
  const tag = input('tag') || (refType === 'tag' ? process.env.GITHUB_REF_NAME : '');
  const tagPush = event === 'push' && refType === 'tag' && tag === process.env.GITHUB_REF_NAME;
  if (!tagPush && dryRun !== 'true') throw new Error(tag
    ? 'Publication requires the triggering tag push'
    : 'A semantic release requires its planned tag');
  const sourceSha = tag && !tagPush
    ? git(cwd, 'rev-parse', `refs/tags/${safeTag(tag)}^{commit}`)
    : process.env.GITHUB_SHA;
  const { unit, manifestSha } = readUnit(cwd, sourceSha, manifestPath);
  let plan;
  if (tag) {
    plan = resolveSource({ manifest: { ...unit, manifestSha }, manifestPath, tag, event: 'push', refType: 'tag', refName: tag, sha: sourceSha, cwd });
    plan = { ...plan, status: 'verified', created: false };
  } else {
    let nearest = git(cwd, 'describe', '--tags', '--abbrev=0', '--match', `${unit.tag_prefix}[0-9]*`, sourceSha);
    if (unit.preview_tag_compatibility === 'timestamp' && /[.]\d+-[a-f0-9]{7}$/.test(nearest)) {
      const ref = 'refs/tags/' + safeTag(nearest);
      const sha = git(cwd, 'rev-parse', ref + '^{commit}');
      const saved = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', ref));
      if (saved.tag !== nearest || saved.source_sha !== sha || saved.repository !== process.env.GITHUB_REPOSITORY ||
          saved.unit !== unit.unit || historicalPreviewType(saved, cwd) !== unit.type) throw new Error('Unexpected preview origin');
      nearest = canonicalPreview(saved, git(cwd, 'log', '-1', '--format=%ct', sha)).tag;
    }
    const identity = parseSemanticTag(nearest, unit.tag_prefix);
    plan = { schema: 1, ...identity, unit: unit.unit, type: unit.type, tag: '', tag_version: '',
      version: identity.version, channel: 'qa', automatic: false, source_sha: process.env.GITHUB_SHA, repository: process.env.GITHUB_REPOSITORY, manifest_path: manifestPath, manifest_sha: manifestSha, versioning: 'semantic-release' };
  }
  const file = resolve(input('receipt-file', resolve(process.env.RUNNER_TEMP || cwd, 'release-source.json')));
  const receipt = { ...plan, workflow_sha: process.env.GITHUB_WORKFLOW_SHA ?? '', run_id: process.env.GITHUB_RUN_ID ?? '', run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? '' };
  writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    const out = { unit: plan.unit, type: plan.type, tag: plan.tag, version: plan.version, versioning: plan.versioning, channel: plan.channel, 'source-sha': plan.source_sha,
      'tag-object-sha': plan.tag_object_sha ?? '', 'manifest-sha': plan.manifest_sha, status: plan.status ?? 'prepared', receipt: file };
    for (const [key, value] of Object.entries(out)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value ?? ''}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Release ${plan.unit}: ${plan.tag || 'no tag'} (${plan.channel}); source \`${plan.source_sha}\`\n`);
  console.log(JSON.stringify({ unit: plan.unit, tag: plan.tag, version: plan.version, channel: plan.channel, status: plan.status ?? 'prepared' }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
