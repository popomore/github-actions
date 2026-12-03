# Semantic-release flow

A flow is the complete release orchestration. It decides when to release,
calculates one semantic version, configures concrete Actions, connects build
and delivery jobs, and records acceptance. A concrete Action performs the
selected operation; its reference belongs in [Actions](actions/README.md).

| Stage | Flow responsibility |
| --- | --- |
| Source | Select full history, exact source SHA and required product checks. |
| Plan | Scope Conventional Commits and run semantic-release; unchanged is normal. |
| Build | Inject the plan version, choose runners/targets and retain final artifacts. |
| Deliver | Configure and call the concrete Action, including applicable preparation and consumption. |
| Accept | Observe the final artifact/runtime identity and product business checks. |

## Channels

| Channel/event | Flow behavior |
| --- | --- |
| Main push | Plan Preview `X.Y.Z-preview.N`, then build and call the selected Action in the original run. |
| Release branch push | Compute Stable `X.Y.Z` and create its annotated plan tag. |
| Stable tag push | Consume that saved plan, then build and deliver without calculating another version. |

Preview may create its identity tag in the original run. That tag is not another
Preview delivery trigger. PRs/manual dispatch are read-only planning. The flow
owns required checks, concurrency, paused-channel switches, permissions and
credential mapping. Migration does not enable paused channels or change the
product's signing/updater policy.

## Configure concrete Actions in the flow

The product workflow selects explicit `uses` steps. Unit `type` describes the
chosen operation; it is not an automatic dispatcher. Per-channel `delivery`
settings, resource/consumer hooks, package registries, Cloudflare environments
and runner matrices are configured in the flow's source policy.

The [single configuration guide](flows/semantic-release.md) owns the common
triggers, planner and artifact handoff. Its Rust and macOS sections replace only
the corresponding build/delivery operation steps. They add no separate flow or
version owner. Every new Action consumes the original common plan/checksum;
Apple additionally retains its signing/platform record derived from that plan.

A calling workflow that only needs one operation can use its [concrete Action](actions/README.md)
with the already validated plan/policy. It does not need to copy the entire flow.

## Git-tag-only distribution

Git here means **an immutable Git tag is the distribution endpoint**, for example
shared Actions/scripts consumed at a tag or pinned SHA. It does not describe a
package format or runtime deployment. A `type: git` unit uses the flow's planner/
tag writer and omits a concrete publisher. Main creates its Preview identity
tag directly; release creates Stable. The verified tag completes this flow at
the tag writer. Major aliases and consumer pin adoption remain separate
acceptance decisions.

## Compatibility and evidence

The shared planner's default `legacy` API and existing Apple CI/push adapters
remain available until callers migrate; the [legacy Apple reference](compatibility/apple-macos.md)
is kept outside standard flow configuration. Timestamp client compatibility and
maintenance feeds stay with their product adapters. New flow configuration uses
`channels`. Required source/plan and immutable-artifact checks remain in the
concrete Action contracts.

Cloudflare resources, migrations, bindings, routes and domains belong to their
product's flow. K3s platform/application/Secret/DNS/gateway/monitoring/registry
configuration remains one GitOps consumer flow; general configuration uses PRs.
Registry uploads, image-reference commits and Cloudflare deploy operations have
their own receipts. Runtime acceptance needs an observed revision and passing
business checks. Fixture CI does not establish live signing, publication,
installation, platform submission or rollout acceptance.
