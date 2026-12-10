# Semantic-release flow

A product release has three stages, each owned by one workflow:

| Stage | Trigger | Responsibility |
| --- | --- | --- |
| Plan and tag | push to the unit's `branch`, or explicit `workflow_dispatch` | [`release`](../release/action.yml) scopes Conventional Commits, runs semantic-release and creates the immutable annotated tag that records the plan. Unchanged is a normal outcome. |
| Resolve | push of `refs/tags/<plan.tag>` | The product's `release-source` step re-derives the plan from the annotated tag and the source manifest (`resolveSource`), then the workflow builds the artifacts with the planned version. |
| Deliver | same run, after build | One [delivery Action](actions/README.md) publishes the exact artifacts for that plan and writes a receipt. |

PRs and manual dispatch are read-only planning. The product workflow owns
required checks, concurrency, permissions and credential mapping.

## Channels

A unit without `prerelease` produces stable `X.Y.Z` tags from an explicit
dispatch. A unit with `"prerelease": "preview"` also produces `X.Y.Z-preview.N`
tags automatically on main pushes; both channels carry the same plan shape and
the delivery policy is selected from `unit.delivery.preview` / `unit.delivery.stable`.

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
