<h1 align="center"><img src="Docs/assets/open-browser-wordmark.png" width="288" alt="open-browser"></h1>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Run several agents in background tabs and take over the exact page when a task needs you.**

open-browser is an open-source desktop browser for agents. It runs locally and ships with its own Chromium. One agent can sign in and export a report while another checks a form and you keep working in the foreground. The sidebar groups tabs by agent and task. When the task finishes, you choose which result tabs to keep.

[Quick start](#quick-start) · [Try a handoff](#try-a-handoff) · [SDK, CLI and MCP](#sdk-cli-and-mcp) · [Architecture](Docs/Agent浏览器总体架构.md) · [Privacy](Docs/open-browser隐私与开源审计.md) · [Contributing](CONTRIBUTING.md) · [Links](#links)

![open-browser product overview showing parallel agent workspaces and a user taking control of a page](Docs/assets/open-browser-cover-en.png)

## What you can do

- **Run tasks in parallel.** Workspaces progress independently and actions on each page stay in order. The service keeps same-page actions ordered while independent workspaces run concurrently. Use `npm run test:unit` and `npm run test:contract` to reproduce the local regression suites.
- **Use an existing signed-in tab.** Every connected agent in the desktop profile can list ordinary HTTP(S) tabs by title and origin with `listOrdinaryTabs`. Use `moveTabToWorkspace` with the returned `tabId` and an empty private workspace to control the original page. The sidebar’s **Give to Agent** menu also lets you choose an empty task or enter a name to create one. On restart the app reconnects only the verified original tab. Ending the task leaves it open and discoverable again. Use a separate profile for private browsing.
- **Share a live task with an agent.** Take over one tab during sign-in while the agent continues in other tabs, complete the form in place and hand the same tab back with its session intact. For routine sign-ins, bind a credential to the workspace and site so the agent can fill it by reference. [Workspace and handoff guide](Docs/控制台分组与接管方案.md)
- **Keep Agent input visibly exclusive.** While the Agent controls a tab, that tab rejects human input and shows the existing task border and action cursor. Each Agent action opens a scoped dispatch window, then the page locks again. Use **Take over** to edit the page yourself and **Return to agent** to resume.
- **Pause safely for site verification.** When a site returns a recognized security challenge, the workspace stops Agent actions and shows **Human verification required**. Complete verification in the same tab. After a temporary verification handoff, a successful result page can return to the agent automatically if you leave it idle. If you took control yourself, use **Return to agent** when ready. Ordinary tabs stay under your control. See [Google’s unusual traffic guidance](https://support.google.com/websearch/answer/86640?hl=en). open-browser does not hide automation signals or bypass the challenge.
- **See the work without another dashboard window.** Every new tab opens the local Agent console with active workspaces, agent names, current status and recent operation records. The native task bar keeps only takeover and a one-click **Finish** action.
- **Delegate only the access a task needs.** Grant read access to an agent that checks results and control access to one that fills forms. Managed tabs have a list of permitted origins. Agents with task read access can capture masked screenshots on those origins without a separate prompt. [API types](Docs/open-browser-api.d.ts)
- **Find out what happened after a disconnect.** The local service keeps the workspace alive when the CLI exits. Look up the receipt by operation ID. If submission is uncertain, check the site's result before retrying. [Evaluation guide](Docs/open-browser任务评测指南.md)
- **Read delivered results in bounded chunks.** A kept download receives a local manifest and can be read through `readOutput` in 64 KiB chunks. The manifest expires after 24 hours and stays on the local machine.

## Quick start

The desktop controls, extension, CLI, Skill guide and MCP tool descriptions support English and Simplified Chinese. Choose **Language** in the new-tab Agent Console or the local web console. **Follow system** uses the system language and falls back to English. Choosing **English** or **简体中文** switches the open controls immediately and saves the choice for this profile, including future CLI and MCP sessions. Setting `OPEN_BROWSER_LOCALE=en` or `OPEN_BROWSER_LOCALE=zh-CN` at launch overrides the preference for that process. For example, run `OPEN_BROWSER_LOCALE=zh-CN node cli.mjs skill` to read the Chinese guide.

For source development, install Node.js 22.23.5 or later and prepare the pinned Chromium checkout, native toolchain and depot_tools as described in the [build guide](Docs/desktop-packages.md). Run these commands in the repository root. Desktop packages already include the patched engine.

```sh
npm ci
export CHROMIUM_SRC=/path/to/chromium/src
npm run browser:install
```

To try the control API, run the integration test. It starts a temporary local service and test site, creates a workspace through the CLI and reads the same page through MCP.

```sh
node --test service.integration.test.mjs
```

To open the stable desktop browser, run `npm start`. Use `npm run start:dev` for an isolated development build with separate state, PID, socket, receipts and macOS app identity. The first macOS desktop build requires Xcode command line tools and a Developer ID Application certificate. If you already have a build, open `dist/open-browser.app`. For public GitHub DMG and ZIP releases, set a notarytool profile or CI credentials and run `npm run build:release-macos:arm64` or `npm run build:release-macos:x64`, then run `npm run release:verify-macos`. Windows and Linux support running from source and x64 portable builds. For a headless service, run `node service.mjs --headless`. [Platform prerequisites and packaging](Docs/desktop-packages.md)

**Stable from source on macOS.** Run `npm run stable:source`. The launcher requires the current capture clock patch. It looks for a matching signed installation, then the Stable bundle in `dist`, and otherwise rebuilds using the verified cache or the checkout in `CHROMIUM_SRC`. It checks the patch marker, architecture, digests and signature before launch. Quit the old instance before switching to keep using the Stable profile. Run `npm run package:macos` to generate the app, ZIP and DMG.

**Local Stable on macOS.** With the patched engine ready, run `npm run build:stable:local` to build with macOS ad hoc signing without a Developer ID. Quit the previous instance and run `npm run stable:local` (equivalent to `npm run stable:source -- --local`). The launcher verifies the app, engine and local build receipt. Keep the arm64 app at `dist/open-browser-local.app` and leave the repository's `.open-browser` directory in place. This build is for local use only. It keeps the existing Stable profile across launches. New profiles use a mock keychain and lack system Keychain protection for cookies. Profiles that already use the system Keychain require the Developer ID signed build.

**Precompile the Stable source launcher.** macOS Stable builds run preflight checks and cache the native launcher. To force a fresh check and compile while an existing instance is running, use `npm run stable:source -- --prepare` or `npm run stable:source -- --local --prepare` for Local Stable. Preparation leaves the running service and windows alone. Changes to the source, dependencies or runtime trigger preparation on the next cold start. Every launch still verifies the engine and its signature, and checks the cached launcher digest before executing it.

Use `npm run stable:source -- --local --background` to start Local Stable without raising a running instance. On cold start Chromium can still restore saved windows and tabs. If the initial connection to a newly launched Chromium fails, the service retries the handshake up to twice within the original deadline. Quitting the browser stops the service without restarting it.

**Manual browsing from macOS Stable source.** With the signed Stable engine installed, run `npm run stable:manual`. This window runs without remote debugging or the agent extension. Its session stays in `~/.open-browser/manual-browser-profile/` and is unavailable to agent windows.

**Manual browsing in macOS Dev.** Hold Option while launching Dev from Finder, or run `open -n ~/Applications/open-browser-dev.app --args --manual` if installed there. This starts a regular Chromium window without the agent service or control extension. It keeps its own cookies and history under `~/.open-browser/dev/manual-browser-profile/`. You cannot assign these tabs to agents. Launch Dev normally for agent tasks. Site verification may still be required.

The default Agent mode controls Chromium through native CDP. It connects directly through `DevToolsActivePort`, and the native driver owns semantic observation, form actions, visual capture and input, target recovery and lifecycle events. `native-browser-host.mjs` starts Chromium and owns the protocol session directly.

Pages implemented as a pure Canvas need a page-owned `globalThis.__openBrowserCanvasSnapshot` bridge for semantic nodes and messages. Without that bridge, Open Browser reports the DOM fallback when supported markup exists, or an explicit unsupported status with masked screenshots and visual input.

## Try a handoff

1. Use the CLI or SDK to open a local test page that requires a credential. The task appears in the browser's native Agent group and in the new-tab console.
2. Select the waiting page and choose **Take over** in the bottom bar or extension. Complete the form in the original tab, then choose **Return to agent**.
3. The Agent observes the current document again and continues with the existing session. The one-click **Finish** action closes the active task group while keeping any result tabs you selected.

## Privacy and accounts

- open-browser uses a dedicated profile separate from personal Chrome. Ordinary desktop tabs and workspaces in the same profile can share same-site cookies. Use separate `OPEN_BROWSER_PROFILE` values for separate accounts.
- The default `strict` configuration reduces Chromium background services. New local tasks without origin lists can navigate across HTTP(S) sites, including redirects. An assigned tab stays in that tab. Visiting a site does not grant new cross-origin frame, credential or file permissions. Paired clients retain the initial site restriction for their own tasks. Ordinary tabs follow Chromium's own network settings.
- Site credentials are kept in service memory and scoped to a workspace and origin. Observations redact bound credentials and common token formats. Visible business data may still reach the agent. The client controls what it forwards to its model.
- The default configuration includes no product telemetry, ad scripts or remote account service. Inspect the running configuration with `echo '{"method":"capabilities"}' | node cli.mjs activity` and use `node benchmarks/privacy-audit.mjs` to inspect a loopback task. Chromium may contact built-in services during startup. [Privacy and open-source audit](Docs/open-browser隐私与开源审计.md)

## SDK, CLI and MCP

The CLI and MCP server use the same SDK to call the local API. Native CDP owns the observation, input, page lifecycle and operation receipt path for both clients.
Every new workspace must include a clear `name` task label. The label appears in the Agent console, native sidebar and browser tab group.

The scoped npm package exposes the same implementation through separate entry points. Install it with `npm install @seekskyworld/open-browser`. Run `open-browser` for CLI calls, configure `open-browser-mcp` as an MCP stdio server, or run `open-browser-mcp-http` for an authenticated loopback MCP endpoint. JavaScript clients can import `OpenBrowserClient` from `@seekskyworld/open-browser`.

Agents using the [open-browser Skill](skills/open-browser/SKILL.md) call the CLI through `skills/open-browser/scripts/open-browser`. The launcher starts the local app or portable service if needed. It retries once when the service could not accept the request. If a write loses its reply, the launcher returns `RESPONSE_LOST`. Check the workspace or operation receipt before submitting again. Set `OPEN_BROWSER_AUTOSTART=0` to require an already running service. Start the app manually or run `npm start` when you want to open the desktop window before creating a task. Pass method arguments as JSON on standard input. Use `node cli.mjs --help` to list methods. Run `open-browser skill` to print the platform-matched guide without starting the service.

The optional `open-browser-mcp-http` command binds only to loopback, uses the profile token as Bearer authentication, and serves `/mcp` for clients that require URL-based MCP configuration. Set `OPEN_BROWSER_MCP_HTTP_PORT` to choose a port.

At service startup and on the first Skill call, open-browser detects existing Skill directories for Codex, Claude Code, Cursor, Windsurf, Gemini CLI, Cline, Roo Code and OpenCode. It creates an `open-browser` relative symlink in each detected directory, preserving user files and unrelated links. Windows uses a directory junction when the account lacks permission to create symbolic links. Skill calls reuse a successful scan for ten minutes. Newly installed agents are discovered on the next service start or the first call after the cache expires. Run `node skill-links.mjs` from the package directory for an immediate scan. Windsurf's standard `~/.codeium/windsurf/skills` directory and its legacy `~/.windsurf/skills` directory are both supported. Set `OPEN_BROWSER_AUTO_INSTALL_SKILLS=0` to disable this behavior. Add agent-specific Skill directories with the `OPEN_BROWSER_AGENT_SKILL_DIRS` path-list variable.

For one explicit URL, an agent can use one `open` call to create a workspace and open the page. This shortcut keeps Chromium's normal page network so cross-origin CSS, scripts, fonts and images render normally. Observation and actions remain bound to the target workspace and origin. For strict network isolation on new managed pages, use `createWorkspace` with a nonempty `allowedOrigins` list and optional `resourceOrigins` for passive resources.

```sh
printf '%s\n' '{"url":"https://example.org","name":"Page check"}' | node cli.mjs open
```

Contract v3 has seven tools and 34 operations. Upgrade the SDK, CLI, MCP and service together. Pass `name` to `open` for a new task or `workspaceId` to add a page. Use `workspace` with `getWorkspace` to list tasks or pass an ID for details. Use `act` with observed actions, `observeBefore:true` for a fresh observation, or an origin-bound `workflow`. Reuse the same `operationId` on retries. Under `activity`, `getOperation` includes diagnostics on failure and `listEvents` accepts `cursorOnly:true` for the current cursor.

With a current observation, send the page handle, `documentId`, `controlGeneration`, a unique `operationId`, `actions` and `waitMs:3000` to `act`. Read the receipt immediately. If still queued or running, use `activity` with `getOperation`. Send only `{"describe":"wait"}` or `{"describe":"spatial"}` to `act` for a single action schema, `{"describe":"workflow"}` for the workflow request or `{"describe":"all"}` for every execution form. [See examples](skills/open-browser/references/operations.en.md).

For continuous tasks, run `open-browser session` and send one JSON request per line with `id`, `method` and `params`. The session reuses one Node client and local connection to avoid process startup on every action.

For multi-step work, use the full SDK lifecycle.

```sh
node --input-type=module <<'JS'
import { OpenBrowserClient } from './sdk.mjs';
const api = new OpenBrowserClient();
const { workspaceId } = await api.workspace({method:'createWorkspace', params:{name: 'SDK example'}});
try {
  const page = await api.open({workspaceId, url:'https://example.org'});
  console.log((await api.observe(page)).text);
} finally {
  await api.workspace({method:'closeWorkspace', params:{workspaceId}});
  api.close();
}
JS
```

For known targets use `name` or `locator` directly. To explore, use `api.observe({...page, brief:true})` for ranked controls, alerts and named areas. Pass an area name as `area` to inspect it. Select a control, follow `nextCursor`, or choose details from `overview.expand`. For a dialog, `expand:["geometry","background"]` adds control positions and read-only context. Screenshots are optional.

For a masked screenshot use `page` with `captureVisual`. [recordVisual](skills/open-browser/references/operations.en.md#tab-recording) saves an MP4 with audio from the controlled tab. Set `audio: false` at start for silent video. Visual masking does not redact audio. By default macOS keeps Chromium’s native refresh and background throttling. Recording temporarily prevents idle system sleep. The patched engine temporarily switches the compositor clock during wakeful capture and restores it after the last capture. For compatibility diagnostics only, set `OPEN_BROWSER_BACKGROUND_CAPTURE=1` before a full restart. This opt-in mode selects a bounded timer across the browser and turns off speculative pre-rendering of browser UI. It may affect power use outside capture. Unset it and restart to restore defaults. The system must remain awake.

All clients use the same seven tools. Call `open`, `observe` and `act` directly. For `workspace`, `page`, `files` and `activity`, specify the operation in `method`. Send `{"method":"listDownloads","params":{"workspaceId":"…"}}` to `files` to list downloads or `{"method":"listDownloads","describe":true}` to inspect its schema. A CLI session accepts `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`.

MCP uses stdio. The example below assumes the app is installed in `/Applications`. Replace both paths with the absolute path to a local build when needed.

```json
{
  "mcpServers": {
    "open-browser": {
      "command": "/Applications/open-browser.app/Contents/Resources/node/bin/node",
      "args": ["/Applications/open-browser.app/Contents/Resources/app/mcp.mjs"]
    }
  }
}
```

Client tokens live under `~/.open-browser/`. Clients connect over a Unix socket or a Windows named pipe. Results handed to an external agent are processed according to that client’s model provider. Managed tabs restrict WebSockets, workers and scripted popups. Third-party sign-ins may require a handoff. [API types](Docs/open-browser-api.d.ts) · [Architecture](Docs/Agent浏览器总体架构.md)

<details>
<summary>Existing profiles, macOS Keychain and privacy settings</summary>

The default desktop profile lives at `~/.open-browser/open-browser-profile-v2/` on macOS and `~/.open-browser/open-browser-profile/` on Windows and Linux. New macOS desktop profiles use the system Keychain, with separate items for Stable (`open-browser Keychain`) and Dev (`open-browser Dev Safe`). Unmarked profiles created by the previous native launcher retain its mock keychain mode. Switching modes can make existing cookies unreadable. When backing up or moving a profile, preserve the entire directory, including hidden files, and the original keychain. Builders can select a signing identity with `OPEN_BROWSER_SIGN_IDENTITY`. macOS release credentials are read from `OPEN_BROWSER_NOTARY_PROFILE` or CI-provided API Key and Apple ID variables. [Build check](desktop/brand-keychain.py)

</details>

### Read tables, lists, articles and forms

Call `observe` with the page handle and `extract:{"mode":"table"}`. You can also use `list`, `article` or `form`. Use `scope:"background"` to read behind a dialog. To resume, combine `data.next` with the original mode, scope and index. For batches, use `act` with workflow version 2. Check `pages` and `stopReason`, then call `files` with `exportDataset` before the receipt expires.

The default active scope prefers dialogs. Background excludes the dialog. The `all` scope searches the document in order. Zero-based index selects one visible table, ul/ol, article/main or form. Ordinary field values, business codes and simple URL routes are preserved. Password fields, stored credentials and explicitly private regions remain protected.

Each chunk holds at most 100 rows, 4000 cells and 24000 characters. Replace the previous position with next. Missing column and offset default to zero. Concatenate split cells in order. Start over after a page change.

```json
{"kind":"paginate","extract":{"mode":"table","index":0},"next":{"role":"button","name":"Next"},"maxPages":5}
```

Use the example as the final step. Version 2 supports fill, select and setChecked. Paging accepts 2–10 pages per batch and up to 32 expanded steps. Resume the current page on truncated. On unconfirmed, verify the next page before continuing. Prior pages remain available.

Before the live receipt expires, call files → exportDataset with workspaceId, pageId, the original act operationId and format (json or csv). Use output.id with readOutput. JSON retains page and row structure. CSV prepends a page number and prefixes formula-like text with an apostrophe. Only collected data is exported.

## Results, profiles and client permissions

Use the **End** control in the floating bar or the extension's workspace panel when the task is complete. The service preserves the current document and its form state while keeping selected result tabs. Its existing sandbox remains in effect until the next navigation. Agents call `finishWorkspace` once the task is complete. Tab selection and individual actions leave the task group active. Receipt history remains available after restart. Chromium's session settings determine which tabs reopen.

To use two accounts concurrently, run each command in its own terminal and use the matching profile name in its clients. Names support up to 48 lowercase letters, digits, underscores and hyphens.

```sh
OPEN_BROWSER_PROFILE=work node service.mjs --chromium
OPEN_BROWSER_PROFILE=personal node service.mjs --chromium
```

A local administrator can pair a client and give it the resulting token file. Replace the placeholder IDs below with the paired principal and target workspace. Processes with file access under the same OS account can read each other's tokens. Use separate OS accounts when that boundary matters.

```sh
printf '%s\n' '{"name":"Reviewer","tokenFile":"/tmp/open-browser-reviewer.token"}' | node cli.mjs admin.pair
echo '{"method":"getWorkspace"}' | OPEN_BROWSER_CLIENT_TOKEN_FILE=/tmp/open-browser-reviewer.token node cli.mjs workspace
printf '%s\n' '{"principalId":"CLIENT_ID","workspaceId":"WORKSPACE_ID","permission":"read"}' | node cli.mjs admin.grant
printf '%s\n' '{"principalId":"CLIENT_ID","workspaceId":"WORKSPACE_ID"}' | node cli.mjs admin.revoke
```

Downloads started in agent mode on allowed origins are automatically delivered to the task. Clients with task read access can read the outputs. Select files or a folder in the extension once to share those files with the task on the displayed origin. You can revoke them in the panel.

A `read` grant permits observation and masked screenshots while the agent has the page. A `control` grant also permits actions. Revoking delegated control hands an active task back to the user. List paired clients with `admin.list` or invalidate a token with `admin.revokeClient`. Receipts and events have a seven-day retention period. Use `admin.clearHistory` with a finished workspace ID to clear its history and grants. Use `listEvents` to export diagnostic events by cursor.

The workspace panel can grant an origin for the current task after a blocked request. Permission for a passive resource and permission to navigate to its origin are separate. After granting navigation, retry the original action. [Agent Skill](skills/open-browser/SKILL.md)

### Scheduling and permissions

Inspect active slots, queue depth and cumulative wait and execution time with `node cli.mjs admin.scheduler`. The default concurrency is four. The service admits up to 128 in-flight requests per workspace and 512 in total. Configure `OPEN_BROWSER_LOW_MEMORY_MIB` to reduce concurrency under memory pressure or set it to zero for a fixed limit.

The Skill covers masked screenshots and spatial input. [Agent Skill](skills/open-browser/SKILL.md) · [Hosted deployment](hosted/README.md)

## Contributing

A useful first contribution is a reproducible page fixture. For example, put a Save button on each of two order rows, ask the agent to edit one order and check which row the site actually received. Existing tests cover duplicate controls, file uploads, sign-in and handoff. [Contributor guide](CONTRIBUTING.md) · [Evaluation guide](Docs/open-browser任务评测指南.md)

Run `npm run test:unit` for the fast local suite and `npm run test:all` before merging. Run `npm run build:verify` to validate versions and produce a desktop build. `npm run clean` removes generated `dist` and local engine caches. Report security and privacy issues privately. [Security policy](SECURITY.md)

open-browser code is licensed under Apache 2.0. Bundled Chromium, Node.js and other components carry their respective licenses. [License](LICENSE) · [Third-party notices](Docs/THIRD-PARTY-NOTICES.md)

## Links

<a href="Docs/assets/open-browser-logo.png"><img src="Docs/assets/open-browser-logo.png" width="48" alt="open-browser"></a>

- [Linux DO community](https://linux.do/)
- [Workspace architecture](Docs/Agent浏览器总体架构.md) · [Privacy audit](Docs/open-browser隐私与开源审计.md)
- Download the [dragon icon](Docs/assets/open-browser-logo.png) or the [horizontal wordmark](Docs/assets/open-browser-wordmark.png).
