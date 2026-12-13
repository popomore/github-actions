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
| [`release-npm`](release-npm/action.yml) | Verify and publish a packed npm package. |
| [`release-python`](release-python/action.yml) | Verify and upload wheel/sdist distributions. |
| [`release-image`](release-image/action.yml) | Build/publish an immutable image and its approved image-reference update. |
| [`release-worker`](release-worker/action.yml) | Deploy the configured Cloudflare Worker targets. |

Delivery Actions consume the resolved plan (`plan`) and the source delivery
policy; they never compute another version. See [the planner](docs/release.md),
[delivery contracts](docs/actions/README.md) and [version policy](docs/versioning.md).

## Development

Pin external Action references to reviewed full commit SHAs. Automatic release
switches in this repository remain false. See [development](docs/development.md).

[MIT license](LICENSE).
