import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const FILE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.yml$/;
const NAME_PATTERN = /^(?:CI|CI: [A-Za-z0-9][A-Za-z0-9 _/-]*|Release: [A-Za-z0-9][A-Za-z0-9 _/-]*|Chore: [A-Za-z0-9][A-Za-z0-9 _/-]*|Test: [A-Za-z0-9][A-Za-z0-9 _/-]*)$/;
const KEBAB_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function stripYamlComment(value) {
  return value.replace(/\s+#.*$/, '').trim();
}

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function extractOnTriggers(content) {
  const lines = content.split(/\r?\n/);
  const startIndex = lines.findIndex(line => /^(?:on|"on"|'on')\s*:/.test(line));
  if (startIndex === -1) return [];
  const rest = stripYamlComment(lines[startIndex].replace(/^(?:on|"on"|'on')\s*:/, ''));
  if (rest) {
    if (rest.startsWith('[') && rest.endsWith(']')) {
      return rest.slice(1, -1).split(',').map(item => unquote(item)).filter(Boolean);
    }
    return [unquote(rest)].filter(Boolean);
  }
  const triggers = [];
  let childIndent = null;
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent === 0) break;
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const trimmed = stripYamlComment(line.slice(indent));
    if (trimmed.startsWith('- ')) {
      const event = unquote(trimmed.slice(2));
      if (event) triggers.push(event);
    } else {
      const keyMatch = trimmed.match(/^([^:]+):/);
      if (keyMatch) {
        const event = unquote(keyMatch[1]);
        if (event) triggers.push(event);
      }
    }
  }
  return triggers;
}

export function validateWorkflowNaming(workflowsDir) {
  const dir = resolve(workflowsDir);
  const errors = [];
  if (!existsSync(dir)) return [`Workflows directory not found: ${dir}`];
  const files = readdirSync(dir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
  if (!files.length) return [`No workflow files found in ${dir}`];
  for (const file of files) {
    if (!FILE_PATTERN.test(file)) {
      errors.push(`${file}: filename must be lowercase kebab-case ending in .yml`);
    }
    const content = readFileSync(join(dir, file), 'utf8');
    const match = content.match(/^name:\s*(?:"([^"]+)"|'([^']+)'|([^\r\n#]+))/m);
    const name = match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : '';
    if (!name) {
      errors.push(`${file}: missing top-level name field`);
    } else if (!NAME_PATTERN.test(name)) {
      errors.push(`${file}: name "${name}" must match "CI", "CI: <Subject>", "Release: <Unit>", "Chore: <Task>", or "Test: <Subject>"`);
    }
    const isCiEntry = file === 'ci.yml';
    const isCiFile = isCiEntry || file.startsWith('ci-');
    const isReleaseFile = file.startsWith('release-');
    const isChoreFile = file.startsWith('chore-');
    const isTestFile = file.startsWith('test-');

    const isCiEntryName = name === 'CI';
    const isReleaseName = name.startsWith('Release: ');
    const isChoreName = name.startsWith('Chore: ');
    const isTestName = name.startsWith('Test: ');

    if (!isCiFile && !isReleaseFile && !isChoreFile && !isTestFile) {
      errors.push(`${file}: filename must be ci.yml or start with "ci-", "release-", "chore-", or "test-"`);
    }
    if (isCiEntry && !isCiEntryName) errors.push(`${file}: ci.yml name must be "CI"`);
    else if (file.startsWith('ci-') && !name.startsWith('CI: ')) errors.push(`${file}: ci-* workflow name must start with "CI: "`);
    else if (isReleaseFile && !isReleaseName) errors.push(`${file}: release-* workflow name must start with "Release: "`);
    else if (isChoreFile && !isChoreName) errors.push(`${file}: chore-* workflow name must start with "Chore: "`);
    else if (isTestFile && !isTestName) errors.push(`${file}: test-* workflow name must start with "Test: "`);

    if (isCiEntryName && !isCiEntry) errors.push(`${file}: "CI" workflow filename must be "ci.yml"`);
    else if (name.startsWith('CI: ') && !file.startsWith('ci-')) errors.push(`${file}: "CI: " workflow filename must start with "ci-"`);
    else if (isReleaseName && !isReleaseFile) errors.push(`${file}: "Release: " workflow filename must start with "release-"`);
    else if (isChoreName && !isChoreFile) errors.push(`${file}: "Chore: " workflow filename must start with "chore-"`);
    else if (isTestName && !isTestFile) errors.push(`${file}: "Test: " workflow filename must start with "test-"`);

    if (isTestFile || isTestName) {
      const triggers = extractOnTriggers(content);
      if (triggers.length !== 1 || triggers[0] !== 'workflow_dispatch') {
        errors.push(`${file}: Test workflows must only trigger on workflow_dispatch (found: ${triggers.join(', ') || 'none'})`);
      }
    }
  }
  return errors;
}

export function validateActionDefinitions(actionsDir, { namePrefix = '' } = {}) {
  const dir = resolve(actionsDir);
  if (!existsSync(dir)) return [];
  const errors = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const actionFile = join(dir, entry.name, 'action.yml');
    if (!existsSync(actionFile)) continue;
    if (!KEBAB_PATTERN.test(entry.name)) {
      errors.push(`${entry.name}: Action directory must be lowercase kebab-case`);
    }
    const content = readFileSync(actionFile, 'utf8');
    const nameMatch = content.match(/^name:\s*(?:"([^"]+)"|'([^']+)'|([^\r\n#]+))/m);
    const name = nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? '').trim() : '';
    if (!name) errors.push(`${entry.name}/action.yml: missing top-level name`);
    else if (namePrefix && name !== `${namePrefix}${entry.name}`) {
      errors.push(`${entry.name}/action.yml: name "${name}" must be "${namePrefix}${entry.name}"`);
    }
    if (!/^description:\s*\S+/m.test(content)) {
      errors.push(`${entry.name}/action.yml: missing top-level description`);
    }
    const lines = content.split(/\r?\n/);
    let section = '';
    for (const line of lines) {
      if (/^[a-zA-Z0-9_-]+:/.test(line)) {
        section = line.split(':')[0];
        continue;
      }
      if ((section === 'inputs' || section === 'outputs') && /^  [a-zA-Z0-9_-]+:/.test(line)) {
        const key = line.trim().split(':')[0];
        if (!KEBAB_PATTERN.test(key)) {
          errors.push(`${entry.name}/action.yml: ${section}.${key} must be lowercase kebab-case`);
        }
      }
    }
  }
  return errors;
}

function normalizeMajorTagPrefixes(prefixes = []) {
  const normalized = [];
  for (const raw of prefixes) {
    const cleaned = String(raw).trim().replace(/\/+$/, '');
    if (!cleaned) continue;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
      throw new Error(`Invalid allow-major-tag-prefixes entry: ${raw}`);
    }
    normalized.push(cleaned);
  }
  return normalized;
}

function isAllowedMajorTagReference(ref, allowedPrefixes) {
  if (!allowedPrefixes.length) return false;
  const at = ref.lastIndexOf('@');
  if (at <= 0) return false;
  const target = ref.slice(0, at);
  const version = ref.slice(at + 1);
  if (!/^v(?:0|[1-9]\d*)$/.test(version)) return false;
  return allowedPrefixes.some(prefix => target === prefix || target.startsWith(`${prefix}/`));
}

export function validateActionReferences(rootDir, yamlFiles, { allowMajorTagPrefixes = [] } = {}) {
  const allowedPrefixes = normalizeMajorTagPrefixes(allowMajorTagPrefixes);
  const errors = [];
  for (const file of yamlFiles) {
    const text = readFileSync(join(rootDir, file), 'utf8');
    for (const match of text.matchAll(/^\s*(?:-\s*)?uses:\s+([^\s#]+)(?:\s+#\s*(.*))?$/gm)) {
      const ref = match[1];
      if (ref.startsWith('$/')) {
        const path = ref.slice(2);
        if (!/^\.github\/actions\/[\w-]+(?:\/[\w-]+)*$/.test(path) || !['action.yml', 'action.yaml'].some(name => existsSync(join(rootDir, path, name)))) {
          errors.push(`${file}: invalid self-repository Action reference: ${ref}`);
        }
      } else if (ref.startsWith('./')) {
        const target = join(rootDir, ref);
        if (!existsSync(target) && !existsSync(join(target, 'action.yml'))) {
          errors.push(`${file}: local reference does not exist: ${ref}`);
        }
      } else if (/@[a-f0-9]{40}$/.test(ref)) {
        continue;
      } else if (isAllowedMajorTagReference(ref, allowedPrefixes)) {
        continue;
      } else {
        errors.push(`${file}: external action must pin a full 40-char commit SHA: ${ref}`);
      }
    }
  }
  return errors;
}
