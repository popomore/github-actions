import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateWorkflowNaming, validateActionDefinitions, validateActionReferences } from './naming.mjs';
import { validatePathsRepository } from './paths.mjs';
import { installActionlint, lintWorkflows } from './actionlint.mjs';

function input(env, name, fallback = '') {
  return env[`INPUT_${name.replaceAll(' ', '_').toUpperCase()}`] ?? fallback;
}

function bool(env, name, fallback = true) {
  const value = input(env, name, String(fallback));
  if (!['true', 'false'].includes(value)) throw new Error(`${name} must be true or false`);
  return value === 'true';
}

export async function runWorkflowCheck(env = process.env, { rootDir = process.cwd(), fetchImpl = fetch } = {}) {
  const workflowsDir = input(env, 'workflows-dir', '.github/workflows') || '.github/workflows';
  const actionsDir = input(env, 'actions-dir', '.github/actions') || '.github/actions';
  const policyPath = input(env, 'paths-policy');
  const policyJson = input(env, 'paths-policy-json');
  if (policyPath && policyJson) throw new Error('paths-policy and paths-policy-json are mutually exclusive');

  const errors = [];
  if (bool(env, 'check-naming', true)) {
    errors.push(...validateWorkflowNaming(resolve(rootDir, workflowsDir)));
    errors.push(...validateActionDefinitions(resolve(rootDir, actionsDir)));
  }

  if (bool(env, 'check-references', true)) {
    const wfAbs = resolve(rootDir, workflowsDir);
    const yamlFiles = existsSync(wfAbs)
      ? readdirSync(wfAbs).filter(f => /\.ya?ml$/.test(f)).sort().map(f => join(workflowsDir, f))
      : [];
    const allowMajorTagPrefixes = input(env, 'allow-major-tag-prefixes', '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);
    errors.push(...validateActionReferences(rootDir, yamlFiles, { allowMajorTagPrefixes }));
  }

  let policy = null;
  if (policyJson) policy = JSON.parse(policyJson);
  else if (policyPath) policy = JSON.parse(readFileSync(resolve(rootDir, policyPath), 'utf8'));
  else if (existsSync(resolve(rootDir, '.github/ci-paths.json'))) {
    policy = JSON.parse(readFileSync(resolve(rootDir, '.github/ci-paths.json'), 'utf8'));
  }

  const pathsResult = validatePathsRepository({
    rootDir,
    workflowsDir,
    policy,
    requireClosedCancel: bool(env, 'require-closed-cancel', true),
  });

  if (errors.length) throw new Error(errors.join('\n'));

  let lintVersion = '';
  if (bool(env, 'run-actionlint', true)) {
    const version = input(env, 'actionlint-version', '1.7.12') || '1.7.12';
    const versions = JSON.parse(readFileSync(new URL('./versions.json', import.meta.url), 'utf8'));
    const installed = await installActionlint({ version, versions, temp: env.RUNNER_TEMP || resolve(rootDir, '.tmp'), fetchImpl });
    if (installed.directory && env.GITHUB_PATH) appendFileSync(env.GITHUB_PATH, `${installed.directory}\n`);
    lintVersion = installed.version;
    const status = lintWorkflows(rootDir, workflowsDir, ['-color'], installed.binary);
    if (status !== 0) throw new Error(`actionlint exited with status ${status}`);
  }

  const outputs = {
    'workflows-checked': JSON.stringify(pathsResult.workflowsChecked),
    'validated-cases': String(pathsResult.validatedCases),
    'actionlint-version': lintVersion,
  };
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Workflow check\n\nValidated ${pathsResult.workflowsChecked.length} path-filtered workflow(s), ${pathsResult.validatedCases} policy case(s)${lintVersion ? `, actionlint ${lintVersion}` : ''}.\n`,
    );
  }
  return outputs;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runWorkflowCheck(process.env)
    .then(out => console.log(JSON.stringify(out)))
    .catch(error => {
      console.error(`Workflow check failed:\n${error.message}`);
      process.exitCode = 1;
    });
}
