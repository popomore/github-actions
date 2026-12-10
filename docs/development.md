# Develop this repository

Use Node **26.13.0** from `.node-version` and pnpm **10.34.9** from
`package.json`:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm test
```

The layout separates entry points from implementation:

```text
release/action.yml                  # Planner / tag-writer entry point
release-*/action.yml                # Explicit delivery entry points
release/src/action.mjs              # Planner CLI
release/src/source.mjs              # Tag-push resolver CLI
release/src/planner.mjs             # Scoped semantic-release planning
release/src/tags.mjs                # Annotated tag creation and branch-tip checks
release/src/contract.mjs            # Plan, source and tag contract shared by every consumer
release/src/delivery/               # Publication adapters, hooks and receipts
release/tests/                      # Regression tests with Git and byte fixtures
```

Develop common behavior in the scripts and keep an Action's parameter schema
in its own entry point. Change exported APIs deliberately and keep callers and
full-SHA references aligned. Submit focused Conventional Commit PRs. CI runs on
Linux and macOS, including a credential-free dry-run of the planner. Tests use
disposable Git repositories, fixture APIs and bytes; they do not publish a
release or deploy a service.

For a new publisher or a fork, see [extension development](extending.md). For
version decisions, see [version policy](versioning.md).
