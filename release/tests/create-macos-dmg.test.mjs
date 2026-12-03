import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const script = fileURLToPath(new URL('../../scripts/create-macos-dmg', import.meta.url));

for (const { mode, status, delays } of [
  { mode: 'busy-once', status: 0, delays: ['2'] },
  { mode: 'always-busy', status: 1, delays: ['2', '4'] },
  { mode: 'permission-denied', status: 2, delays: [] },
]) {
  test(`create-macos-dmg handles ${mode}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'create-macos-dmg-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'source folder');
    const dist = join(root, 'dist');
    const destination = join(dist, 'Test Volume.dmg');
    const attempts = join(root, 'attempts');
    const sleeps = join(root, 'sleeps');
    mkdirSync(source);
    mkdirSync(dist);
    writeFileSync(destination, 'previous image');
    writeFileSync(attempts, '');
    writeFileSync(sleeps, '');

    writeFileSync(join(root, 'hdiutil'), `#!/usr/bin/env bash
set -eu
[[ $# == 8 && $1 == create && $2 == -volname && $3 == 'Test Volume' ]]
[[ $4 == -srcfolder && $5 == "$SOURCE" && $6 == -format && $7 == UDZO ]]
[[ $LC_ALL == C && ! -e "$8" ]]
printf 'attempt\\n' >> "$ATTEMPTS"
if [[ $MODE == permission-denied ]]; then
  printf 'partial' > "$8"
  printf 'hdiutil: create failed - Permission denied\\n' >&2
  exit 2
fi
if [[ $MODE == always-busy || $(wc -l < "$ATTEMPTS") -eq 1 ]]; then
  printf 'partial' > "$8"
  printf 'hdiutil: create failed - Resource busy\\n' >&2
  exit 1
fi
printf 'new image' > "$8"
`, { mode: 0o755 });
    writeFileSync(join(root, 'sleep'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$SLEEPS"\n', { mode: 0o755 });

    const result = spawnSync(script, [source, destination, 'Test Volume'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH}`,
        SOURCE: source,
        ATTEMPTS: attempts,
        SLEEPS: sleeps,
        MODE: mode,
      },
    });

    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(readFileSync(attempts, 'utf8'), 'attempt\n'.repeat(delays.length + 1));
    assert.equal(readFileSync(sleeps, 'utf8'), delays.map(delay => `${delay}\n`).join(''));
    assert.equal(readFileSync(destination, 'utf8'), status === 0 ? 'new image' : 'previous image');
    assert.deepEqual(readdirSync(dist), ['Test Volume.dmg']);
  });
}
