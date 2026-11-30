# Configure the Rust release flow

`release-rust` adds Cargo-specific build and artifact checks to the existing
[main Preview / release-tag Stable flow](../release-flow.md). semantic-release
remains the only version owner. Rust uses its canonical SemVer version directly.

Select one explicit distribution:

| Distribution | Contract |
| --- | --- |
| `assets` | Build declared binary targets and retain the original binary/package receipts; publish the complete target matrix through the common GitHub assets publisher. |
| `registry` | Validate one selected Cargo workspace package and its permitted registry, package with verification, then publish and verify the exact `.crate` checksum in the sparse index. |

A Rust language dependency does not imply a registry release. Images continue
through `release-image`, signed native apps through the Apple pipeline, and
Browser WASM/npm packaging through its product asset/package workflow. Existing
binary products can keep tar archives, support files and installer consumption.

## Binary policy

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

## Build and transfer

Use the common planner's original `plan-file` and `plan-sha256`. On each target's
appropriate runner, after the product's version injection/checks:

```yaml
- id: rust
  uses: popomore/github-actions/release-rust@<full-commit-sha>
  with:
    phase: build
    plan-file: ${{ needs.plan.outputs.plan-file }}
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
through the original build job outputs. For publication, provide every target's
receipt and original checksum, adjusting paths to their downloaded locations:

```yaml
- uses: popomore/github-actions/release-rust@<full-commit-sha>
  with:
    phase: publish
    plan-file: target/release-plan/plan.json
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

## Product packaging and signing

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

## Crate registry policy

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
