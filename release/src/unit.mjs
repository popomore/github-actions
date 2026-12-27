import { git } from './contract.mjs';
export { git };
function pathPattern(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.startsWith('!') || value.includes('..') || /[\r\n]/.test(value)) throw new Error('Invalid release path pattern');
  let source = '^';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '*' && value[i + 1] === '*') {
      i++;
      if (value[i + 1] === '/') { source += '(?:.*/)?'; i++; } else source += '.*';
    } else if (c === '*') source += '[^/]*';
    else if (c === '?') source += '[^/]';
    else source += c.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(source + '$', 's');
}
export function validateUnit(unit) {
  if (unit.schema !== 1 || unit.versioning !== 'semantic-release' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(unit.unit ?? '')
      || !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?v$/.test(unit.tag_prefix ?? '')
      || !/^[\w./-]+$/.test(unit.branch ?? '') || unit.branch.startsWith('-') || unit.branch.includes('..')
      || typeof unit.auto_on_main !== 'boolean') throw new Error('Invalid semantic-release unit');
  if (unit.flow !== undefined && unit.flow !== 'channels') throw new Error('Unsupported release flow');
  if (unit.flow === 'channels' && (!['main', 'master'].includes(unit.branch) || unit.prerelease !== 'preview'
      || (unit.auto_on_release !== undefined && typeof unit.auto_on_release !== 'boolean'))) throw new Error('Invalid channel policy');
  if (unit.promote_to_release !== undefined && !['manual', 'auto'].includes(unit.promote_to_release)) throw new Error('Invalid promote_to_release policy');
  if (unit.prerelease !== undefined && unit.prerelease !== 'preview') throw new Error('Only the preview prerelease channel is supported');
  if (unit.preview_tag_compatibility !== undefined && (unit.preview_tag_compatibility !== 'timestamp' ||
      unit.prerelease !== 'preview' || unit.type !== 'assets')) throw new Error('Timestamp previews require an assets unit with previews');
  if (unit.paths !== undefined && (!Array.isArray(unit.paths) || !unit.paths.length)) throw new Error('Release paths must be a nonempty list');
  if (unit.ignore !== undefined && !Array.isArray(unit.ignore)) throw new Error('Release ignore must be a list');
  (unit.paths ?? ['**']).forEach(pathPattern); (unit.ignore ?? []).forEach(pathPattern);
  return unit;
}
export function shouldPromoteRelease(unit) {
  if (unit.flow !== 'channels' || unit.auto_on_release !== true) return false;
  if (unit.promote_to_release !== undefined) return unit.promote_to_release === 'auto';
  return unit.auto_on_main === false;
}
export function releaseRoute(unit, branch) {
  // Historical manifests remain readable for planning and immutable tag recovery.
  if (unit.preview_tag_compatibility === 'timestamp' && unit.flow !== 'channels') {
    throw new Error('Timestamp preview delivery requires flow: channels');
  }
  if (unit.flow !== 'channels') return { branch: unit.branch, enabled: unit.auto_on_main, preview: unit.prerelease === 'preview' };
  if (branch === 'release') return { branch, enabled: unit.auto_on_release === true, preview: false };
  return { branch: unit.branch, enabled: branch === unit.branch && unit.auto_on_main, preview: true };
}
export function gitPaths(cwd, ...args) {
  return git(cwd, ...args).split('\0').filter(Boolean);
}

export function matchPaths(paths, ignore = []) {
  if (!Array.isArray(paths) || !paths.length || !Array.isArray(ignore)) {
    throw new Error('Expected a nonempty paths list and an optional ignore list');
  }
  const include = paths.map(pathPattern);
  const exclude = ignore.map(pathPattern);
  return path => include.some(re => re.test(path)) && !exclude.some(re => re.test(path));
}

export function readReleaseUnits(cwd, sourceSha, manifest, directory) {
  if (Boolean(directory) === Boolean(manifest)) throw new Error('Select exactly one manifest or manifest-directory');
  validateTreePath(manifest || directory);
  const paths = manifest ? [manifest] : gitPaths(cwd, 'ls-tree', '-r', '--name-only', '-z', sourceSha, '--', directory)
    .filter(path => path.endsWith('.json'));
  const units = paths.map(path => ({ path, unit: validateUnit(readTreeJson(cwd, sourceSha, path)) }));
  if (!units.length) throw new Error('No release units selected');
  for (const [index, { unit }] of units.entries()) {
    if (units.slice(0, index).some(({ unit: other }) => unit.unit === other.unit
        || unit.tag_prefix.startsWith(other.tag_prefix) || other.tag_prefix.startsWith(unit.tag_prefix))) {
      throw new Error('Release units require unique non-overlapping tag prefixes');
    }
  }
  return units;
}

function validateTreePath(path) {
  if (path.startsWith('/') || path.split('/').includes('..') || /[\r\n:*?\[\]\\]/.test(path)) {
    throw new Error('Invalid repository path');
  }
}

export function readTreeJson(cwd, sourceSha, path) {
  validateTreePath(path);
  return JSON.parse(git(cwd, 'show', `${sourceSha}:${path}`));
}
