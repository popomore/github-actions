// A caller can narrow a source-owned target, never supply a replacement.
export function checkImageScope(scope, policy) {
  if (!scope) return;
  if (scope === 'registry-only') {
    if (policy) throw new Error('Registry-only delivery cannot include a GitOps policy');
    return;
  }
  let required;
  try { required = JSON.parse(scope); } catch { throw new Error('Invalid required GitOps scope'); }
  if (required?.schema !== 1 || Object.keys(required).sort().join(',') !== 'branch,directory,repository,schema' ||
      typeof required.directory !== 'string' || !/^deploy\/(?:[\w-]+\/)+$/.test(required.directory)) {
    throw new Error('Invalid required GitOps scope');
  }
  if (!policy?.enabled || policy.repository !== required.repository || policy.branch !== required.branch ||
      !policy.paths.every(row => row.path.startsWith(required.directory))) {
    throw new Error('The channel requires an enabled GitOps target within the specified scope');
  }
}
