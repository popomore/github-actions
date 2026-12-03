# Concrete release Actions

Use a concrete Action for a selected operation when the calling workflow already
has a validated release plan and operation policy. Use the [flow](../flows/README.md)
when configuring triggers, semantic versioning, targets and Action composition.
These entry points consume a chosen version; they do not select a flow or run a
second version generator.

| Operation | Reference |
| --- | --- |
| GitHub Release files | [Assets](assets.md) |
| npm tarball | [npm](npm.md) |
| Wheel and sdist | [Python](python.md) |
| Cargo binaries/crate | [Rust](rust.md) |
| Container image | [Image](image.md) |
| Cloudflare Worker deployment | [Cloudflare Worker](cloudflare-worker.md) |
| macOS signed package phase | [macOS](apple-macos.md) |

## Common operation contract

The definitive parameter schema is each entry point's `action.yml`. For the
assets/npm/Python/Rust/image/Cloudflare Worker entry points:

| Input | Operation prerequisite |
| --- | --- |
| `plan-file`, `plan-sha256` | Exact plan bytes and checksum from the original planner job. Transfer the original file and checksum across jobs. |
| `source-token` | Source repository provenance and Preview identity-tag credential; defaults to the workflow token, independent of the distribution target. |
| `dry-run` | Defaults to true; no registry/Git/runtime writes or resource/consumer hooks. Local build/package validation can still run. |
| `token` | Explicitly scoped GitHub credential for applicable distribution publication. |
| `receipt-file` | Optional publication receipt path. |

The Action reads operation settings from the validated plan's committed source
policy. Their declaration and composition are documented in [flow configuration](../flows/semantic-release.md).
Required event/source/manifest/tag checks still apply when an Action is called
by a different workflow. Product tools, dependencies, build checks and allowed
credentials must be prepared by that caller. No Action installs or upgrades
product build dependencies implicitly.

Outputs include `status` and `receipt`. `published` confirms the declared
publication; it does not by itself establish a running installation. Only a
matching observed revision and successful business checks can yield `deployed`.
`partial` retains completed operations/expected hashes after an uncertain or
failed delivery; inspect remote state before retrying. Rust adds build outputs,
and macOS adapts this same original plan into its phased signing-record contract, as documented separately.
