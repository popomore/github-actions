import { appendFileSync, readFileSync } from 'node:fs';
import { changedPathsFromGitHubApi, selectChanges } from './selector.mjs';

try {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const ciConfig = process.env['INPUT_CI-CONFIG'];
  const ciConfigJson = process.env['INPUT_CI-CONFIG-JSON'];
  const manifest = process.env.INPUT_MANIFEST;
  const manifestDirectory = process.env['INPUT_MANIFEST-DIRECTORY'];
  const token = process.env.INPUT_TOKEN || process.env.GITHUB_TOKEN || '';
  const repository = event.repository?.full_name || process.env.GITHUB_REPOSITORY || '';
  const prNumber = event.pull_request?.number || event.number;
  const apiPaths = eventName === 'pull_request' && !manifest && !manifestDirectory && token
    ? await changedPathsFromGitHubApi({
      repository,
      prNumber,
      token,
      apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    })
    : null;
  const { ci, release, excluded, reason } = selectChanges({
    cwd: process.env.GITHUB_WORKSPACE,
    sourceSha: process.env.GITHUB_SHA,
    eventName,
    event,
    ciConfig,
    ciConfigJson,
    manifest,
    manifestDirectory,
    excludeUnits: process.env['INPUT_EXCLUDE-UNITS'],
    apiPaths,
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
