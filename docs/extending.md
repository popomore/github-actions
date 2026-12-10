# Extend or build on this project

## Add another publisher

Add a separately named entry point (`release-<kind>/action.yml`) that calls
`release/src/delivery/action.mjs` with its `RELEASE_TYPE`, and extend the
`type` switch in [`delivery/action.mjs`](../release/src/delivery/action.mjs)
with an adapter that takes the resolved plan and source delivery policy. Reuse
`verifyCheckout`, `readUnit`, `verifyRemoteSource` and `artifacts` from
[`contract.mjs`](../release/src/contract.mjs) instead of re-implementing source
or plan checks. A new ecosystem still needs its own validation and immutable
publication implementation.

Product resource and consumer hooks (`prepare`, `consume`, `verify`) are
source-owned scripts selected by the unit's `delivery` policy.

## Reuse the helpers or maintain a fork

Install the repository from an immutable Git/tarball SHA using your committed
lockfile. There is no published npm package. The public module exports are:

| Module | Reusable behavior |
| --- | --- |
| `@popomore/github-actions/release/planner` | `planUnit`, unit validation and scoped commits. |
| `@popomore/github-actions/release/tags` | Source-bound tag creation and branch-tip checks. |
| `@popomore/github-actions/release/contract` | Plan validation, tag/source resolution and remote verification. |

For example, a custom adapter can plan a unit without creating a tag:

```js
import { planUnit } from '@popomore/github-actions/release/planner';

const plan = await planUnit({
  manifestPath: '.release/units/app.json',
  repository: 'example/product',
  preview: false,
});
```

Keep the manifest committed. A fork must update its owner/path/SHA references
and metadata, retain the MIT license, and cover source, channel and
byte-conflict behavior before use.
