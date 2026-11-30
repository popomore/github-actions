# Release npm

Entry point: [`release-npm/action.yml`](../../release-npm/action.yml).
Use it for one already packed npm tarball. The caller provides [common inputs](README.md#common-operation-contract)
and may override `files` with the exact single `.tgz` path.

The resolved operation settings must identify `package`, HTTPS `registry`,
`access` and `dist_tag`. The tarball's name/version must match; unresolved
workspace/catalog dependencies fail. Package publish lifecycle scripts do not run.
Existing versions must have matching integrity and the requested dist-tag;
newer dist-tags are not replaced by an older version. Preview cannot update
`latest`. Registry/channel concurrency remains the caller's responsibility.

The receipt records the verified registry/integrity result. Product installation
and runtime checks remain explicit consumer/verification operations. Configure
the registry, channel and selected Action in the [flow guide](../flows/semantic-release.md).
