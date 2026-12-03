import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPlan, validateChannelPlan } from '../contract.mjs';
import { deliveryPolicy, main as publish } from './action.mjs';
import { buildRust, rustBuildOutputs } from './rust.mjs';
export async function main(env = process.env) {
  const phase = env.RELEASE_PHASE || 'publish';
  if (phase === 'publish') return publish({ ...env, RELEASE_TYPE: 'rust' });
  if (phase !== 'build') throw new Error('Rust phase must be build or publish');
  const plan = readPlan(env.RELEASE_PLAN_FILE, env.RELEASE_PLAN_SHA256);
  const unit = validateChannelPlan(plan, { env, type: 'rust', dryRun: true });
  const policy = deliveryPolicy(unit, plan);
  const result = buildRust({ plan, planFile: env.RELEASE_PLAN_FILE, planHash: env.RELEASE_PLAN_SHA256, policy, target: env.RELEASE_RUST_TARGET, outputDirectory: env.RELEASE_ARTIFACT_DIRECTORY || `dist/rust/${env.RELEASE_RUST_TARGET}`, env });
  rustBuildOutputs(result, env); return result;
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
