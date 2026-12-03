import { appendFileSync, readFileSync } from 'node:fs';
import { selectChanges } from './selector.mjs';

try {
  const { ci, release, excluded, reason } = selectChanges({
    cwd: process.env.GITHUB_WORKSPACE,
    sourceSha: process.env.GITHUB_SHA,
    eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')),
    ciConfig: process.env['INPUT_CI-CONFIG'],
    manifest: process.env.INPUT_MANIFEST,
    manifestDirectory: process.env['INPUT_MANIFEST-DIRECTORY'],
  });
  const outputs = { ci, release, 'exclude-units': excluded };
  for (const [name, value] of Object.entries(outputs)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${JSON.stringify(value)}\n`);
  }
  console.log(JSON.stringify({ reason, ...outputs }));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const list = names => names.length ? names.map(name => `\`${name}\``).join(', ') : 'None';
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## Change scope\n\n${reason}\n\n- CI: ${list(ci)}\n- Release: ${list(release)}\n`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
