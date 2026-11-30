# Configure the semantic-release flow

This guide is for a complete versioned release workflow. Configure the concrete
Actions here; their operation/input/output references live in [Actions](../actions/README.md).

Start with the [standard flow](../release-flow.md). Pin every external Action to a
reviewed full SHA; the placeholders below are not released aliases.

## Unit and plan

```json
{
  "schema": 1,
  "unit": "app",
  "type": "assets",
  "versioning": "semantic-release",
  "branch": "main",
  "tag_prefix": "app-v",
  "auto_on_main": false,
  "auto_on_release": false,
  "paths": ["app/**"],
  "delivery": {
    "preview": {"files": ["dist/app.tar.gz"], "notes_file": ".release/public-notes.md"},
    "stable": {"files": ["dist/app.tar.gz"], "notes_file": ".release/public-notes.md"}
  }
}
```

Enable each automatic switch only as part of the product's authorized rollout.
`branch: main` is the unit's source convention; `channels` maps Preview to main
and Stable to release without modifying the manifest or its checksum.

The planner accepts one `manifest` or a `manifest-directory` plus optional
`exclude-units`. Distinct non-overlapping prefixes are required. A single unit
emits `release`, `channel`, `plan-file` and `plan-sha256`; a batch emits `plans`
with each file/checksum. Transfer the exact file as a workflow artifact and the
checksum through the original job output. Delivery checks that checksum, the
committed manifest, Git history, event source and remote identity before writes.
Stable additionally checks the annotated plan and release ancestry.

## Workflow shape

```yaml
on:
  push:
    branches: [main, release]
    tags: ['app-v*', '!app-v*-preview.*']
  pull_request:
permissions:
  contents: read
concurrency:
  group: release-app
  cancel-in-progress: false
jobs:
  validate-plan:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: popomore/github-actions/release@<full-commit-sha>
        with:
          mode: channels
          manifest: .release/units/app.json
          dry-run: 'true'
  release:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      # Run the product's locked checks before production planning/publication.
      - run: ./scripts/check-release
      - id: plan
        uses: popomore/github-actions/release@<full-commit-sha>
        with:
          mode: channels
          manifest: .release/units/app.json
          dry-run: ${{ github.event_name != 'push' }}
          # Expose a write-capable tag token only for the trusted release push.
          tag-token: ${{ github.event_name == 'push' && github.ref == 'refs/heads/release' && secrets.RELEASE_TAG_TOKEN || '' }}
      - if: steps.plan.outputs.release == 'true' && github.ref != 'refs/heads/release'
        env:
          RELEASE_PLAN: ${{ steps.plan.outputs.plan-file }}
        run: ./scripts/build-release
      - if: github.event_name == 'push' && github.ref != 'refs/heads/release' && steps.plan.outputs.release == 'true'
        uses: popomore/github-actions/release-assets@<full-commit-sha>
        with:
          plan-file: ${{ steps.plan.outputs.plan-file }}
          plan-sha256: ${{ steps.plan.outputs.plan-sha256 }}
          dry-run: 'false'
```

The read-only PR job has no publication token. The release job only admits
the trusted push sources and runs product checks before publication. Select the corresponding concrete Action explicitly; it rejects a plan
for another type. The `files` input optionally supplies an exact JSON file list
from the build; globs, duplicate names and workspace escapes are rejected.
No publisher installs product dependencies, signing tools, buildx/login,
Wrangler, twine or packaging. The product prepares its locked tools first.

## Delivery policy by type

Each channel has an independent policy under `delivery.preview` or
`delivery.stable`. Generated plan `channel` values remain `prerelease` / `stable`
for existing helper compatibility; Action channel outputs are `preview` / `stable`.

| Type | Policy keys |
| --- | --- |
| assets | `files`, optional `repository` and committed `notes_file`. Foreign public targets require `notes_file`; generated notes stay in the private/source plan. |
| npm | `files` (one tgz), `package`, `registry` (HTTPS), `access`, `dist_tag`. Use a dedicated Preview dist-tag. |
| python | `files` (wheel + sdist), `package`, `repository_url`, version-specific `index_json_url` supporting `{version}` substitution. |
| rust | `distribution` (`assets` / `registry`), `cargo_manifest`, `package`, optional feature selection. Assets declare `targets`/`bins` and optional source-owned `finalize`; registry declares `registry`/`index_url`. See [Rust integration](rust.md). |
| image | `image` (explicit registry), `context`, optional `dockerfile`, `platforms`, `build_args`, `output`, `gitops`. Build args may substitute `{version}` and `{source_sha}`. |
| cloudflare-worker | One `directory`/`environment` and optional `config`, or an ordered `workers` array of named targets with those fields. Preview and Stable environments must differ for each name. Use the product's locked `pnpm exec wrangler`. |


A source-approved image `gitops` policy names `repository`, `branch`, `image`,
`channels` (`prerelease` / `stable`) and exact `paths` with `occurrences` counts.
Only existing image scalars in `deploy/**/*.yaml` or `.yml` are updated. The
writer verifies whole trees, modes, commit parent and an atomic expected-base
reference update; it never adds arbitrary configuration. Supply `gitops-token`
separately. This capability does not grant permission to bypass a product's PR
policy; organizations must explicitly approve its image-only scope.

## Tag-only distribution

A shared Action/script repository can set unit `type: git` and keep only its
version/tag policy. The flow creates/verifies the immutable tag itself; omit
`delivery` configuration, a concrete publisher, tag-consumer job and empty
registry/deployment steps. Main directly creates its Preview identity tag;
release creates its Stable tag. Both automatic switches still default to the
product's explicit paused/enabled policy. The repository's own example keeps
both false. A dedicated App/PAT is needed when a tag must trigger another
workflow; tag-only flows can explicitly supply their workflow token to the tag
writer with the necessary contents permission.

## Resource, consumer and acceptance hooks

A multi-Worker product uses one semantic plan and an ordered `workers` list;
preparation runs once, each deployment is recorded, and a later failure keeps
already-deployed Worker evidence in a partial receipt.

Any channel may name committed Node scripts as `prepare`, `consume` and `verify`.
The Action checks the entry script's bytes against the plan source and runs it
with that exact checkout. Keep its dependency graph trusted; scripts have the
product job's explicitly granted credentials. Hooks receive paths in
`RELEASE_PLAN`, `RELEASE_TARGET`, `RELEASE_HOOK_RECEIPT`, plus `RELEASE_HOOK_PHASE`
and `RELEASE_CHANNEL`. They never run in dry-run.

Use `prepare` for idempotent resource creation, migrations, bindings, routes and
domains; `consume` for a declared installer or deployment proposal; `verify`
for an actual runtime identity and business checks. Each writes JSON to the
fresh receipt path:

```json
{
  "schema": 1,
  "unit": "app",
  "source_sha": "<full-source-sha>",
  "tag": "app-v1.2.3",
  "version": "1.2.3",
  "status": "verified",
  "revision": "<observed-runtime-revision>",
  "checks": [{"name": "business-read", "passed": true}]
}
```

Preparation uses `prepared`; a proposal can use `submitted`; a consumer can
return `deployed`. Only the final verification with a nonempty revision and
passing checks upgrades the Action receipt to `deployed`. A submitted PR,
GitOps commit, Wrangler operation or callback exit code alone does not.
Products must implement genuine observation in these scripts. The shared
library verifies the receipt contract, not the truth of arbitrary product code.

All Actions default to `dry-run: true`. Dry-run can build/pack/check files locally
but cannot mutate remote resources, registries, Git references or runtime state.
Receipts preserve exact file hashes, source, channel and target information;
`partial` means remote inspection/recovery is still required. Registry/channel
concurrency, rollback, signing and live acceptance remain product-owned.
