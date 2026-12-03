# Release Cloudflare Worker

Entry point: [`release-cloudflare-worker/action.yml`](../../release-cloudflare-worker/action.yml).
Use it to deploy a configured product's Cloudflare Workers. Supply [common inputs](README.md#common-operation-contract)
and the product's locked Wrangler/dependencies. This operation does not install
a different Wrangler version.

Resolved settings select one `directory`/`environment`/optional `config`, or an
ordered `workers` list of named targets. Environments must be explicit and each
matching Preview/Stable target must use different environments. Product builds
must already reflect the selected environment.

The operation runs the locked `pnpm exec wrangler deploy`; dry-run only bundles.
Real deployment requires structured Wrangler version evidence. Targets execute
in order; a later failure preserves earlier operations in a partial receipt.
Wrangler success alone does not establish product business health.

Resources, migrations, bindings, routes, domains and consumer/health hooks are
configured together with the selected Action in the [product flow](../flows/semantic-release.md).
Their actual product logic stays in source-owned scripts.
