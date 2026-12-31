import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateWorkflowNaming, validateActionDefinitions, validateActionReferences } from './naming.mjs';
import { validatePathsRepository } from './paths.mjs';
import { normalizeSelfReferences } from './actionlint.mjs';
import { runWorkflowCheck } from './action.mjs';

test('validates workflow naming, action kebab-case definitions, SHA pinning, and $/ normalization', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-wf-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  mkdirSync(join(dir, '.github/actions/my-action'), { recursive: true });
  writeFileSync(join(dir, '.github/actions/my-action/action.yml'), 'name: my-action\ndescription: demo\ninputs:\n  dry-run:\n    description: test\n');
  const wf = [
    'name: "CI: Rust"',
    'on:',
    '  pull_request:',
    '    types: [opened, synchronize, closed]',
    '    paths:',
    '      - "crates/**"',
    'concurrency:',
    '  group: ci-rust-${{ github.ref }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  rust:',
    '    if: github.event.action != \'closed\'',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: $/.github/actions/my-action',
    '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '',
  ].join('\n');
  writeFileSync(join(dir, '.github/workflows/ci-rust.yml'), wf);

  assert.deepEqual(validateWorkflowNaming(join(dir, '.github/workflows')), []);
  assert.deepEqual(validateActionDefinitions(join(dir, '.github/actions')), []);
  assert.deepEqual(validateActionReferences(dir, ['.github/workflows/ci-rust.yml']), []);
  assert.match(normalizeSelfReferences(wf), /uses: \.\/\.github\/actions\/my-action/);

  const paths = validatePathsRepository({
    rootDir: dir,
    policy: { schema: 1, ignored: ['docs/guide.md'], cases: [{ path: 'crates/app/src/main.rs', workflows: ['ci-rust.yml'] }] },
  });
  assert.deepEqual(paths.workflowsChecked, ['ci-rust.yml']);
  assert.equal(paths.validatedCases, 2);

  return runWorkflowCheck({
    'INPUT_RUN-ACTIONLINT': 'false',
    'INPUT_PATHS-POLICY-JSON': JSON.stringify({ schema: 1, ignored: ['README.md'], cases: [{ path: 'crates/a.rs', workflows: ['ci-rust.yml'] }] }),
  }, { rootDir: dir }).then(out => {
    assert.equal(out['workflows-checked'], '["ci-rust.yml"]');
    assert.equal(out['validated-cases'], '2');
  });
});

test('rejects non-kebab inputs, unpinned external actions, and non-manual Test workflows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-wf-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  mkdirSync(join(dir, '.github/actions/bad-action'), { recursive: true });
  writeFileSync(join(dir, '.github/actions/bad-action/action.yml'), 'name: bad\ndescription: d\ninputs:\n  bad_input:\n    description: x\n');
  writeFileSync(join(dir, '.github/workflows/test-smoke.yml'), 'name: "Test: smoke"\non: [push]\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n');
  assert.ok(validateWorkflowNaming(join(dir, '.github/workflows')).some(e => /workflow_dispatch/.test(e)));
  assert.ok(validateActionDefinitions(join(dir, '.github/actions')).some(e => /bad_input.*kebab-case/.test(e)));
  assert.ok(validateActionReferences(dir, ['.github/workflows/test-smoke.yml']).some(e => /full 40-char/.test(e)));
});

test('allows floating @vN major tags only for allow-major-tag-prefixes while keeping strict SHA for third-party actions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-wf-major-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, '.github/workflows/ci-good.yml'), [
    'name: "CI: good"',
    'on: [workflow_dispatch]',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: popomore-org/meta/.github/actions/checkout@v1',
    '      - uses: popomore/github-actions/workflow-check@v1',
    '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '',
  ].join('\n'));
  writeFileSync(join(dir, '.github/workflows/ci-bad.yml'), [
    'name: "CI: bad"',
    'on: [workflow_dispatch]',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: popomore-org/meta/.github/actions/checkout@main',
    '      - uses: popomore/github-actions/workflow-check@v1.0.0',
    '      - uses: popomore/github-actions/workflow-check@v1-preview.1',
    '      - uses: actions/checkout@v7',
    '',
  ].join('\n'));

  const allow = ['popomore-org/meta/', 'popomore/github-actions/'];
  assert.deepEqual(validateActionReferences(dir, ['.github/workflows/ci-good.yml'], { allowMajorTagPrefixes: allow }), []);
  assert.equal(validateActionReferences(dir, ['.github/workflows/ci-good.yml']).length, 2);

  const badErrors = validateActionReferences(dir, ['.github/workflows/ci-bad.yml'], { allowMajorTagPrefixes: allow });
  assert.equal(badErrors.length, 4);
  assert.ok(badErrors.some(e => e.includes('@main')));
  assert.ok(badErrors.some(e => e.includes('@v1.0.0')));
  assert.ok(badErrors.some(e => e.includes('@v1-preview.1')));
  assert.ok(badErrors.some(e => e.includes('actions/checkout@v7')));

  rmSync(join(dir, '.github/workflows/ci-bad.yml'));
  const out = await runWorkflowCheck({
    'INPUT_RUN-ACTIONLINT': 'false',
    'INPUT_ALLOW-MAJOR-TAG-PREFIXES': 'popomore-org/meta/,popomore/github-actions/',
  }, { rootDir: dir });
  assert.equal(out['workflows-checked'], '[]');
});
