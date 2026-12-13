import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { live, run } from './index.mjs';

export function runAction(env, event, io = live) {
  const policy = JSON.parse(env.INPUT_POLICY);
  if (policy.repository !== env.GITHUB_REPOSITORY) throw new Error('Policy repository mismatch');
  const merge = env.INPUT_MERGE;
  if (!['true', 'false'].includes(merge)) throw new Error('Invalid merge input');
  const args = [env['INPUT_PULL-REQUEST'], '--json'];
  if (merge === 'true') {
    const branch = event.repository?.default_branch;
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || !branch || env.GITHUB_REF !== 'refs/heads/' + branch) {
      throw new Error('Merge requires a manual dispatch on the default branch');
    }
    args.push('--merge');
  }
  for (const key of ['head', 'base']) {
    const value = env['INPUT_EXPECTED-' + key.toUpperCase()];
    if (value) args.push('--expected-' + key, value);
  }
  return run(policy, args, { ...io, log(json) {
    const report = JSON.parse(json);
    io.log(JSON.stringify(report));
    if (env.GITHUB_OUTPUT) {
      appendFileSync(env.GITHUB_OUTPUT, [
        'ready=' + report.ready, 'head=' + report.head, 'base=' + report.base,
        'merged=' + Boolean(report.merged), 'merge-commit=' + (report.mergeCommit ?? ''), '',
      ].join('\n'));
    }
  } });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (!process.env.INPUT_TOKEN) throw new Error('Missing token');
    process.env.GH_TOKEN = process.env.INPUT_TOKEN;
    process.exitCode = runAction(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')));
  } catch (error) {
    console.error(JSON.stringify(error.message));
    process.exitCode = 1;
  }
}
