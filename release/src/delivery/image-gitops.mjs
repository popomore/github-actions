import { createHash } from 'node:crypto';
import { fullSha, validatePlan } from './files.mjs';
import { gitopsTreeEntries, sameGitopsTree } from './gitops-api.mjs';

const need = (condition, message) => { if (!condition) throw new Error(message); };
const hash = value => createHash('sha256').update(value).digest('hex');
const blobSha = value => createHash('sha1').update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest('hex');
const imageName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?\/[a-z0-9][a-z0-9._/-]*$/.test(value) && !value.includes('..');
const keys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key));

// This policy is read from the approved source manifest, never from a workflow
// input or an image-build result. A missing policy keeps non-GitOps users intact.
export function imageGitopsPolicy(value, plan, image, { allowCompanion = false } = {}) {
  if (value === undefined) return null;
  need(keys(value, ['repository', 'branch', 'image', 'paths', 'channels']), 'Invalid image GitOps policy');
  need(typeof value.repository === 'string' && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(value.repository) && !value.repository.includes('..'), 'Invalid image GitOps repository');
  need(typeof value.branch === 'string' && /^[\w][\w./-]*$/.test(value.branch) && !value.branch.includes('..') && !value.branch.includes('//') && !/[/.]$|\.lock$/.test(value.branch), 'Invalid image GitOps branch');
  need(imageName(value.image) && value.image === image, 'Published image differs from the source GitOps policy');
  need(Array.isArray(value.paths) && value.paths.length > 0 && value.paths.length <= 32, 'Explicit image GitOps paths are required');
  const seen = new Set();
  for (const row of value.paths) {
    need(keys(row, ['path', 'image', 'occurrences']) && typeof row.path === 'string' &&
      /^deploy\/(?:[\w-]+\/)*[\w.-]+\.ya?ml$/.test(row.path) && !row.path.includes('..') && !seen.has(row.path), 'Invalid or duplicate image GitOps path');
    need(Number.isSafeInteger(row.occurrences) && row.occurrences > 0 && row.occurrences <= 64 &&
      (row.image === undefined || imageName(row.image)), 'Explicit image occurrence count and valid selector are required');
    seen.add(row.path);
  }
  const channels = value.channels ?? ['stable'];
  need(Array.isArray(channels) && channels.length > 0 && new Set(channels).size === channels.length && channels.every(channel => ['stable', 'prerelease'].includes(channel)), 'Invalid image GitOps channels');
  validatePlan(plan);
  need(plan.type === 'image' || (allowCompanion && plan.type === 'assets'), 'Image GitOps requires an image release plan');
  return { ...value, channels, enabled: channels.includes(plan.channel) };
}

// Select only block-mapping lines outside scalar/flow content. Unsupported or
// unterminated constructs fail closed; edits still use the exact scalar span.
function imageFieldLines(content) {
  const offsets = new Set(); let offset = 0, quote = '', flow = 0, blockIndent = null;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, ''), indent = /^ */.exec(line)[0].length;
    if (blockIndent !== null) {
      if (!line.trim() || indent > blockIndent) { offset += raw.length + 1; continue; }
      blockIndent = null;
    }
    if (!quote && !flow) offsets.add(offset);
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote) {
        if (quote === '"' && char === '\\') { i++; continue; }
        if (char === quote) {
          if (quote === "'" && line[i + 1] === "'") i++;
          else quote = '';
        }
        continue;
      }
      if (char === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
      if ((char === '"' || char === "'") && (i === 0 || /[\s\[\]{},:?-]/.test(line[i - 1]))) { quote = char; continue; }
      if (char === '[' || char === '{') flow++;
      if (char === ']' || char === '}') { need(flow > 0, 'Ambiguous YAML flow content'); flow--; }
      if (!flow && (char === '|' || char === '>') && (i === 0 || /\s/.test(line[i - 1]))
          && /^(?:[1-9][+-]?|[+-][1-9]?)?\s*(?:#.*)?$/.test(line.slice(i + 1))) { blockIndent = indent; break; }
    }
    offset += raw.length + 1;
  }
  need(!quote && !flow, 'Unsupported or unterminated YAML scalar/flow content');
  return offsets;
}

function replaceImages(content, binding, policy, reference) {
  let matches = 0;
  const editable = imageFieldLines(content);
  // Preserve indentation, YAML anchors/aliases, quotes, comments and CRLF. Only
  // simple image scalars in the declared files are editable; ambiguity fails.
  const result = content.replace(/^( *(?:- +)?image: +(?:&[A-Za-z_][\w.-]* +)?)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'#]+))( +#[^\r\n]*| *)(\r?)$/gm,
    (line, prefix, double, single, plain, suffix, cr, offset) => {
      if (!editable.has(offset)) return line;
      const current = double ?? single ?? plain;
      const names = [binding.image ?? policy.image, policy.image];
      const name = names.find(name => current === name || current.startsWith(`${name}:`) || current.startsWith(`${name}@`));
      if (!name) return line;
      const tail = current.slice(name.length);
      need(/^(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.test(tail), 'Unsupported image scalar in GitOps manifest');
      matches++;
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
      return `${prefix}${quote}${reference}${quote}${suffix}${cr}`;
    });
  need(matches === binding.occurrences, `Image GitOps occurrence count differs for ${binding.path}`);
  return result;
}

export function prepareImageGitopsChange({ policy, plan, target, baseSha, files }) {
  const approved = imageGitopsPolicy(Object.fromEntries(Object.entries(policy).filter(([key]) => key !== 'enabled')), plan, target.image);
  need(approved.enabled, 'Release channel is outside the image GitOps policy');
  need(target.published === true && /^sha256:[a-f0-9]{64}$/.test(target.digest ?? '') &&
    target.image_ref === `${approved.image}@${target.digest}`, 'Image GitOps requires a published immutable image');
  fullSha(baseSha);
  const changes = [];
  for (const binding of approved.paths) {
    const before = files[binding.path];
    need(typeof before === 'string' && Buffer.byteLength(before) <= 1024 * 1024 && !before.includes('\0'), 'Missing or oversized image GitOps manifest');
    const after = replaceImages(before, binding, approved, target.image_ref);
    if (before !== after) changes.push({ path: binding.path, before_sha256: hash(before), after_sha256: hash(after), content: after });
  }
  return { schema: 1, mode: 'direct', status: changes.length ? 'prepared' : 'unchanged', repository: approved.repository,
    base_branch: approved.branch, base_sha: baseSha, branch: approved.branch,
    source_sha: plan.source_sha, artifact_digest: target.digest, changes };
}

// The direct-write exception is restricted to changes recomputed by the image
// preparer. General k3s bindings continue to use the separate PR submitter.
export async function submitImageGitopsCommit(input, { write = false, api } = {}) {
  const change = prepareImageGitopsChange(input);
  if (!write || change.status === 'unchanged') return change;
  need(typeof api === 'function', 'An explicit authenticated image GitOps client is required');
  const root = `repos/${change.repository}`;
  const repository = await api('GET', root);
  need(repository?.full_name === change.repository && repository.default_branch === change.base_branch &&
    typeof repository.node_id === 'string' && repository.node_id.length > 0, 'Direct image updates require the declared repository default branch');
  const ref = await api('GET', `${root}/git/ref/heads/${encodeURIComponent(change.base_branch)}`);
  need(ref?.object?.sha === change.base_sha, 'GitOps base advanced; prepare the image update against the current base');
  const base = await api('GET', `${root}/git/commits/${change.base_sha}`);
  need(base?.sha === change.base_sha && /^[a-f0-9]{40}$/.test(base.tree?.sha ?? ''), 'Invalid image GitOps base commit');
  const before = gitopsTreeEntries(await api('GET', `${root}/git/trees/${base.tree.sha}?recursive=1`));
  const expected = new Map(before);
  for (const file of change.changes) {
    need(before.get(file.path) === `100644:blob:${blobSha(input.files[file.path])}`, 'Image GitOps base content or regular-file mode differs');
    expected.set(file.path, `100644:blob:${blobSha(file.content)}`);
  }
  const tree = await api('POST', `${root}/git/trees`, { base_tree: base.tree.sha,
    tree: change.changes.map(file => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })) });
  need(/^[a-f0-9]{40}$/.test(tree?.sha ?? ''), 'Invalid created image GitOps tree');
  need(sameGitopsTree(expected, gitopsTreeEntries(await api('GET', `${root}/git/trees/${tree.sha}?recursive=1`))), 'Created image GitOps tree differs from the image-only scope');
  const message = `chore(images): update ${input.plan.unit} ${input.plan.tag}\n\nSource: ${change.source_sha}\nImage: ${input.target.image_ref}`;
  const created = await api('POST', `${root}/git/commits`, { message, tree: tree.sha, parents: [change.base_sha] });
  const head = fullSha(created?.sha);
  const commit = await api('GET', `${root}/git/commits/${head}`);
  need(commit?.sha === head && commit.tree?.sha === tree.sha && commit.parents?.length === 1 &&
    commit.parents[0].sha === change.base_sha && commit.message === message, 'Created image GitOps commit differs from the verified parent/tree');
  // REST force:false alone is not an expected-head check. updateRefs binds the
  // exact beforeOid atomically, including a concurrent rollback of the ref.
  const id = `image-${input.plan.unit}-${head}`;
  const result = await api('POST', 'graphql', {
    query: 'mutation ImageDigestUpdate($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
    variables: { input: { repositoryId: repository.node_id, clientMutationId: id,
      refUpdates: [{ name: `refs/heads/${change.base_branch}`, beforeOid: change.base_sha, afterOid: head, force: false }] } },
  });
  need(!result?.errors?.length && result?.data?.updateRefs?.clientMutationId === id,
    'Image GitOps reference update was rejected or unconfirmed; inspect remote state before retrying');
  return { ...change, mode: 'direct', status: 'committed', head_sha: head, commit_sha: head,
    url: `https://github.com/${change.repository}/commit/${head}` };
}

export async function updateImageGitops({ policy, plan, target, dryRun = true, api }) {
  const summary = { mode: 'direct', repository: policy.repository, base_branch: policy.branch, paths: policy.paths.map(row => row.path) };
  if (!policy.enabled) return { ...summary, status: 'channel-skipped' };
  if (dryRun) return { ...summary, status: 'dry-run' };
  need(typeof api === 'function', 'An authenticated image GitOps client is required');
  const root = `repos/${policy.repository}`;
  const ref = await api('GET', `${root}/git/ref/heads/${encodeURIComponent(policy.branch)}`);
  const baseSha = fullSha(ref?.object?.sha);
  const files = Object.create(null);
  for (const binding of policy.paths) {
    const path = binding.path.split('/').map(encodeURIComponent).join('/');
    const file = await api('GET', `${root}/contents/${path}?ref=${baseSha}`);
    need(file?.type === 'file' && file.path === binding.path && file.encoding === 'base64' &&
      Number.isSafeInteger(file.size) && file.size > 0 && file.size <= 1024 * 1024 && typeof file.content === 'string' && file.content.length <= 2 * 1024 * 1024, 'Invalid image GitOps base file');
    const bytes = Buffer.from(file.content, 'base64'), content = bytes.toString('utf8');
    need(bytes.length === file.size && Buffer.from(content).equals(bytes) && blobSha(content) === file.sha, 'Image GitOps base file identity differs');
    files[binding.path] = content;
  }
  const result = await submitImageGitopsCommit({ policy, plan, target, baseSha, files }, { write: true, api });
  const { changes, ...metadata } = result;
  return { ...metadata, changes: changes.map(({ content, ...row }) => row) };
}
// Retain the previous import name for committed consumer verification scripts.
export { updateImageGitops as proposeImageGitopsChange };
