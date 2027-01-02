# Open Browser desktop packages

The bundled engine is built from patched Chromium source at 161.0.8217.0 (r1770805). This build is for evaluation. It does not follow the Chrome Stable channel or update itself. Install a newer open-browser build to receive engine fixes. Use a separate profile for evaluation because newer Chromium versions may migrate profile data.

## Install and start

- **macOS.** Download the DMG for Apple Silicon (arm64) or Intel (x64), open it, and drag the app to Applications. Launch `open-browser.app`.
- **Windows x64.** Extract the entire `open-browser-win32-x64.zip` archive and run `open-browser.cmd`. To create a desktop shortcut, run `powershell -NoProfile -ExecutionPolicy Bypass -File .\create-shortcut.ps1` in the extracted directory.
- **Linux x64.** Extract `open-browser-linux-x64.tar.gz` and run `./open-browser` from a graphical desktop session. For a menu entry, run `./node/bin/node install-menu-entry.mjs`. Install the system libraries required by Chromium with the package manager for the target distribution.

On Windows, rerun `create-shortcut.ps1` to update an existing shortcut. The script uses the local .NET Framework C# compiler to build an unsigned `open-browser-launcher.exe` that starts Node without a console window. If compilation fails, the script warns you and creates a minimized Node shortcut, which may briefly show a console. Direct launches via `open-browser.cmd` are unchanged.

On Apple Silicon, use the arm64 package. The Intel build can time out during Chromium startup under Rosetta. If you installed the Intel build on an Apple Silicon Mac, quit it and install the arm64 build without deleting your browser profile.

Both portable packages contain Node, Chromium, the extension and the local service. Recreate the shortcut or menu entry if you move the extracted directory. The portable package includes the Chinese instructions as `README.zh-CN.md`.

Open a new tab for the Agent Console. Create a workspace through the CLI or MCP to open a managed page. Its extension lets you take over, return control and bind credentials. The macOS app also provides a floating control bar.

Use the **Language** selector in the new-tab Agent Console or local web console to choose **Follow system**, **简体中文** or **English**. The selection is saved per profile and is used by later CLI and MCP sessions. OPEN_BROWSER_LOCALE=en or OPEN_BROWSER_LOCALE=zh-CN overrides the saved choice for one process.

## Build and verify

Install Node.js 22 or later, Python 3, curl and tar. Run `npm ci` in the source checkout. `npm run build` selects the host platform. Cross-packaging requires a native test engine plus the target engine directory and manifest copied together from the target machine under `.open-browser/engine/stable/`.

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

## Required Chromium patches

Both macOS architectures require the keychain patch and the [capture clock patch](../desktop/patches/chromium-macos-capture-clock.patch). It requests a temporary timer on the affected compositor while a capture holds a wakeful handle. Tabs can share a compositor. The last release restores the latest display ID.

Windows and Linux x64 use the Aura video capture lock, request a redraw on the first wakeful capture and prevent app suspension for the duration. Verify locked displays separately on each OS. System sleep suspends the browser.

Install the platform toolchain and put `depot_tools` on PATH. Windows requires Visual Studio C++ and the Windows SDK. Use `$env:CHROMIUM_SRC='D:\chromium\src'` in PowerShell. Linux requires build dependencies and a display or Xvfb. Use a separate, fully synced Chromium checkout at `9e1c716984a430f19d25b9f7ba02dc99d01f1a30`. Set `CHROMIUM_SRC` to its `src` root in your shell. The sync commands do not download Chromium or change its revision.

```sh
export CHROMIUM_SRC=/path/to/chromium/src
npm run chromium:hooks
```

This optional setup applies the platform patches immediately and records the path in local Git hooks. Only enable it in a trusted checkout. Subsequent merges and rebases, including pulls that update the checkout, run the freshly pulled sync script. The hooks do not compile or install the app. Use `npm run chromium:hooks -- dev` for the Dev keychain. Use `npm run chromium:hooks -- off` to remove these hooks without reverting source changes.

If you already use custom hooks, use `npm run chromium:pull` to fast-forward Open Browser and sync, or `npm run chromium:sync` to sync alone. Append `-- dev` for Dev. The script skips matching files and updates previously managed files. It stops on a different Chromium revision, staged edits or unrecognized changes in patch targets. A failed hook cannot undo a completed pull. Resolve the conflict and rerun sync.

For a signed Apple Silicon build, put `depot_tools` on PATH. Check `xcrun metal --version` and install the compiler with `xcodebuild -downloadComponent MetalToolchain` if missing. From the Open Browser root run the following commands.

```sh
npm run build:stable
node desktop/package-macos.mjs --arch arm64 --format dmg
```

With `CHROMIUM_SRC` set, builds sync patches, initialize GN, compile and run native tests without requiring hooks. Use `npm run browser:install` to prepare only the engine. With the variable unset only a matching verified cache can be reused. Launch and packaging check the build marker, architecture and binary hashes. Stock Chromium is never downloaded as a fallback. For Dev run `npm run build:dev`. Build profiles sequentially when sharing a Chromium checkout.

Hosted CI checks source and patch rules. Dispatch the workflow from the default branch for full native tests on isolated self-hosted runners labeled `chromium` and the matching matrix target, with `CHROMIUM_SRC` and toolchains configured.

For end-to-end testing, run the resulting Chromium executable in an isolated, windowed Dev profile with `OPEN_BROWSER_BACKGROUND_CAPTURE` unset. Enabling compatibility mode would mask a broken patch. Compare idle CPU and wakeups against the unpatched build. With macOS locked, all displays asleep and the system awake, check for changed pixels across successive screenshots and distinct decoded frames during recording. Overlap a screenshot with recording, then verify recovery after stop, cancellation and tab closure. Check both the timer and the idle-sleep assertion. A passing compositor unit test alone does not establish that new frames reach the capture client.

## macOS signing and release records

The signing script enables Hardened Runtime and a trusted timestamp. Set `OPEN_BROWSER_SIGN_IDENTITY` to the Developer ID name or SHA-1 if needed. For local offline debugging, use `OPEN_BROWSER_CODESIGN_TIMESTAMP=none`. Public releases require the normal timestamp.

Supply notarization credentials through one of the following mechanisms.

1. Set `OPEN_BROWSER_NOTARY_PROFILE` to a keychain profile created with `xcrun notarytool store-credentials`.
2. Supply an App Store Connect key file using `OPEN_BROWSER_NOTARY_KEY` and its ID via `OPEN_BROWSER_NOTARY_KEY_ID`. Team keys also require `OPEN_BROWSER_NOTARY_ISSUER`.
3. Supply `OPEN_BROWSER_NOTARY_APPLE_ID`, `OPEN_BROWSER_NOTARY_TEAM_ID` and an app-specific password in `OPEN_BROWSER_NOTARY_PASSWORD` or in the keychain service `open-browser-notary`.

Use `--zip`, `--dmg`, `OPEN_BROWSER_NOTARY_ZIP` or `OPEN_BROWSER_NOTARY_DMG` for custom artifact paths. Keep the source commit, target architecture, engine and Node versions, checksums, Apple request IDs and verification results with the release. Run `npm run test:all` for the automated suite and check takeover, handback and profile upgrades in a visible browser.

From the checkout, `python3 desktop/archive-release.py snapshot` writes a reproducible source archive and checksum under `dist/`. With the matching desktop archives and checksum files in place, run `python3 desktop/archive-release.py verify` to compare packaged source and write `dist/SHA256SUMS`. The bundle includes third-party notices, a Node license, a package license manifest and Chromium credits at `chrome://credits/`.
