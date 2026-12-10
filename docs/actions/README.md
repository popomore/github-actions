# Delivery Action contracts

Every delivery Action ([assets](assets.md), [npm](npm.md), [python](python.md),
[image](image.md), [Cloudflare Worker](cloudflare-worker.md)) is a thin
composite around [`release/src/delivery/action.mjs`](../../release/src/delivery/action.mjs)
and shares one contract.

## Inputs

| Input | Purpose |
| --- | --- |
| `plan` | JSON release plan resolved from the annotated tag by the source step. Required. |
| `dry-run` | Validate without remote writes or resource hooks; default `true`. |
| `token` | Credential for the distribution target (GitHub Release, npm, PyPI, registry). |
| `source-token` | Source-repository credential for provenance; defaults to `github.token`. |
| `files` | Optional JSON list of exact built paths; defaults to the source delivery policy's `files`. |
| `receipt-file` | Optional output receipt path. |

`release-image` additionally accepts `gitops-token` for source-approved GitOps updates.

## What the Action verifies before any write

1. `plan` is a valid plan and its `type` matches the Action.
2. `GITHUB_SHA` equals `plan.source_sha` and the workspace manifest bytes hash to
   `plan.manifest_sha`. No local `HEAD` ref is trusted, so shallow and sparse
   checkouts are accepted.
3. The plan identity matches the manifest committed at `plan.source_sha`
   (`readUnit`).
4. In a real run: the event is the `refs/tags/<plan.tag>` push and the remote tag
   object still points at `plan.source_sha` with the same plan.

## Outputs

| Output | Purpose |
| --- | --- |
| `status` | `verified`, `published`, `deployed`, `partial` or `failed`. Runtime acceptance is separate. |
| `receipt` | Delivery evidence receipt file. |

The receipt is written for every attempt, including failures, so a retry can
distinguish "nothing was written" from "a remote write may have applied".
