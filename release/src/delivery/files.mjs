import { realpathSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { resolve, relative, basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export function fileHash(path, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm), buffer = Buffer.alloc(1024 * 1024), fd = openSync(path, 'r');
  try { let n; while ((n = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n)); }
  finally { closeSync(fd); }
  return hash.digest(encoding);
}
export function command(argv, options = {}) {
  const { raw = false, ...spawnOptions } = options;
  const result = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...spawnOptions });
  if (result.error || result.status !== 0) {
    let diagnostic = [result.stderr, result.stdout, result.error?.message].filter(Boolean).map(String).join('\n');
    for (const [key, value] of Object.entries({ ...process.env, ...spawnOptions.env })) {
      if (/(?:token|password|secret|credential|(?:^|_)key$)/i.test(key) && typeof value === 'string' && value.length >= 4) diagnostic = diagnostic.replaceAll(value, '[REDACTED]');
    }
    diagnostic = diagnostic.replace(/(Bearer|Basic)\s+[^\s]+/gi, '$1 [REDACTED]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@')
      .replace(/((?:token|password|secret|credential|api[_-]?key)\s*[=:]\s*)[^\s]+/gi, '$1[REDACTED]');
    throw new Error(`${basename(argv[0])} ${argv[1] ?? ''} failed (exit ${result.status ?? 'spawn'})${diagnostic ? `\n${diagnostic.slice(-8192)}` : ''}`);
  }
  return raw ? result.stdout : result.stdout.trim();
}
export function inside(root, path, { existing = true } = {}) {
  root = realpathSync(root);
  const value = resolve(root, path);
  const actual = existing ? realpathSync(value) : value;
  const rel = relative(root, actual);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Release path escapes the workspace');
  return actual;
}
export function fullSha(value) {
  if (!/^[a-f0-9]{40}$/.test(value ?? '')) throw new Error('A full source SHA is required');
  return value;
}
export function safeTag(value) {
  if (!value || value.startsWith('-') || /[\s~^:?*\[\\\x00-\x1f]/.test(value) || value.includes('..') || value.includes('@{') || value.endsWith('/') || value.endsWith('.')) throw new Error('Invalid release tag');
  return value;
}
export function validatePlan(plan) {
  if (plan.schema !== 1 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plan.unit ?? '')) throw new Error('Invalid release plan');
  fullSha(plan.source_sha);
  if (plan.tag_object_sha) fullSha(plan.tag_object_sha);
  if (plan.tag) safeTag(plan.tag);
  if (!/^[a-zA-Z0-9.+-]+$/.test(plan.version ?? '')) throw new Error('Invalid release version');
  return plan;
}
export function artifacts(paths, root = process.cwd()) {
  if (!Array.isArray(paths) || !paths.length) throw new Error('An explicit nonempty artifact file list is required');
  const seen = new Set();
  return paths.map(path => {
    const file = inside(root, path);
    const name = basename(file);
    if (!statSync(file).isFile() || !/^[\w.+-]+$/.test(name) || seen.has(name)) throw new Error('Invalid or duplicate release asset');
    seen.add(name);
    return { name, path: file, size: statSync(file).size, sha256: fileHash(file) };
  });
}
