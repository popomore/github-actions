import { git, gitPaths, matchPaths, readReleaseUnits, readTreeJson } from '../release/src/unit.mjs';

const commitSha = /^[a-f0-9]{40}$/;
const targetName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const emptySha = '0'.repeat(40);
const pathDiff = ['--name-only', '--no-renames', '-z'];

function stripLeadingDotSegments(path) {
  return path.replace(/^(?:\.\/+)+/, '');
}

function eventDiff(cwd, eventName, event, sourceSha) {
  if (eventName === 'workflow_dispatch') return { reason: 'Manual run' };
  const pr = eventName === 'pull_request';
  const base = pr ? event.pull_request?.base?.sha : event.before;
  const head = pr ? event.pull_request?.head?.sha : event.after;
  if (!commitSha.test(head ?? '') || (!pr && head !== sourceSha)) {
    throw new Error('Event head does not match the source checkout');
  }
  if (!commitSha.test(base ?? '') || base === emptySha) {
    return { reason: 'No comparison base. Selecting all eligible targets.' };
  }
  if (git(cwd, 'rev-parse', '--is-shallow-repository') === 'true') {
    return { reason: 'Shallow history. Selecting all eligible targets.' };
  }
  try {
    const range = pr ? `${base}...${head}` : `${base}..${head}`;
    return { paths: gitPaths(cwd, 'diff', ...pathDiff, range, '--'), reason: `Compared ${range}` };
  } catch {
    return { reason: 'Comparison history unavailable. Selecting all eligible targets.' };
  }
}

export async function changedPathsFromGitHubApi({
  repository,
  prNumber,
  token,
  apiUrl = 'https://api.github.com',
  maxPages = 3,
  timeoutMs = 15000,
  fetchImpl = fetch,
} = {}) {
  if (!token || !repository || !prNumber) return null;
  const base = String(apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const paths = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const url = `${base}/repos/${repository}/pulls/${prNumber}/files?per_page=100&page=${page}`;
    let data;
    try {
      const response = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'popomore-github-actions-change-scope',
        },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!response?.ok) return null;
      data = await response.json();
    } catch {
      return null;
    }
    if (!Array.isArray(data)) return null;
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') return null;
      for (const key of ['filename', 'previous_filename']) {
        const value = entry[key];
        if (typeof value === 'string' && value && !seen.has(value)) {
          seen.add(value);
          paths.push(value);
        }
      }
    }
    if (data.length < 100) return paths;
  }
  return null;
}

function ciTargets(config, configPath, paths) {
  if (!config || config.schema !== 1 || !config.targets || Array.isArray(config.targets)
      || typeof config.targets !== 'object' || !Object.keys(config.targets).length) {
    throw new Error('Expected a schema 1 CI configuration with named targets');
  }
  if (config.shared !== undefined && !Array.isArray(config.shared)) throw new Error('CI shared paths must be a list');
  const ignored = config.ignore?.length ? matchPaths(config.ignore) : () => false;
  const sharedPatterns = [...(configPath ? [stripLeadingDotSegments(configPath)] : []), ...(config.shared ?? [])];
  const shared = sharedPatterns.length ? matchPaths(sharedPatterns) : () => false;
  const targets = Object.entries(config.targets).map(([name, rule]) => {
    if (!targetName.test(name)) throw new Error(`Invalid CI target: ${name}`);
    if (Array.isArray(rule)) {
      return { name, owned: matchPaths(rule), matches: matchPaths(rule, config.ignore), explicitOverride: false };
    }
    if (rule && typeof rule === 'object' && Array.isArray(rule.paths)) {
      return { name, owned: matchPaths(rule.paths), matches: matchPaths(rule.paths, rule.ignore), explicitOverride: true };
    }
    throw new Error(`Invalid CI target rule: ${name}`);
  });
  const all = targets.map(({ name }) => name);
  if (!paths || paths.some(shared)) return all;

  const selected = new Set();
  for (const path of paths) {
    let ownedByExplicit = false;
    let matchedAny = false;
    for (const target of targets) {
      if (target.explicitOverride && target.owned(path)) {
        ownedByExplicit = true;
        if (target.matches(path)) {
          selected.add(target.name);
          matchedAny = true;
        }
      } else if (!target.explicitOverride && !ignored(path) && target.matches(path)) {
        selected.add(target.name);
        matchedAny = true;
      }
    }
    if (!ownedByExplicit && !matchedAny && !ignored(path)) return all;
  }
  return all.filter(name => selected.has(name));
}

// The semantic engine takes the highest reachable version for the channel.
// Use a canonical tag as the floor. If the tag history uses another format,
// allow the planner to resolve it rather than assume a narrower commit range.
function releaseBase(cwd, sourceSha, unit) {
  const tags = git(cwd, 'tag', '--list', '--merged', sourceSha, `${unit.tag_prefix}*`).split('\n').filter(Boolean);
  let latest;
  for (const tag of tags) {
    const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-preview\.([1-9]\d*))?$/
      .exec(tag.slice(unit.tag_prefix.length));
    if (!version) return '';
    if (version[4] && unit.prerelease !== 'preview') continue;
    const parts = [...version.slice(1, 4).map(Number), version[4] ? Number(version[4]) : Infinity];
    if (!parts.slice(0, version[4] ? 4 : 3).every(Number.isSafeInteger)) return '';
    if (version[4] && !hasPreviewPlan(cwd, tag, unit.unit)) return '';
    const order = latest && parts.findIndex((part, index) => part !== latest.parts[index]);
    if (!latest || (order >= 0 && parts[order] > latest.parts[order])) latest = { tag, parts };
  }
  return latest ? `refs/tags/${latest.tag}` : '';
}

function hasPreviewPlan(cwd, tag, unit) {
  try {
    const plan = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`));
    return plan?.kind === 'semantic-release' && plan.channel === 'prerelease' && plan.tag === tag && plan.unit === unit;
  } catch {
    return false;
  }
}

function releaseTargets(cwd, checkout, eventName, event, units, paths) {
  const ref = event.ref ?? '';
  const eligible = units.filter(({ unit }) => eventName === 'workflow_dispatch'
    || (eventName === 'push' && (
      (ref === `refs/heads/${unit.branch}` && (unit.auto_on_main || (unit.flow === 'channels' && unit.auto_on_release === true)))
      || (unit.flow === 'channels' && ref === 'refs/heads/release' && unit.auto_on_release === true)
    )));
  if (!paths) return eligible.map(({ unit }) => unit.unit);

  const history = new Map();
  return eligible.filter(({ unit, path }) => {
    const manifestPath = stripLeadingDotSegments(path);
    const matches = matchPaths(unit.paths ?? ['**'], unit.ignore);
    if (paths.includes(manifestPath) || paths.some(matches)) return true;
    const promoted = unit.flow === 'channels' && (ref === 'refs/heads/release' || (!unit.auto_on_main && unit.auto_on_release === true));
    const base = releaseBase(cwd, checkout, promoted ? { ...unit, prerelease: undefined } : unit);
    if (!history.has(base)) {
      const range = base ? `${base}..${checkout}` : checkout;
      try {
        // Include commits left pending by an earlier push as well as changes
        // reverted in a later commit. The semantic planner also scopes commits.
        history.set(base, new Set(gitPaths(cwd, 'log', '--root', '--diff-merges=first-parent',
          '--format=', '--no-notes', ...pathDiff, range, '--')));
      } catch {
        history.set(base, null);
        console.log(`Release history unavailable for ${unit.unit}. Selecting it for planning.`);
      }
    }
    const changed = history.get(base);
    if (!changed || changed.has(manifestPath)) return true;
    for (const file of changed) if (matches(file)) return true;
    return false;
  }).map(({ unit }) => unit.unit);
}

export function routeReleaseUnits({ directory, release, excluded, reserved }) {
  if (!reserved.length) return { release, excluded };
  if (!directory || !Array.isArray(reserved) || reserved.some(name => typeof name !== 'string' || !name) || new Set(reserved).size !== reserved.length) {
    throw new Error('Expected a manifest directory and a list of unique reserved units');
  }
  const known = new Set([...release, ...excluded]);
  if (reserved.some(name => !known.has(name))) throw new Error('Unknown reserved release unit');
  const separate = new Set(reserved);
  return {
    release: release.filter(name => !separate.has(name)),
    excluded: [...excluded, ...release.filter(name => separate.has(name))],
  };
}

export function selectChanges({ cwd, sourceSha, eventName, event, ciConfig, ciConfigJson, manifest, manifestDirectory, excludeUnits = '[]', apiPaths = null }) {
  if (!['pull_request', 'push', 'workflow_dispatch'].includes(eventName)) throw new Error(`Unsupported event: ${eventName}`);
  if (ciConfig && ciConfigJson) throw new Error('ci-config and ci-config-json are mutually exclusive');
  if (!ciConfig && !ciConfigJson && !manifest && !manifestDirectory) throw new Error('Configure CI targets or release units');
  const checkout = git(cwd, 'rev-parse', 'HEAD');
  if (sourceSha !== checkout) throw new Error('Checkout differs from the workflow source SHA');

  const diff = Array.isArray(apiPaths)
    ? { paths: apiPaths, reason: 'GitHub PR files API' }
    : eventDiff(cwd, eventName, event, checkout);
  const { paths, reason } = diff;
  const loadedCiConfig = ciConfigJson ? JSON.parse(ciConfigJson) : ciConfig ? readTreeJson(cwd, checkout, ciConfig) : null;
  const ci = loadedCiConfig ? ciTargets(loadedCiConfig, ciConfig || '', paths) : [];
  const units = manifest || manifestDirectory ? readReleaseUnits(cwd, checkout, manifest, manifestDirectory) : [];
  const selectedRelease = releaseTargets(cwd, checkout, eventName, event, units, paths);
  const baseExcluded = units.map(({ unit }) => unit.unit).filter(name => !selectedRelease.includes(name));
  const reserved = typeof excludeUnits === 'string' ? JSON.parse(excludeUnits || '[]') : excludeUnits;
  if (!Array.isArray(reserved)) throw new Error('exclude-units must be a JSON array');
  const { release, excluded } = routeReleaseUnits({ directory: manifestDirectory, release: selectedRelease, excluded: baseExcluded, reserved });
  return { ci, release, excluded, reason };
}
