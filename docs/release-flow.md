# Semantic-release flow

Set `"flow": "channels"`, `"branch": "main"` and `"prerelease": "preview"`
in a semantic unit. Preserve the product's approved switches.

| Event | Plan and delivery |
| --- | --- |
| main push with `auto_on_main` | Use the workflow token with contents write for the annotated preview identity. Build and deliver in that run from the single `plan` output. A preview tag push is rejected. |
| release push with `auto_on_release` | Use a dedicated tag token to create the stable annotated tag. Do not deliver in the branch run. |
| stable tag push | Fetch full history and release ancestry. Use `release-source` to read the saved plan and pass it to the specific delivery Action. |
| PR or manual planning | Use dry-run without publishing credentials. Writes are rejected. |

On a branch, omit the tag input of `release-source` for a tagless QA plan.
To inspect an annotated preview, use `workflow_dispatch` with `dry-run: 'true'`
and an explicit tag. Fetch the tag and main history. The resolver verifies
the original repository, source manifest and main ancestry, including the
commit time and short hash for timestamp previews. This does not authorize
delivery. Stable channel tags still require release ancestry.

The stable switch defaults to false. The planner returns `release=false`
for an unchanged or disabled batch. A single active unit exposes `plan` and
`channel`. For multiple units select by unit from the JSON array `plans`.
Use the original plan without modifying its fields. An assets unit may declare
an additional `image_delivery` map with its own preview and stable policies.
Both Actions consume the same source identity. A product must explicitly invoke
each Action and verify its receipts.

Existing manifests without `flow` retain their legacy tag and dispatch behavior.

## Configure concrete Actions

The product workflow selects explicit `uses` steps. Unit `type` describes the
chosen operation; it is not an automatic dispatcher. Per-channel `delivery`
settings, resource/consumer hooks, package registries, Cloudflare environments
and runner matrices are configured in the unit manifest and the workflow.

## Git-tag-only distribution

For shared Actions or scripts consumed at a tag or pinned SHA, the immutable tag
is the distribution endpoint: no delivery Action is needed. Consumer pin
adoption remains a separate acceptance decision.

## Compatibility and evidence

Timestamp client compatibility and maintenance feeds stay with their product
adapters; the shared planner only produces semantic tags. Registry uploads,
image-reference commits and Cloudflare deploy operations have their own
receipts. Runtime acceptance needs an observed revision and passing business
checks. Fixture CI does not establish live signing, publication, installation,
platform submission or rollout acceptance.
