import { readFileSync } from 'node:fs';
import { titleError } from './policy.mjs';

try {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const error = titleError(event?.pull_request?.title);
  if (error) {
    console.error('::error title=Invalid PR title::' + error);
    process.exitCode = 1;
  }
} catch {
  console.error('::error::Could not read the pull request event.');
  process.exitCode = 1;
}
