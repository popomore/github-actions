# Semantic-release flow

There is one standard release flow: **source → semantic plan → build → deliver → accept**.
Main directly delivers Preview; a semantic tag from release delivers Stable.

[Configure the flow](semantic-release.md), including concrete Action selection,
Cargo targets, macOS signing phases, Cloudflare environments and resource hooks.
These are configuration choices within the same flow, not separate platform flows.

See the [stage/channel overview](../release-flow.md) and the separate
[concrete Action interfaces](../actions/README.md).
