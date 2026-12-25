import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { writeReport, writeSummary } from '../report/render.mjs';

function commands(value, label) {
  if (!Array.isArray(value) || value.some(row => !row || typeof row.name !== 'string' || !row.name.trim() || /[\r\n]/.test(row.name) || typeof row.command !== 'string' || !row.command.trim())) {
    throw new Error(`${label} must be an array of {name, command}`);
  }
  return value;
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\"'\"'")}'`;

export const PRESETS = {
  node(options = {}) {
    const filter = options['package-filter'] ?? options.packageFilter ?? '';
    const install = options['install-command'] ?? options.installCommand ?? '';
    const build = options['build-command'] ?? options.buildCommand ?? '';
    const prefix = filter ? `pnpm --filter ${shellQuote(filter)} --fail-if-no-match` : 'pnpm -r';
    const checks = ['lint', 'typecheck', 'test'].map(name => ({ name, command: `${prefix} --if-present ${name}` }));
    if (build) checks.push({ name: 'build', command: build });
    return {
      setup: [{ name: 'Install dependencies', command: install || 'pnpm install --frozen-lockfile' }],
      checks,
    };
  },
  python(options = {}) {
    const installer = options.installer ?? 'uv';
    if (!['uv', 'pip'].includes(installer)) throw new Error('installer must be uv or pip');
    const install = options['install-command'] ?? options.installCommand ?? '';
    const build = options['build-command'] ?? options.buildCommand ?? '';
    const checks = installer === 'uv' ? [
      { name: 'ruff', command: 'uv run --no-sync ruff check .' },
      { name: 'format', command: 'uv run --no-sync ruff format --check .' },
      { name: 'pytest', command: 'uv run --no-sync pytest' },
    ] : [{ name: 'pytest', command: 'python -m pytest' }];
    if (build) checks.push({ name: 'build', command: build });
    return {
      setup: [{ name: 'Install dependencies', command: install || (installer === 'uv' ? 'uv sync --locked' : 'python -m pip install -e ".[test]"') }],
      checks,
    };
  },
  rust(options = {}) {
    const task = options.task ?? 'all';
    if (!['lint', 'test', 'build', 'all'].includes(task)) throw new Error('Invalid Rust task');
    const clippy = options['clippy-args'] ?? options.clippyArgs ?? '--workspace --all-targets -- -D warnings';
    const testCommand = options['test-command'] ?? options.testCommand ?? 'cargo test --workspace';
    const build = options['build-command'] ?? options.buildCommand ?? '';
    const checks = [];
    if (task === 'all' || task === 'lint') {
      checks.push({ name: 'fmt', command: 'cargo fmt --all -- --check' }, { name: 'clippy', command: `cargo clippy ${clippy}` });
    }
    if (task === 'all' || task === 'test') checks.push({ name: 'test', command: testCommand });
    if ((task === 'all' || task === 'build') && build) checks.push({ name: 'build', command: build });
    return { setup: [], checks };
  },
};

export function prepareChecks({ preset = '', presetOptions = '{}', checks = '', setup = '[]', extra = '[]' }) {
  const initial = JSON.parse(setup || '[]');
  const options = typeof presetOptions === 'string' ? JSON.parse(presetOptions || '{}') : presetOptions;
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('preset-options must be a JSON object');

  let selected;
  let presetSetup = [];
  if (preset) {
    const builder = PRESETS[preset];
    if (!builder) throw new Error(`Unknown check preset: ${preset}`);
    const built = builder(options);
    presetSetup = built.setup;
    selected = checks ? JSON.parse(checks) : built.checks;
  } else if (checks) {
    selected = JSON.parse(checks);
  } else {
    throw new Error('Provide checks or a known preset');
  }

  commands(selected, 'checks');
  commands(initial, 'setup');
  const fullSetup = [...presetSetup, ...initial];
  const fullChecks = [...selected, ...commands(JSON.parse(extra || '[]'), 'extra-checks')];
  return { setup: fullSetup, checks: fullChecks };
}

export async function runChecks({ setup = [], checks, cwd = '.', parallelism = 1, reportPath, title = 'Checks', context = {}, summary = process.env.GITHUB_STEP_SUMMARY, env = process.env }) {
  commands(setup, 'setup');
  commands(checks, 'checks');
  if (!checks.length) throw new Error('At least one check is required');
  if (!Number.isInteger(parallelism) || parallelism < 1 || parallelism > 8) throw new Error('parallelism must be 1-8');
  const started = performance.now();
  const children = new Set();
  let cancelled = false;
  const signal = () => {
    cancelled = true;
    for (const child of children) {
      if (!child.pid) continue;
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM'); } catch { /* exited */ }
      setTimeout(() => {
        try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* exited */ }
      }, 3000);
    }
  };
  process.on('SIGTERM', signal);
  process.on('SIGINT', signal);
  async function execute(row) {
    if (cancelled) return { name: row.name, status: 'cancelled', seconds: 0 };
    const begin = performance.now();
    console.log(JSON.stringify({ check: row.name, event: 'start' }));
    const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', row.command], { cwd: resolve(cwd), env, stdio: 'inherit', detached: process.platform !== 'win32' });
    children.add(child);
    const code = await new Promise(resolveCode => {
      child.once('error', () => resolveCode(127));
      child.once('close', (exitCode, exitSignal) => resolveCode(exitSignal ? 130 : exitCode ?? 1));
    });
    children.delete(child);
    return { name: row.name, status: cancelled ? 'cancelled' : code === 0 ? 'success' : 'failure', seconds: (performance.now() - begin) / 1000, detail: code ? `exit ${code}` : '' };
  }
  const results = [];
  try {
    let ready = true;
    for (const row of setup) {
      const value = ready ? await execute(row) : { name: row.name, status: cancelled ? 'cancelled' : 'skipped', seconds: 0 };
      results.push(value);
      ready &&= value.status === 'success';
    }
    if (!ready || cancelled) {
      results.push(...checks.map(row => ({ name: row.name, status: cancelled ? 'cancelled' : 'skipped', seconds: 0 })));
    } else {
      const values = new Array(checks.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(parallelism, checks.length) }, async () => {
        while (next < checks.length) {
          const index = next++;
          values[index] = await execute(checks[index]);
        }
      }));
      results.push(...values);
    }
    const report = { schema: 1, title, context: { ...context, 'Check wall seconds': ((performance.now() - started) / 1000).toFixed(2) }, results };
    if (reportPath) writeReport(reportPath, report);
    if (summary) writeSummary(report, summary);
    return { report, code: cancelled ? 130 : results.some(row => row.status === 'failure') ? 1 : 0 };
  } finally {
    process.off('SIGTERM', signal);
    process.off('SIGINT', signal);
  }
}
