import { openAsBlob } from 'node:fs';
import { GitHub, GitHubError, formatError } from './github.mjs';
import { sha256, validatePlan } from './files.mjs';

export function assetState(plan, files) {
  validatePlan(plan);
  const identity = sha256(JSON.stringify([plan.repository, plan.unit, plan.version, plan.channel, plan.source_sha, plan.manifest_sha]));
  return { schema: 1, identity, unit: plan.unit, version: plan.version, files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })).sort((a, b) => a.name.localeCompare(b.name)) };
}
async function readAsset(api, token, asset, fetchImpl) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(`${api.apiUrl}${api.repo(`/releases/assets/${asset.id}`)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' }, signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      if (attempt < 2) { await api.sleep(1000 * 2 ** attempt); continue; }
      throw new Error(`Cannot read release asset ${asset.name ?? asset.id}: ${formatError(error)}`, { cause: error });
    }
    if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
      await response.arrayBuffer();
      await api.sleep(1000 * 2 ** attempt);
      continue;
    }
    if (!response.ok) throw new Error(`Cannot read release asset (${response.status})`);
    return response;
  }
}
async function assetDigest(api, token, asset, fetchImpl) {
  if (/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) return asset.digest.slice(7);
  const response = await readAsset(api, token, asset, fetchImpl);
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  for await (const chunk of response.body) hash.update(chunk);
  return hash.digest('hex');
}
async function findRelease(api, tag) {
  try { return await api.request('GET', api.repo(`/releases/tags/${encodeURIComponent(tag)}`)); }
  catch (error) { if (!(error instanceof GitHubError) || error.status !== 404) throw error; }
  // The by-tag endpoint describes published releases. Authenticated listing includes drafts.
  const matches = (await api.list(api.repo('/releases'))).filter(release => release.tag_name === tag);
  if (matches.length > 1) throw new Error('Ambiguous releases for this tag; refusing to choose a draft');
  return matches[0];
}
export async function inspectRelease({ plan, token, repository, apiUrl, fetchImpl = fetch, sleep }) {
  const api = new GitHub({ token, repository, apiUrl, fetchImpl, sleep });
  const release = await findRelease(api, plan.tag);
  if (!release) return { exists: false, complete: false };
  const identity = assetState(plan, []).identity;
  if (!release.body?.includes(`<!-- release-delivery:${identity} -->`)) throw new Error('Existing release is not owned by this source/manifest identity');
  const files = await api.list(api.repo(`/releases/${release.id}/assets`));
  const manifest = files.find(file => file.name === 'release-manifest.json');
  if (!manifest || manifest.state === 'starter') { if (release.draft) return { exists: true, complete: false }; throw new Error('Published release has no distribution manifest'); }
  if (manifest.size > 1024 * 1024) throw new Error('Distribution manifest is too large');
  const bytes = Buffer.from(await (await readAsset(api, token, manifest, fetchImpl)).arrayBuffer());
  if (manifest.digest && manifest.digest !== `sha256:${sha256(bytes)}`) throw new Error('Distribution manifest digest mismatch');
  const state = JSON.parse(bytes);
  if (state.identity !== identity || !Array.isArray(state.files) || new Set(state.files.map(file => file.name)).size !== state.files.length) throw new Error('Invalid distribution manifest identity or file list');
  if (files.some(file => file.name !== 'release-manifest.json' && !state.files.some(expected => expected.name === file.name))) throw new Error('Release contains unexpected assets');
  for (const expected of state.files) {
    const actual = files.find(file => file.name === expected.name);
    if (!actual) { if (release.draft) return { exists: true, complete: false }; throw new Error('Published release is incomplete'); }
    if (actual.size !== expected.size || await assetDigest(api, token, actual, fetchImpl) !== expected.sha256) throw new Error('Release asset digest mismatch');
  }
  return { exists: true, complete: !release.draft, draft: Boolean(release.draft), url: release.html_url, release_id: release.id, identity };
}
export async function publishAssets({ plan, files, token, repository, notes = '', draftOnly = false, apiUrl, fetchImpl = fetch, sleep }) {
  if (!plan.tag) throw new Error('GitHub assets require a release tag');
  if (files.some(file => file.name === 'release-manifest.json')) throw new Error('release-manifest.json is reserved');
  const state = assetState(plan, files), marker = `<!-- release-delivery:${state.identity} -->`;
  const api = new GitHub({ token, repository, apiUrl, fetchImpl, sleep });
  let release = await findRelease(api, plan.tag);
  if (release && !release.body?.includes(marker)) throw new Error('Existing release is not owned by this source/manifest identity');
  if (!release) {
    const foreign = repository !== plan.repository;
    // Public distribution tags always belong to the distribution repository's history.
    const target = foreign ? (await api.request('GET', api.repo(''))).default_branch : plan.source_sha;
    const provenance = foreign ? '' : `\n\n<!-- release-source:${JSON.stringify({ repository: plan.repository, source_sha: plan.source_sha, workflow_sha: plan.workflow_sha, manifest_sha: plan.manifest_sha, source_action_ref: plan.source_action_ref, adapter_action_ref: plan.adapter_action_ref, run_id: process.env.GITHUB_RUN_ID ?? plan.run_id, run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? plan.run_attempt })} -->`;
    release = await api.request('POST', api.repo('/releases'), { tag_name: plan.tag, target_commitish: target, name: plan.tag, body: `${notes}\n\n${marker}${provenance}`, draft: true, prerelease: ['prerelease', 'qa'].includes(plan.channel), make_latest: 'false' });
  }
  const expectedState = Buffer.from(JSON.stringify(state, null, 2) + '\n');
  const expected = [{ name: 'release-manifest.json', size: expectedState.length, sha256: sha256(expectedState), bytes: expectedState }, ...files];
  const digest = asset => assetDigest(api, token, asset, fetchImpl);
  let remote = await api.list(api.repo(`/releases/${release.id}/assets`));
  if (remote.some(asset => !expected.some(file => file.name === asset.name))) throw new Error('Release contains unexpected assets');
  for (const file of expected) {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) remote = await api.list(api.repo(`/releases/${release.id}/assets`));
      let old = remote.find(asset => asset.name === file.name);
      if (old?.state === 'starter') {
        if (!release.draft) throw new Error('Published release contains an incomplete starter asset');
        await api.request('DELETE', api.repo(`/releases/assets/${old.id}`));
        old = undefined;
      }
      if (old) {
        if (old.size !== file.size || await digest(old) !== file.sha256) throw new Error(`Release asset conflict: ${file.name}`);
        break;
      }
      if (!release.draft) throw new Error('Published release is incomplete; refusing to mutate it');
      const url = new URL(release.upload_url.split('{')[0]);
      const trusted = new URL(api.apiUrl);
      if (!(url.protocol === 'https:' && url.hostname === 'uploads.github.com') && url.origin !== trusted.origin) throw new Error('Untrusted asset upload URL');
      url.searchParams.set('name', file.name);
      const body = file.bytes ?? await openAsBlob(file.path);
      let response;
      try {
        response = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body, signal: AbortSignal.timeout(600_000) });
      } catch (error) {
        if (attempt < 2) {
          await api.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new Error(`Asset upload failed for ${file.name} (${url.origin}${url.pathname}): ${formatError(error)}`, { cause: error });
      }
      if (!response.ok) throw new Error(`Asset upload failed (${response.status}); re-read release state before retrying`);
      break;
    }
  }
  remote = await api.list(api.repo(`/releases/${release.id}/assets`));
  for (const file of expected) {
    const asset = remote.find(item => item.name === file.name);
    if (!asset || asset.size !== file.size || await digest(asset) !== file.sha256) throw new Error('Uploaded release assets failed verification');
  }
  if (release.draft && !draftOnly) release = await api.request('PATCH', api.repo(`/releases/${release.id}`), { draft: false, make_latest: 'false' });
  return { repository, url: release.html_url, release_id: release.id, draft: Boolean(release.draft), identity: state.identity };
}
