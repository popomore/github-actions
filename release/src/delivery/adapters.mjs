import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { command, fullSha, inside, fileHash } from './files.mjs';

function httpsEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Registry URL must be HTTPS without embedded credentials');
  return url.href;
}
export function compareVersions(a, b) {
  const parse = value => {
    const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/);
    if (!match) throw new Error('Cannot order a non-SemVer registry version');
    return { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') };
  };
  const x = parse(a), y = parse(b);
  for (let n = 0; n < 3; n++) if (x.core[n] !== y.core[n]) return Math.sign(x.core[n] - y.core[n]);
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let n = 0; n < Math.max(x.pre.length, y.pre.length); n++) {
    const p = x.pre[n], q = y.pre[n];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function workerArgs({ directory, config = '', environment, dryRun, root = process.cwd() }) {
  if (!/^[\w-]+$/.test(environment)) throw new Error('An explicit Worker environment is required');
  inside(root, directory);
  if (config) inside(root, resolve(directory, config));
  return ['pnpm', 'exec', 'wrangler', 'deploy', ...(config ? ['--config', config] : []), ...(environment === 'default' ? [] : ['--env', environment]), ...(dryRun ? ['--dry-run'] : [])];
}
export function releaseWorker(options) {
  const path = join(mkdtempSync(join(tmpdir(), 'release-worker-')), 'result.ndjson');
  const argv = workerArgs(options);
  const output = command(argv, { cwd: options.directory, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_OUTPUT_FILE_PATH: path } });
  // Keep Wrangler's ordinary output for diagnostics, but only persist typed machine records in the receipt.
  console.log(output);
  const records = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  if (!options.dryRun && !records.some(row => row.type === 'deploy' && typeof row.version_id === 'string' && row.version_id.length > 0)) throw new Error('Wrangler succeeded without structured deployment evidence; inspect the remote state before retrying');
  return { environment: options.environment, config: options.config, operations: records.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => /^(type|version|version_id|deployment_id|worker_name|worker_tag|name|url|urls|deployment_url)$/.test(key)))) };
}
export function publishNpm({ file, version, registry, access, distTag, dryRun, expectedName, expectedIntegrity, inspectOnly = false }) {
  if (!/^https:\/\//.test(registry ?? '') || !['public', 'restricted'].includes(access) || !/^[a-z][\w-]*$/.test(distTag ?? '')) throw new Error('Explicit npm registry, access and dist-tag are required');
  const metadata = JSON.parse(command(['tar', '-xOf', file.path, 'package/package.json']));
  httpsEndpoint(registry);
  if (metadata.name !== expectedName || metadata.version !== version || metadata.private) throw new Error('npm tarball identity differs from the release unit');
  if (/workspace:|catalog:/.test(JSON.stringify([metadata.dependencies, metadata.optionalDependencies, metadata.peerDependencies]))) throw new Error('Unresolved workspace/catalog dependency in npm tarball');
  const scope = /^(@[^/]+)\//.exec(expectedName)?.[1];
  const registryArgs = ['--registry', registry, ...(scope ? [`--${scope}:registry=${registry}`] : [])];
  const integrity = `sha512-${fileHash(file.path, 'sha512', 'base64')}`;
  if (expectedIntegrity && integrity !== expectedIntegrity) throw new Error('npm bytes changed after preflight');
  if (dryRun) { command(['npm', 'publish', file.path, '--dry-run', '--ignore-scripts', ...registryArgs, '--access', access, '--tag', distTag]); return { registry, integrity, published: false }; }
  const read = () => spawnSync('npm', ['view', `${expectedName}@${version}`, 'dist.integrity', '--json', ...registryArgs], { encoding: 'utf8' });
  const readChannel = () => {
    const result = spawnSync('npm', ['view', expectedName, 'dist-tags', '--json', ...registryArgs], { encoding: 'utf8' });
    if (result.status === 0) return JSON.parse(result.stdout)[distTag];
    if (/E404/.test(result.stderr + result.stdout)) return undefined;
    throw new Error('Cannot inspect npm distribution tags; refusing to publish');
  };
  let remote = read();
  if (remote.status === 0) {
    if (JSON.parse(remote.stdout) !== integrity) throw new Error('npm version already exists with different contents');
    if (readChannel() !== version) throw new Error('Existing npm version does not match the requested distribution tag');
    return { registry, integrity, reused: true };
  }
  if (!/E404/.test(remote.stderr + remote.stdout)) throw new Error('Cannot inspect npm registry; refusing to publish');
  const current = readChannel();
  if (current && compareVersions(current, version) > 0) throw new Error('Refusing to replace a newer npm distribution tag');
  if (inspectOnly) return { registry, integrity, published: false };
  // No package lifecycle scripts execute after the exact tarball has been checked.
  command(['npm', 'publish', file.path, '--ignore-scripts', ...registryArgs, '--access', access, '--tag', distTag]);
  remote = read();
  if (remote.status !== 0 || JSON.parse(remote.stdout) !== integrity || readChannel() !== version) throw new Error('npm publish is not yet verified; inspect the registry before retrying');
  return { registry, integrity, reused: false };
}
export async function publishPython({ files, repositoryUrl, indexJsonUrl, dryRun, python = 'python3', expectedName, version, fetchImpl = fetch }) {
  if (!files.some(file => file.name.endsWith('.whl')) || !files.some(file => file.name.endsWith('.tar.gz'))) throw new Error('Python release requires both wheel and sdist');
  const paths = files.map(file => file.path);
  const normalize = value => value?.toLowerCase().replace(/[-_.]+/g, '-');
  const inspection = JSON.parse(command([python, fileURLToPath(new URL('./release-python.py', import.meta.url)), version, ...paths]));
  if (!expectedName || inspection.distributions.some(item => normalize(item.name) !== normalize(expectedName) || item.normalized_version !== inspection.expected_version)) throw new Error('Python distribution metadata differs from the release unit');
  command([python, '-m', 'twine', 'check', ...paths]);
  if (dryRun) return { checked: true, published: false, version: inspection.expected_version };
  if (!repositoryUrl || !indexJsonUrl) throw new Error('Explicit Python upload and JSON verification endpoints are required');
  httpsEndpoint(repositoryUrl); httpsEndpoint(indexJsonUrl);
  async function published() {
    const response = await fetchImpl(indexJsonUrl, { signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) return [];
    if (!response.ok) throw new Error('Cannot inspect Python index; refusing unverified publication');
    const data = await response.json();
    if (!Array.isArray(data.urls)) throw new Error('Python index must provide the version JSON API urls list');
    return data.urls;
  }
  function missing(remote) {
    return files.filter(file => {
      const old = remote.find(row => row.filename === file.name);
      if (old && old.digests?.sha256 !== file.sha256) throw new Error('Python index contains conflicting distribution bytes');
      return !old;
    });
  }
  const pending = missing(await published());
  if (pending.length) command([python, '-m', 'twine', 'upload', '--non-interactive', '--repository-url', repositoryUrl, ...pending.map(file => file.path)]);
  if (missing(await published()).length) throw new Error('Python upload is not yet verified; inspect index state before retrying');
  return { repository_url: repositoryUrl, version: inspection.expected_version, verified: true, reused: pending.length === 0 };
}
export function imageArgs({ image, context, dockerfile, platforms, version, sourceSha, push, output = '', buildArgs = [] }) {
  fullSha(sourceSha);
  if (!/^[a-z0-9.-]+(?::\d+)?\/[a-z0-9/_.-]+$/.test(image ?? '') || !/^[\w][\w.-]{0,127}$/.test(version ?? '')) throw new Error('Explicit registry/image and valid image version are required');
  const registry = image.split('/')[0];
  if (!registry.includes('.') && !registry.includes(':') && registry !== 'localhost') throw new Error('Image must name an explicit registry host');
  if (!push && !output) throw new Error('A local image build requires an output archive');
  if (!Array.isArray(buildArgs) || buildArgs.some(value => typeof value !== 'string' || !/^[A-Za-z_]\w*=/.test(value))) throw new Error('build-args must be a JSON array of KEY=value strings');
  const format = (platforms ?? '').split(',').filter(Boolean).length > 1 ? 'oci' : 'docker';
  return ['docker', 'buildx', 'build', '--pull', '--metadata-file', 'release-image-metadata.json', '--tag', `${image}:${version}`, '--label', `org.opencontainers.image.revision=${sourceSha}`, ...buildArgs.flatMap(value => ['--build-arg', value]), ...(dockerfile ? ['--file', dockerfile] : []), ...(platforms ? ['--platform', platforms] : []), ...(push ? ['--push'] : ['--output', `type=${format},dest=${resolve(output)}`]), context];
}
export function releaseImage(options) {
  const tag = options.version;
  const candidate = options.push ? `release-candidate-${fullSha(options.sourceSha)}-${process.env.GITHUB_RUN_ID ?? 'local'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}` : tag;
  let digest = '';
  if (options.loadArchive) {
    if ((options.platforms ?? '').split(',').filter(Boolean).length > 1) throw new Error('Multi-platform OCI archives require a registry-aware importer; load-archive supports single-platform Docker archives');
    const archive = inside(process.cwd(), options.loadArchive);
    if (!/^[a-f0-9]{64}$/.test(options.archiveSha256 ?? '') || fileHash(archive) !== options.archiveSha256) throw new Error('Transferred image archive checksum mismatch');
    const entries = command(['tar', '-tf', archive]).split('\n').map(name => name.replace(/^\.\//, ''));
    if (!entries.includes('manifest.json')) throw new Error('load-archive requires a single-platform Docker archive, not an OCI image index');
    // Validate names before passing references to Docker; never load an unchecked transfer.
    imageArgs({ ...options, version: candidate, output: archive });
    command(['docker', 'load', '--input', archive]);
    const ref = `${options.image}:${tag}`;
    const labels = JSON.parse(command(['docker', 'image', 'inspect', ref, '--format', '{{json .Config.Labels}}']));
    if (labels?.['org.opencontainers.image.revision'] !== options.sourceSha) throw new Error('Loaded image source label differs from the release source');
    if (options.push) {
      const candidateRef = `${options.image}:${candidate}`;
      command(['docker', 'tag', ref, candidateRef]); command(['docker', 'push', candidateRef]);
      digest = JSON.parse(command(['docker', 'buildx', 'imagetools', 'inspect', candidateRef, '--format', '{{json .Manifest}}'])).digest;
    }
  } else {
    const args = imageArgs({ ...options, version: candidate }); command(args);
    const metadata = JSON.parse(readFileSync('release-image-metadata.json', 'utf8'));
    digest = metadata['containerimage.digest'];
  }
  if (options.push && !/^sha256:[a-f0-9]{64}$/.test(digest ?? '')) throw new Error('Image push did not return a registry digest');
  if (options.push) {
    const ref = `${options.image}:${tag}`;
    const existing = spawnSync('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}'], { encoding: 'utf8' });
    if (existing.status === 0) {
      if (JSON.parse(existing.stdout).digest !== digest) throw new Error('Image version already exists with a different digest');
    } else {
      if (!/manifest unknown|manifest_unknown|not found/i.test(existing.stderr)) throw new Error('Cannot inspect image registry; refusing to update the version tag');
      command(['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', ref, `${options.image}@${digest}`]);
    }
    const actual = JSON.parse(command(['docker', 'buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}']));
    if (actual.digest !== digest) throw new Error('Published image tag did not retain its expected digest');
  }
  const archive = options.loadArchive || options.output;
  return { image: options.image, build_args: options.buildArgs ?? [], published: options.push, digest: digest ?? '', image_ref: options.push ? `${options.image}@${digest}` : '', archive: archive ?? '', archive_format: (options.platforms ?? '').split(',').filter(Boolean).length > 1 ? 'oci' : 'docker', archive_sha256: archive && existsSync(archive) ? fileHash(archive) : '' };
}
