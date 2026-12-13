import { runAction } from './action.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspectPullRequest, parseArgs, readConnection, run, withMergeLock } from './index.mjs';

const head = 'a'.repeat(40); const base = 'b'.repeat(40); const merge = 'c'.repeat(40); const next = 'd'.repeat(40);
const options = { repository: 'example/app', number: 1 };
function fixture() {
  const config = { version: 1, repository: 'example/app', approvals: 1, checks: [{ context: 'test', integration_id: 15368 }] };
  const repository = { full_name: 'example/app', default_branch: 'main', archived: false, allow_squash_merge: true };
  const pr = { title: 'feat(reader): share files', head: { sha: head }, base: { ref: 'main', sha: base, repo: { full_name: 'example/app' } }, user: { login: 'author' }, state: 'open', merged: false, draft: false, mergeable: true, merge_commit_sha: merge };
  const comparison = { status: 'ahead', behind_by: 0, merge_base_commit: { sha: base } };
  const checks = [{ name: 'test', head_sha: head, app: { id: 15368 }, status: 'completed', conclusion: 'success' }];
  const mergeChecks = []; const statuses = [];
  const reviews = [{ author: { login: 'reviewer' }, state: 'APPROVED', commit: { oid: head } }];
  const threads = [];
  const workflows = [{ workflow_id: 1, name: 'CI', run_number: 1, run_attempt: 1, head_sha: head, event: 'pull_request', status: 'completed', conclusion: 'success' }];
  const calls = []; const logs = []; let merged = false; let prReads = 0; let branchReads = 0;
  const io = {
    log: line => logs.push(line),
    withLock: (name, action) => { calls.push(['LOCK', name]); return action(); },
    api(path, method = 'GET', body) {
      calls.push([method, path, body]);
      if (method === 'PUT') { merged = true; return { merged: true, sha: next }; }
      if (path === 'repos/example/app/commits/' + next) return { sha: next, commit: { message: 'feat(reader): share files (#1)\n\nBody' } };
      if (path === 'repos/example/app') return structuredClone(repository);
      if (path.endsWith('/pulls/1')) { prReads++; return structuredClone(merged ? { ...pr, merged: true, merge_commit_sha: next } : pr); }
      if (path.includes('/branches/')) { branchReads++; return { commit: { sha: base } }; }
      if (path.includes('/compare/')) return structuredClone(comparison);
      throw new Error(`Unexpected API: ${path}`);
    },
    pages(path) {
      calls.push(['GET', path]);
      if (path.includes('/check-runs?')) return structuredClone(path.includes(`/commits/${head}/`) ? checks : mergeChecks);
      if (path.includes('/statuses?')) return structuredClone(statuses);
      if (path.includes('/actions/runs?')) return structuredClone(workflows);
      throw new Error(`Unexpected list: ${path}`);
    },
    connection(repo, number, field) {
      calls.push(['QUERY', field]);
      return structuredClone(field === 'latestOpinionatedReviews' ? reviews : threads);
    },
  };
  return { config, repository, pr, comparison, checks, mergeChecks, statuses, reviews, threads, workflows, calls, logs, io, prReads: () => prReads, branchReads: () => branchReads };
}

test('default command verifies the real candidate without calling merge or acquiring a write lock', () => {
  const f = fixture();
  assert.equal(run(f.config, ['1', '--json'], f.io), 0);
  const report = JSON.parse(f.logs[0]);
  assert.equal(report.ready, true); assert.equal(report.enforcement, 'client-workflow');
  assert.equal(report.head, head); assert.equal(report.base, base); assert.deepEqual(report.approvers, ['reviewer']);
  assert.equal(f.calls.filter(([method]) => !['GET', 'QUERY'].includes(method)).length, 0);
  assert.equal(f.prReads(), 2); assert.equal(f.branchReads(), 2);
  assert.equal(report.limitations.length, 4);
});


test('native repository rules can block a CI-green candidate during either inspection read', () => {
  for (const phase of ['initial', 'final']) {
    const f = fixture(); const api = f.io.api; let reads = 0;
    f.io.api = (path, ...args) => {
      const value = api(path, ...args);
      if (path.endsWith('/pulls/1') && (++reads > 1 || phase === 'initial')) value.mergeable_state = 'blocked';
      return value;
    };
    const report = inspectPullRequest(f.config, options, f.io);
    assert.equal(report.ready, false);
    assert.ok(report.blockers.some(item => item.code === 'NATIVE_MERGE_BLOCKED'));
    assert.equal(run(f.config, ['1', '--merge', '--expected-head', head, '--expected-base', base], f.io), 1);
    assert.equal(f.calls.some(([method]) => method === 'PUT'), false);
  }
});

test('required checks fail closed for missing, skipped, neutral, pending, failed and wrong-app results', () => {
  for (const change of [
    f => { f.checks.length = 0; },
    f => { f.checks[0].conclusion = 'skipped'; },
    f => { f.checks[0].conclusion = 'neutral'; },
    f => { f.checks[0].status = 'queued'; },
    f => { f.checks[0].conclusion = 'failure'; },
    f => { f.checks[0].app.id = 999; },
    f => { f.checks[0].conclusion = 'cancelled'; },
  ]) {
    const f = fixture(); change(f);
    assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
    assert.equal(run(f.config, ['1', '--merge', '--expected-head', head, '--expected-base', base], f.io), 1);
    assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 0);
  }
});

test('all other checks, merge-ref checks, latest commit statuses and pending workflows are examined', () => {
  for (const change of [
    f => { f.checks.push({ ...f.checks[0], name: 'extra', conclusion: 'failure' }); },
    f => { f.mergeChecks.push({ ...f.checks[0], head_sha: merge, conclusion: 'failure' }); },
    f => { f.statuses.push({ context: 'external-ci', state: 'pending' }); },
    f => { f.workflows[0].status = 'queued'; },
    f => { f.workflows[0].conclusion = 'cancelled'; },
  ]) {
    const f = fixture(); change(f); assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
  }
  const f = fixture();
  f.checks.push({ ...f.checks[0], name: 'publish', conclusion: 'skipped' });
  f.statuses.push({ context: 'external-ci', state: 'success' }, { context: 'external-ci', state: 'failure' });
  f.workflows.push({ ...f.workflows[0], run_number: 0, conclusion: 'failure' });
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, true);
});

test('review must be from a writer other than the author and cover the exact current head', () => {
  for (const change of [
    f => { f.reviews.length = 0; },
    f => { f.reviews[0].commit.oid = next; },
    f => { f.reviews[0].state = 'COMMENTED'; },
    f => { f.reviews[0].state = 'DISMISSED'; },
    f => { f.reviews[0].author.login = 'AUTHOR'; },
    f => { f.reviews.push({ author: { login: 'second' }, state: 'CHANGES_REQUESTED', commit: { oid: next } }); },
    f => { f.threads.push({ id: 'outdated-but-unresolved', isResolved: false }); },
  ]) {
    const f = fixture(); change(f); assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
  }
  const f = fixture(); f.threads.push({ id: 'resolved', isResolved: true });
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, true);
  f.reviews.push({ ...f.reviews[0], author: { login: 'REVIEWER' } });
  assert.throws(() => inspectPullRequest(f.config, options, f.io), /duplicate latest review/);
});

test('draft, closed, conflicting, archived and out-of-date PRs cannot pass', () => {
  for (const change of [
    f => { f.pr.draft = true; },
    f => { f.pr.state = 'closed'; },
    f => { f.pr.mergeable = null; },
    f => { f.repository.archived = true; },
    f => { f.repository.allow_squash_merge = false; },
    f => { f.pr.base.ref = 'dev'; },
    f => { f.comparison.behind_by = 1; },
    f => { f.comparison.merge_base_commit.sha = next; },
  ]) {
    const f = fixture(); change(f); assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
  }
  const f = fixture(); f.repository.default_branch = f.pr.base.ref = 'master';
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, true);
  f.pr.base.sha = next; // GitHub's cached PR base field can lag behind the real branch.
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, true);
});

test('malformed and unreadable data cannot be converted into empty successful checks', () => {
  for (const change of [
    f => { f.checks[0].head_sha = next; },
    f => { f.reviews[0].author = null; },
    f => { f.threads.push({ id: 'missing-resolution' }); },
    f => { f.repository.full_name = 'elsewhere/app'; },
    f => { f.io.pages = () => { throw new Error('HTTP 403'); }; },
    f => { f.io.connection = () => { throw new Error('GraphQL error'); }; },
    f => { f.workflows[0].head_sha = next; },
  ]) {
    const f = fixture(); change(f); assert.throws(() => inspectPullRequest(f.config, options, f.io));
    assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 0);
  }
});

test('head, base, PR state and target repository are re-read after collecting checks and reviews', () => {
  for (const change of [
    value => { value.head.sha = next; },
    value => { value.base.ref = 'dev'; },
    value => { value.base.repo.full_name = 'other/app'; },
    value => { value.state = 'closed'; },
    value => { value.draft = true; },
  ]) {
    const f = fixture(); const api = f.io.api; let reads = 0;
    f.io.api = (path, ...args) => {
      const value = api(path, ...args);
      if (path.endsWith('/pulls/1') && ++reads > 1) change(value);
      return value;
    };
    assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
  }
  const f = fixture(); const api = f.io.api; let reads = 0;
  f.io.api = (path, ...args) => {
    const value = api(path, ...args);
    if (path.includes('/branches/') && ++reads > 1) value.commit.sha = next;
    return value;
  };
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, false);
});

test('merge is explicit, pins both reviewed SHAs, rechecks all gates and sends one SHA-pinned squash request', () => {
  for (const args of [['app', '1', '--merge'], ['app', '1', '--merge', '--expected-head', head], ['app', '1', '--expected-head', 'main'], ['app', '1', '--force'], ['app', '1', '--json', '--json']]) assert.throws(() => parseArgs(args));
  const f = fixture();
  assert.equal(run(f.config, ['1', '--merge', '--expected-head', head, '--expected-base', base], f.io), 0);
  assert.deepEqual(f.calls.filter(([method]) => method === 'PUT'), [['PUT', 'repos/example/app/pulls/1/merge', { sha: head, merge_method: 'squash', commit_title: 'feat(reader): share files (#1)' }]]);
  assert.equal(f.calls.filter(([method]) => method === 'LOCK').length, 1);
  assert.equal(f.prReads(), 5);
  for (const [expectedHead, expectedBase] of [[next, base], [head, next]]) {
    const x = fixture();
    assert.equal(run(x.config, ['1', '--merge', '--expected-head', expectedHead, '--expected-base', expectedBase], x.io), 1);
    assert.equal(x.calls.filter(([method]) => method === 'PUT').length, 0);
  }
});

test('new CI or review state in the second preflight prevents the merge', () => {
  const f = fixture(); const query = f.io.connection; let calls = 0;
  f.io.connection = (...args) => { if (++calls === 3) f.reviews.length = 0; return query(...args); };
  assert.equal(run(f.config, ['1', '--merge', '--expected-head', head, '--expected-base', base], f.io), 1);
  assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 0);
});

test('an uncertain merge or mismatching readback never triggers a second write', () => {
  for (const problem of ['timeout', 'readback']) {
    const f = fixture(); const api = f.io.api; let wrote = false;
    f.io.api = (path, method, body) => {
      const value = api(path, method, body);
      if (method === 'PUT') { wrote = true; if (problem === 'timeout') throw new Error('timeout after write'); }
      else if (wrote && path.endsWith('/pulls/1')) value.merge_commit_sha = base;
      return value;
    };
    assert.throws(() => run(f.config, ['1', '--merge', '--expected-head', head, '--expected-base', base], f.io), /timeout|MERGE-UNVERIFIED/);
    assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 1);
  }
});

test('review pagination examines every page and fails on GraphQL errors or repeated cursors', () => {
  const cursors = [];
  const request = (path, method, body) => {
    assert.equal(path, 'graphql'); assert.equal(method, 'POST');
    assert.match(body.query, /writersOnly:true/); cursors.push(body.variables.cursor);
    return { data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [{ state: body.variables.cursor ? 'CHANGES_REQUESTED' : 'APPROVED' }], pageInfo: { hasNextPage: !body.variables.cursor, endCursor: 'page-2' } } } } } };
  };
  assert.equal(readConnection('example/app', 1, 'latestOpinionatedReviews', request).length, 2);
  assert.deepEqual(cursors, [null, 'page-2']);
  assert.throws(() => readConnection('example/app', 1, 'latestOpinionatedReviews', () => ({ errors: [{ message: 'Forbidden' }], data: null })), /UNVERIFIED/);
  assert.throws(() => readConnection('example/app', 1, 'reviewThreads', () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' } } } } } })), /invalid cursor/);
});

test('local merge lock rejects a concurrent command and releases its own lock on errors', () => {
  const repository = `example/${randomUUID()}`;
  assert.throws(() => withMergeLock(repository, () => {
    assert.throws(() => withMergeLock(repository, () => assert.fail('must not acquire twice')), /MERGE-LOCKED/);
    throw new Error('stopped');
  }), /stopped/);
  assert.equal(withMergeLock(repository, () => 42), 42);
});

const mergeArgs = ['1', '--merge', '--expected-head', head, '--expected-base', base];

test('a green head cannot merge with a missing, untyped or malformed PR title', () => {
  for (const title of [undefined, null, '', 'Collect shares and Preview files in Inbox', 'bad: type', 'fix: ', 'feat: ok\nextra']) {
    const f = fixture();
    f.pr.title = title;
    const report = inspectPullRequest(f.config, options, f.io);
    assert.equal(report.ready, false);
    assert.ok(report.blockers.some(b => b.code === 'INVALID_PR_TITLE'));
    assert.equal(run(f.config, mergeArgs, f.io), 1);
    assert.ok(!f.calls.some(([method]) => method === 'PUT'));
  }
});

test('a valid title edit at any read during merge invalidates the checked candidate', () => {
  for (const changeAt of [2, 3, 4]) {
    const f = fixture();
    const api = f.io.api;
    f.io.api = (path, ...args) => {
      const value = api(path, ...args);
      if (path.endsWith('/pulls/1') && f.prReads() >= changeAt) value.title = 'chore: maintenance';
      return value;
    };
    assert.equal(run(f.config, mergeArgs, f.io), 1);
    assert.match(f.logs.join('\n'), /TITLE_CHANGED/);
    assert.ok(!f.calls.some(([method]) => method === 'PUT'));
  }
});

test('an unexpected squash subject is reported after a single write', () => {
  const f = fixture();
  const api = f.io.api;
  f.io.api = (path, ...args) => {
    const value = api(path, ...args);
    if (path.endsWith('/commits/' + next)) value.commit.message = 'Unverified title';
    return value;
  };
  assert.throws(() => run(f.config, mergeArgs, f.io), /MERGE-UNVERIFIED/);
  assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 1);
});

test('a corrected title supersedes only its own older suite on the same PR and head', () => {
  function edited() {
    const f = fixture();
    f.config.checks.push({ context: 'pr-title', integration_id: 15368 });
    const workflow = { ...f.workflows[0], path: '.github/workflows/ci-pr-title.yml', workflow_id: 2,
      name: 'CI: PR title', pull_requests: [{ number: 1 }] };
    f.workflows.push({ ...workflow, conclusion: 'failure', check_suite_id: 10 },
      { ...workflow, run_number: 2, check_suite_id: 11 });
    f.checks.push({ ...f.checks[0], name: 'pr-title', conclusion: 'failure', check_suite: { id: 10 } },
      { ...f.checks[0], name: 'pr-title', check_suite: { id: 11 } });
    return f;
  }
  const f = edited();
  assert.equal(inspectPullRequest(f.config, options, f.io).ready, true);
  for (const change of [
    x => { x.workflows[1].pull_requests = [{ number: 2 }]; },
    x => { x.workflows[2].pull_requests = []; },
    x => { x.workflows[2].path = '.github/workflows/other.yml'; },
    x => { x.workflows[2].workflow_id = 3; },
    x => { x.workflows[2].status = 'queued'; },
    x => { x.checks[2].conclusion = 'skipped'; },
    x => { x.checks[2].check_suite.id = 12; },
    x => { x.checks[1].name = 'test'; },
    x => { x.checks[1].app = { id: 42 }; },
    x => { x.mergeChecks.push({ ...x.checks[1], head_sha: merge }); },
  ]) {
    const x = edited();
    change(x);
    assert.equal(inspectPullRequest(x.config, options, x.io).ready, false, String(change));
  }
});

test('invalid policies fail before any request', () => {
  const f = fixture();
  for (const invalid of [{ version: 2 }, { checks: [] }, { checks: [...f.config.checks, ...f.config.checks] },
    { approvals: -1 }, { repository: '../app' }, { bypass: true }]) {
    assert.throws(() => run({ ...f.config, ...invalid }, ['1'], f.io));
  }
  assert.equal(f.calls.length, 0);
});

test('action reads by default and only merges a manually pinned default-branch request', () => {
  const f = fixture();
  const env = { INPUT_POLICY: JSON.stringify(f.config), INPUT_MERGE: 'false', 'INPUT_PULL-REQUEST': '1',
    GITHUB_REPOSITORY: 'example/app', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' };
  const event = { repository: { default_branch: 'main' } };
  assert.equal(runAction(env, event, f.io), 0);
  env.INPUT_MERGE = 'true';
  assert.throws(() => runAction(env, event, f.io), /requires --expected/);
  env['INPUT_EXPECTED-HEAD'] = head;
  env['INPUT_EXPECTED-BASE'] = base;
  for (const patch of [{ GITHUB_REPOSITORY: 'example/foo' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF: 'refs/heads/other' }, { INPUT_MERGE: 'yes' }, { 'INPUT_PULL-REQUEST': '--merge' }]) {
    assert.throws(() => runAction({ ...env, ...patch }, event, f.io));
  }
  assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 0);
  assert.equal(runAction(env, event, f.io), 0);
  assert.equal(f.calls.filter(([method]) => method === 'PUT').length, 1);
});
