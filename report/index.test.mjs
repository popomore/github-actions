import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderReport, validateReport, writeReport } from './render.mjs';
import { runReportAction } from './action.mjs';

test('validates schema 1 report and renders escaped markdown summary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportFile = join(dir, 'report.json');
  const summaryFile = join(dir, 'summary.md');
  writeReport(reportFile, {
    title: 'CI | Checks',
    context: { Env: 'test' },
    results: [{ name: 'unit', status: 'success', seconds: 1.25 }],
    links: [{ name: 'Run', url: 'https://github.com/popomore/github-actions/actions/runs/1' }],
  });
  const saved = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(saved.schema, 1);
  const md = renderReport(saved);
  assert.match(md, /## CI &#124; Checks/);
  assert.throws(() => validateReport({ schema: 2, title: 'x', results: [] }), /Unsupported report schema/);
  assert.throws(() => validateReport({ title: 'x', results: [], links: [{ name: 'bad', url: 'javascript:alert(1)' }] }), /HTTP/);
  return runReportAction({
    INPUT_MODE: 'summary',
    'INPUT_REPORT-FILE': reportFile,
    GITHUB_STEP_SUMMARY: summaryFile,
  }).then(out => {
    assert.equal(out.action, 'rendered');
    assert.match(readFileSync(summaryFile, 'utf8'), /\| unit \| success \| 1\.25 \|/);
  });
});

test('syncs PR comments idempotently and rejects stale run watermarks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-report-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bodyFile = join(dir, 'body.md');
  writeFileSync(bodyFile, 'All checks green.');
  let stored = null;
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method || 'GET';
    if (path.endsWith('/issues/9/comments') && method === 'GET') {
      return new Response(JSON.stringify(stored ? [stored] : []));
    }
    if (path.endsWith('/issues/9/comments') && method === 'POST') {
      stored = { id: 101, html_url: 'https://github.com/f/r/issues/9#101', user: { login: 'github-actions[bot]' }, body: JSON.parse(options.body).body };
      return new Response(JSON.stringify(stored));
    }
    if (path.endsWith('/issues/comments/101') && method === 'PATCH') {
      stored = { ...stored, body: JSON.parse(options.body).body };
      return new Response(JSON.stringify(stored));
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  const baseEnv = {
    INPUT_MODE: 'comment',
    'INPUT_BODY-FILE': bodyFile,
    INPUT_TOKEN: 'tok',
    INPUT_KEY: 'ci/test',
    INPUT_NUMBER: '9',
    GITHUB_REPOSITORY: 'fixture/repo',
    GITHUB_RUN_ID: '20',
    GITHUB_RUN_ATTEMPT: '1',
  };
  assert.equal((await runReportAction(baseEnv, { fetchImpl })).action, 'created');
  assert.equal((await runReportAction(baseEnv, { fetchImpl })).action, 'unchanged');
  assert.equal((await runReportAction({ ...baseEnv, GITHUB_RUN_ID: '19' }, { fetchImpl })).action, 'skipped-stale');
  assert.equal((await runReportAction({ ...baseEnv, GITHUB_RUN_ID: '21' }, { fetchImpl })).action, 'updated');
});
