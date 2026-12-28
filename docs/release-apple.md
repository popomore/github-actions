# Apple (macOS / iOS) release (`release-apple`)

`release-apple` is a direct delivery Action matching `release-npm`, `release-python`,
`release-image`, `release-worker`, and `release-assets`. Consumer repositories build
their app packages and call `popomore/github-actions/release-apple@<sha>` directly —
**no local `.github/actions/release-apple` adapter is required**.

## Channel Routing (`channel-mode: auto`)

| Platform | Channel | Default Target |
| --- | --- | --- |
| `macos` | `preview` (`*-preview.N`) | `testflight` (`xcrun altool` `.pkg`) |
| `ios` | `preview` (`*-preview.N`) | `testflight` (`xcrun altool` `.ipa`) |
| `ios` | `stable` (`X.Y.Z`) | `app-store` (`xcrun altool` `.ipa`) |
| `macos` | `stable` (`X.Y.Z`) | `github-release` (optional `notarytool` + `stapler`, then `release-assets`) |

Pass `channel-mode: github-release` (with `repository: popomore-org/mokisu-releases` for
private repos) when a macOS product explicitly delivers signed `.dmg` previews to a
GitHub Release repository.

## Usage

```yaml
- uses: popomore/github-actions/release-apple@<full-commit-sha>
  with:
    platform: macos # or ios
    channel-mode: github-release # omit (auto) for TestFlight .pkg/.ipa or stable macOS DMG
    manifest: .release/units/app.json
    tag: ${{ github.event_name == 'push' && github.ref_name || inputs.tag }}
    files: '["dist/App.dmg", "dist/appcast.xml"]'
    dry-run: ${{ github.event_name != 'push' }}
```

The definitive input/output schema is [`release-apple/action.yml`](../release-apple/action.yml).
