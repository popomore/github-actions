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

function ciTargets(config, configPath, paths) {
  if (!config || config.schema !== 1 || !config.targets || Array.isArray(config.targets)
      || typeof config.targets !== 'object' || !Object.keys(config.targets).length) {
    throw new Error('Expected a schema 1 CI configuration with named targets');
  }
  if (config.shared !== undefined && !Array.isArray(config.shared)) throw new Error('CI shared paths must be a list');
  const relevant = matchPaths(['**'], config.ignore);
  const shared = matchPaths([stripLeadingDotSegments(configPath), ...(config.shared ?? [])]);
  const targets = Object.entries(config.targets).map(([name, paths]) => {
    if (!targetName.test(name)) throw new Error(`Invalid CI target: ${name}`);
    return { name, matches: matchPaths(paths) };
  });
  const all = targets.map(({ name }) => name);
  if (!paths || paths.some(shared)) return all;

  const selected = new Set();
  for (const path of paths.filter(relevant)) {
    const matching = targets.filter(({ matches }) => matches(path));
    if (!matching.length) return all;
    for (const { name } of matching) selected.add(name);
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

export function selectChanges({ cwd, sourceSha, eventName, event, ciConfig, manifest, manifestDirectory }) {
  if (!['pull_request', 'push', 'workflow_dispatch'].includes(eventName)) throw new Error(`Unsupported event: ${eventName}`);
  if (!ciConfig && !manifest && !manifestDirectory) throw new Error('Configure CI targets or release units');
  const checkout = git(cwd, 'rev-parse', 'HEAD');
  if (sourceSha !== checkout) throw new Error('Checkout differs from the workflow source SHA');

  const { paths, reason } = eventDiff(cwd, eventName, event, checkout);
  const ci = ciConfig ? ciTargets(readTreeJson(cwd, checkout, ciConfig), ciConfig, paths) : [];
  const units = manifest || manifestDirectory ? readReleaseUnits(cwd, checkout, manifest, manifestDirectory) : [];
  const release = releaseTargets(cwd, checkout, eventName, event, units, paths);
  const excluded = units.map(({ unit }) => unit.unit).filter(name => !release.includes(name));
  return { ci, release, excluded, reason };
}
