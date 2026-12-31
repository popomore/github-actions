import { git, parseSemanticTag } from '../contract.mjs';
import { GitHub, GitHubError } from './github.mjs';
import { publishAssets } from './assets.mjs';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function majorTagForPlan(plan, tagPrefix = 'v') {
  const identity = parseSemanticTag(plan.tag, tagPrefix);
  const parts = identity.base_version.split('.').map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid semantic release version: ${plan.version}`);
  }
  const [major, minor, patch] = parts;
  const majorTag = `${tagPrefix}${major}`;
  if (!/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v(?:0|[1-9]\d*)$/.test(majorTag)) {
    throw new Error(`Invalid floating major tag: ${majorTag}`);
  }
  return { majorTag, major, minor, patch, channel: identity.channel };
}

function isHigherSemver(candidateMinor, candidatePatch, minor, patch) {
  return candidateMinor > minor || (candidateMinor === minor && candidatePatch > patch);
}

function highestStableTagFromList(tags, { tagPrefix = 'v', major, minor, patch }) {
  const pattern = new RegExp(`^${escapeRegExp(tagPrefix)}${major}\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`);
  let highest = null;
  for (const tag of tags) {
    const match = pattern.exec(tag);
    if (!match) continue;
    const otherMinor = Number(match[1]);
    const otherPatch = Number(match[2]);
    if (!isHigherSemver(otherMinor, otherPatch, minor, patch)) continue;
    if (!highest || isHigherSemver(otherMinor, otherPatch, highest.minor, highest.patch)) {
      highest = { tag, minor: otherMinor, patch: otherPatch };
    }
  }
  return highest?.tag ?? '';
}

export function findHigherStableTag({ cwd = process.cwd(), tagPrefix = 'v', major, minor, patch }) {
  const raw = git(cwd, 'tag', '--list', `${tagPrefix}${major}.*`);
  if (!raw) return '';
  return highestStableTagFromList(raw.split('\n').filter(Boolean), { tagPrefix, major, minor, patch });
}

export async function publishMajorTag({ plan, tagPrefix = 'v', cwd = process.cwd(), token, apiUrl, fetchImpl = fetch, dryRun = true }) {
  const { majorTag, major, minor, patch, channel } = majorTagForPlan(plan, tagPrefix);
  if (channel !== 'stable') {
    throw new Error('Preview cannot update a floating major Action tag');
  }
  const higherTag = findHigherStableTag({ cwd, tagPrefix, major, minor, patch });
  if (higherTag) {
    return {
      major_tag: majorTag,
      major_tag_status: 'skipped-older',
      target_tag: plan.tag,
      higher_tag: higherTag,
      source_sha: plan.source_sha,
      published: false,
    };
  }
  if (dryRun) {
    return {
      major_tag: majorTag,
      major_tag_status: 'verified',
      target_tag: plan.tag,
      source_sha: plan.source_sha,
      published: false,
    };
  }
  const api = new GitHub({ token, repository: plan.repository, apiUrl, fetchImpl });
  // Also inspect remote matching tags so out-of-order jobs with a stale checkout cannot downgrade consumers.
  try {
    const remoteRefs = await api.request('GET', api.repo(`/git/matching-refs/tags/${encodeURIComponent(`${tagPrefix}${major}.`)}`));
    if (Array.isArray(remoteRefs)) {
      const remoteTags = remoteRefs
        .map(item => typeof item?.ref === 'string' && item.ref.startsWith('refs/tags/') ? item.ref.slice('refs/tags/'.length) : '')
        .filter(Boolean);
      const remoteHigher = highestStableTagFromList(remoteTags, { tagPrefix, major, minor, patch });
      if (remoteHigher) {
        return {
          major_tag: majorTag,
          major_tag_status: 'skipped-older',
          target_tag: plan.tag,
          higher_tag: remoteHigher,
          source_sha: plan.source_sha,
          published: false,
        };
      }
    }
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;
  }
  const encodedTag = encodeURIComponent(majorTag);
  const getRefPath = api.repo(`/git/ref/tags/${encodedTag}`);
  const patchRefPath = api.repo(`/git/refs/tags/${encodedTag}`);
  const aliasMetadata = {
    schema: 1,
    kind: 'action-major-alias',
    unit: plan.unit,
    major_tag: majorTag,
    target_tag: plan.tag,
    version: plan.version,
    source_sha: plan.source_sha,
    repository: plan.repository,
    manifest_path: plan.manifest_path,
    manifest_sha: plan.manifest_sha,
  };
  let existingRef = null;
  try {
    existingRef = await api.request('GET', getRefPath);
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;
  }
  if (existingRef?.object?.type === 'tag') {
    const existingTag = await api.request('GET', api.repo(`/git/tags/${existingRef.object.sha}`));
    let saved = null;
    try { saved = JSON.parse(existingTag?.message ?? ''); } catch { saved = null; }
    if (saved && saved.kind === 'action-major-alias' && saved.unit === plan.unit && saved.major_tag === majorTag) {
      if (typeof saved.target_tag === 'string') {
        const remoteHigherAlias = highestStableTagFromList([saved.target_tag], { tagPrefix, major, minor, patch });
        if (remoteHigherAlias) {
          return {
            major_tag: majorTag,
            major_tag_status: 'skipped-older',
            target_tag: plan.tag,
            higher_tag: remoteHigherAlias,
            source_sha: plan.source_sha,
            published: false,
          };
        }
      }
      if (existingTag?.object?.type === 'commit' && existingTag.object.sha === plan.source_sha
          && saved.target_tag === plan.tag && saved.version === plan.version
          && saved.source_sha === plan.source_sha && saved.manifest_sha === plan.manifest_sha) {
        return {
          major_tag: majorTag,
          major_tag_status: 'unchanged',
          target_tag: plan.tag,
          tag_object_sha: existingRef.object.sha,
          source_sha: plan.source_sha,
          published: true,
        };
      }
    }
  }
  const createdTag = await api.request('POST', api.repo('/git/tags'), {
    tag: majorTag,
    message: JSON.stringify(aliasMetadata),
    object: plan.source_sha,
    type: 'commit',
  });
  let status;
  if (!existingRef) {
    try {
      await api.request('POST', api.repo('/git/refs'), { ref: `refs/tags/${majorTag}`, sha: createdTag.sha });
      status = 'created';
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
      await api.request('PATCH', patchRefPath, { sha: createdTag.sha, force: true });
      status = 'updated';
    }
  } else {
    await api.request('PATCH', patchRefPath, { sha: createdTag.sha, force: true });
    status = 'updated';
  }
  const verifiedRef = await api.request('GET', getRefPath);
  if (verifiedRef?.object?.sha !== createdTag.sha) {
    throw new Error(`Floating major tag ${majorTag} did not resolve to the created tag object`);
  }
  return {
    major_tag: majorTag,
    major_tag_status: status,
    target_tag: plan.tag,
    tag_object_sha: createdTag.sha,
    source_sha: plan.source_sha,
    published: true,
  };
}

export async function deliverAction({
  plan,
  unit,
  policy,
  files = [],
  notes = '',
  cwd = process.cwd(),
  token,
  apiUrl,
  fetchImpl = fetch,
  dryRun = true,
  publishRelease = publishAssets,
  updateMajorTag = publishMajorTag,
}) {
  const shouldPublishRelease = policy.publish_release !== false;
  let releaseResult = null;
  if (shouldPublishRelease) {
    releaseResult = dryRun
      ? { repository: plan.repository, published: false }
      : await publishRelease({
        plan,
        files,
        token,
        repository: plan.repository,
        notes,
        draftOnly: false,
        apiUrl,
        fetchImpl,
      });
  }
  let majorResult = {
    major_tag: '',
    major_tag_status: 'disabled',
    target_tag: plan.tag,
    source_sha: plan.source_sha,
    published: false,
  };
  if (policy.major_tag) {
    majorResult = await updateMajorTag({
      plan,
      tagPrefix: unit.tag_prefix ?? 'v',
      cwd,
      token,
      apiUrl,
      fetchImpl,
      dryRun,
    });
  }
  return {
    repository: plan.repository,
    target_tag: plan.tag,
    major_tag: majorResult.major_tag,
    major_tag_status: majorResult.major_tag_status,
    ...(majorResult.higher_tag ? { higher_tag: majorResult.higher_tag } : {}),
    ...(majorResult.tag_object_sha ? { major_tag_object_sha: majorResult.tag_object_sha } : {}),
    ...(releaseResult ? { release: releaseResult, ...(releaseResult.url ? { url: releaseResult.url } : {}), ...(releaseResult.release_id ? { release_id: releaseResult.release_id } : {}) } : {}),
    published: !dryRun,
  };
}
