# Open Browser desktop packages

## Install and start

- **macOS.** Download the DMG for Apple Silicon (arm64) or Intel (x64), open it, and drag the app to Applications. Launch `open-browser.app`.
- **Windows x64.** Extract the entire `open-browser-win32-x64.zip` archive and run `open-browser.cmd`. To create a desktop shortcut, run `powershell -NoProfile -ExecutionPolicy Bypass -File .\create-shortcut.ps1` in the extracted directory.
- **Linux x64.** Extract `open-browser-linux-x64.tar.gz` and run `./open-browser` from a graphical desktop session. For a menu entry, run `./node/bin/node install-menu-entry.mjs`. Install the system libraries required by Chromium with the package manager for the target distribution.

Both portable packages contain Node, Chromium, the extension and the local service. Recreate the shortcut or menu entry if you move the extracted directory. The portable package includes the Chinese instructions as `README.zh-CN.md`.

Open a new tab for the Agent Console. Create a workspace through the CLI or MCP to open a managed page. Its extension lets you take over, return control and bind credentials. The macOS app also provides a floating control bar.

Use the **Language** selector in the new-tab Agent Console or local web console to choose **Follow system**, **简体中文** or **English**. The selection is saved per profile and is used by later CLI and MCP sessions. OPEN_BROWSER_LOCALE=en or OPEN_BROWSER_LOCALE=zh-CN overrides the saved choice for one process.

## Build and verify

Install Node.js 22 or later, Python 3, curl and tar. Run `npm ci` in the source checkout. `npm run build` selects the host platform. Portable archives can also be built on macOS.

| Target | Command | Output in `dist/` |
| --- | --- | --- |
| macOS arm64, local | `npm run package:macos:arm64` | App, ZIP, DMG and checksums |
| macOS arm64, DMG only | `npm run package:macos:dmg` | `open-browser-macos-arm64.dmg` and checksum |
| macOS x64, local | `npm run package:macos:x64` | Intel app, ZIP, DMG and checksums |
| Windows x64 | `npm run package:windows:x64` | `open-browser-win32-x64.zip` and checksum |
| Linux x64 | `npm run package:linux:x64` | `open-browser-linux-x64.tar.gz` and checksum |

`npm run package:macos` builds the default arm64 app, ZIP and DMG. Use `npm run package:portable:all` for both portable archives or `npm run package:all` for all local package targets. Use `npm run build:dev` or `npm run start:dev` for the development profile in `~/.open-browser/dev`. Stable builds use `npm run build:stable` or `npm start` and store data in `~/.open-browser`. Each profile has a separate browser profile, PID, socket and receipt database.

macOS requires Xcode command line tools and a Developer ID Application certificate. Run `npm run browser:install` before building. Use an arm64 Node process for Apple Silicon and an x64 Node process on Intel, under Rosetta or on an x64 runner for the Intel package. For public releases run `npm run build:release-macos:arm64` and `npm run build:release-macos:x64`. These commands sign and notarize the app, staple its ticket, then sign, notarize and staple the final DMG. Verify both using `npm run release:verify-macos -- dist/open-browser.app` and `npm run release:verify-macos -- dist/open-browser-x64.app`.

Verify the published checksums with `shasum -a 256 -c FILE.sha256` on macOS or Linux, or compare `Get-FileHash FILE -Algorithm SHA256` on Windows. Test the extracted portable bundle on its target system with `./node/bin/node verify.mjs .` or `.\node\node.exe verify.mjs .`. This starts a temporary service and extension, opens a local fixture and reads it through the CLI.

## macOS signing and release records

The signing script enables Hardened Runtime and a trusted timestamp. Set `OPEN_BROWSER_SIGN_IDENTITY` to the Developer ID name or SHA-1 if needed. For local offline debugging, use `OPEN_BROWSER_CODESIGN_TIMESTAMP=none`. Public releases require the normal timestamp.

Supply notarization credentials through one of the following mechanisms.

1. Set `OPEN_BROWSER_NOTARY_PROFILE` to a keychain profile created with `xcrun notarytool store-credentials`.
2. Supply an App Store Connect key file using `OPEN_BROWSER_NOTARY_KEY` and its ID via `OPEN_BROWSER_NOTARY_KEY_ID`. Team keys also require `OPEN_BROWSER_NOTARY_ISSUER`.
3. Supply `OPEN_BROWSER_NOTARY_APPLE_ID`, `OPEN_BROWSER_NOTARY_TEAM_ID` and an app-specific password in `OPEN_BROWSER_NOTARY_PASSWORD` or in the keychain service `open-browser-notary`.

Use `--zip`, `--dmg`, `OPEN_BROWSER_NOTARY_ZIP` or `OPEN_BROWSER_NOTARY_DMG` for custom artifact paths. Keep the source commit, target architecture, engine and Node versions, checksums, Apple request IDs and verification results with the release. Run `npm run test:all` for the automated suite and check takeover, handback and profile upgrades in a visible browser.

From the checkout, `python3 desktop/archive-release.py snapshot` writes a reproducible source archive and checksum under `dist/`. With the matching desktop archives and checksum files in place, run `python3 desktop/archive-release.py verify` to compare packaged source and write `dist/SHA256SUMS`. The bundle includes third-party notices, a Node license, a package license manifest and Chromium credits at `chrome://credits/`.
