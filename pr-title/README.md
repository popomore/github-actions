# PR title

Run this check independently of build jobs so editing the title reruns just the
metadata check. Pin the Action to a reviewed commit. No checkout, token or
permission to write is needed in a consumer.

```yaml
name: "CI: PR title"
on:
  pull_request:
    types: [opened, edited, reopened, synchronize, ready_for_review]
permissions: {}
jobs:
  pr-title:
    runs-on: ubuntu-latest
    steps:
      - uses: popomore/github-actions/pr-title@<full-commit-sha>
```

Use `type(scope): subject`. Scope and a breaking-change marker before the colon
are optional. Use `feat` for features, `fix` for bug fixes and `perf` for
performance improvements. Maintenance types include `docs`, `test`, `build`,
`ci`, `refactor`, `revert`, `style` and `chore`. A valid title does not
guarantee a release. Path selection and semantic-release still decide that.

A title edit keeps the head SHA. Before a squash merge, validate the current
title again and explicitly use it as the commit subject. The Action reads only
the event snapshot and cannot control merges outside that process.
