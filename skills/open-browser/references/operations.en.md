# Operations and permissions

## Calling methods

Local Chromium uses native CDP. SDK, CLI, MCP and service share seven tools. Call `open`, `observe` and `act` directly. Use `workspace` for tabs and tasks, `page` for canvas data, dialogs, screenshots and recordings, `files` for transfers and `activity` for capabilities, events and receipts. Send one JSON line per CLI session request, e.g. `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`. Keep the same profile and identity. Use `--schema` for groups and send `{"method":"getWorkspace","describe":true}` to `workspace` for parameters.

- **User tab** — run `listOrdinaryTabs` in the desktop profile. Match the requested title and origin. If ambiguous, clarify. Call `createWorkspace` with a name, then `moveTabToWorkspace` with `workspaceId` and the listed `tabId`. Use the returned page handle. Re-list after navigation. For manual assignment, users can name a new task or choose an empty one via **Give to Agent**. Find the new task in `getWorkspace` or use `waitForEvent` with `kind:"page_bound"` and the saved task cursor.

## Act with an observed page

Replace the handles and ref with those from the current observation. This is the MCP argument object. In a CLI session wrap it as the params of method act.

```json
{"workspaceId":"w","pageId":"p","documentId":"d","controlGeneration":"g","operationId":"save-1","actions":[{"kind":"click","ref":"r1"},{"kind":"wait","text":"Saved"}],"observeAfter":"delta","waitMs":3000}
```

Read the receipt directly. When using `observeBefore:true`, omit documentId and controlGeneration and read `{observation,receipt}`. A workflow requires both IDs and replaces actions and observeAfter. Each form accepts waitMs (1–10000). It limits waiting for the response only. If queued or running, send `{"method":"getOperation","params":{"workspaceId":"w","operationId":"save-1","waitMs":5000}}` to activity. Never repeat a write just because a wait elapsed.

Send only `{"describe":"spatial"}` or `{"describe":"wait"}` to act for one actions[] item, `{"describe":"workflow"}` for the complete workflow request or `{"describe":"all"}` for all execution forms. These lookups run locally without starting Chromium.

## Page ownership and input

In agent mode, the managed page blocks human pointer, touch and keyboard input. The service opens a short dispatch window for each action and locks the page again afterward. The address bar, tabs and workspace bar stay available. Use the toolbar to take over, or click **Take over** at the bottom of the page on macOS. Manual takeover applies only to the selected tab. Check each page’s `mode` in `getWorkspace` and continue on other agent-controlled tabs. After **Hand back to agent**, call `reattachPage` for a fresh observation.

The desktop default is `fallback`, which captures input on the managed page. Read `getWorkspace.security.inputGuard` to identify the guard. The `native` guard requires a patched Chromium build. Both guard modes use the same native CDP driver.

New local tasks without origin lists can follow HTTP(S) links and redirects across sites. Set `allowedOrigins` to restrict navigation. In a single-tab task, reuse the assigned tab with `open` and the latest page and document handles. Other tabs stay outside the task. The original tab stays open at finish. Call `previewFinish` to inspect `keptPageIds` and `closedPageIds`, then pass the same selection and `previewId` to `finishWorkspace`. If the service reports `finish_preview_changed`, preview the current selection again.

The macOS desktop app groups task pages in native Chromium tab groups. Workspaces in the same application profile share sign-in state for the same site. Check the account shown on the page. Use the page handles belonging to the task. For a sign-in popup, find the child by `openerPageId` and `openedByOperationId`. Script workers follow the managed-page policy.

Supply `agentName` or set `OPEN_BROWSER_AGENT_NAME` to identify the creator. MCP uses the client's handshake title or name. CLI and SDK recognize a Codex session, otherwise they display CLI and SDK respectively. The service verifies access separately. To use distinct site accounts, set the same `OPEN_BROWSER_PROFILE` on each matching service and client. Each profile has its own Chromium data, service and receipts. Use `profileId` when creating a workspace to verify the selected profile, or use `new OpenBrowserClient({profileId:'work'})` to connect to that running instance. A paired client selects its token with `OPEN_BROWSER_CLIENT_TOKEN_FILE`. See the repository README for pairing, delegation and revocation.

## Controls, waits and receipts

Use `listConsole` with a page handle to read up to 100 redacted console entries from the current document. Entries include `type`, bounded `text` and `args`, source `location`, `documentId` and a numeric `nextCursor`. Uncaught JavaScript exceptions are reported as `type: "error"`. Entries from frame origins outside the workspace allowlist are dropped. Continue with `after: nextCursor` when the result is truncated. Navigation clears the current-document entries, and entries do not include credential values or URL fragments.

- Locate a control with `observe.locator`, for example `{"role":"button","name":"Save","within":{"role":"region","name":"Order B"}}`. Only `match.status:"unique"` returns an actionable ref. For multiple matches, inspect the containers in `match.candidates` and narrow the locator. A modal’s title and bounds appear in `foreground`. The actionable controls belong to that foreground.
- For `select`, use the combobox ref and an option value from the current observation. Controls can expose `checked`, `pressed`, `expanded` and `selected`. The first two can be `"mixed"`. Send `{"kind":"setChecked","ref":"…","checked":true}` to request a specific state and read it back from the observation or `delta.changed`.
- A wait can match visible `text`, a full `url`, or an `element:{role,name}` with expected control state. Use `absent:{role,name}` to wait for a control to disappear. Per-step `timeoutMs` is 1–10000 ms. The top-level operation budget is 1–60000 ms including queue time. Batch a click and its expected outcome. For navigation use `{"kind":"wait","navigation":"commit","timeoutMs":3000}` and check `navigation` for `document_committed`, `same_document` or `not_committed`. After a dispatched submission times out, check the site and receipt before retrying.
- Request `observeAfter:"full"` for an observation or `"delta"` for changed text and controls. A new document or baseline can yield a full observation. Observe again after a generation change or when reading a historical receipt. Use `includeFrames:true` for visible first-level frame text on approved origins. Use `frameControls:true` for `frames[].elements[].ref` and observe again if the frame reloads.
- Use a known name or exact locator directly. To explore, `brief:true` samples up to 512 controls, promotes distinct actions and named regions, and returns 12 controls and 480 characters by default. Check `overview.alerts`, `dialogOverflow`, `hasFrames` and `areas` (up to eight groups). Counts describe the scanned controls. `partial:true` indicates a scan or group limit. Continue by cursor or inspect one group with `{"area":"Billing","brief":true}`. For many distinct controls with no useful grouping, request a larger batch (up to `limit:180`) on a fresh observation instead of repeatedly paging. Identical group names are combined. Check for a unique match before acting.
- For a fresh observation and a delta, call `act` with the same filters, `observeBefore:true` and `observeAfter:"delta"`. Check changed alerts, layer and control state. For exports append `{"kind":"wait","download":{"state":"kept","filename":"report.csv"},"timeoutMs":5000}` as the last action. Omit filename if unknown. Read `receipt.download.outputId` to check file contents. On timeout inspect downloads before any retry.
- Brief deltas compare up to 8000 characters and return a short excerpt near the change. If `textPartial:true`, verify the target separately.
- Combine entries in `overview.expand` as needed. For example, `{"name":"Export","expand":["geometry","background"]}` returns matching foreground controls with bounds, a center hit test, viewport and scroll information, plus a read-only background excerpt (up to 1200 characters, no refs). In brief mode, add `"options"` to inspect a select menu’s choices. Request `"screenshot"` for a masked frame in the same call. MCP delivers the image separately. If `screenshotError` is present, use the text and controls.
- If `truncated:true`, pass the returned `nextCursor` as `cursor` with the same page handle. Use `name` for substring matching, `region:{x,y,width,height}` for a viewport CSS-pixel region, and `limit` from 1 to 180. Restart observation after `stale_cursor`. For `inspect_before_retry`, check the site outcome first.
- For `target_obscured`, check whether the obstacle is the intended dialog. Narrow the locator to the foreground dialog and inspect `geometry` before acting. Scroll inside the dialog with a `spatial` scroll, then capture a fresh frame. Stop scrolling if the view stops changing. Click only a clearly visible, verified target. For exports, check the download event or `listDownloads` before retrying. A completed click alone cannot confirm the export.
- Use `capabilities` for the running service's methods and limits, and `--schema` for the CLI schema. `getOperation` includes a redacted `diagnostic` on failure. Use `diagnostic:true` for other states. It includes the completed step count, dispatch status, failure class and a next action. The workspace panel can export a redacted error log. For `check_site_result`, check the actual site result.

## Canvases and pixels

When `observe.canvas` is present, call `canvasSnapshot` first. Its optional `surfaces` list gives visible canvas labels and CSS bounds. If semantics are unavailable, use `captureVisual` when `fallback.visualStatus` is `available`. A surface is not a control ref.

`canvasSnapshot` reads rendered React Flow nodes and edges, marked-up chat messages and download labels. Compare `snapshotVersion` after an action. Content or control generation changes the version. If the adapter reports `unsupported`, use ordinary observations or masked screenshots.

A site can expose `globalThis.__openBrowserCanvasSnapshot` on the managed page and return `{version,snapshotVersion,nodes,edges,messages,attachments}`. Open Browser validates the origin and bounds every field and list before returning `adapter: "open-browser-canvas-bridge"`. A pure Canvas page such as Godot has no browser accessibility tree, so Open Browser does not invent button or text semantics. `semanticStatus: "unsupported"` directs the caller to `captureVisual` with `liveCanvas:true`, or to add this site-owned bridge.

PDF viewer pages expose `observation.document` so an empty text result is diagnosable. `status:loading` means wait briefly and observe again. `status:unsupported` means Chromium's viewer has no semantic text adapter, so use the page's download flow and `listDownloads`/`readOutput`. `nextAction` is the bounded next step. Native PDF text extraction and OCR remain explicit follow-up capabilities and are never enabled implicitly.

Check `capabilities`. While the agent has the page, task read access includes masked screenshots on allowed origins. Call `captureVisual` directly without asking for separate approval. Spatial actions still require control access. If you receive `visual_disabled`, use `observe` instead.

Call `captureVisual` with the handle and an optional `region:{x,y,width,height}` or current control `ref`. The PNG starts at viewport CSS coordinates `clip.x,clip.y`. The `frameId` is single-use and expires in eight seconds. Pass the same document and control generation to `act`, for example `{"kind":"spatial","frameId":"FRAME_ID","action":{"type":"click","x":50,"y":50}}`. Other input types are hover, tap, drag (`toX/toY`), scroll (`deltaX/deltaY`), key (`keys`, with optional bounded `holdMs` from 1 to 5000) and text (`text`). Forms and private regions are masked. Sign in using semantic refs. Recapture on `stale_visual_frame` and verify a site's outcome on `outcome_unknown`.

To hold one key across calls, focus the approved single canvas and capture with `liveCanvas:true`. Send one spatial action `{"type":"keyDown","x":30,"y":30,"key":"w","holdMs":1500}`. Keep the original `frameId` as the hold ID. Use a lowercase letter, digit, arrow key or Space for 100 to 5000 ms. To renew before expiry, capture again and use the new frame with `{"type":"keyRenew","x":30,"y":30,"holdId":"ORIGINAL_FRAME_ID","holdMs":1500}`. Release with the original `frameId` and `{"type":"keyUp"}` without another capture. Send each action in its own act call with a distinct operationId. A page can hold one key at a time. Losing focus, expiry, revocation or handoff triggers release. For key_release_unknown inspect the page before handing off.

To check an existing service without launching the app, set `OPEN_BROWSER_AUTOSTART=0` for the Skill launcher. With the CLI or MCP, call `capabilities` with `{"probeBrowser":true}`. Check `connection.service` and `connection.browser` for `ready`. A missing `connection` can mean an older server or client. Check the installed versions before diagnosing an outage. External CUA discovery is independent.

For continuously redrawing single-canvas games such as Godot, pass `liveCanvas:true` to `captureVisual`. Input must hit the same canvas. Keyboard input also requires it to have focus. Ordinary frames are checked for pixel changes.

## Popups, dialogs, uploads and downloads

For a popup opened by a managed click on an approved HTTP(S) site, use `openedPageIds` in the receipt. For a delayed popup, inspect `getWorkspace` to identify the child opened by that operation.

Before an action, save `nextCursor` from `listEvents` with `cursorOnly:true`. Call `waitForEvent` with the page handle, `after`, `kind` (popup, download or dialog), optional `operationId` and `timeoutMs` of 1–10000. You can start waiting before clicking. A timeout returns `event:null` and the original cursor can be reused. On success, continue from `nextCursor`. The event’s `resourceId` identifies the child page, download or dialog. Omit the operation filter for an asynchronous download attributed only to a page. Read-only delegates can view events.

For a native dialog, check `getWorkspace.pendingDialogs` for page, operation, origin and type. With control of the page, use `respondDialog` with `workspaceId`, `pageId`, `dialogId`, `controlGeneration` and `accept`. Prompts also take `text`. Answer each dialog once. A user can take over and respond in the extension. The service cancels dialogs when a multi-origin frame tree cannot be safely attributed.

Use `listUploads` to find previously shared files. The user can share several files or a folder in one selection. Reuse each `fileId` on the same task and destination origin until revoked or the task ends. Each file is limited to 8 MiB, with up to 128 files and 64 MiB total. For an existing task output or generated bytes, call `prepareUpload` with the page handle, current `origin`, `documentId`, `controlGeneration` and either `outputId` or `name` and base64 `data` (up to 144 KiB before encoding). Use `act` with `{"kind":"upload","ref":"CURRENT_PICKER_REF","fileId":"FILE_ID"}`. Check the site's result before repeating.

Downloads initiated under agent control are delivered automatically. Poll `listDownloads` by `downloadId` until `state:"kept"` with `outputId`. Check for failures before finishing. Use `listOutputs` for manifests and `readOutput` for base64 chunks with `offset`, `limit` up to 64 KiB and `nextOffset`. The output API retains files for 24 hours by default. The local delivery copy is retained separately. Files downloaded during manual control still require a desktop selection.

## Site workflows, delivery and recovery

For a keyboard sequence, include steps such as `[{"kind":"press","target":{"role":"button","name":"Next"},"key":"Enter"},{"kind":"expect","target":{"role":"button","name":"Continue"},"timeoutMs":3000}]`. Each press resolves a fresh target. An unmet condition stops subsequent steps. Inspect the page before retrying any uncertain action.

Adapt the [sign-in and export](../workflows/login-export.json) or [upload and verify](../workflows/upload-verify.json) template to the exact site origin, control roles, names and success criteria. Call `act` with the page handle, current `documentId`, `controlGeneration`, unique `operationId`, `workflow` and run-specific `bindings`, e.g. `{"attachment":"GRANTED_FILE_ID"}` or `{"password":"BOUND_CREDENTIAL_REF"}`. Templates contain parameter names. The service observes and checks origin and control on each step. Check `getOperation` for completed steps on `target_ambiguous`, `target_missing` or `workflow_origin_changed`. For an export, also verify the download receipt.

When an export popup disappears immediately, check `listDownloads` in the original workspace. For a `kept` receipt, verify size and contents with `readOutput`. Direct popup attachments are attributed only after checking the opener and download URL. A similarly named file on disk alone does not establish ownership.

For `download` events with `state: "origin_denied"`, inspect `getWorkspace.blockedOrigins`. After confirming the exact file origin, use its `download` scope with `grantOrigin`. This allows attachments only. Check for an existing file before requesting another download. Single-tab grants cannot be expanded.

Inspect `observe.blockedRequests` or `getWorkspace.blockedOrigins` for origin and resource type. In a multi-tab workspace, grant a recorded origin via `grantOrigin` using the latest `controlGeneration`, full `origin` and `scope`. The `resource` scope permits passive images, fonts, styles and media. The `navigation` scope permits documents and scripts. Wait for agent control before resuming page actions. Observe again before retrying.

Call `finishWorkspace` with `workspaceId`, a unique `operationId` and `keepPageIds`. Selected pages become ordinary tabs. The other managed pages close. Retry with the same operation ID and page selection. Verify an `outcome_unknown` on the site. The user can also select tabs to keep in the workspace panel. Ordinary tabs opened outside the workspace need no cleanup.

Use `listOperations` and `listEvents` after completion. Use `exportWorkspaceHistory` for a complete redacted export, passing independent `operationsAfter` and `eventsAfter` cursors with bounded `limit` and `maxItems`. These bounds apply independently to operations and events. When `truncated` is `true`, continue with `nextOperationsCursor` and `nextEventsCursor`. The export includes successful and failed records, bounded post-action outcome summaries, and `schemaVersion`, `exportedAt`, `retention` and `range` metadata. It excludes credentials, complete action values, URLs, page text, screenshots and cookies. Page through events with `after`, `limit` and `nextCursor`. The default history retention period is seven days. Choose random operation IDs to keep account names, URLs and content out of history. After an interruption, use `getRecoverySummary`. For `handOff`, stop retries and call `handOff` once for the workspace. For `wait_for_agent_control`, wait for the user to return control. Reobserve pages marked `observe`, check the site for `verify_site`, and recognize `already_completed` as a recorded completion. `handle_unavailable` means the old handle is invalid. Delivery receipts list kept tabs in `keptPageIds`, confirmed download IDs in `deliveries` and readable outputs in `outputs`. Page through receipts using `nextCursor` as `after`, and through objects using `nextObjectCursor` as `objectsAfter`.

### Custom date ranges

Look for a radio control and its checked state. Use the complete ISO date as the name of a gridcell when the calendar provides it. Resolve a unique fresh reference to avoid selecting a duplicate in an adjacent month. When advancing a range constrained by its previous end, set the end first. Verify both dates and the refreshed table.

A hidden tab may pause a calendar animation while its opacity is still zero. Select the original tab within its browser window and observe again once the animation finishes. Avoid toggling the picker repeatedly or guessing date coordinates.

When `overview.visibility` is `hidden` and a background animation blocks a control, use workspace → `reattachPage` with the original workspaceId, pageId and `activate: {documentId, controlGeneration}` from the latest observation. Check for `visible` and observe again after the animation. By default reattachment does not switch tabs. Human-controlled pages stay under human control.

## Tab recording

Use `page` with `recordVisual` on an agent-controlled tab with task control access. The MP4 includes the target tab’s audio by default. The recorder does not access the microphone, other tabs or the system mix. Visual masking does not filter audio from embedded content. Pass `audio: false` at start for silent video. The returned `audio` flag indicates whether an audio track is included. A quiet page can produce a silent track. Chromium may report it as visible while recording. Use a unique returned ID to check or stop that clip. Examples for the CLI session follow.

```jsonl
{"id":1,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"start","durationMs":10000,"fps":30}}}
{"id":2,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"status","recordingId":"r"}}}
{"id":3,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"stop","recordingId":"r"}}}
```

Use the actual handles and recordingId. Defaults are 60 seconds and up to 30 fps. Actual frame rate depends on load and changes in the page. Static scenes can have very few frames. Set 1–300 seconds in milliseconds and 1–30 fps. Actions may continue during recording. Stop before finishing the workspace or allow automatic stop. On `completed`, check `frames` and `durationMs`, then use `files` → `readOutput` with the returned `outputId`. MP4s are task outputs (128 MiB maximum, 24-hour retention). Form controls, private regions and frames are hidden during capture. Takeover, navigation, loss of authority or failed masking discards the unfinished clip. On lost replies check task outputs before restarting.
