import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { planUnit } from './planner.mjs';
import { createTag, verifyBranchTip } from './tags.mjs';
import { CONTRACT, readUnit, annotatedPlan, validateChannelPlan, git, digest } from './contract.mjs';

export async function channelPlan({ cwd = process.cwd(), manifestPath, env = process.env, dryRun = true, token = '', fetchImpl = fetch, deferWrites = false }) {
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '')) throw new Error('Invalid triggering source');
  const tagEvent = env.GITHUB_REF?.startsWith('refs/tags/');
  const sourceSha = git(cwd, 'rev-parse', `${env.GITHUB_SHA}^{commit}`);
  const { unit } = readUnit(cwd, sourceSha, manifestPath);
  if (tagEvent) {
    const plan = annotatedPlan(cwd, env.GITHUB_REF.slice(10));
    if (plan.manifest_path !== manifestPath) throw new Error('Tag belongs to another release unit');
    validateChannelPlan(plan, { cwd, env, dryRun });
    return { ...plan, status: 'exists', created: false };
  }
  const branch = env.GITHUB_REF?.replace(/^refs\/heads\//, '');
  if (!dryRun && (env.GITHUB_EVENT_NAME !== 'push' || !['main', 'release'].includes(branch))) throw new Error('Channel planning requires main or release push');
  // PR planning is read-only and checks the preview line; it never obtains tokens.
  const preview = branch !== 'release';
  const base = { schema: 1, kind: 'semantic-release', contract: CONTRACT, unit: unit.unit, type: unit.type,
    repository: env.GITHUB_REPOSITORY, source_sha: sourceSha, source_branch: preview ? 'main' : 'release', manifest_path: manifestPath, tag: '', created: false };
  if (!dryRun && !(preview ? unit.auto_on_main : unit.auto_on_release === true)) return { ...base, status: 'disabled' };
  const plan = { ...await planUnit({ cwd, manifestPath, sourceSha, repository: env.GITHUB_REPOSITORY, releaseChannel: preview ? 'preview' : 'stable' }), kind: 'semantic-release' };
  if (!plan.tag) return plan;
  if (!dryRun && !deferWrites) {
    await verifyBranchTip({ repository: plan.repository, branch: plan.source_branch, sourceSha }, { token, apiUrl: env.GITHUB_API_URL, fetchImpl });
    // Typed Preview continues with its configured Action; tag-only Preview
    // completes here. Stable tags can invoke the configured downstream publisher.
    if (!preview || unit.type === 'git') return createTag(plan, { token, apiUrl: env.GITHUB_API_URL, fetchImpl });
  }
  return plan;
}
export async function channelAction({ paths, cwd = process.cwd(), env = process.env, dryRun, token, receiptFile, fetchImpl = fetch }) {
  const results = [];
  for (const manifestPath of paths) {
    if (env.GITHUB_REF?.startsWith('refs/tags/')) {
      const source = git(cwd, 'rev-parse', `${env.GITHUB_SHA}^{commit}`);
      const { unit } = readUnit(cwd, source, manifestPath);
      if (!new RegExp(`^${unit.tag_prefix}\\d`).test(env.GITHUB_REF.slice(10))) continue;
    }
    results.push(await channelPlan({ cwd, manifestPath, env, dryRun, token, fetchImpl, deferWrites: true }));
  }
  if (!results.length) throw new Error('No matching release unit');
  // Plan and validate every selected unit before the first tag write.
  if (!dryRun && !env.GITHUB_REF?.startsWith('refs/tags/')) {
    const active = results.filter(plan => plan.tag);
    for (const branch of new Set(active.map(plan => plan.source_branch))) await verifyBranchTip({ repository: env.GITHUB_REPOSITORY, branch, sourceSha: active.find(plan => plan.source_branch === branch).source_sha }, { token, apiUrl: env.GITHUB_API_URL, fetchImpl });
    for (let i = 0; i < results.length; i++) if (results[i].tag && (results[i].channel === 'stable' || results[i].type === 'git')) results[i] = await createTag(results[i], { token, apiUrl: env.GITHUB_API_URL, fetchImpl });
  }
  const file = resolve(receiptFile), directory = file + '.plans';
  mkdirSync(directory, { recursive: true });
  const plans = results.map(plan => {
    // Transport only the verified identity, so a retry's created/exists outcome
    // cannot invalidate the original signed/binary artifact's plan checksum.
    const portable = plan.tag ? { ...plan, status: 'verified', created: false } : plan;
    const path = resolve(directory, `${plan.unit}.json`), bytes = JSON.stringify(portable, null, 2) + '\n';
    writeFileSync(path, bytes);
    return { unit: plan.unit, type: plan.type, release: Boolean(plan.tag), file: path, sha256: digest(bytes), channel: plan.channel === 'prerelease' ? 'preview' : plan.channel ?? '' };
  });
  mkdirSync(dirname(file), { recursive: true });
  const active = results.filter(plan => plan.tag), single = results.length === 1 ? plans[0] : null;
  const sourceSha = git(cwd, 'rev-parse', `${env.GITHUB_SHA}^{commit}`);
  const receipt = { schema: 1, contract: CONTRACT, source_sha: sourceSha, status: active.length ? 'verified' : results.every(p => p.status === 'disabled') ? 'disabled' : 'unchanged', plans, results };
  writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  if (env.GITHUB_OUTPUT) for (const [key, value] of Object.entries({ release: Boolean(active.length), status: receipt.status, tag: active.length === 1 ? active[0].tag : '', version: active.length === 1 ? active[0].version : '', tags: JSON.stringify(active.map(p => p.tag)), created: active.some(p => p.created), 'source-sha': sourceSha, 'unit-type': results.length === 1 ? results[0].type : '', channel: single?.channel ?? '', 'plan-file': single?.file ?? '', 'plan-sha256': single?.sha256 ?? '', plans: JSON.stringify(plans), receipt: file })) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  console.log(JSON.stringify({ status: receipt.status, plans }));
  return receipt;
}
