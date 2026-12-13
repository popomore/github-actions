import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { titleError } from '../pr-title/policy.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const limitations = [
  'Client-side workflow only: repository writers and administrators can bypass this command.',
  'GitHub merge SHA pins the PR head, not the base; another writer can change the base after the last read.',
  'CI and review state can also change after inspection; the merge API does not atomically enforce this client policy.',
  'Current-head approvals are verified; ordinary push actor identity is not available from commit authorship, so native last-push approval is not proven.',
];

function command(binary, args, input) {
  const result = spawnSync(binary, args, { input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || `${binary} exited ${result.status}`);
  return JSON.parse(result.stdout);
}

function api(path, method = 'GET', body) {
  return command('gh', ['api', path, '-X', method, ...(body === undefined ? [] : ['--input', '-'])], body === undefined ? undefined : JSON.stringify(body));
}

function pages(path, key) {
  const result = command('gh', ['api', path, '--paginate', '--slurp']);
  if (!Array.isArray(result)) throw new Error(`UNVERIFIED: invalid pages for ${path}`);
  return result.flatMap(page => {
    const rows = key ? page[key] : page;
    if (!Array.isArray(rows)) throw new Error(`UNVERIFIED: invalid list for ${path}`);
    return rows;
  });
}

export function readConnection(repository, number, field, request = api) {
  const [owner, name] = repository.split('/');
  const nodes = []; const cursors = new Set(); let cursor = null;
  const selection = field === 'latestOpinionatedReviews'
    ? 'latestOpinionatedReviews(first:100,after:$cursor,writersOnly:true){nodes{author{login}state submittedAt commit{oid}}pageInfo{hasNextPage endCursor}}'
    : 'reviewThreads(first:100,after:$cursor){nodes{id isResolved}pageInfo{hasNextPage endCursor}}';
  do {
    const result = request('graphql', 'POST', {
      query: `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){${selection}}}}`,
      variables: { owner, name, number, cursor },
    });
    const page = result.data?.repository?.pullRequest?.[field];
    if (result.errors?.length || !Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error(`UNVERIFIED: cannot read ${field}`);
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return nodes;
    cursor = page.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error(`UNVERIFIED: invalid cursor for ${field}`);
    cursors.add(cursor);
  } while (cursor);
  throw new Error(`UNVERIFIED: incomplete ${field}`);
}

export function withMergeLock(repository, action) {
  const key = createHash('sha256').update(repository.toLowerCase()).digest('hex');
  const directory = join(tmpdir(), `meta-pr-merge-${key}.lock`);
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`MERGE-LOCKED: ${repository}; another command or a stale lock exists at ${directory}. Inspect its owner before removing it.`);
    throw error;
  }
  try {
    writeFileSync(join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, repository, startedAt: new Date().toISOString() }), { mode: 0o600 });
    return action();
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export const live = { api, pages, connection: readConnection, withLock: withMergeLock, log: console.log };

// The policy is supplied by a trusted caller, never loaded from a PR head.
// Only a programmatic adapter may opt into a repository with no required CI.
export function validatePolicy(policy, { allowEmptyChecks = false } = {}) {
  const fields = ['version', 'repository', 'checks', 'approvals'];
  if (policy?.version !== 1 || Object.keys(policy).some(key => !fields.includes(key)) ||
      typeof policy.repository !== 'string' || !/^[\w-]+\/[\w-][\w.-]*$/.test(policy.repository) ||
      !Number.isInteger(policy.approvals) || policy.approvals < 0 || policy.approvals > 6 ||
      !Array.isArray(policy.checks) || (!allowEmptyChecks && !policy.checks.length)) {
    throw new Error('Invalid merge policy: require version 1, owner/repo, checks and approval count');
  }
  const seen = new Set();
  for (const check of policy.checks) {
    if (typeof check?.context !== 'string' || !check.context.trim() || check.context.trim() !== check.context ||
        seen.has(check.context) || !Number.isSafeInteger(check.integration_id) || check.integration_id <= 0 ||
        Object.keys(check).length !== 2) throw new Error('Invalid or duplicate required check');
    seen.add(check.context);
  }
  return policy;
}

export function parseArgs(args) {
  const [repository, rawNumber, ...flags] = args;
  if (typeof rawNumber !== 'string' || !/^(?:[\w.-]+\/)?[\w.-]+$/.test(repository ?? '') || !/^[1-9]\d*$/.test(rawNumber ?? '') || !Number.isSafeInteger(Number(rawNumber))) throw new Error('Usage: merge-pr POLICY.json PR [--json] [--merge --expected-head SHA --expected-base SHA]');
  const options = { repository, number: Number(rawNumber), merge: false, json: false };
  const seen = new Set();
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index];
    if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (flag === '--merge') options.merge = true;
    else if (flag === '--json') options.json = true;
    else if (['--expected-head', '--expected-base'].includes(flag)) {
      const value = flags[++index];
      if (typeof value !== 'string' || !shaPattern.test(value)) throw new Error(`${flag} requires a full commit SHA`);
      options[flag === '--expected-head' ? 'expectedHead' : 'expectedBase'] = value;
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (options.merge && (!options.expectedHead || !options.expectedBase)) throw new Error('--merge requires --expected-head and --expected-base from a reviewed check result');
  return options;
}

// Title edits keep the head SHA and create separate check suites, even with
// filter=latest. Only supersede a known older title job for this exact PR.
function currentChecks(checks, workflows, latestWorkflows, number, head) {
  const isTitleRun = run => run?.path === '.github/workflows/ci-pr-title.yml' &&
    Number.isSafeInteger(run.check_suite_id) && run.pull_requests?.some(pr => pr.number === number);
  const isTitleJob = check => check.name === 'pr-title' && check.ref === head && check.app.id === 15368;
  const passed = new Set(checks.filter(check => isTitleJob(check) && check.status === 'completed' &&
    check.conclusion === 'success').map(check => check.check_suite?.id));
  const superseded = new Set();
  for (const run of workflows) {
    if (!isTitleRun(run)) continue;
    const latest = latestWorkflows.get(run.workflow_id);
    if (isTitleRun(latest) && latest.run_number > run.run_number &&
        latest.check_suite_id !== run.check_suite_id && latest.status === 'completed' &&
        latest.conclusion === 'success' && passed.has(latest.check_suite_id)) {
      superseded.add(run.check_suite_id);
    }
  }
  return checks.filter(check => !isTitleJob(check) || !superseded.has(check.check_suite?.id));
}

export function inspectPullRequest(policy, options, io = live, hooks = {}) {
  const { repository, checks: required, approvals: requiredApprovals } = validatePolicy(policy, hooks);
  if (!Number.isSafeInteger(options.number) || options.number < 1 || (options.repository && options.repository !== repository)) {
    throw new Error('Invalid PR number or repository mismatch');
  }
  const path = `repos/${repository}`;
  const info = io.api(path);
  const pr = io.api(`${path}/pulls/${options.number}`);
  if (info.full_name?.toLowerCase() !== repository.toLowerCase() || pr.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase()) throw new Error('UNVERIFIED: repository identity mismatch');
  const head = pr.head?.sha;
  if (!shaPattern.test(head ?? '') || !info.default_branch || !pr.base?.ref || !pr.user?.login) throw new Error('UNVERIFIED: incomplete repository or PR metadata');
  const branchPath = `${path}/branches/${encodeURIComponent(pr.base.ref)}`;
  const base = io.api(branchPath).commit?.sha;
  if (!shaPattern.test(base ?? '')) throw new Error('UNVERIFIED: invalid base branch SHA');
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message });
  const extra = hooks.inspect?.({ number: options.number, head, base }, block);
  const invalidTitle = titleError(pr.title);
  if (invalidTitle) block('INVALID_PR_TITLE', invalidTitle);
  if (info.archived !== false) block('ARCHIVED', 'Repository must be active');
  if (info.allow_squash_merge !== true) block('SQUASH_DISABLED', 'Repository must allow squash merge');
  if (pr.state !== 'open' || pr.merged !== false) block('NOT_OPEN', 'PR must be open and unmerged');
  if (pr.draft !== false) block('DRAFT', 'PR is still a draft');
  if (pr.base.ref !== info.default_branch) block('WRONG_BASE', `PR must target the default branch ${info.default_branch}`);
  if (pr.mergeable !== true) block('MERGEABILITY', 'PR has conflicts or mergeability is not yet known');
  if (pr.mergeable_state === 'blocked') block('NATIVE_MERGE_BLOCKED', 'GitHub repository rules block this pull request');
  if (options.expectedHead && options.expectedHead !== head) block('HEAD_CHANGED', 'PR head differs from the reviewed SHA');
  if (options.expectedBase && options.expectedBase !== base) block('BASE_CHANGED', 'Target branch differs from the reviewed SHA');

  const comparison = io.api(`${path}/compare/${base}...${head}`);
  // PR base.sha can lag behind the branch endpoint. Compare immutable SHAs
  // resolved from the actual target branch rather than trusting that cached field.
  if (comparison.behind_by !== 0 || comparison.merge_base_commit?.sha !== base || !['ahead', 'identical'].includes(comparison.status)) block('BEHIND_BASE', 'Update the PR with the latest target branch and rerun checks');

  const refs = [...new Set([head, ...(shaPattern.test(pr.merge_commit_sha ?? '') ? [pr.merge_commit_sha] : [])])];
  const checks = []; const statuses = [];
  for (const ref of refs) {
    const runs = io.pages(`${path}/commits/${ref}/check-runs?filter=latest&per_page=100`, 'check_runs');
    if (runs.some(run => !run?.name || run.head_sha !== ref || !run.app?.id || typeof run.status !== 'string')) throw new Error('UNVERIFIED: malformed check runs');
    checks.push(...runs.map(run => ({ ...run, ref })));
    // This endpoint returns newest statuses first. Keep one state per context and ref.
    const seen = new Set();
    for (const status of io.pages(`${path}/commits/${ref}/statuses?per_page=100`)) {
      if (!status?.context || !['pending', 'success', 'error', 'failure'].includes(status.state)) throw new Error('UNVERIFIED: malformed commit statuses');
      if (seen.has(status.context)) continue;
      seen.add(status.context); statuses.push({ ...status, ref });
    }
  }
  const workflows = io.pages(`${path}/actions/runs?head_sha=${head}&event=pull_request&per_page=100`, 'workflow_runs');
  const latestWorkflows = new Map();
  for (const workflow of workflows) {
    if (!Number.isInteger(workflow.workflow_id) || !workflow.name || !Number.isInteger(workflow.run_number) || !Number.isInteger(workflow.run_attempt) || workflow.head_sha !== head || workflow.event !== 'pull_request') throw new Error('UNVERIFIED: malformed workflow runs');
    const previous = latestWorkflows.get(workflow.workflow_id);
    if (!previous || workflow.run_number > previous.run_number || (workflow.run_number === previous.run_number && workflow.run_attempt > previous.run_attempt)) latestWorkflows.set(workflow.workflow_id, workflow);
  }
  for (const workflow of latestWorkflows.values()) if (workflow.status !== 'completed' || workflow.conclusion !== 'success') block('WORKFLOW_NOT_PASSED', `${workflow.name}: ${workflow.status === 'completed' ? workflow.conclusion : workflow.status}`);

  const activeChecks = currentChecks(checks, workflows, latestWorkflows, options.number, head);
  for (const check of activeChecks) {
    if (check.status !== 'completed' || !['success', 'skipped', 'neutral'].includes(check.conclusion)) block('CHECK_NOT_PASSED', `${check.name}: ${check.status === 'completed' ? check.conclusion : check.status} (${check.ref})`);
  }
  for (const status of statuses) if (status.state !== 'success') block('STATUS_NOT_PASSED', `${status.context}: ${status.state}`);
  for (const requirement of required) {
    const matches = activeChecks.filter(check => check.name === requirement.context && check.app.id === requirement.integration_id);
    if (!matches.length) block('MISSING_CHECK', `${requirement.context}: missing check from App ${requirement.integration_id}`);
    else if (matches.some(check => check.status !== 'completed' || check.conclusion !== 'success')) block('REQUIRED_CHECK_NOT_SUCCESS', `${requirement.context}: required checks must succeed; skipped and neutral do not count`);
  }

  const reviews = io.connection(repository, options.number, 'latestOpinionatedReviews');
  const approvers = new Set(); const author = pr.user.login.toLowerCase(); const reviewers = new Set();
  for (const review of reviews) {
    if (!review?.author?.login || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(review.state)) throw new Error('UNVERIFIED: malformed opinionated reviews');
    const reviewer = review.author.login.toLowerCase();
    if (reviewers.has(reviewer)) throw new Error('UNVERIFIED: duplicate latest review for one reviewer');
    reviewers.add(reviewer);
    if (review.state === 'CHANGES_REQUESTED') block('CHANGES_REQUESTED', `${review.author.login} still requests changes`);
    if (review.state === 'APPROVED' && review.commit?.oid === head && reviewer !== author) approvers.add(reviewer);
  }
  if (approvers.size < requiredApprovals) block('APPROVAL_REQUIRED', `Need ${requiredApprovals} approving review(s) from writers other than the PR author on the current head; found ${approvers.size}`);
  const threads = io.connection(repository, options.number, 'reviewThreads');
  if (threads.some(thread => !thread?.id || typeof thread.isResolved !== 'boolean')) throw new Error('UNVERIFIED: malformed review threads');
  for (const thread of threads) if (!thread.isResolved) block('UNRESOLVED_THREAD', thread.id);

  // Re-read identities after the paginated inspection. Never approve a mixed snapshot.
  const fresh = io.api(`${path}/pulls/${options.number}`);
  const freshBase = io.api(branchPath).commit?.sha;
  if (fresh.head?.sha !== head || fresh.base?.ref !== pr.base.ref || fresh.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() || fresh.state !== pr.state || fresh.draft !== pr.draft || fresh.merged !== pr.merged) block('PR_CHANGED', 'PR changed during inspection; run the command again');
  if (fresh.title !== pr.title) block('TITLE_CHANGED', 'PR title changed during inspection; check the new title again');
  if (freshBase !== base) block('BASE_CHANGED', 'Target branch changed during inspection; update and inspect again');
  if (fresh.mergeable !== true) block('MERGEABILITY', 'PR mergeability changed during inspection');
  if (fresh.mergeable_state === 'blocked') block('NATIVE_MERGE_BLOCKED', 'GitHub repository rules block the final candidate');
  return { ...extra, enforcement: 'client-workflow', repository, number: options.number, title: invalidTitle ? null : pr.title, head, base, baseBranch: pr.base.ref, ready: blockers.length === 0, blockers, requiredChecks: required.map(check => check.context), checkedRuns: checks.length, workflows: latestWorkflows.size, approvers: [...approvers], reviewThreads: threads.length, limitations };
}

function printReport(report, json, io) {
  if (json) { io.log(JSON.stringify(report, null, 2)); return; }
  io.log(`${report.ready ? 'READY (workflow check only)' : 'BLOCKED'}: ${report.repository}#${report.number}`);
  io.log(`head=${report.head}\nbase=${report.base} (${report.baseBranch})`);
  if (report.title) io.log('title=' + report.title);
  if (report.policyNotice) io.log(report.policyNotice);
  for (const blocker of report.blockers) io.log(`${blocker.code}: ${blocker.message}`);
  if (report.ready) io.log(`Checks verified; current-head approvers: ${report.approvers.join(', ')}`);
  io.log('Scope: client workflow; native branch protection and last-push actor approval are not proven.');
  if (report.merged) io.log(`merged: ${report.mergeCommit}`);
}

export function run(policy, args, io = live, hooks = {}) {
  const { repository } = validatePolicy(policy, hooks);
  const options = parseArgs([repository, ...args]);
  const check = () => inspectPullRequest(policy, options, io, hooks);
  if (!options.merge) {
    const report = check(); printReport(report, options.json, io); return report.ready ? 0 : 1;
  }
  return io.withLock(repository, () => {
    const first = check();
    if (!first.ready) { printReport(first, options.json, io); return 1; }
    const final = check();
    if (!final.ready) { printReport(final, options.json, io); return 1; }
    if (first.title !== final.title) {
      printReport({ ...final, ready: false, blockers: [{ code: 'TITLE_CHANGED', message: 'PR title changed between checks; review it again' }] }, options.json, io);
      return 1;
    }
    // A title edit does not change the head SHA. Send the verified subject
    // explicitly so an edit after our final read cannot change the commit.
    const commitTitle = `${final.title} (#${options.number})`;
    // Never retry a merge, including on an ambiguous timeout or 5xx.
    const saved = io.api(`repos/${repository}/pulls/${options.number}/merge`, 'PUT', { sha: final.head, merge_method: 'squash', commit_title: commitTitle });
    if (saved.merged !== true || !shaPattern.test(saved.sha ?? '')) throw new Error('MERGE-UNVERIFIED: inspect the PR state before any further merge attempt');
    const pr = io.api(`repos/${repository}/pulls/${options.number}`);
    if (pr.merged !== true || pr.merge_commit_sha !== saved.sha || pr.head?.sha !== final.head) throw new Error('MERGE-UNVERIFIED: merge was accepted but readback differs; inspect before retrying');
    const commit = io.api(`repos/${repository}/commits/${saved.sha}`);
    if (commit.sha !== saved.sha || commit.commit?.message?.split('\n', 1)[0] !== commitTitle) {
      throw new Error('MERGE-UNVERIFIED: the squash commit subject differs from the checked title; inspect the merged commit before retrying');
    }
    printReport({ ...final, merged: true, mergeCommit: saved.sha, commitTitle }, options.json, io);
    return 0;
  });
}
