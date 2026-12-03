# Run CI and releases on demand

[`change-scope`](../change-scope/action.yml) compares committed Git changes and
reports which CI jobs and release units are eligible. Run it in a read-only
job before installing build dependencies or starting platform runners.

## Declare CI targets

Commit a JSON file such as `.github/change-scope.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/popomore/github-actions/main/change-scope/schema-v1.json",
  "schema": 1,
  "ignore": ["docs/**", "**/*.md"],
  "shared": [".github/workflows/**", "pnpm-lock.yaml"],
  "targets": {
    "web": ["web/**", "packages/ui/**"],
    "desktop": ["desktop/**", "packages/ui/**"]
  }
}
```

The [v1 JSON Schema](../change-scope/schema-v1.json) enables editor validation and
completion. Replace `main` in the URL with the commit SHA used to pin the
Action to use the schema from that revision. Match the filename version to
the configuration version, such as `schema-v1.json` for `"schema": 1`.

List each target's source and dependencies. Shared inputs and changes to the
configuration itself select every CI target. A changed path outside the
declared rules also selects every target unless it matches `ignore`. Patterns
are repository-relative. `*` and `?` match within a path segment, and `**`
can cross directories.

## Use the job outputs

Check out the workflow SHA with `fetch-depth: 0`. Pin the Action to a reviewed
commit SHA. Use `ci-config`, a release manifest (`manifest` or
`manifest-directory`), or both.

```yaml
jobs:
  changes:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      ci: ${{ steps.scope.outputs.ci }}
      release: ${{ steps.scope.outputs.release }}
      exclude-units: ${{ steps.scope.outputs.exclude-units }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: scope
        uses: popomore/github-actions/change-scope@<full-commit-sha>
        with:
          ci-config: .github/change-scope.json
          manifest-directory: .release/units
```

- `ci` is the JSON list of selected target names. An individual job can use
  `contains(fromJSON(needs.changes.outputs.ci), 'web')`. A matrix can consume
  the full JSON array and skip the job when the array is empty.
- `release` is the JSON list of selected unit names. Use it to gate product
  publishers, or run the shared [Release Action](release.md) with the same
  `manifest-directory` and forward `exclude-units`. Start that job only when
  `release` is nonempty. For one manifest, pass the same `manifest` to both
  Actions and omit `exclude-units` in the Release Action.
- A required CI check can use a stable gate that verifies scope succeeded and
  the selected jobs passed. See this repository's
  [CI workflow](../.github/workflows/ci.yml) for an example.

## Event behavior

| Event | CI | Release |
| --- | --- | --- |
| `pull_request` | Compare the PR head with its merge base. | No releases selected. |
| Branch `push` | Compare the previous and new tip. | Select affected units with `auto_on_main: true` on their declared branch. |
| `workflow_dispatch` | Select all configured targets. | Select all supplied units so the workflow can run an explicit plan. |

Renames contribute both paths. If the comparison history is unavailable,
selection expands to all eligible targets. Invalid configuration or a
checkout that differs from the workflow SHA fails selection.

Release routing uses each unit's existing `paths` and `ignore` from the
[release manifest](release.md). It includes changes to the manifest itself
and checks commit paths since the unit's latest reachable canonical channel
tag. This lets a later push recover pending changes from an earlier push.
Unknown release tag formats cause a wider history scan. The semantic planner
still decides whether the selected unit needs a version or tag.

Keep tag-triggered publishers on their specific tag triggers. Continue to use
your existing branch, approval, signing and credential policies for writes.
The [Release tags workflow](../.github/workflows/release.yml) applies the
selector and defaults manual dispatches to a dry run.
