# Release Rust

Entry point: [`release-rust/action.yml`](../../release-rust/action.yml).
Use a selected Cargo build or publication operation with an existing validated
semantic plan. Configure package/targets, runners and Action composition in the
[Rust Action configuration](../flows/semantic-release.md#rust-action-configuration).

| Input | Operation |
| --- | --- |
| `phase` | `build` or `publish`; defaults to publish. |
| `plan-file`, `plan-sha256` | Exact original plan and checksum. |
| `target` | Build one source-declared Cargo target. |
| `artifact-directory` | Dedicated workspace-relative build output; defaults to `dist/rust/<target>`. |
| `build-receipts` | For assets publication, exact original build-receipt file/checksum pairs covering every target. |
| `dry-run`, `token`, `receipt-file` | Publication controls from the common contract. |

The caller supplies its locked Rust toolchain/linker and injects the chosen
version into Cargo/workspace metadata and local lock entries first. Resolved
settings choose one package, target/bin set, features and assets/registry mode.
The operation does not choose versions, unlock dependencies or install toolchains.

Build uses locked Cargo metadata/build and compiler-artifact JSON, retains the
binary set, then runs any declared source-owned final packaging. Final binary
and asset hashes are sealed only after that work finishes. Outputs are `status:
built`, `build-receipt`, `build-sha256` and `files`; transfer the whole directory.

Assets publication verifies the original receipt hashes, source/policy/version,
complete target matrix and every retained binary/archive. It publishes only
final declared assets and never rebuilds them. Registry publication checks the
selected package's publish restriction, performs verified Cargo packaging and
compares the exact non-yanked sparse-index checksum. Matching existing bytes
are reused; uncertain Cargo upload results are followed by an index read, not
an automatic second upload. Partial receipts preserve expected crate hashes.

Binary products can keep asset delivery. Rust-based images, native applications
and Browser WASM can use their corresponding concrete operations. Product archive,
signing, installer and runtime choices belong to the calling flow.
