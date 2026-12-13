import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { titleError } from './policy.mjs';

test('accepts maintenance and release titles, including scoped breaking changes', () => {
  for (const type of 'feat fix perf refactor docs test build ci chore style revert'.split(' ')) {
    assert.equal(titleError(type + ': update files'), null);
  }
  assert.equal(titleError('feat(mac/reader)!: change the API'), null);
  assert.equal(titleError('fix!: change the API'), null);
});

test('rejects an untyped squash subject, empty subjects and ambiguous headers', () => {
  for (const title of [null, undefined, {}, 42, '', 'Collect shares and Preview files in Inbox',
    'wrong: test', 'Fix: case', 'fix(): test', 'feat(a b): subject', 'feat:bad', 'feat:  ',
    'feat:  title', ' fix: title', 'fix: title ', 'fix: a\nb', 'fix: a\r', 'feat: a\u2028b', 'fix: a\0b']) {
    assert.ok(titleError(title));
  }
});

test('the release analyzer recognizes a validated squash title with the PR suffix', async () => {
  for (const [title, expected] of [['feat: add an inbox', 'minor'], ['fix(mac): open files', 'patch'],
    ['feat(api)!: remove a field', 'major'], ['docs: clarify setup', null]]) {
    assert.equal(titleError(title), null);
    const commits = [{ message: title + ' (#32)' }];
    assert.equal(await analyzeCommits({ preset: 'conventionalcommits' }, { commits, logger: { log() {} } }), expected);
  }
});

test('reads edited event metadata as data and fails closed without a usable title', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-title-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const event = join(dir, 'event.json');
  const run = body => {
    writeFileSync(event, body);
    return spawnSync(process.execPath, [fileURLToPath(new URL('index.mjs', import.meta.url))],
      { env: { GITHUB_EVENT_PATH: event }, encoding: 'utf8' });
  };
  assert.equal(run(JSON.stringify({ action: 'edited', pull_request: { title: 'fix: handle $(exit 1)' } })).status, 0);
  for (const body of ['{', '{}', JSON.stringify({ pull_request: { title: 'bad\n::warning::untrusted' } })]) {
    const result = run(body);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^::error/);
    assert.doesNotMatch(result.stderr, /untrusted/);
  }
});
