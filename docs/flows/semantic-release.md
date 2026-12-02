# Configure the semantic-release flow

This is the only standard release flow, for every product and concrete Action. Configure the concrete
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
emits `release`, `unit-type`, `source-sha`, `channel`, `plan-file` and `plan-sha256`; a batch emits `plans`
with each file/checksum. Transfer the exact file as a workflow artifact and the
checksum through the original job output. Delivery checks that checksum, the
committed manifest, Git history, event source and remote identity before writes.
Stable additionally checks the annotated plan and release ancestry.

## Common orchestration

The example selects `assets`; replace its build/publish operation blocks with
one of the configurations below. Keep the same checks, planner, event gates,
original plan artifact/checksum and source SHA. Select the required runner and
locked tools for the product. No operation computes another version.

```yaml
name: Release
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
  queue: max
jobs:
  validate-plan:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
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
  plan:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: write
    outputs:
      release: ${{ steps.plan.outputs.release }}
      unit-type: ${{ steps.plan.outputs.unit-type }}
      source-sha: ${{ steps.plan.outputs.source-sha }}
      channel: ${{ steps.plan.outputs.channel }}
      plan-sha256: ${{ steps.plan.outputs.plan-sha256 }}
      plan-artifact: ${{ format('flow-plan-{0}-{1}', github.run_id, github.run_attempt) }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: ./scripts/check-release
      - id: plan
        uses: popomore/github-actions/release@<full-commit-sha>
        with:
          mode: channels
          manifest: .release/units/app.json
          dry-run: 'false'
          tag-token: ${{ github.ref == 'refs/heads/release' && secrets.RELEASE_TAG_TOKEN || '' }}
      - if: steps.plan.outputs.release == 'true' && steps.plan.outputs.unit-type != 'git' && github.ref != 'refs/heads/release'
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: ${{ format('flow-plan-{0}-{1}', github.run_id, github.run_attempt) }}
          path: ${{ steps.plan.outputs.plan-file }}
          if-no-files-found: error
  build:
    needs: plan
    if: needs.plan.outputs.release == 'true' && needs.plan.outputs.unit-type != 'git' && github.ref != 'refs/heads/release'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ needs.plan.outputs.source-sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333
        with:
          name: ${{ needs.plan.outputs.plan-artifact }}
          path: .release-plan
      # Product operation: inject this plan's version, then build/check.
      - env:
          RELEASE_PLAN: .release-plan/app.json
        run: ./scripts/build-release
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: ${{ format('release-files-{0}-{1}', github.run_id, github.run_attempt) }}
          path: dist
          if-no-files-found: error
  deliver:
    needs: [plan, build]
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ needs.plan.outputs.source-sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333
        with:
          name: ${{ needs.plan.outputs.plan-artifact }}
          path: .release-plan
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333
        with:
          name: ${{ format('release-files-{0}-{1}', github.run_id, github.run_attempt) }}
          path: dist
      - uses: popomore/github-actions/release-assets@<full-commit-sha>
        with:
          plan-file: .release-plan/app.json
          plan-sha256: ${{ needs.plan.outputs.plan-sha256 }}
          dry-run: 'false'
```

The downloaded filename is the unit ID (`app.json` here), not the source manifest
filename or an absolute path from another runner. The checksum is always the
original planner output. Transport bytes are canonical across equivalent retries;
actual tag creation/existing outcomes remain in the planner receipt.

Release-branch pushes finish after writing the Stable tag. Its tag push reuses
the annotated plan and enters build/delivery. Preview builds and delivers in the
original main run; Preview tags are excluded from delivery triggers. Unchanged,
disabled and tag-only units do not create empty downstream jobs. A tag needs a
dedicated App/PAT when it must trigger the Stable workflow.

PR planning is read-only and has no publication token. Product checks precede
planning, then build checks validate the exact chosen source/version. Map tools,
environments, permissions and credentials to the actual selected operation.
Artifact upload/download also needs the caller's supported artifact permissions.
No publisher implicitly installs product dependencies, signing tools, buildx/login,
Wrangler, twine or packaging. Keep required product checks even if they need a
different runner from the example.

## Delivery policy by type

Each channel has an independent policy under `delivery.preview` or
`delivery.stable`. Generated plan `channel` values remain `prerelease` / `stable`
for existing helper compatibility; Action channel outputs are `preview` / `stable`.

| Type | Policy keys |
| --- | --- |
| assets | `files`, optional `repository` and committed `notes_file`. Foreign public targets require `notes_file`; generated notes stay in the private/source plan. |
| npm | `files` (one tgz), `package`, `registry` (HTTPS), `access`, `dist_tag`. Use a dedicated Preview dist-tag. |
| python | `files` (wheel + sdist), `package`, `repository_url`, version-specific `index_json_url` supporting `{version}` substitution. |
| rust | `distribution` (`assets` / `registry`), `cargo_manifest`, `package`, optional feature selection. Assets declare `targets`/`bins` and optional source-owned `finalize`; registry declares `registry`/`index_url`. See [Cargo configuration](#rust-action-configuration). |
| image | `image` (explicit registry), `context`, optional `dockerfile`, `platforms`, `build_args`, `output`, `gitops`. Build args may substitute `{version}` and `{source_sha}`. |
| apple | Product adapter/settings, explicit Preview signing policy and original signed-artifact retention; see [macOS configuration](#macos-action-configuration). |
| cloudflare-worker | One `directory`/`environment` and optional `config`, or an ordered `workers` array of named targets with those fields. Preview and Stable environments must differ for each name. Use the product's locked `pnpm exec wrangler`. |


A source-approved image `gitops` policy names `repository`, `branch`, `image`,
`channels` (`prerelease` / `stable`) and exact `paths` with `occurrences` counts.
Only existing simple block-mapping image scalars in `deploy/**/*.yaml` or `.yml`
are updated; scalar text and flow collections are excluded, and unsupported
syntax fails before any commit. The
writer verifies whole trees, modes, commit parent and an atomic expected-base
reference update; it never adds arbitrary configuration. Supply `gitops-token`
separately. This capability does not grant permission to bypass a product's PR
policy; organizations must explicitly approve its image-only scope.

## Rust Action configuration

Cargo is a build/delivery configuration within the common orchestration above.
Keep its planner and channel gates; replace only the operation/target steps.

Select one explicit distribution:

| Distribution | Contract |
| --- | --- |
| `assets` | Build declared binary targets and retain the original binary/package receipts; publish the complete target matrix through the common GitHub assets publisher. |
| `registry` | Validate one selected Cargo workspace package and its permitted registry, package with verification, then publish and verify the exact `.crate` checksum in the sparse index. |

A Rust language dependency does not imply a registry release. Images continue
through `release-image`, signed native apps through the Apple pipeline, and
Browser WASM/npm packaging through its product asset/package workflow. Existing
binary products can keep tar archives, support files and installer consumption.

### Cargo policy

```json
{
  "schema": 1,
  "unit": "cli",
  "type": "rust",
  "versioning": "semantic-release",
  "branch": "main",
  "tag_prefix": "cli-v",
  "auto_on_main": false,
  "auto_on_release": false,
  "paths": ["crates/cli/**"],
  "delivery": {
    "preview": {
      "distribution": "assets",
      "cargo_manifest": "crates/cli/Cargo.toml",
      "package": "app-cli",
      "targets": ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"],
      "bins": ["app", "app-helper"],
      "features": ["cli"],
      "finalize": "scripts/package-cli.mjs",
      "notes_file": ".release/public-notes.md"
    },
    "stable": {
      "distribution": "assets",
      "cargo_manifest": "crates/cli/Cargo.toml",
      "package": "app-cli",
      "targets": ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"],
      "bins": ["app", "app-helper"],
      "features": ["cli"],
      "finalize": "scripts/package-cli.mjs",
      "notes_file": ".release/public-notes.md"
    }
  }
}
```

The product runs its tests and injects the plan version into Cargo/workspace
metadata and the workspace's local package lock entries before calling the
Action. `cargo metadata --format-version 1 --no-deps --locked` checks the exact
workspace package and injected version. The Action does not rewrite dependency
versions, install toolchains/linkers or push a version commit. Select package
paths to include relevant workspace/dependency policy changes as appropriate.

Optional feature keys are `features`, `no_default_features` or `all_features`;
`all_features` cannot be combined with the other selection keys. `offline: true`
restricts local metadata/build/package dependency access. Registry upload still
requires network access. Each runner must provide the target, linker and product
checks needed by its declared target; a listed triple alone is not a working
cross-compiler.

### Cargo build and transfer

Replace the common build operation and artifact transfer with the following
Cargo steps. For this `cli` unit, download the common plan as `.release-plan/cli.json`;
the common trigger tag pattern also uses `cli-v*`. Keep the original checksum. On each target's
appropriate runner, after the product's version injection/checks:

```yaml
- id: rust
  uses: popomore/github-actions/release-rust@<full-commit-sha>
  with:
    phase: build
    plan-file: .release-plan/cli.json
    plan-sha256: ${{ needs.plan.outputs.plan-sha256 }}
    target: aarch64-apple-darwin
    artifact-directory: dist/rust/aarch64-apple-darwin
```

The code above assumes the exact plan file has been downloaded at that path.
For different runner paths, use the downloaded file's local path and retain the
checksum from the original planner output.

The Action runs `cargo build --release --locked` for the exact package, bins,
features and target. Cargo's compiler-artifact JSON identifies the executable
files; the Action preserves them in the dedicated output directory. The build
receipt binds the source/unit/plan, package version, target, selected policy,
actual features, Cargo.lock digest, tool versions and final file hashes.

Transfer the **entire artifact directory**, including `rust-build.json`, its
binary files and any final archives. Pass `build-receipt` and `build-sha256`
through the original build job outputs (declare `build-sha256` as the step output
on each named target job; for a matrix, retain a verified per-target receipt/hash
map before the delivery job). For publication, provide every target's
receipt and original checksum, adjusting paths to their downloaded locations:

```yaml
- uses: popomore/github-actions/release-rust@<full-commit-sha>
  with:
    phase: publish
    plan-file: .release-plan/cli.json
    plan-sha256: ${{ needs.plan.outputs.plan-sha256 }}
    build-receipts: >-
      [{"file":"dist/macos/rust-build.json","sha256":"<original-macos-build-sha256>"},
       {"file":"dist/linux/rust-build.json","sha256":"<original-linux-build-sha256>"}]
    dry-run: 'false'
```

Build receipts and raw provenance stay in workflow artifacts; only declared
final assets go to the public Release. A publish retry reads the original
receipts and verifies all target/binary/asset bytes, without rebuilding them.
Missing/duplicate targets, altered receipts, changed bytes or source policy
mismatches fail. Retained build output can be reused only with the same identity
and valid file hashes. Remote publication uses the same event, immutable tag,
public-notes, ownership, draft recovery and receipt rules as other typed Actions.

### Cargo packaging and signing

Without `finalize`, the built executables are the distribution files. A committed
Node `finalize` script may package archives, include support material or apply
the product's declared binary signing policy before hashes are sealed. Its entry
bytes must match the plan source. It receives:

- `RELEASE_PLAN`: the original checksum-bound plan file.
- `RELEASE_RUST_DIRECTORY`: copied executables and final assets directory.
- `RELEASE_RUST_TARGET`: the current declared Cargo target.
- `RELEASE_RUST_OUTPUT_MANIFEST`: fresh output JSON path.

The script writes this shape, with same-plan identity and exact asset names:

```json
{
  "schema": 1,
  "status": "packaged",
  "unit": "cli",
  "source_sha": "<plan-source-sha>",
  "tag": "cli-v1.2.3",
  "version": "1.2.3",
  "files": ["app-cli-aarch64-apple-darwin.tar.gz"]
}
```

Retain binary files alongside archives for verification. Product signing tools,
credentials and checks belong on the appropriate trusted build job. Local build
scripts run in the product's granted environment; PR builds receive no release
credentials. Shared `prepare`, `consume` and `verify` hooks then handle the
applicable resource, installer and runtime steps during actual publication.

### Cargo registry option

For a Cargo library or an installable crate, select `type: rust` with a channel
policy such as:

```json
{
  "distribution": "registry",
  "cargo_manifest": "crates/sdk/Cargo.toml",
  "package": "app-sdk",
  "registry": "crates-io",
  "index_url": "https://index.crates.io/"
}
```

Registry mode packages on the publication runner; prepare the product toolchain,
injected version, locked dependencies and Cargo credentials/provider there.
`package.publish` must permit the named registry. `cargo package --locked` retains
its normal build verification. `--allow-dirty` permits intentional ephemeral
version injection; there is no `--no-verify` or dependency unlock shortcut.

The named registry's index is explicitly bound to the policy's sparse index URL.
Cargo's builtin `crates-io` uses its official `https://index.crates.io/` root and
forced sparse protocol; use a distinct registry name for alternative indexes.
Cargo uses its normal environment/credential-provider configuration; no token is
placed in command arguments. An authenticated index can explicitly name an
`index_token_env`; its value stays in the job environment.

Before upload, the index's version/name/checksum/yanked state is inspected.
Matching existing bytes are reused without `cargo publish`; conflicts and yanked
versions fail. After publication, both the local packaged bytes and remote
index checksum must still match. Cargo command failure/timeout is followed by
one index read to prove a completed upload, never an automatic second upload.
An unconfirmed outcome preserves expected crate identity/hash in a `partial`
receipt for inspection/recovery. Workspace crates needing dependency publication
order use explicitly ordered product units; this Action selects one package.

Dry-run performs local Cargo validation/packaging without uploads or resource
hooks. Fixture tests exercise actual dependency-free builds/packages and mocked
registry operations; they do not prove crates.io access, signed downloads,
installation, cross-target runtime behavior or a live product rollout.

Cargo contracts: [package and verification](https://doc.rust-lang.org/cargo/commands/cargo-package.html),
[publish and index polling](https://doc.rust-lang.org/cargo/commands/cargo-publish.html),
[compiler artifact JSON](https://doc.rust-lang.org/cargo/reference/external-tools.html#json-messages),
[sparse index checksums](https://doc.rust-lang.org/cargo/reference/registry-index.html).

## macOS Action configuration

Select `type: apple` in the same source unit. Keep the common `plan` job above;
`release` / `mode: channels` is the only semantic version planner. Configure the
following phase steps inside the common build/delivery stages. The Apple phase
named `plan` only adapts/retrieves the platform signing record from that existing
plan. It never calls semantic-release or the product's legacy version hook.

Choose a macOS build runner and the product's explicit signing environment.
After the common source checkout and plan download, replace the build operation
and generic `dist` upload with these two steps:

```yaml
- uses: popomore/github-actions/release-apple-macos@<full-commit-sha>
  with:
    phase: plan
    source-mode: channels
    manifest: .release/units/app.json
    plan-file: .release-plan/app.json
    plan-sha256: ${{ needs.plan.outputs.plan-sha256 }}
    profile: preview-stable
    preview-signing: developer-id
    plan-artifact: apple-plan-app
    signed-artifact: apple-signed-app
    settings: ${{ vars.MACOS_RELEASE_SETTINGS || '{}' }}
- uses: popomore/github-actions/release-apple-macos@<full-commit-sha>
  with:
    phase: build
    source-mode: channels
    manifest: .release/units/app.json
    profile: preview-stable
    preview-signing: developer-id
    source-sha: ${{ needs.plan.outputs.source-sha }}
    plan-artifact: apple-plan-app
    signed-artifact: apple-signed-app
    settings: ${{ vars.MACOS_RELEASE_SETTINGS || '{}' }}
    credentials: ${{ secrets.MACOS_RELEASE_CREDENTIALS }}
```

For the delivery operation, replace the generic downloads/publisher with this
phase; it checks out the original source and retrieves the same platform/signed
artifacts from this run. Grant `contents: write` and `actions: read` to delivery;
Apple build requires `contents: write` so its token can prove draft-candidate
absence before signing; the guard rejects a token without push access. It also
requires `actions: read` and artifact-service access.
Use the same explicit manifest, profile, signing policy, settings and artifact
names in every phase:

```yaml
- uses: popomore/github-actions/release-apple-macos@<full-commit-sha>
  with:
    phase: publish
    source-mode: channels
    manifest: .release/units/app.json
    profile: preview-stable
    preview-signing: developer-id
    source-sha: ${{ needs.plan.outputs.source-sha }}
    plan-artifact: apple-plan-app
    signed-artifact: apple-signed-app
    settings: ${{ vars.MACOS_RELEASE_SETTINGS || '{}' }}
    credentials: ${{ secrets.MACOS_RELEASE_CREDENTIALS }}
```

The example declares Developer ID for Preview. Preserve the product's actual
Preview policy (`ad-hoc` or `developer-id`); Stable always requires Developer ID.
The credentials object is a product-owned mapping supplied only to appropriate
build/publish phases. Paused switches stay paused until the product rollout.

The Action retains the exact common plan before its internal checkout cleans
the workspace. Its immutable platform record binds the original plan checksum,
semantic identity, signing policy and run ID. Retried runs recover that record
and the original signed files. Preview authorizes its identity tag after signed
artifacts are verified; Stable checks its already-existing annotated tag. Missing
original packages for an existing candidate require recovery, not a signing rebuild.

Commit `.github/actions/apple-macos-release/action.yml` as the product adapter,
with `phase`, `credentials` (default `{}`) and `settings` (default `{}`) inputs:

| Hook | Product configuration |
| --- | --- |
| setup | Install locked product tooling; no signing credentials. |
| env | Read `RELEASE_PLAN` and export build variables. |
| build | Run required app checks, sign/notarize/staple and retain final files. |
| verify | Verify exact packages and updater metadata without changing bytes. |
| publish | Idempotently publish the versioned Release/feed from those files. |
| plan | Only legacy compatibility; skipped in `channels` mode. |

`RELEASE_PLAN` points to the platform record containing `semanticPlan`,
`flowPlanSha256` and `semanticPlanDigest`. The adapter reads that chosen version;
it cannot choose a second one. After all signing work it writes
`<artifact-directory>/validated-artifacts.json` with `schema: 1`, `planSha256`
(SHA-256 of the original platform record bytes), `sourceSha`, `tag`, `signingMode`
and a `files` object of final filenames to SHA-256 hashes. The common Action
retains only that exact regular file set and verifies it again before publishing.
See [legacy adapter details](../compatibility/apple-macos.md#product-adapter)
for the historical envelope and [Action interface](../actions/apple-macos.md)
for inputs/outputs. Live signing, notarization, updater/store and installed-app
acceptance require product evidence; this adapter is not an iOS upload operation.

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

The assets/npm/Python/Rust/image/Cloudflare Worker Actions default to
`dry-run: true`. Apple has no dry-run input; only admit its publish phase through
the common trusted-push gates described above. Typed dry-run can build/pack/check files locally
but cannot mutate remote resources, registries, Git references or runtime state.
Receipts preserve exact file hashes, source, channel and target information;
`partial` means remote inspection/recovery is still required. Registry/channel
concurrency, rollback, signing and live acceptance remain product-owned.
