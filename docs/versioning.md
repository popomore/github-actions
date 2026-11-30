# Version policy

## Versions of this repository

Both Actions and the JavaScript helpers share one repository version,
`vX.Y.Z`. Consumers still pin immutable commit SHAs rather than moving aliases.
API-compatible additions use minor versions; fixes use patch versions; changing
an existing Action path, input/output contract or exported helper incompatibly
requires a breaking-change release. A new unreleased Action can be renamed
within its introducing PR.

The repository's own policy is
[`.release/units/github-actions.json`](../.release/units/github-actions.json).
`auto_on_main` and `auto_on_release` are currently **false**. The **Release**
workflow can inspect a read-only plan; automatic release enabling is a separate
product decision. Git tags are the distribution endpoint, with no npm package
or empty Release page. `package.json`'s `0.0.0` remains development metadata.

## Versions of products using the Actions

semantic-release 26.0.1 computes versions from reachable tags and Conventional
Commits. Include/ignore patterns select changes for each release unit:

| Commit | Default version effect |
| --- | --- |
| `feat` | Minor |
| `fix`, `perf` | Patch |
| `!` or a `BREAKING CHANGE` footer | Major |
| Other types, without a breaking change | No release on their own |

All relevant commits since the previous unit tag participate, including
accumulated changes. Source version files remain development metadata; packaging
injects the planned version into the build checkout. No version commit is pushed.

Stable versions are `X.Y.Z`; declared Preview channels use `X.Y.Z-preview.N`.
In standard `channels` mode, main directly plans and delivers Preview; release
pushes create Stable plan tags, and the resulting tag push delivers Stable.
Manual dispatch is read-only. The default `legacy` mode retains previous tag
producer and Apple CI-dispatch behavior until callers migrate. Maintenance
feeds remain in those adapters. Promote/backsync release branches with reviewed
merge commits and CI on the resulting SHA.

A legacy updater may explicitly use `preview_tag_compatibility: "timestamp"`.
Its adapter projects the canonical Preview version into its existing timestamp
tag/asset format and retains `semantic_tag` and `semantic_version` in the
annotation. This preserves installed-client compatibility; it is not a second
version generator. Python/PEP 440 projection is likewise a publisher-adapter concern.

Choose one version/tag owner per unit: use `release` for tag-driven downstream
publication, or the macOS pipeline to tag only after verified signed packages
exist. Do not run both tag producers for the same unit.

See [release flow](release-flow.md) for how version planning and concrete
release Actions compose.
