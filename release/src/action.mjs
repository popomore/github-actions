import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { planUnit } from './planner.mjs';
import { readReleaseUnits, releaseRoute, shouldPromoteRelease, git } from './unit.mjs';
import { createTag, verifyBranchTip, fastForwardBranch, previewCompatibilityPlan } from './tags.mjs';
const input = (name, fallback = '') => process.env[`RELEASE_${name.toUpperCase().replaceAll('-', '_')}`] || fallback;
try {
  const cwd = process.cwd(), sourceSha = process.env.GITHUB_SHA, dryRun = input('dry-run', 'true');
  if (!['true', 'false'].includes(dryRun)) throw new Error('dry-run must be boolean');
  const syncReleaseBranch = input('sync-release-branch', 'true');
  if (!['true', 'false'].includes(syncReleaseBranch)) throw new Error('sync-release-branch must be boolean');
  const releaseBranch = input('release-branch', 'release');
  if (releaseBranch !== 'release') throw new Error('Only release-branch "release" is supported by channel routing');
  const directory = input('manifest-directory'), single = input('manifest');
  if ([directory, single].filter(Boolean).some(path => path.startsWith('/') || path.split('/').includes('..') || /[\r\n:*?\[\]\\]/.test(path))) throw new Error('Invalid manifest selection');
  const excluded = JSON.parse(input('exclude-units', '[]'));
  if (!Array.isArray(excluded) || excluded.some(value => typeof value !== 'string') || new Set(excluded).size !== excluded.length || single && excluded.length) throw new Error('Invalid excluded units');
  const units = readReleaseUnits(cwd, sourceSha, single, directory);
  for (const name of excluded) if (!units.some(item => item.unit.unit === name)) throw new Error(`Unknown excluded unit: ${name}`);
  const selected = units.filter(item => !excluded.includes(item.unit.unit));
  if (!selected.length) throw new Error('At least one unit must remain selected');
  const automatic = process.env.GITHUB_EVENT_NAME === 'push';
  if (dryRun === 'false' && (!['push', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME) || process.env.GITHUB_REF_TYPE !== 'branch')) throw new Error('Tag writes require an approved branch workflow');
  // Plan every selected unit before the first remote write.
  const routes = selected.map(({ unit }) => releaseRoute(unit, process.env.GITHUB_REF_NAME));
  if (dryRun === 'false' && !automatic && selected.some(({unit}) => unit.flow === 'channels')) throw new Error('Channel dispatch is read-only');
  const results = [];
  for (const { path, unit } of selected) {
    const route = routes[results.length];
    if (automatic && !route.enabled) { results.push({ unit: unit.unit, status: 'disabled', tag: '', created: false }); continue; }
    if (dryRun === 'false' && process.env.GITHUB_REF_NAME !== route.branch) throw new Error('Tag writes require the declared release branch');
    if (dryRun === 'false') git(cwd, 'merge-base', '--is-ancestor', sourceSha, `refs/remotes/origin/${route.branch}`);
    else if (process.env.GITHUB_EVENT_NAME === 'pull_request') git(cwd, 'merge-base', '--is-ancestor', `refs/remotes/origin/${route.branch}`, sourceSha);
    const planned = await planUnit({ cwd, manifestPath: path, sourceSha, repository: process.env.GITHUB_REPOSITORY, preview: route.preview && (automatic || unit.flow === 'channels') });
    results.push(planned.tag && planned.channel === 'prerelease' && unit.preview_tag_compatibility === 'timestamp'
      ? previewCompatibilityPlan(planned, git(cwd, 'log', '-1', '--format=%ct', sourceSha)) : planned);
  }
  if (dryRun === 'false' && results.some(plan => plan.tag)) {
    const tokens = results.map((plan, i) => selected[i].unit.flow === 'channels' && routes[i].preview ? (input('tag-token') || input('token')) : input('tag-token'));
    for (const [i, plan] of results.entries()) {
      if (!plan.tag) continue;
      if (!tokens[i]) throw new Error('A dedicated RELEASE_TAG_TOKEN is required for tag creation');
      await verifyBranchTip({ repository: plan.repository, branch: routes[i].branch, sourceSha }, { token: tokens[i], apiUrl: process.env.GITHUB_API_URL });
    }
    for (const [i, plan] of results.entries()) if (plan.tag) results[i] = await createTag(plan, { token: tokens[i], apiUrl: process.env.GITHUB_API_URL });
  }
  const active = results.filter(plan => plan.tag), file = resolve(input('receipt-file', resolve(process.env.RUNNER_TEMP || cwd, 'release-semantic.json')));
  const status = active.length ? dryRun === 'true' ? 'verified' : active.some(plan => plan.created) ? 'created' : 'exists'
    : results.every(plan => plan.status === 'disabled') ? 'disabled' : 'unchanged';
  let branchSync = null;
  const writeBatch = () => {
    const receipt = { schema: 1, kind: 'semantic-release-batch', repository: process.env.GITHUB_REPOSITORY, source_sha: sourceSha,
      implementation_ref: input('implementation-ref'), run_id: process.env.GITHUB_RUN_ID, run_attempt: process.env.GITHUB_RUN_ATTEMPT, status, ...(branchSync ? { branch_sync: branchSync } : {}), results };
    writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  };
  writeBatch();
  const singlePlan = active.length === 1 ? active[0] : null;
  const outputJSON = value => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  let promotionError = null;
  if (dryRun === 'false' && automatic && syncReleaseBranch === 'true' && process.env.GITHUB_REF !== `refs/heads/${releaseBranch}`) {
    const onBranch = selected.filter(({ unit }) => process.env.GITHUB_REF === `refs/heads/${unit.branch}`);
    const promotable = onBranch.filter(({ unit }) => shouldPromoteRelease(unit));
    const manualStable = onBranch.filter(({ unit }) => unit.flow === 'channels' && unit.auto_on_release === true && !shouldPromoteRelease(unit));
    if (promotable.length && manualStable.length) {
      branchSync = { status: 'skipped-manual-unit', branch: releaseBranch, manual_units: manualStable.map(({ unit }) => unit.unit) };
    } else if (promotable.length && input('tag-token')) {
      try {
        branchSync = await fastForwardBranch({ repository: process.env.GITHUB_REPOSITORY, branch: releaseBranch, sourceSha }, { token: input('tag-token'), apiUrl: process.env.GITHUB_API_URL });
      } catch (error) {
        branchSync = { status: 'failed', branch: releaseBranch, error: error.message };
        promotionError = error;
      }
    }
    if (branchSync) writeBatch();
  }
  if (process.env.GITHUB_OUTPUT) for (const [name, value] of Object.entries({
    release: String(Boolean(active.length)), channel: ['prerelease', 'timestamp'].includes(singlePlan?.channel) ? 'preview' : singlePlan?.channel ?? '',
    'unit-type': singlePlan?.type ?? '', plan: singlePlan ? outputJSON(singlePlan) : '', plans: outputJSON(active),
    tag: active.length === 1 ? active[0].tag : '', version: active.length === 1 ? active[0].version : '', tags: JSON.stringify(active.map(plan => plan.tag)), status, created: String(active.some(plan => plan.created)), 'release-branch-synced': String(Boolean(branchSync && ['created', 'fast-forwarded'].includes(branchSync.status))), 'source-sha': sourceSha, receipt: file })) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(JSON.stringify({ status, tags: active.map(plan => plan.tag), ...(branchSync ? { branch_sync: branchSync } : {}), receipt: file }));
  if (promotionError) throw promotionError;
} catch (error) { console.error(error.message); process.exitCode = 1; }
