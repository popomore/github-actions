# Standard release flow

One semantic-release plan owns each unit's version, tag, channel and generated
notes. Concrete release Actions combine publication with the product's required
consumption steps. Build commands, platform identities, resources and business
checks stay with the product.

| Stage | Contract |
| --- | --- |
| Source | Full history, exact source SHA, approved product checks. |
| Plan | Scoped Conventional Commits and semantic-release; unchanged is a normal result. |
| Build | Inject the plan's version, validate the final packages and preserve their digests. |
| Deliver | Publish, prepare resources, update the declared consumer and record evidence in one typed flow. |
| Accept | Verify the published identity and, for running products, the actual revision and business checks. |

## Channels

| Channel | Trigger | Version owner and delivery |
| --- | --- | --- |
| Preview | `push` to `main` | `release` with `mode: channels` computes `X.Y.Z-preview.N`; the same run builds and calls the concrete Action directly. |
| Stable tag producer | `push` to `release` | The same core computes `X.Y.Z` and creates an annotated plan tag using an explicit App/PAT. This event does not publish products. |
| Stable | The resulting `X.Y.Z` tag `push` | Load and verify the saved plan; build and deliver that exact source without calculating another version. |

Preview can create an immutable identity tag in the original main run. Its tag
push is never a second Preview publisher. A workflow token suffices for this
identity write; Stable tag production requires a dedicated token capable of
starting the downstream tag workflow. `workflow_dispatch` and PRs are read-only
planning in the standard. Checks run before any publication or tag production.

Keep `auto_on_main` and `auto_on_release` explicit. `auto_on_release` defaults to
false; neither migration nor an Action update enables paused channels. This
repository's own Git distribution has both switches **false**.

## Concrete Actions

The workflow selects an explicit `uses` step, rather than a type dispatcher.
All new delivery Actions require the original `plan-file` and `plan-sha256`.
Targets and resource/consumer hooks come from the source unit's per-channel
`delivery` policy. They do not generate versions.

| Type / Action | Delivery and consumption |
| --- | --- |
| `assets` / `release-assets` | Exact GitHub Release files and a distribution manifest; optional source-owned consumer and verification scripts. Public cross-repository notes must be explicitly prepared. |
| `npm` / `release-npm` | One packed tarball, exact package/version/integrity and explicit registry/access/dist-tag. Preview cannot update `latest`. |
| `python` / `release-python` | Wheel and sdist, metadata/twine checks and exact index digests; Preview projects to PEP 440 `X.Y.Z.devN`. An assets-only Python project uses `release-assets`. |
| `rust` / `release-rust` | Locked Cargo package/target/features, version-bound binary build receipts and final product packaging; GitHub assets or explicitly selected registry publication with crate checksum verification. |
| `image` / `release-image` | Buildx, immutable source label and registry digest; source-approved image-only GitOps updates run inside the same Action. A committed image reference still needs runtime acceptance. |
| `worker` / `release-worker` | Locked product Wrangler, distinct explicit environments, same-flow resource preparation, deployment evidence and optional runtime verification. |
| `apple` / `apple-macos-release` | Shared semantic plan, retained signed packages, declared Preview signing and required Stable Developer ID policy and product updater/publication adapter. |
| `git` / `release-git` | Verify or create the immutable source/plan tag; no empty registry/deployment job. |

See [typed delivery inputs, policies and examples](typed-release.md). A successful
registry upload or GitOps commit reports `published`. Only a source-owned runtime
verification returning the matching identity, observed revision and passing
business checks reports `deployed`. Failed or uncertain writes retain a
`partial` receipt and require remote inspection before retrying.

## Compatibility and limits

The default `release` mode remains `legacy`. Existing tag-first producers and
Apple `ci`/`push` adapters keep their current contracts until products explicitly
migrate. New integrations use `channels`; old successful releases are historical
evidence, not proof that consumers adopted this contract. Legacy timestamp
updater projections and maintenance feeds remain in their existing adapters;
plan their consumer compatibility before moving to the canonical channel mode.

Product code owns data-resource creation/migration, bindings/routes/domains,
actual consumer installation and business health. There is no universal script
that can infer these operations from a storage product name. They belong to the
corresponding release's preparation/consumption hooks. K3s platform, application
configuration, Secret targets, DNS, gateway, monitoring and registry remain one
GitOps consumer flow. General configuration changes still use reviewed PRs;
the shared image-only writer requires an explicit approved source policy.

Rust-based images, signed native applications and Browser WASM keep their image,
Apple and product-specific assets workflows. A Rust registry is optional; binary
products do not acquire a crates.io requirement. See [Rust integration](rust-release.md).

iOS/archive provisioning, TestFlight/App Store submission, real signing,
installed-client upgrades and live service acceptance are product responsibilities
and are not verified by this repository's fixture tests.
