const need = (condition, message) => { if (!condition) throw new Error(message); };
export function githubGitopsApi(token, { refUpdates = false } = {}) {
  need(typeof token === 'string' && token.length > 0, 'A repository-scoped GitOps token is required');
  return async (method, endpoint, body) => {
    need((endpoint.startsWith('repos/') || (refUpdates && method === 'POST' && endpoint === 'graphql')) && !endpoint.includes('..'), 'Invalid GitOps API endpoint');
    let response;
    try {
      response = await fetch(`https://api.github.com/${endpoint}`, { method, redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch { throw new Error(`GitOps API ${method} outcome is unknown; inspect remote state before retrying`); }
    if (method === 'GET' && response.status === 404) return null;
    need(response.ok, `GitOps API ${method} failed (${response.status}); no automatic retry`);
    try { return await response.json(); } catch { throw new Error('Invalid GitOps API response; inspect remote state before retrying'); }
  };
}
function entries(tree) {
  need(tree && tree.truncated === false && Array.isArray(tree.tree), 'A complete GitOps tree is required');
  return new Map(tree.tree.filter(row => row.type !== 'tree').map(row => [row.path, `${row.mode}:${row.type}:${row.sha}`]));
}
function sameEntries(a, b) {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}
export { entries as gitopsTreeEntries, sameEntries as sameGitopsTree };

