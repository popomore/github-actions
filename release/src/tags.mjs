import { historicalPreviewType } from './contract.mjs';

export function previewCompatibilityPlan(plan, timestamp) {
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-preview\.([1-9][0-9]*)$/.exec(plan.version ?? '');
  if (!match || !/^[1-9][0-9]{0,11}$/.test(timestamp) || !/^[a-f0-9]{40}$/.test(plan.source_sha)
      || !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v\d+\.\d+\.\d+-preview\.[1-9]\d*$/.test(plan.tag) || !plan.tag.endsWith('v' + plan.version) || plan.channel !== 'prerelease') throw new Error('Invalid semantic preview projection');
  const base = match.slice(1, 4).join('.'), prefix = plan.tag.slice(0, -plan.version.length);
  return { ...plan, kind: 'semantic-release-compatibility', semantic_tag: plan.tag, semantic_version: plan.version,
    tag: `${prefix}${base}.${timestamp}-${plan.source_sha.slice(0, 7)}`,
    version: `${base}-${timestamp}.g${plan.source_sha.slice(0, 7)}`, channel: 'timestamp' };
}

// Only the presentation changes. Recover the planner identity and verify its
// timestamp and short hash before accepting a compatibility tag.
export function canonicalPreview(plan, timestamp) {
  const { semantic_tag: tag, semantic_version: version, ...rest } = plan;
  const canonical = { ...rest, kind: 'semantic-release', tag, version, channel: 'prerelease' };
  const expected = previewCompatibilityPlan(canonical, timestamp);
  if (plan.kind !== 'semantic-release-compatibility' || plan.channel !== 'timestamp' ||
      expected.tag !== plan.tag || expected.version !== plan.version) throw new Error('Conflicting preview projection');
  return canonical;
}

export async function createTag(plan, { token, apiUrl = 'https://api.github.com', fetchImpl = fetch, cwd = process.cwd() }) {
  if (!token) throw new Error('A dedicated RELEASE_TAG_TOKEN is required; no workflow-token fallback');
  const repo = plan.repository;
  const compatibility = plan.kind === 'semantic-release-compatibility';
  if (compatibility) canonicalPreview(plan, /\.([1-9]\d{0,11})-[a-f0-9]{7}$/.exec(plan.tag)?.[1]);
  else if (!/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v\d+\.\d+\.\d+(?:-preview\.[1-9]\d*)?$/.test(plan.tag)) throw new Error('Invalid canonical semantic tag');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(plan.source_sha)) throw new Error('Invalid semantic tag identity');
  const api = async (path, method = 'GET', body) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repo}${path}`, { method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) { const error = new Error(`GitHub tag operation failed (${response.status})`); error.status = response.status; throw error; }
    return response.json();
  };
  let objectSha;
  const inspect = async () => {
    let ref;
    try { ref = await api(`/git/ref/tags/${encodeURIComponent(plan.tag)}`); } catch (error) { if (error.status === 404) return false; throw error; }
    if (ref.object?.type !== 'tag') throw new Error('Existing tag lacks the semantic-release plan');
    const object = await api(`/git/tags/${ref.object.sha}`);
    let saved; try { saved = JSON.parse(object.message); } catch { throw new Error('Existing tag has conflicting release metadata'); }
    if (compatibility && saved.type === undefined) saved.type = historicalPreviewType(saved, cwd);
    for (const key of ['unit', 'tag', 'version', 'channel', 'source_sha', 'repository', 'manifest_path', 'manifest_sha', 'notes', 'type', 'semantic_tag', 'semantic_version'])
      if (saved[key] !== plan[key]) throw new Error(`Existing tag has conflicting ${key}`);
    if (saved.kind !== (compatibility ? 'semantic-release-compatibility' : 'semantic-release') || object.object?.type !== 'commit' || object.object.sha !== plan.source_sha) throw new Error('Existing tag points to a different source');
    objectSha = ref.object.sha;
    return true;
  };
  let created = false, refAttempted = false;
  try {
    if (await inspect()) return { ...plan, tag_object_sha: objectSha, status: 'exists', created: false };
    const tag = await api('/git/tags', 'POST', { tag: plan.tag, message: JSON.stringify({ ...plan, kind: compatibility ? 'semantic-release-compatibility' : 'semantic-release' }), object: plan.source_sha, type: 'commit' });

    refAttempted = true;
    try { await api('/git/refs', 'POST', { ref: `refs/tags/${plan.tag}`, sha: tag.sha }); created = true; }
    catch (error) { if (error.status !== 422 || !await inspect()) throw error; }
    if (!await inspect()) throw new Error('Created tag could not be verified');
    return { ...plan, tag_object_sha: objectSha, status: created ? 'created' : 'exists', created };
  } catch (error) {
    error.tag_write = { tag: plan.tag, status: created ? 'created' : !refAttempted ? 'not-created' : error.status >= 400 && error.status < 500 ? 'rejected' : 'unknown', created };
    throw error;
  }
}

export async function verifyBranchTip({ repository, branch, sourceSha }, { token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  if (!token) throw new Error('Branch verification requires the explicit workflow/tag token');
  const response = await fetchImpl(`${apiUrl}/repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!response.ok) throw new Error(`Branch verification failed (${response.status})`);
  const result = await response.json();
  if (result.object?.type !== 'commit' || result.object.sha !== sourceSha) throw new Error('Branch advanced after planning; use the newer source');
}

export async function fastForwardBranch({ repository, branch = 'release', sourceSha }, { token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  if (!token) throw new Error('A dedicated RELEASE_TAG_TOKEN is required to promote the release branch');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..') || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error('Invalid branch promotion parameters');
  }
  const base = apiUrl.replace(/\/+$/, '');
  const api = async (path, method = 'GET', body) => {
    const response = await fetchImpl(`${base}/repos/${repository}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) { const error = new Error(`GitHub branch promotion failed (${response.status})`); error.status = response.status; throw error; }
    return response.json();
  };
  const encoded = encodeURIComponent(branch).replaceAll('%2F', '/');
  let existing;
  try { existing = await api(`/git/ref/heads/${encoded}`); }
  catch (error) {
    if (error.status !== 404) throw error;
    try {
      await api('/git/refs', 'POST', { ref: `refs/heads/${branch}`, sha: sourceSha });
      return { status: 'created', branch, sha: sourceSha };
    } catch (createError) {
      if (createError.status !== 422) throw createError;
      const raced = await api(`/git/ref/heads/${encoded}`);
      if (raced.object?.sha === sourceSha) return { status: 'unchanged', branch, sha: sourceSha };
      throw createError;
    }
  }
  const currentSha = existing.object?.sha;
  if (currentSha === sourceSha) return { status: 'unchanged', branch, sha: sourceSha };
  await api(`/git/refs/heads/${encoded}`, 'PATCH', { sha: sourceSha, force: false });
  return { status: 'fast-forwarded', branch, from: currentSha, sha: sourceSha };
}
