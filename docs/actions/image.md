# Release image

Entry point: [`release-image/action.yml`](../../release-image/action.yml).
Use it to build/publish a source-bound registry image and an approved image-reference
update. Supply [common inputs](README.md#common-operation-contract); the caller
prepares buildx/login and its product dependencies.

Resolved settings select `image`, `context`, optional `dockerfile`, `platforms`,
`build_args`, `output` and image-only `gitops` policy. Dry-run exports a local
image archive. Publication records a registry digest, validates the source label
and refuses a different digest at an existing version. Output `image-ref` is the
immutable registry reference.

An approved GitOps update is performed in the same operation using a separately
scoped `gitops-token`. Only declared existing image scalars may change; whole-tree,
file mode, commit parent and expected-base checks constrain the update. A
committed reference alone remains `published`, with runtime acceptance pending.

The source policy, target paths, authorization and selected Action are configured
by the [flow](../flows/semantic-release.md). This capability does not grant an
organization permission to bypass its configuration PR policy.

Image-field edits exclude YAML block/quoted scalar content. Only simple block
mapping image scalars are editable; ambiguous or unterminated syntax fails closed.
