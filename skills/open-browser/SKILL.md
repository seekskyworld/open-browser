---
name: open-browser
description: Use the Open Browser CLI to browse, observe pages, operate workspaces or verify sign-in when the user requests Open Browser. 使用 open-browser 操作浏览器工作区或验证登录。
---

[简体中文](SKILL.zh-CN.md)

## Start from the current task

1. **Continue an existing page.** Get the page handle with `getWorkspace`, or find the task using `listWorkspaces`. Call `reattachPage` for a fresh observation. To use an ordinary signed-in tab, create a named, empty workspace and save `eventCursor.nextCursor`. Ask the user to select the task in the tab’s extension and click **Give this tab to the agent**. Call `waitForEvent` with `workspaceId`, `kind:"page_bound"` and `after`, then use the event’s `pageId` with `reattachPage`. A timed-out wait can resume from the same cursor.
2. **Open a new page.** Call `open` with a clear task `name` and a specific `url`. Save the workspace and page IDs and call `observe`. Use `openPage` to add a page to an existing task. Parallel agents can supply their own `agentName`.
3. **Resume after human control.** Call `handOff` for the user to handle sign-in or a dialog. Call `reattachPage` with the original handle and `waitMs:30000`. When the user clicks **Return to agent**, use the observation in the response. Workspace `mode` describes ownership. Page `readyForAgent` indicates whether the page is ready for input.

## Act on the page

Use this skill’s `scripts/open-browser` on macOS and Linux, or `scripts/open-browser.cmd` on Windows. The launcher discovers the local service and starts the app when needed. For a sequence of calls, reuse an SDK client or run the launcher's `session` command and send one request per line, such as `{"id":1,"method":"listWorkspaces","params":{}}`.

Pass control refs from the latest observation to `observeAndAct` with a unique `operationId`, the `actions`, `observeAfter:"delta"` and `waitMs:3000`. Read the completed receipt's `outcome.after` first because it is the stable post-action result. Use the legacy `delta` only for compatibility. If it is still queued or running, use the same ID with `getOperation` and a bounded `waitMs` of up to 10000. For `outcome_unknown`, verify the result on the site before retrying. Use a workspace-bound `credentialRef` for passwords. Before reporting completion, call `finishWorkspace` and select the result pages in `keepPageIds`.

For a missing workspace, expired grant or CLI wrapper, read the [recovery guide](references/recovery.en.md). For canvases, frames, files and account profiles, read [operations and permissions](references/operations.en.md). Use `--schema` to inspect parameters supported by the installed version.
