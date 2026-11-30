# Apple macOS release phases

Entry point: [`apple-macos-release/action.yml`](../../apple-macos-release/action.yml).
Use one selected plan/build/publish phase through a product adapter. Configure
the three jobs, channel inputs, signing credentials and update destinations in
the [macOS flow guide](../flows/apple-macos.md).

| Phase | Operation |
| --- | --- |
| plan | Validate source and create/recover the immutable platform plan artifact. |
| build | Recover the original signed artifacts, or build/verify and retain them once. |
| publish | Verify the plan and byte-identical final packages, authorize the source/tag and call the product publisher. |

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
