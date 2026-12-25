import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function indentOf(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count++;
  return count;
}

function parseListBlock(lines, startIndex, keyIndent) {
  const firstLine = stripComment(lines[startIndex]);
  const colonIndex = firstLine.indexOf(':');
  const inline = firstLine.slice(colonIndex + 1).trim();
  if (inline) {
    if (inline.startsWith('[') && inline.endsWith(']')) {
      const inner = inline.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map(item => unquote(item)).filter(Boolean);
    }
    return [unquote(inline)];
  }
  const items = [];
  for (let i = startIndex + 1; i < lines.length; i++) {
    const raw = stripComment(lines[i]);
    if (!raw.trim()) continue;
    const ind = indentOf(raw);
    if (ind <= keyIndent) break;
    const trimmed = raw.trim();
    if (trimmed.startsWith('- ')) items.push(unquote(trimmed.slice(2)));
  }
  return items;
}

export function parseWorkflow(source) {
  const lines = source.split(/\r?\n/);
  let inOn = false;
  let onIndent = -1;
  let inPullRequest = false;
  let prIndent = -1;
  let hasPullRequest = false;
  let paths = null;
  let types = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = stripComment(lines[i]);
    if (!raw.trim()) continue;
    const ind = indentOf(raw);
    const trimmed = raw.trim();

    if (ind === 0) {
      inOn = /^(?:on|"on"|'on')\s*:/.test(trimmed);
      onIndent = inOn ? 0 : -1;
      inPullRequest = false;
      continue;
    }
    if (!inOn) continue;

    if (inPullRequest && ind <= prIndent) inPullRequest = false;
    if (!inPullRequest && ind > onIndent && /^pull_request\s*:/.test(trimmed)) {
      hasPullRequest = true;
      inPullRequest = true;
      prIndent = ind;
      continue;
    }
    if (inPullRequest && ind > prIndent) {
      if (/^paths\s*:/.test(trimmed)) paths = parseListBlock(lines, i, ind);
      else if (/^types\s*:/.test(trimmed)) types = parseListBlock(lines, i, ind);
    }
  }

  const hasCancelInProgress = /^concurrency:\s*[\r\n]+(?:[ \t]+.*\r?\n)*?[ \t]+cancel-in-progress:\s*true\b/m.test(source);
  const hasClosedGuard = /github\.event\.action\s*!=\s*['"]closed['"]/.test(source);
  return { hasPullRequest, paths, types, hasCancelInProgress, hasClosedGuard };
}

export function globToRegExp(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.startsWith('/') || pattern.includes('..') || /[\r\n]/.test(pattern)) {
    throw new Error(`Invalid path glob: ${JSON.stringify(pattern)}`);
  }
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { source += '(?:.*/)?'; i++; }
      else source += '.*';
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${source}$`, 's');
}

export function matchesPaths(patterns, filePath) {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    const re = globToRegExp(pattern);
    if (re.test(filePath)) matched = !negated;
  }
  return matched;
}

function expandDirGlob(rootDir, dirGlob) {
  const parts = dirGlob.split('/').filter(Boolean);
  let current = [''];
  for (const part of parts) {
    const next = [];
    for (const rel of current) {
      const abs = rel ? join(rootDir, rel) : rootDir;
      if (!existsSync(abs)) continue;
      if (part === '*' || part.includes('*') || part.includes('?')) {
        const re = globToRegExp(part);
        for (const entry of readdirSync(abs, { withFileTypes: true })) {
          if (entry.isDirectory() && re.test(entry.name)) next.push(rel ? `${rel}/${entry.name}` : entry.name);
        }
      } else {
        const candidate = join(abs, part);
        if (existsSync(candidate)) next.push(rel ? `${rel}/${part}` : part);
      }
    }
    current = next;
  }
  return current.sort();
}

export function validatePathsRepository({
  rootDir = process.cwd(),
  workflowsDir = '.github/workflows',
  policy = null,
  requireClosedCancel = true,
} = {}) {
  const dir = resolve(rootDir, workflowsDir);
  if (!existsSync(dir)) throw new Error(`Workflows directory not found: ${workflowsDir}`);
  const files = readdirSync(dir).filter(name => /^ci-.*\.ya?ml$/.test(name)).sort();
  const errors = [];
  const pathFiltered = new Map();

  for (const file of files) {
    const parsed = parseWorkflow(readFileSync(join(dir, file), 'utf8'));
    if (!parsed.hasPullRequest || parsed.paths === null) continue;
    if (!parsed.paths.length) {
      errors.push(`${file}: pull_request.paths must not be empty`);
      continue;
    }
    for (const pattern of parsed.paths) {
      try { globToRegExp(pattern.startsWith('!') ? pattern.slice(1) : pattern); }
      catch (err) { errors.push(`${file}: ${err.message}`); }
    }
    if (requireClosedCancel) {
      if (!parsed.types || !parsed.types.includes('closed')) {
        errors.push(`${file}: pull_request.types must include "closed" to cancel in-progress runs on close/merge`);
      }
      if (!parsed.hasCancelInProgress) errors.push(`${file}: concurrency must enable cancel-in-progress: true`);
      if (!parsed.hasClosedGuard) errors.push(`${file}: jobs must guard with github.event.action != 'closed'`);
    }
    pathFiltered.set(file, parsed.paths);
  }

  let validatedCases = 0;
  if (policy !== null) {
    if (!policy || typeof policy !== 'object' || (policy.schema !== 1 && policy.version !== 1)) {
      throw new Error('Invalid ci-paths policy: require schema 1 (or version 1)');
    }
    const matchingWorkflows = filePath => [...pathFiltered.entries()]
      .filter(([, patterns]) => matchesPaths(patterns, filePath))
      .map(([name]) => name)
      .sort();

    for (const ignoredPath of policy.ignored ?? []) {
      validatedCases++;
      const matched = matchingWorkflows(ignoredPath);
      if (matched.length) errors.push(`ignored path "${ignoredPath}" unexpectedly matched: ${matched.join(', ')}`);
    }
    for (const item of policy.cases ?? []) {
      if (!item || typeof item.path !== 'string' || !Array.isArray(item.workflows)) {
        errors.push(`invalid policy case: ${JSON.stringify(item)}`);
        continue;
      }
      validatedCases++;
      const actual = matchingWorkflows(item.path);
      const expected = [...item.workflows].sort();
      if (item.exact !== false) {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          errors.push(`case "${item.path}": expected [${expected.join(', ')}], got [${actual.join(', ')}]`);
        }
      } else {
        const missing = expected.filter(name => !actual.includes(name));
        if (missing.length) errors.push(`case "${item.path}": missing expected workflows [${missing.join(', ')}] (got [${actual.join(', ')}])`);
      }
    }
    for (const rule of policy.workspace_globs ?? []) {
      if (!rule || typeof rule.glob !== 'string' || typeof rule.workflow !== 'string') {
        errors.push(`invalid workspace_globs rule: ${JSON.stringify(rule)}`);
        continue;
      }
      const patterns = pathFiltered.get(rule.workflow);
      if (!patterns) {
        errors.push(`workspace_globs references unknown path-filtered workflow: ${rule.workflow}`);
        continue;
      }
      const dirs = expandDirGlob(rootDir, rule.glob);
      if (!dirs.length) {
        errors.push(`workspace_globs "${rule.glob}" matched no directories`);
        continue;
      }
      const probeFile = rule.probe_file || 'probe.txt';
      for (const dirPath of dirs) {
        validatedCases++;
        if (!matchesPaths(patterns, `${dirPath}/${probeFile}`)) {
          errors.push(`workspace directory "${dirPath}" is not covered by ${rule.workflow} pull_request.paths`);
        }
      }
    }
  }

  if (errors.length) throw new Error(errors.join('\n'));
  return { workflowsChecked: [...pathFiltered.keys()], validatedCases };
}
