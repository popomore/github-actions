export function marker(key) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(key ?? '')) throw new Error('Invalid report key');
  return `<!-- meta:report:${key} -->`;
}

export function sourceOf(body = '') {
  const match = (body ?? '').match(/<!-- meta:source:(\d+):(\d+) -->/);
  return match ? [BigInt(match[1]), BigInt(match[2])] : [0n, 0n];
}

function stale(body, source) {
  const old = sourceOf(body);
  return old[0] > BigInt(source.run) || (old[0] === BigInt(source.run) && old[1] > BigInt(source.attempt));
}

export function managedBody(key, body, source) {
  marker(key);
  if (!/^\d+$/.test(String(source.run)) || !/^\d+$/.test(String(source.attempt))) throw new Error('Invalid run source');
  if (body.includes('<!-- meta:')) throw new Error('Body must not contain reserved report markers');
  const value = `${marker(key)}\n<!-- meta:source:${source.run}:${source.attempt} -->\n${body.trim()}\n`;
  if ([...value].length > 60_000) throw new Error('Report body is too large; link to an artifact');
  return value;
}

const result = (action, item) => ({ action, number: item?.number ?? '', id: item?.id ?? '', url: item?.html_url ?? '' });

export async function upsertComment(api, { number, key, body, source, author }) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Issue/PR number must be a positive integer');
  const desired = managedBody(key, body, source);
  const matches = (await api.list(api.repo(`/issues/${number}/comments`)))
    .filter(c => c.user?.login === author && c.body?.startsWith(`${marker(key)}\n`));
  if (matches.length > 1) throw new Error('Multiple managed comments found; resolve duplicates first');
  const item = matches[0];
  if (item && stale(item.body, source)) return result('skipped-stale', item);
  if (item?.body === desired) return result('unchanged', item);
  if (item) return result('updated', await api.request('PATCH', api.repo(`/issues/comments/${item.id}`), { body: desired }));
  return result('created', await api.request('POST', api.repo(`/issues/${number}/comments`), { body: desired }));
}

export async function syncIssue(api, { key, title, body, source, author, active, labels = [], adopt = false }) {
  const desired = managedBody(key, body, source);
  if (!title?.trim()) throw new Error('Issue title is required');
  const issues = (await api.list(api.repo('/issues?state=all&sort=updated&direction=desc'))).filter(i => !i.pull_request && i.user?.login === author);
  const matches = issues.filter(i => i.body?.startsWith(`${marker(key)}\n`));
  if (matches.length > 1) throw new Error('Multiple managed issues found');
  let item = matches[0];
  if (!item && adopt) {
    const candidates = issues.filter(i => i.title === title && labels.every(label => i.labels?.some(l => l.name === label)) && !i.body?.includes('<!-- meta:'));
    if (candidates.length > 1) throw new Error('Multiple legacy issues match; adoption is ambiguous');
    item = candidates[0];
  }
  if (item && stale(item.body, source)) return result('skipped-stale', item);
  if (!active) {
    if (!item) return result('unchanged', item);
    if (item.state === 'closed') {
      if (item.body === desired) return result('unchanged', item);
      return result('updated', await api.request('PATCH', api.repo(`/issues/${item.number}`), { body: desired }));
    }
    return result('closed', await api.request('PATCH', api.repo(`/issues/${item.number}`), { state: 'closed', state_reason: 'completed', body: desired }));
  }
  if (!item) return result('created', await api.request('POST', api.repo('/issues'), { title, body: desired, labels }));
  if (item.title === title && item.body === desired && item.state === 'open') return result('unchanged', item);
  return result(item.state === 'closed' ? 'reopened' : 'updated', await api.request('PATCH', api.repo(`/issues/${item.number}`), { title, body: desired, state: 'open', ...(item.state === 'closed' ? { state_reason: 'reopened' } : {}) }));
}

export async function syncPullRequest(api, { key, title, body, source, author, head, base, draft = false }) {
  const desired = managedBody(key, body, source);
  if (!title?.trim() || !head || !base || head === base || [head, base].some(ref => ref.includes(':') || /[\s?&#]/.test(ref))) throw new Error('Invalid PR title or branches');
  const owner = api.repository.split('/')[0];
  const items = await api.list(api.repo(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`));
  if (items.length > 1) throw new Error('Multiple matching pull requests');
  const item = items[0];
  if (item && (item.user?.login !== author || !item.body?.startsWith(`${marker(key)}\n`))) throw new Error('Refusing to edit a pull request not managed by this action');
  if (item && stale(item.body, source)) return result('skipped-stale', item);
  const compare = await api.request('GET', api.repo(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`));
  if (!compare.ahead_by || !compare.files?.length) return result('no-changes', item);
  if (item?.title === title && item.body === desired) return result('unchanged', item);
  if (item) return result('updated', await api.request('PATCH', api.repo(`/pulls/${item.number}`), { title, body: desired }));
  return result('created', await api.request('POST', api.repo('/pulls'), { title, body: desired, head, base, draft }));
}
