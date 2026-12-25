import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function actionlintAsset(version, platform = process.platform, arch = process.arch) {
  const os = { linux: 'linux', darwin: 'darwin' }[platform];
  const cpu = { x64: 'amd64', arm64: 'arm64' }[arch];
  if (!os || !cpu) throw new Error('Actionlint installer supports Linux/macOS x64 and arm64');
  return `actionlint_${version}_${os}_${cpu}.tar.gz`;
}

export async function installActionlint({
  version,
  versions,
  temp,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = fetch,
  installed = () => {
    const found = spawnSync('actionlint', ['-version'], { encoding: 'utf8' });
    return found.status === 0 && found.stdout.split(/\r?\n/)[0].trim() === version;
  },
}) {
  if (!temp) throw new Error('A temporary tools directory is required');
  const asset = actionlintAsset(version, platform, arch);
  const expected = versions[version]?.[asset];
  if (!/^[a-f0-9]{64}$/.test(expected ?? '')) throw new Error('Actionlint version/platform is not pinned in versions.json');
  if (installed()) return { reused: true, binary: 'actionlint', directory: '', version };
  const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/${asset}`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Actionlint download returned ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(buffer).digest('hex') !== expected) throw new Error('Actionlint archive checksum mismatch');
  const directory = join(temp, 'workflow-check-tools', `actionlint-${version}-${platform}-${arch}`);
  mkdirSync(directory, { recursive: true });
  const archive = join(directory, 'download.tar.gz');
  writeFileSync(archive, buffer);
  const extract = spawnSync('tar', ['-xzf', archive, '-C', directory, 'actionlint'], { encoding: 'utf8' });
  if (extract.status !== 0) throw new Error('Could not extract the verified actionlint archive');
  const binary = join(directory, 'actionlint');
  chmodSync(binary, 0o755);
  const check = spawnSync(binary, ['-version'], { encoding: 'utf8' });
  if (check.status !== 0 || check.stdout.split(/\r?\n/)[0].trim() !== version) throw new Error('Installed actionlint version does not match');
  return { reused: false, binary, directory, version };
}

export function normalizeSelfReferences(source) {
  return source.replace(/^(\s*(?:-\s*)?uses:\s+)(\$\/[^\s#]+)/gm, (_, prefix, ref) => {
    if (!/^\$\/\.github\/actions\/[\w-]+(?:\/[\w-]+)*$/.test(ref)) {
      throw new Error(`Invalid self-repository Action reference: ${ref}`);
    }
    return `${prefix}.${ref.slice(1)}`;
  });
}

export function lintWorkflows(root = '.', workflowsDir = '.github/workflows', flags = ['-color'], binary = 'actionlint') {
  let status = 0;
  const directory = join(root, workflowsDir);
  const files = readdirSync(directory).filter(file => /\.ya?ml$/.test(file)).sort();
  if (!files.length) throw new Error('No workflow files found');
  for (const file of files) {
    const name = join(workflowsDir, file);
    const source = readFileSync(join(root, name), 'utf8');
    const config = ['.github/actionlint.yaml', '.github/actionlint.yml'].find(cfg => existsSync(join(root, cfg)));
    const args = [...flags, ...(config && !flags.includes('-config-file') ? ['-config-file', config] : []), '-stdin-filename', name, '-'];
    const result = spawnSync(binary, args, { cwd: root, input: normalizeSelfReferences(source), encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) status = result.status ?? 1;
  }
  return status;
}
