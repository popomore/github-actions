export function formatError(error, depth = 0) {
  if (!(error instanceof Error)) return String(error);
  const message = error.message || error.name || 'Error';
  const code = typeof error.code === 'string' && error.code && !message.includes(error.code) ? ` [${error.code}]` : '';
  const head = `${message}${code}`;
  if (depth >= 4) return head;
  if (Array.isArray(error.errors) && error.errors.length) {
    const parts = [...new Set(error.errors.map(item => formatError(item, depth + 1)).filter(Boolean))];
    if (parts.length) return `${head} (${parts.join('; ')})`;
  }
  if (error.cause) {
    const cause = formatError(error.cause, depth + 1);
    if (cause && !head.includes(cause)) return `${head}: ${cause}`;
  }
  return head;
}
export class GitHubError extends Error {
  constructor(status, method, path) { super(`GitHub ${method} ${path.split('?')[0]} returned ${status}`); this.status = status; }
}
export class GitHub {
  constructor({ token, repository, apiUrl = 'https://api.github.com', fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    if (!token) throw new Error('A GitHub token is required');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid repository');
    const url = new URL(apiUrl);
    if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('API URL must use HTTPS');
    this.token = token; this.repository = repository; this.apiUrl = apiUrl.replace(/\/$/, ''); this.fetch = fetchImpl; this.sleep = sleep;
  }
  async request(method, path, body) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('API path must be relative');
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await this.fetch(`${this.apiUrl}${path}`, {
          method, signal: AbortSignal.timeout(30_000),
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        // Retry only reads and idempotent updates. An ambiguous POST must not create duplicates.
        if (['GET', 'PATCH'].includes(method) && attempt < 2) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new Error(`GitHub ${method} ${path.split('?')[0]} failed: ${formatError(error)}`, { cause: error });
      }
      // Retry only reads and idempotent updates. An ambiguous POST must not create duplicates.
      const rateLimited = response.status === 429 || (response.status === 403 && (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'));
      if (['GET', 'PATCH'].includes(method) && attempt < 2 && (rateLimited || response.status >= 500)) {
        const retry = Number(response.headers.get('retry-after'));
        const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
        const delay = Number.isFinite(retry) && retry > 0 ? retry * 1000 : reset > 0 ? reset : 1000 * 2 ** attempt;
        if (delay > 30_000) throw new GitHubError(response.status, method, path);
        await response.arrayBuffer();
        await this.sleep(delay);
        continue;
      }
      if (!response.ok) throw new GitHubError(response.status, method, path);
      return response.status === 204 ? null : response.json();
    }
  }
  repo(path) { return `/repos/${this.repository}${path}`; }
  async list(path) {
    const rows = [];
    for (let page = 1; ; page++) {
      const url = `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`;
      const batch = await this.request('GET', url);
      if (!Array.isArray(batch)) throw new Error('Expected a GitHub list response');
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
  }
}
