import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historicalPreviewType, parseSemanticTag, safeTag, validatePlan, verifyCheckout, verifyRemoteSource, readUnit, resolveSource, sourcePath, git, digest, artifactVersion } from '../contract.mjs';
import { canonicalPreview } from '../tags.mjs';
import { artifacts, command, inside } from './files.mjs';
import { publishAssets, inspectRelease } from './assets.mjs';
import { deliverAction } from './action-release.mjs';
import { formatError } from './github.mjs';
import { publishNpm, publishPython, imageArgs, releaseImage, releaseWorker, workerArgs } from './adapters.mjs';
import { checkImageScope } from './image-scope.mjs';
import { imageGitopsPolicy, updateImageGitops } from './image-gitops.mjs';
import { githubGitopsApi } from './gitops-api.mjs';

export function workerTargets(policy) {
  const targets = policy.workers ?? [{ name: 'default', directory: policy.directory, config: policy.config, environment: policy.environment }];
  if (!Array.isArray(targets) || !targets.length || targets.length > 32 || new Set(targets.map(row => row?.name)).size !== targets.length
      || targets.some(row => typeof row?.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(row.name) || typeof row.directory !== 'string' || !/^[\w-]+$/.test(row.environment ?? ''))) throw new Error('Worker delivery requires named targets with explicit directories and environments');
  return targets;
}
export function selectWorkers(policy, worker = '') {
  const targets = workerTargets(policy);
  if (policy.worker_mode === undefined) {
    if (worker !== '') throw new Error('Batch Worker delivery cannot select a single target');
    return targets;
  }
  if (policy.worker_mode !== 'named' || !Array.isArray(policy.workers)) throw new Error('Invalid Worker selection mode');
  if (policy.prepare || policy.consume || policy.verify) throw new Error('Named Worker jobs cannot run group hooks');
  const selected = targets.find(row => row.name === worker);
  if (!selected) throw new Error('Named Worker delivery requires an exact target from the source policy');
  return [selected];
}
export function deliveryPolicy(unit, plan) {
  const channel = ['prerelease', 'timestamp'].includes(plan.channel) ? 'preview' : 'stable';
  const policy = unit.delivery?.[channel];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('Source unit must declare the delivery policy for this channel');
  if (unit.type === 'cloudflare-worker') {
    const targets = workerTargets(policy), other = unit.delivery[channel === 'preview' ? 'stable' : 'preview'];
    if (other && targets.some(row => workerTargets(other).some(peer => resolve(peer.directory) === resolve(row.directory) && (peer.config ? resolve(peer.directory, peer.config) : '') === (row.config ? resolve(row.directory, row.config) : '') && peer.environment === row.environment))) throw new Error('Worker preview and stable require distinct explicit environments');
  }
  if (unit.type === 'npm' && (policy.dist_tag === 'latest' && channel === 'preview' || !policy.dist_tag)) throw new Error('Preview cannot update the npm latest channel');
  if (unit.type === 'action') {
    if (typeof policy.major_tag !== 'boolean') throw new Error('Action delivery requires an explicit boolean major_tag policy');
    if (channel === 'preview' && policy.major_tag) throw new Error('Preview cannot update a floating major Action tag');
    if (policy.publish_release !== undefined && typeof policy.publish_release !== 'boolean') throw new Error('Action publish_release must be boolean');
    if (policy.files !== undefined && (!Array.isArray(policy.files) || policy.files.some(file => typeof file !== 'string'))) throw new Error('Action files must be a list of file paths');
  }
  return policy;
}
function checkPortableArchive(options, archive) {
  if (typeof archive !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar$/.test(archive) ||
      (options.platforms ?? '').includes(',')) throw new Error('A portable image needs one platform and a local Docker tar filename');
  if (lstatSync(archive, { throwIfNoEntry: false })) throw new Error('Refusing to replace an existing portable archive');
}
export async function deliverImage(options, archive, publish = releaseImage) {
  if (archive === undefined) return publish(options);
  checkPortableArchive(options, archive);
  const built = await publish({ ...options, push: false, output: archive });
  if (built.archive_format !== 'docker' || built.archive !== archive || !/^[a-f0-9]{64}$/.test(built.archive_sha256 ?? '')) {
    throw new Error('Missing portable Docker archive evidence');
  }
  if (!options.push) return built;
  // The existing importer verifies the digest, source label and tag before pushing.
  return publish({ ...options, output: archive, loadArchive: archive, archiveSha256: built.archive_sha256 });
}

function writeReceipt(receipt, file, env) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
  if (env.GITHUB_OUTPUT) for (const [key, value] of Object.entries({ status: receipt.status, receipt: file, tag: receipt.tag, version: receipt.version, 'source-sha': receipt.source_sha, 'image-ref': receipt.target?.image_ref ?? '', 'major-tag': receipt.target?.major_tag ?? '', 'major-tag-status': receipt.target?.major_tag_status ?? '' })) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Release ${receipt.unit}: ${receipt.status}; source \`${receipt.source_sha}\`; channel ${receipt.channel}${receipt.target?.major_tag ? `; major tag \`${receipt.target.major_tag}\` (${receipt.target.major_tag_status})` : ''}.\n`);
  console.log(JSON.stringify({ unit: receipt.unit, status: receipt.status, receipt: file }));
  return file;
}
// Registry writes cannot be atomic. Check every identity and dist-tag before
// committing the first package, then re-check at each write to catch races.
export async function deliverNpmGroup({ files, policy, common, publish, records, beforeWrite }) {
  const names = policy.packages;
  if (policy.package !== undefined || !Array.isArray(names) || !names.length ||
      names.length !== files.length || new Set(names).size !== names.length ||
      names.some(name => typeof name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) ||
      (policy.access === 'restricted' && names.some(name => !name.startsWith('@'))) ||
      files.some(file => !file.name.endsWith('.tgz'))) {
    throw new Error('Expected one ordered tarball for each distinct npm package');
  }
  const requests = names.map((expectedName, i) => ({ ...common, file: files[i], expectedName }));
  for (const request of requests) {
    const result = await publish({ ...request, inspectOnly: true });
    records.push({ name: request.expectedName, status: 'verified', ...result });
  }
  if (common.dryRun) return;
  for (const [index, request] of requests.entries()) {
    beforeWrite();
    const record = records[index];
    record.status = 'unknown';
    const result = await publish({ ...request, expectedIntegrity: record.integrity });
    if (result.integrity !== record.integrity) throw new Error('npm bytes changed after preflight');
    Object.assign(record, result, { status: result.reused ? 'reused' : 'published', published: true });
  }
}

export function runHook(phase, script, { cwd, plan, planFile, targetFile, receiptFile, env = process.env }) {
  sourcePath(script);
  const file = inside(cwd, script);
  if (!/\.m?js$/.test(file) || !lstatSync(resolve(cwd, script)).isFile()) throw new Error('Delivery hook must be a regular source-owned Node script');
  const committed = command(['git', 'show', `${plan.source_sha}:${script}`], { cwd, raw: true });
  if (digest(readFileSync(file)) !== digest(committed)) throw new Error('Delivery hook differs from the release source');
  if (existsSync(receiptFile)) throw new Error('Hook receipt path must be fresh');
  command([process.execPath, file], { cwd, env: { ...env, RELEASE_HOOK_PHASE: phase, RELEASE_PLAN: resolve(planFile), RELEASE_TARGET: targetFile, RELEASE_HOOK_RECEIPT: receiptFile, RELEASE_CHANNEL: ['prerelease', 'timestamp'].includes(plan.channel) ? 'preview' : 'stable' } });
  const result = JSON.parse(readFileSync(receiptFile, 'utf8'));
  if (result.schema !== 1 || result.source_sha !== plan.source_sha || result.unit !== plan.unit || result.tag !== plan.tag || result.version !== plan.version
      || !['prepared', 'submitted', 'deployed', 'verified'].includes(result.status)) throw new Error('Delivery hook returned another release identity');
  if (phase === 'verify' && (result.status !== 'verified' || typeof result.revision !== 'string' || !result.revision
      || !Array.isArray(result.checks) || !result.checks.length || result.checks.some(row => typeof row.name !== 'string' || !row.name || row.passed !== true))) throw new Error('Runtime verification requires an observed revision and passing business checks');
  return result;
}
export async function deliver({ type, workerName = '', plan: inputPlan, planFile, manifest: manifestPath, tag: inputTag, files: selectedFiles, repository: repositoryOverride, notes: noteOverride, draftOnly = false, checkExisting = false, dryRun = true, token = '', sourceToken = token, gitopsToken = '', receiptFile, cwd = process.cwd(), env = process.env, fetchImpl = fetch, publishers = {} }) {
  if (!['assets', 'npm', 'python', 'image', 'cloudflare-worker', 'action'].includes(type)) throw new Error('Unsupported delivery type');
  // The plan is either passed directly or resolved directly from the annotated
  // release tag and source manifest (no separate release-source step required).
  if (workerName && type !== 'cloudflare-worker') throw new Error('Worker selection requires Worker delivery');
  let rawPlan = planFile ? JSON.parse(readFileSync(planFile, 'utf8')) : inputPlan;
  if (!rawPlan) {
    if (!manifestPath) throw new Error('Provide plan or manifest to resolve the release plan');
    const effectiveTag = inputTag || (env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : '');
    const tagPush = env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag' && effectiveTag === env.GITHUB_REF_NAME;
    let sourceSha = env.GITHUB_SHA;
    if (dryRun && !tagPush && effectiveTag) {
      try {
        sourceSha = git(cwd, 'rev-parse', `refs/tags/${safeTag(effectiveTag)}^{commit}`);
      } catch {
        // Let resolveSource report missing/invalid tag cleanly.
      }
    }
    const resolvedUnit = readUnit(cwd, sourceSha, manifestPath);
    const isTimestampPreview = dryRun && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
      && resolvedUnit.unit.preview_tag_compatibility === 'timestamp'
      && /[.]\d+-[a-f0-9]{7}$/.test(effectiveTag);
    if (isTimestampPreview) {
      const ref = `refs/tags/${safeTag(effectiveTag)}`;
      if (git(cwd, 'cat-file', '-t', ref) !== 'tag') throw new Error('Expected an annotated preview tag');
      const sha = git(cwd, 'rev-parse', `${ref}^{commit}`);
      const saved = JSON.parse(git(cwd, 'for-each-ref', '--format=%(contents)', ref));
      if (saved.tag !== effectiveTag || saved.source_sha !== sha || !env.GITHUB_REPOSITORY
          || saved.repository !== env.GITHUB_REPOSITORY || saved.unit !== resolvedUnit.unit.unit
          || historicalPreviewType(saved, cwd) !== resolvedUnit.unit.type) {
        throw new Error('Unexpected preview origin');
      }
      canonicalPreview(saved, git(cwd, 'log', '-1', '--format=%ct', sha));
      if (saved.source_sha !== sourceSha || saved.manifest_path !== manifestPath || saved.manifest_sha !== resolvedUnit.manifestSha) {
        throw new Error('Preview differs from selected source');
      }
      git(cwd, 'merge-base', '--is-ancestor', sourceSha, `refs/remotes/origin/${resolvedUnit.unit.branch ?? 'main'}`);
      rawPlan = {
        schema: 1,
        kind: saved.kind,
        unit: resolvedUnit.unit.unit,
        type: resolvedUnit.unit.type,
        repository: env.GITHUB_REPOSITORY,
        tag: effectiveTag,
        version: saved.version,
        channel: 'timestamp',
        semantic_tag: saved.semantic_tag,
        semantic_version: saved.semantic_version,
        versioning: 'semantic-release',
        source_sha: sourceSha,
        manifest_path: manifestPath,
        manifest_sha: resolvedUnit.manifestSha,
        tag_object_sha: git(cwd, 'rev-parse', ref),
        notes: typeof saved.notes === 'string' ? saved.notes : '',
      };
    } else {
      rawPlan = resolveSource({
        manifest: { ...resolvedUnit.unit, manifestSha: resolvedUnit.manifestSha },
        manifestPath,
        tag: effectiveTag,
        sha: sourceSha,
        event: env.GITHUB_EVENT_NAME,
        refType: env.GITHUB_REF_TYPE,
        refName: env.GITHUB_REF_NAME,
        dryRun,
        repository: env.GITHUB_REPOSITORY,
        cwd,
      });
    }
  }
  const plan = validatePlan(rawPlan);
  verifyCheckout(plan, cwd, env, { dryRun });
  const { unit, manifestSha } = readUnit(cwd, plan.source_sha, plan.manifest_path);
  if (plan.type && unit.type !== plan.type) throw new Error('Adapter type differs from the release plan');
  if (unit.unit !== plan.unit || manifestSha !== plan.manifest_sha) throw new Error('Release plan differs from its source unit');
  // Additional typed outputs must be declared by the same immutable unit.
  const companion = unit.flow === 'channels' && (
    (unit.type === 'assets' && type === 'image' && unit.image_delivery) ||
    (['npm', 'python', 'image', 'action'].includes(unit.type) && type === 'assets' && unit.assets_delivery)
  );
  if (companion && plan.type !== unit.type) throw new Error('Companion delivery requires the original plan type');
  if (type !== unit.type && !companion) throw new Error('Adapter type differs from the release plan');
  const policy = deliveryPolicy(companion ? { type, delivery: companion } : unit, plan);
  if (checkExisting) {
    if (type !== 'assets' || dryRun) throw new Error('check-existing is an assets publication check');
    const target = await inspectRelease({ plan, token, repository: repositoryOverride ?? policy.repository ?? plan.repository, apiUrl: env.GITHUB_API_URL, fetchImpl });
    const file = resolve(receiptFile || resolve(env.RUNNER_TEMP || cwd, `release-${type}-${plan.unit}-${plan.source_sha}.json`));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...plan, status: 'verified', artifacts: [], target, dry_run: false }, null, 2) + '\n');
    if (env.GITHUB_OUTPUT) for (const [key, value] of Object.entries({ status: 'verified', receipt: file, exists: String(target.exists), complete: String(target.complete), tag: plan.tag, version: plan.version, 'source-sha': plan.source_sha })) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
    console.log(JSON.stringify({ unit: plan.unit, exists: target.exists, complete: target.complete }));
    return target;
  }
  const workers = type === 'cloudflare-worker' ? selectWorkers(policy, workerName).map(row => ({ ...row, directory: inside(cwd, row.directory), root: cwd, config: row.config ?? '', dryRun })) : [];
  workers.forEach(workerArgs);
  const imagePolicy = type === 'image' ? imageGitopsPolicy(policy.gitops, plan, policy.image, { allowCompanion: Boolean(companion) }) : null;
  const imagePreflight = type === 'image' ? env.RELEASE_IMAGE_PREFLIGHT ?? 'false' : 'false';
  if (!['true', 'false'].includes(imagePreflight)) throw new Error('preflight-only must be boolean');
  if (type === 'image') checkImageScope(env.RELEASE_IMAGE_SCOPE, imagePolicy);
  if (!dryRun && imagePolicy?.enabled && !gitopsToken) throw new Error('Image GitOps requires its explicit token before publication');
  const file = resolve(receiptFile || resolve(env.RUNNER_TEMP || cwd, `release-${type}-${plan.unit}-${plan.source_sha}-${digest(plan.tag).slice(0, 16)}${workerName ? '-' + workerName : ''}.json`)), targetFile = file + '.target.json';
  const value = { ...plan, artifact_version: artifactVersion(plan), status: 'verified', artifacts: [], target: {}, stages: [], dry_run: dryRun,
    workflow_sha: env.GITHUB_WORKFLOW_SHA ?? '', run_id: env.GITHUB_RUN_ID ?? '', run_attempt: env.GITHUB_RUN_ATTEMPT ?? '' };
  mkdirSync(dirname(file), { recursive: true });
  let published = false, writeAttempted = false;
  const hook = phase => {
    if (!policy[phase] || dryRun) return;
    const path = file + `.${phase}.${env.GITHUB_RUN_ID ?? 'local'}.${env.GITHUB_RUN_ATTEMPT ?? '1'}.json`;
    if (!planFile) {
      planFile = path + '.plan.json';
      writeFileSync(planFile, JSON.stringify(plan), { flag: 'wx' });
    }
    if (phase !== 'verify') writeAttempted = !dryRun;
    writeFileSync(targetFile, JSON.stringify(value.target, null, 2) + '\n');
    value.stages.push({ phase, ...runHook(phase, policy[phase], { cwd, plan, planFile, targetFile, receiptFile: path, env }) });
  };
  try {
    if (!dryRun) {
      const allowedRefs = [`refs/tags/${plan.tag}`];
      if (unit.flow === 'channels') {
        const preview = plan.channel === 'prerelease';
        const identity = parseSemanticTag(plan.tag, unit.tag_prefix);
        if (!['prerelease', 'stable'].includes(plan.channel) || plan.repository !== env.GITHUB_REPOSITORY || !plan.tag_object_sha ||
            identity.version !== plan.version || identity.channel !== plan.channel) throw new Error('Invalid channel identity');
        if (preview) {
          if (!unit.auto_on_main) throw new Error('Preview is paused');
          if (env.GITHUB_REF === `refs/tags/${plan.tag}`) {
            git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, `refs/remotes/origin/${unit.branch ?? 'main'}`);
          }
          allowedRefs.push(`refs/heads/${unit.branch ?? 'main'}`);
        } else git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, 'refs/remotes/origin/release');
      }
      if (env.GITHUB_EVENT_NAME !== 'push' || !allowedRefs.includes(env.GITHUB_REF)) throw new Error('Delivery requires the original tag push event');
      await verifyRemoteSource({ ...plan, flow: unit.flow }, { token: sourceToken, apiUrl: env.GITHUB_API_URL, fetchImpl, cwd });
    }
    if (imagePreflight === 'true') {
      inside(cwd, policy.context);
      if (policy.dockerfile) inside(cwd, policy.dockerfile);
      const options = { image: policy.image, context: policy.context, dockerfile: policy.dockerfile,
        platforms: policy.platforms, version: plan.version, sourceSha: plan.source_sha,
        buildArgs: policy.build_args, push: !dryRun, output: policy.portable_archive ?? policy.output ?? 'preflight.tar' };
      imageArgs(options);
      if (policy.portable_archive !== undefined) checkPortableArchive(options, policy.portable_archive);
      value.target = { preflight_only: true, image: policy.image, gitops_enabled: Boolean(imagePolicy?.enabled) };
      writeReceipt(value, file, env);
      return value;
    }
    // Preparation belongs to the same product delivery (resources, migrations,
    // bindings, domains). Read-only validation never executes these hooks.
    hook('prepare');
    const names = selectedFiles ?? policy.files;
    const files = ['assets', 'npm', 'python'].includes(type)
      ? artifacts(names, cwd)
      : (type === 'action' && Array.isArray(names) && names.length ? artifacts(names, cwd) : []);
    value.artifacts = files.map(({ path, ...entry }) => entry);
    if (type !== 'npm' || policy.packages === undefined) writeAttempted = !dryRun;
    if (type === 'assets') {
      const repository = repositoryOverride ?? policy.repository ?? plan.repository;
      const explicitNotes = noteOverride ?? (policy.notes_file ? git(cwd, 'show', `${plan.source_sha}:${sourcePath(policy.notes_file)}`) : undefined);
      if (repository !== plan.repository && !explicitNotes?.trim()) throw new Error('Public distribution requires explicit public notes');
      const notes = explicitNotes ?? plan.notes;
      value.target = dryRun ? { repository, published: false } : await (publishers.assets ?? publishAssets)({ plan, files, token, repository, notes, draftOnly, apiUrl: env.GITHUB_API_URL, fetchImpl });
    } else if (type === 'npm') {
      const publish = publishers.npm ?? publishNpm;
      const common = { version: value.artifact_version, registry: policy.registry, access: policy.access, distTag: policy.dist_tag, dryRun };
      if (policy.packages !== undefined) {
        value.target = { packages: [] };
        await deliverNpmGroup({ files, policy, common, publish, records: value.target.packages,
          beforeWrite: () => { writeAttempted = true; } });
      } else {
        if (files.length !== 1 || !files[0].name.endsWith('.tgz')) throw new Error('npm delivery requires one packed tarball');
        value.target = await publish({ ...common, file: files[0], expectedName: policy.package });
      }
    } else if (type === 'python') {
      value.target = await (publishers.python ?? publishPython)({ files, version: value.artifact_version, expectedName: policy.package, repositoryUrl: policy.repository_url, indexJsonUrl: policy.index_json_url?.replaceAll('{version}', value.artifact_version), dryRun, fetchImpl });
    } else if (type === 'image') {
      inside(cwd, policy.context); if (policy.dockerfile) inside(cwd, policy.dockerfile);
      // Version projections are substitutions, never another version calculator.
      const buildArgs = (policy.build_args ?? []).map(arg => arg.replaceAll('{version}', plan.version).replaceAll('{source_sha}', plan.source_sha));
      value.target = await deliverImage({ image: policy.image, context: policy.context, dockerfile: policy.dockerfile, platforms: policy.platforms, buildArgs, version: plan.version, sourceSha: plan.source_sha, push: !dryRun, output: policy.output ?? resolve(env.RUNNER_TEMP || cwd, `${plan.unit}.image.tar`) }, policy.portable_archive, publishers.image);
      published = !dryRun;
      if (imagePolicy) {
        value.target.gitops = await (publishers.gitops ?? updateImageGitops)({ policy: imagePolicy, plan, target: value.target, dryRun, api: !dryRun && imagePolicy.enabled ? githubGitopsApi(gitopsToken, { refUpdates: true }) : undefined });
        value.target.runtime_pending = true;
      }
    } else if (type === 'cloudflare-worker') {
      value.target = { workers: [] };
      for (const worker of workers) {
        const attempt = { name: worker.name, environment: worker.environment, config: worker.config, status: 'pending' };
        value.target.workers.push(attempt);
        try {
          Object.assign(attempt, await (publishers.worker ?? releaseWorker)(worker), { status: dryRun ? 'verified' : 'published' });
        } catch (error) {
          Object.assign(attempt, { status: dryRun ? 'failed' : 'unknown', ...(!dryRun ? { remote_outcome: 'unknown; inspect this Worker before retrying' } : {}) });
          throw error;
        }
        published = !dryRun;
      }
    } else if (type === 'action') {
      const explicitNotes = noteOverride ?? (policy.notes_file ? git(cwd, 'show', `${plan.source_sha}:${sourcePath(policy.notes_file)}`) : undefined);
      const notes = explicitNotes ?? plan.notes;
      value.target = await (publishers.action ?? deliverAction)({
        plan,
        unit,
        policy,
        files,
        notes,
        cwd,
        token,
        apiUrl: env.GITHUB_API_URL,
        fetchImpl,
        dryRun,
        publishRelease: publishers.assets,
        updateMajorTag: publishers.majorTag,
      });
    } else throw new Error('Use the Apple Action for signed package delivery');
    published = !dryRun;
    value.status = dryRun ? 'verified' : value.target?.draft ? 'partial' : 'published';
    hook('consume');
    hook('verify');
    if (!dryRun && policy.verify) value.status = 'deployed';
    writeReceipt(value, file, env);
    return value;
  } catch (error) {
    value.status = published || writeAttempted ? 'partial' : 'failed';
    if (writeAttempted && !published) value.remote_outcome = 'unknown; inspect remote state before retrying';
    value.error = formatError(error);
    writeReceipt(value, file, env);
    throw error;
  }
}
const DELIVERY_INPUT_MAP = [
  ['INPUT_PLAN', 'RELEASE_PLAN'],
  ['INPUT_MANIFEST', 'RELEASE_MANIFEST'],
  ['INPUT_TAG', 'RELEASE_TAG'],
  ['INPUT_FILES', 'RELEASE_FILES'],
  ['INPUT_CHECK-EXISTING', 'RELEASE_CHECK_EXISTING'],
  ['INPUT_NOTES-FILE', 'RELEASE_NOTES_FILE'],
  ['INPUT_REPOSITORY', 'RELEASE_REPOSITORY'],
  ['INPUT_DRAFT-ONLY', 'RELEASE_DRAFT_ONLY'],
  ['INPUT_DRY-RUN', 'RELEASE_DRY_RUN'],
  ['INPUT_PREFLIGHT-ONLY', 'RELEASE_IMAGE_PREFLIGHT'],
  ['INPUT_GITOPS-SCOPE', 'RELEASE_IMAGE_SCOPE'],
  ['INPUT_WORKER', 'RELEASE_WORKER_NAME'],
  ['INPUT_TOKEN', 'RELEASE_TOKEN'],
  ['INPUT_SOURCE-TOKEN', 'RELEASE_SOURCE_TOKEN'],
  ['INPUT_GITOPS-TOKEN', 'RELEASE_GITOPS_TOKEN'],
  ['INPUT_RECEIPT-FILE', 'RELEASE_RECEIPT_FILE'],
];

export function envFromInputs(type, env = process.env) {
  const mapped = { ...env, RELEASE_TYPE: type };
  for (const [inputKey, releaseKey] of DELIVERY_INPUT_MAP) {
    if (env[inputKey] !== undefined) mapped[releaseKey] = env[inputKey];
  }
  return mapped;
}

export async function runAction(type, env = process.env) {
  try {
    await main(envFromInputs(type, env));
    if (!env.GITHUB_STEP_SUMMARY) console.log('delivery complete');
  } catch (error) {
    console.error(formatError(error));
    process.exitCode = 1;
  }
}

export async function main(env = process.env) {
  const dryRun = env.RELEASE_DRY_RUN || 'true';
  if (!['true', 'false'].includes(dryRun)) throw new Error('dry-run must be boolean');
  return deliver({ type: env.RELEASE_TYPE, workerName: env.RELEASE_WORKER_NAME, planFile: env.RELEASE_PLAN_FILE, plan: env.RELEASE_PLAN ? JSON.parse(env.RELEASE_PLAN) : undefined,
    manifest: env.RELEASE_MANIFEST || undefined, tag: env.RELEASE_TAG || undefined,
    files: env.RELEASE_FILES ? JSON.parse(env.RELEASE_FILES) : undefined, repository: env.RELEASE_REPOSITORY || undefined, draftOnly: env.RELEASE_DRAFT_ONLY === 'true', notes: env.RELEASE_NOTES_FILE ? readFileSync(env.RELEASE_NOTES_FILE, 'utf8') : undefined, checkExisting: env.RELEASE_CHECK_EXISTING === 'true', dryRun: dryRun === 'true', token: env.RELEASE_TOKEN,
    sourceToken: env.RELEASE_SOURCE_TOKEN || env.RELEASE_TOKEN, gitopsToken: env.RELEASE_GITOPS_TOKEN, receiptFile: env.RELEASE_RECEIPT_FILE, env });
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(() => { if (!process.env.GITHUB_STEP_SUMMARY) console.log('delivery complete'); }).catch(error => { console.error(formatError(error)); process.exitCode = 1; });
