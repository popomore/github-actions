import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareChecks, runChecks } from './checks.mjs';

function input(env, name, fallback = '') {
  return env[`INPUT_${name.replaceAll(' ', '_').toUpperCase()}`] ?? fallback;
}

export async function main(env = process.env) {
  const reportPath = resolve(input(env, 'report-file', 'checks-report.json') || 'checks-report.json');
  if (/[\r\n]/.test(reportPath)) throw new Error('Invalid report path');
  const context = JSON.parse(input(env, 'context', '{}') || '{}');
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('context must be a JSON object');
  const selection = prepareChecks({
    preset: input(env, 'preset'),
    presetOptions: input(env, 'preset-options', '{}'),
    checks: input(env, 'checks'),
    setup: input(env, 'setup', '[]'),
    extra: input(env, 'extra-checks', '[]'),
  });
  const value = await runChecks({
    ...selection,
    cwd: input(env, 'working-directory', '.') || '.',
    parallelism: Number(input(env, 'parallelism', '1') || '1'),
    title: input(env, 'title', 'Checks') || 'Checks',
    reportPath,
    context: { Commit: env.GITHUB_SHA ?? '', Runner: env.RUNNER_ENVIRONMENT ?? '', ...context },
    summary: env.GITHUB_STEP_SUMMARY,
    env,
  });
  console.log(JSON.stringify({ type: 'ci-checks-report', schema: 1, report: value.report }));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `report-file=${reportPath}\n`);
  return value.code;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.env)
    .then(code => { process.exitCode = code; })
    .catch(error => {
      console.error(String(error.message).replace(/[\r\n]/g, ' '));
      process.exitCode = 1;
    });
}
