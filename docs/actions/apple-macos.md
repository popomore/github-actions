# Apple macOS release phases

Entry point: [`release-apple-macos/action.yml`](../../release-apple-macos/action.yml).
Use one selected plan/build/publish phase through a product adapter. Configure
the three jobs, channel inputs, signing credentials and update destinations in
the [macOS Action configuration](../flows/semantic-release.md#macos-action-configuration).

| Phase | Operation |
| --- | --- |
| plan | Consume the original flow plan and create/recover its immutable signing record. |
| build | Recover the original signed artifacts, or build/verify and retain them once. |
| publish | Verify the plan and byte-identical final packages, authorize the source/tag and call the product publisher. |

The `channels` plan phase requires the common planner's original `plan-file`
and `plan-sha256`; it does not install or run a semantic engine.
Key inputs are `phase`, `source-mode`, `manifest`, `profile`, `source-sha`, plan/
signed artifact names, artifact directory, preview signing policy, product
`settings`/`credentials` and token. The source mode `channels` consumes the common
semantic contract; legacy CI/push adapters retain their existing interface.
Outputs expose release selection, tag, version, channel and tested source.

The product adapter supplies setup/env/build/verify/publish implementation;
its legacy plan hook is skipped in the shared channel mode. Stable requires
Developer ID; Preview follows the product's declared policy. Signed package,
notarization and updater verification occur before final byte hashes are retained.
Existing candidates without their original signed artifacts do not trigger an
uncontrolled signing rebuild. Feed promotion, store submission and installed-app
acceptance remain product operations with independent evidence.

Stable signing checks repository push access before listing draft candidates.
The build token must have that access; an unprovable draft lookup fails before signing.

The public entry point uses the same `release-` prefix as the other Actions.
Older pinned SHAs expose `apple-macos-release`; select `release-apple-macos` when
upgrading the Action reference. The product adapter path
`.github/actions/apple-macos-release` and retained artifact names remain part
of the existing product contract.
