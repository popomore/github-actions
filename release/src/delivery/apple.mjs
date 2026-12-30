// Unified direct Apple (macOS / iOS) delivery engine for release-apple.
// Shares tag/plan resolution and GitHub Release publication with release-assets;
// handles notarization/stapling and App Store Connect (TestFlight / App Store) uploads directly.
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { git, parseSemanticTag, readUnit, resolveSource, validatePlan, verifyCheckout, verifyRemoteSource } from '../contract.mjs';
import { deliver, deliveryPolicy } from './action.mjs';

export function resolveAppleTarget(platform, channel, channelMode = 'auto') {
  if (!['macos', 'ios'].includes(platform)) throw new Error(`Unsupported Apple platform: ${platform}`);
  if (!['auto', 'testflight', 'app-store', 'github-release'].includes(channelMode)) {
    throw new Error(`Unsupported Apple channel-mode: ${channelMode}`);
  }
  const normalized = channel === 'prerelease' || channel === 'preview' ? 'preview' : channel;
  if (!['preview', 'stable'].includes(normalized)) throw new Error(`Unsupported Apple release channel: ${channel}`);
  if (channelMode !== 'auto') {
    if (channelMode === 'github-release' && platform === 'ios') {
      throw new Error('iOS releases cannot target github-release; use testflight or app-store');
    }
    return { channel: normalized, target: channelMode };
  }
  if (normalized === 'preview') return { channel: 'preview', target: 'testflight' };
  return { channel: 'stable', target: platform === 'ios' ? 'app-store' : 'github-release' };
}

export function parseFileList(raw) {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('files must be a JSON array of non-empty file paths');
  }
  return parsed;
}

export function validateAscCredentials(creds, label) {
  const missing = [];
  if (!creds.key) missing.push('apple-api-key');
  if (!creds.issuer) missing.push('apple-api-issuer');
  if (!creds.privateKey) missing.push('apple-api-private-key');
  if (missing.length) throw new Error(`${label} requires App Store Connect API credentials: ${missing.join(', ')}`);
}

function withTempKeyFile(creds, fn) {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'release-apple-asc-'));
  try {
    const keyPath = join(dir, `AuthKey_${creds.key}.p8`);
    writeFileSync(keyPath, creds.privateKey.trimEnd() + '\n');
    chmodSync(keyPath, 0o600);
    return fn(dir, keyPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function validateNotarizeTarget(file) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Notarization target must be an existing regular file: ${file}`);
  }
  return file;
}

export function notarizeAndStaple(file, creds, exec = execFileSync) {
  validateNotarizeTarget(file);
  validateAscCredentials(creds, 'macOS notarization');
  const ext = extname(file).toLowerCase();
  return withTempKeyFile(creds, (_, keyPath) => {
    exec('xcrun', ['notarytool', 'submit', file, '--key', keyPath, '--key-id', creds.key, '--issuer', creds.issuer, '--wait'], { stdio: 'inherit' });
    // Apple stapler supports .dmg, .pkg, and .app bundles, not .zip archives.
    const stapled = ext !== '.zip';
    if (stapled) {
      exec('xcrun', ['stapler', 'staple', file], { stdio: 'inherit' });
      exec('xcrun', ['stapler', 'validate', file], { stdio: 'inherit' });
    }
    return { notarized: true, stapled, file };
  });
}

export function validateAppStorePackage(files, platform, target) {
  if (files.length !== 1) throw new Error(`${target} upload requires exactly one package file (.pkg for macOS or .ipa for iOS)`);
  const file = files[0];
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Apple package file must be an existing regular file: ${file}`);
  const ext = extname(file).toLowerCase();
  if (platform === 'ios' && ext !== '.ipa') throw new Error(`iOS ${target} upload requires an .ipa package, got ${file}`);
  if (platform === 'macos' && ext !== '.pkg') throw new Error(`macOS ${target} upload requires a .pkg installer, got ${file}`);
  return file;
}

export function uploadToAppStoreConnect(files, platform, target, creds, exec = execFileSync) {
  const file = validateAppStorePackage(files, platform, target);
  validateAscCredentials(creds, `Apple ${target} upload`);
  return withTempKeyFile(creds, (dir) => {
    const type = platform === 'ios' ? 'ios' : 'macos';
    exec('xcrun', ['altool', '--upload-app', '--type', type, '--file', file, '--apiKey', creds.key, '--apiIssuer', creds.issuer], {
      stdio: 'inherit',
      env: { ...process.env, API_PRIVATE_KEYS_DIR: dir },
    });
    return { uploaded: true, type, target, file };
  });
}

function verifyUnitPolicy({ plan, unit, manifestSha }) {
  if (plan.type && unit.type !== plan.type) throw new Error('Adapter type differs from the release plan');
  if (unit.unit !== plan.unit || manifestSha !== plan.manifest_sha) throw new Error('Release plan differs from its source unit');
  return deliveryPolicy(unit, plan);
}

async function verifyLivePublication({ plan, unit, manifestSha, env, cwd, sourceToken, verifyRemote }) {
  verifyUnitPolicy({ plan, unit, manifestSha });
  const allowedRefs = [`refs/tags/${plan.tag}`];
  if (unit.flow === 'channels') {
    const preview = plan.channel === 'prerelease';
    const identity = parseSemanticTag(plan.tag, unit.tag_prefix);
    if (!['prerelease', 'stable'].includes(plan.channel) || plan.repository !== env.GITHUB_REPOSITORY || !plan.tag_object_sha
      || identity.version !== plan.version || identity.channel !== plan.channel) {
      throw new Error('Invalid channel identity');
    }
    if (preview) {
      if (!unit.auto_on_main) throw new Error('Preview is paused');
      if (env.GITHUB_REF === `refs/tags/${plan.tag}`) {
        git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, `refs/remotes/origin/${unit.branch ?? 'main'}`);
      }
      allowedRefs.push(`refs/heads/${unit.branch ?? 'main'}`);
    } else {
      git(cwd, 'merge-base', '--is-ancestor', plan.source_sha, 'refs/remotes/origin/release');
    }
  }
  if (env.GITHUB_EVENT_NAME !== 'push' || !allowedRefs.includes(env.GITHUB_REF)) {
    throw new Error('Delivery requires the original tag push event');
  }
  await verifyRemote({ ...plan, flow: unit.flow }, {
    token: sourceToken,
    apiUrl: env.GITHUB_API_URL,
    cwd,
  });
}

function writeOutputs(outputs, env) {
  if (env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(outputs)) {
      if (value !== undefined && value !== null) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
    }
  }
}

export async function runAppleDelivery(env = process.env, cwd = process.cwd(), deps = {}) {
  const exec = deps.exec ?? execFileSync;
  const runDeliver = deps.deliver ?? deliver;
  const platform = env.APPLE_PLATFORM || 'macos';
  const channelMode = env.APPLE_CHANNEL_MODE || 'auto';
  const dryRun = env.APPLE_DRY_RUN !== 'false';
  const checkExisting = env.APPLE_CHECK_EXISTING === 'true';
  const files = parseFileList(env.APPLE_FILES || '');
  const notarizeFile = (env.APPLE_NOTARIZE_FILE || '').trim();
  const creds = {
    key: (env.APPLE_API_KEY || '').trim(),
    issuer: (env.APPLE_API_ISSUER || '').trim(),
    privateKey: (env.APPLE_API_PRIVATE_KEY || '').trim(),
  };

  let plan;
  if (env.APPLE_PLAN && env.APPLE_PLAN.trim()) {
    plan = validatePlan(JSON.parse(env.APPLE_PLAN));
  } else {
    const manifestPath = (env.APPLE_MANIFEST || '').trim();
    if (!manifestPath) throw new Error('Supply either plan or manifest to release-apple');
    const tag = (env.APPLE_TAG || '').trim() || (env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : '');
    if (!tag) throw new Error('Supply tag or run on a tag push');
    let sourceSha = env.GITHUB_SHA;
    if (dryRun && env.GITHUB_EVENT_NAME !== 'push') {
      try {
        sourceSha = git(cwd, 'rev-list', '-n', '1', `refs/tags/${tag}`);
      } catch {
        // Let resolveSource report missing/invalid tag cleanly.
      }
    }
    const resolved = readUnit(cwd, sourceSha, manifestPath);
    plan = resolveSource({
      manifest: { ...resolved.unit, manifestSha: resolved.manifestSha },
      manifestPath,
      tag,
      sha: sourceSha,
      event: env.GITHUB_EVENT_NAME,
      refType: env.GITHUB_REF_TYPE,
      refName: env.GITHUB_REF_NAME,
      dryRun,
      repository: env.GITHUB_REPOSITORY,
      cwd,
    });
  }
  verifyCheckout(plan, cwd, env, { dryRun });

  const { unit, manifestSha } = readUnit(cwd, plan.source_sha, plan.manifest_path);
  const { channel, target } = resolveAppleTarget(platform, plan.channel, channelMode);
  const receiptFile = env.APPLE_RECEIPT_FILE || resolve(env.RUNNER_TEMP || tmpdir(), `release-apple-${plan.unit}-${platform}.json`);
  const token = env.GH_TOKEN || '';
  const sourceToken = env.SOURCE_TOKEN || token;
  const verifyRemote = deps.verifyRemoteSource ?? verifyRemoteSource;

  // GitHub Release target (default for macOS stable; explicit override for cross-repo macOS previews like mokisu-releases)
  if (target === 'github-release') {
    if (!checkExisting && notarizeFile) {
      const policy = verifyUnitPolicy({ plan, unit, manifestSha });
      if (policy.prepare) {
        throw new Error('notarize-file cannot be combined with a source prepare hook');
      }
      validateNotarizeTarget(notarizeFile);
      if (!dryRun) {
        await verifyLivePublication({ plan, unit, manifestSha, env, cwd, sourceToken, verifyRemote });
        notarizeAndStaple(notarizeFile, creds, exec);
      }
    }
    const notesText = env.APPLE_NOTES_FILE && env.APPLE_NOTES_FILE.trim()
      ? readFileSync(resolve(cwd, env.APPLE_NOTES_FILE.trim()), 'utf8')
      : undefined;
    const result = await runDeliver({
      type: 'assets',
      plan,
      files: files.length ? files : undefined,
      repository: env.APPLE_REPOSITORY || undefined,
      notes: notesText,
      draftOnly: env.APPLE_DRAFT_ONLY === 'true',
      checkExisting,
      dryRun,
      token,
      sourceToken,
      receiptFile,
      cwd,
      env,
    });
    const outputs = {
      status: result?.status ?? (dryRun || checkExisting ? 'verified' : 'published'),
      channel,
      target,
      tag: plan.tag,
      version: plan.version,
      'source-sha': plan.source_sha,
      plan: JSON.stringify(plan),
      receipt: receiptFile,
      exists: result?.exists !== undefined ? String(result.exists) : '',
      complete: result?.complete !== undefined ? String(result.complete) : '',
    };
    writeOutputs(outputs, env);
    return { ...outputs, plan };
  }

  // TestFlight or App Store Connect target
  verifyUnitPolicy({ plan, unit, manifestSha });
  validateAppStorePackage(files, platform, target);
  let status = 'verified';
  let uploadResult = null;
  if (!dryRun) {
    await verifyLivePublication({ plan, unit, manifestSha, env, cwd, sourceToken, verifyRemote });
    uploadResult = uploadToAppStoreConnect(files, platform, target, creds, exec);
    status = 'published';
  }

  const receipt = {
    schema: 1,
    kind: 'release-apple',
    unit: plan.unit,
    platform,
    channel,
    target,
    tag: plan.tag,
    version: plan.version,
    source_sha: plan.source_sha,
    dry_run: dryRun,
    status,
    files,
    upload: uploadResult,
  };
  mkdirSync(dirname(receiptFile), { recursive: true });
  writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
  const outputs = {
    status,
    channel,
    target,
    tag: plan.tag,
    version: plan.version,
    'source-sha': plan.source_sha,
    plan: JSON.stringify(plan),
    receipt: receiptFile,
  };
  writeOutputs(outputs, env);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `Release Apple (${platform}/${target}): ${status}; tag \`${plan.tag}\`; channel ${channel}.\n`);
  }
  return { ...outputs, plan, receipt: receiptFile };
}

const APPLE_INPUT_MAP = [
  ['INPUT_PLATFORM', 'APPLE_PLATFORM'],
  ['INPUT_PLAN', 'APPLE_PLAN'],
  ['INPUT_MANIFEST', 'APPLE_MANIFEST'],
  ['INPUT_TAG', 'APPLE_TAG'],
  ['INPUT_CHANNEL-MODE', 'APPLE_CHANNEL_MODE'],
  ['INPUT_FILES', 'APPLE_FILES'],
  ['INPUT_NOTARIZE-FILE', 'APPLE_NOTARIZE_FILE'],
  ['INPUT_REPOSITORY', 'APPLE_REPOSITORY'],
  ['INPUT_NOTES-FILE', 'APPLE_NOTES_FILE'],
  ['INPUT_DRAFT-ONLY', 'APPLE_DRAFT_ONLY'],
  ['INPUT_CHECK-EXISTING', 'APPLE_CHECK_EXISTING'],
  ['INPUT_APPLE-API-KEY', 'APPLE_API_KEY'],
  ['INPUT_APPLE-API-ISSUER', 'APPLE_API_ISSUER'],
  ['INPUT_APPLE-API-PRIVATE-KEY', 'APPLE_API_PRIVATE_KEY'],
  ['INPUT_DRY-RUN', 'APPLE_DRY_RUN'],
  ['INPUT_RECEIPT-FILE', 'APPLE_RECEIPT_FILE'],
  ['INPUT_SOURCE-TOKEN', 'SOURCE_TOKEN'],
  ['INPUT_TOKEN', 'GH_TOKEN'],
];

export function envFromAppleInputs(env = process.env) {
  const mapped = { ...env };
  for (const [inputKey, appleKey] of APPLE_INPUT_MAP) {
    if (env[inputKey] !== undefined) mapped[appleKey] = env[inputKey];
  }
  return mapped;
}

export async function runAppleAction(env = process.env) {
  try {
    await runAppleDelivery(envFromAppleInputs(env));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAppleDelivery().catch(error => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
