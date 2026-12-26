# GitHub Actions

One semantic-release planner/tag writer and concrete delivery Actions for
popomore projects.

## Flow

1. **Plan and tag** — [`release`](release/action.yml) analyzes scoped
   Conventional Commits with semantic-release and records the version and notes
   in an immutable annotated tag.
2. **Resolve** — [`release-source`](release-source/action.yml) re-derives the
   plan from the annotated tag and the source manifest on the tag push.
3. **Deliver** — one concrete Action publishes the built artifacts for that plan.

## Actions

| Action | Operation |
| --- | --- |
| [`pr-title`](pr-title/README.md) | Check the Conventional Commit subject used for a squash merge. |
| [`release`](release/action.yml) | Plan scoped releases and create immutable annotated tags. |
| [`release-source`](release-source/action.yml) | Resolve the plan recorded in an annotated tag. |
| [`release-assets`](release-assets/action.yml) | Publish an exact GitHub Release asset set. |
| [`release-apple`](docs/release-apple.md) | Verify source-bound Apple (macOS / iOS) plans and retain signed bytes for product adapters. |
| [`release-npm`](release-npm/action.yml) | Verify and publish a packed npm package. |
| [`release-python`](release-python/action.yml) | Verify and upload wheel/sdist distributions. |
| [`release-image`](release-image/action.yml) | Build/publish an immutable image and its approved image-reference update. |
| [`release-worker`](release-worker/action.yml) | Deploy the configured Cloudflare Worker targets. |

Delivery Actions consume the resolved plan (`plan`) and the source delivery
policy; they never compute another version. See [the planner](docs/release.md),
[delivery contracts](docs/actions/README.md) and [version policy](docs/versioning.md).

### Package archives

A channel-based npm or Python unit may declare `assets_delivery.stable` or
`assets_delivery.preview` to attach the same build to a GitHub Release.
Pass the original package plan and exact built files to `release-assets`.
The package adapter still owns registry validation and publication. Uploading
archives alone does not establish registry availability.

Image units can also opt into `assets_delivery` for receipts or portable
archives. For a single-platform Docker build, set `portable_archive` to a new
local filename such as `runner.tar` in the image channel policy. Publication
loads the SHA-256 checked archive from that build and checks its source label.
Dry runs stop after the local build. Keep compression and asset selection in
the product workflow.

### Image preflight

Call `release-image` with `preflight-only: 'true'` before Docker setup and
registry login. Repeat the same plan, scope and dry-run mode on the delivery
step. Preflight checks the source and build inputs without running hooks,
Docker or GitOps updates. With `dry-run: 'false'` it also checks the triggering
event, remote identity and presence of the required GitOps token. A verified
preflight receipt does not establish that registry access works.

To require promotion, pass `gitops-scope` as
`{"schema":1,"repository":"example/config","branch":"main","directory":"deploy/cluster/"}`.
The source policy must enable the selected channel and stay within that exact
repository, branch and directory. The scope cannot replace a source target.
For a registry artifact with no configuration update, use `registry-only`.
Omitting the scope retains the existing source-defined behavior.

## Development

Pin external Action references to reviewed full commit SHAs. Automatic release
switches in this repository remain false. See [development](docs/development.md).

[MIT license](LICENSE).

## Check and squash a pull request

Use the [merge Action](merge-pr/action.yml), CLI or package export
`@popomore/github-actions/merge-pr` from a trusted revision. All three call
`run(policy, ['33', '--json'])` and use the public PR title rules. The CLI
requires authenticated `gh`. Save a trusted [v1 policy](merge-pr/schema-v1.json)
as `policy.json`. Required check names must be unique.

```json
{"version":1,"repository":"example/app","approvals":1,"checks":[{"context":"test","integration_id":15368}]}
```

```sh
node merge-pr/cli.mjs policy.json 33 --json
# Only after explicit approval of the reviewed candidate
node merge-pr/cli.mjs policy.json 33 --merge --expected-head "$HEAD_SHA" --expected-base "$BASE_SHA"
```

For a read-only manual workflow, install gh on the runner, pin the Action
to a reviewed commit and grant read access to actions, checks, contents,
pull requests and statuses. Keep this separate from required PR checks.
Never check out the PR head or accept a policy from the PR.

```yaml
- uses: popomore/github-actions/merge-pr@<full-commit-sha>
  with:
    pull-request: ${{ inputs.number }}
    policy: |
      {"version":1,"repository":"example/app","approvals":1,"checks":[{"context":"test","integration_id":15368}]}
```

A blocked check exits nonzero. For writes, use a protected job with manual
approval, contents write access, a default-branch workflow_dispatch event,
`merge: 'true'`, and both reviewed SHAs as `expected-head` and `expected-base`.
The client repeats inspection, submits one squash with a pinned head and
verified title, and checks the resulting commit. Inspect ambiguous failures
manually before any retry. Local locking cannot serialize different runners.
The API cannot atomically pin the base or review state. This client does not
enforce server-side branch protection or verify CODEOWNERS.

### Worker matrices

By default `release-worker` delivers every target in the selected channel together.
For separate jobs, declare `"worker_mode": "named"` alongside the channel's
`workers` array. Each job passes the same original plan and one exact `worker`
name. The source policy supplies the directory, config and environment.
Missing or unknown names fail before deployment. Batch policies reject selectors.
Named jobs produce separate receipts and cannot repeat group lifecycle hooks.
Run shared prerequisites once and require each expected job before reporting
product delivery.
