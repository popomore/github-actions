import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { GitHub } from './github.mjs';
import { readReport, renderReport, writeSummary } from './render.mjs';
import { upsertComment, syncIssue, syncPullRequest } from './sync.mjs';

function input(env, name, fallback = '') {
  return env[`INPUT_${name.replaceAll(' ', '_').toUpperCase()}`] ?? fallback;
}

function bool(env, name, fallback = false) {
  const value = input(env, name, String(fallback));
  if (!['true', 'false'].includes(value)) throw new Error(`${name} must be true or false`);
  return value === 'true';
}

function writeOutput(env, name, value) {
  if (!env.GITHUB_OUTPUT) return;
  if (/[\r\n]/.test(String(value))) throw new Error('Invalid output');
  appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function resolveBody(env) {
  const report = input(env, 'report-file');
  const file = input(env, 'body-file');
  if (Boolean(report) === Boolean(file)) throw new Error('Pass exactly one of report-file and body-file');
  return report ? renderReport(readReport(report)) : readFileSync(file, 'utf8');
}

export async function runReportAction(env = process.env, { fetchImpl = fetch } = {}) {
  const mode = input(env, 'mode', 'summary') || 'summary';
  if (!['summary', 'comment', 'issue', 'pr'].includes(mode)) throw new Error('mode must be summary, comment, issue, or pr');

  if (mode === 'summary') {
    const reportFile = input(env, 'report-file');
    const native = input(env, 'steps');
    const needs = input(env, 'needs');
    if ([reportFile, native, needs].filter(Boolean).length > 1) throw new Error('Pass only one of report-file, steps, or needs');
    const context = JSON.parse(input(env, 'context', '{}') || '{}');
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('context must be a JSON object');
    const report = reportFile ? readReport(reportFile) : {
      schema: 1,
      title: input(env, 'title', 'Workflow steps') || 'Workflow steps',
      context: { Commit: env.GITHUB_SHA ?? '', ...context },
      results: Object.entries(JSON.parse(needs || native || '{}')).map(([name, value]) => ({
        name,
        status: (needs ? value.result : value.conclusion) ?? 'skipped',
      })),
    };
    const markdown = writeSummary(report, env.GITHUB_STEP_SUMMARY);
    const mdFile = input(env, 'markdown-file');
    if (mdFile) writeFileSync(mdFile, markdown);
    const out = { action: 'rendered', number: '', id: '', url: '' };
    for (const [k, v] of Object.entries(out)) writeOutput(env, k, v);
    return out;
  }

  const api = new GitHub({
    token: input(env, 'token'),
    repository: input(env, 'repository', env.GITHUB_REPOSITORY),
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    fetchImpl,
  });
  const common = {
    key: input(env, 'key'),
    body: resolveBody(env),
    author: input(env, 'author', 'github-actions[bot]') || 'github-actions[bot]',
    source: { run: env.GITHUB_RUN_ID ?? '0', attempt: env.GITHUB_RUN_ATTEMPT ?? '0' },
  };
  let value;
  if (mode === 'comment') {
    const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
    value = await upsertComment(api, { ...common, number: Number(input(env, 'number', String(event.issue?.number ?? event.pull_request?.number ?? ''))) });
  } else if (mode === 'issue') {
    const labels = JSON.parse(input(env, 'labels', '[]') || '[]');
    if (!Array.isArray(labels) || labels.some(l => typeof l !== 'string')) throw new Error('labels must be a JSON string array');
    value = await syncIssue(api, { ...common, title: input(env, 'title'), active: bool(env, 'active', true), adopt: bool(env, 'adopt', false), labels });
  } else {
    value = await syncPullRequest(api, { ...common, title: input(env, 'title'), head: input(env, 'head'), base: input(env, 'base', 'main') || 'main', draft: bool(env, 'draft', false) });
  }
  for (const [k, v] of Object.entries(value)) writeOutput(env, k, v);
  return value;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runReportAction(process.env)
    .then(res => console.log(JSON.stringify(res)))
    .catch(error => {
      console.error(String(error.message).replace(/[\r\n]/g, ' '));
      process.exitCode = 1;
    });
}
