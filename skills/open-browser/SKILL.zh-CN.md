---
name: open-browser
description: 用户要求用 open-browser 浏览、观察页面、操作工作区或验证登录时，通过 open-browser CLI 控制其独立 Chromium。
---

[English](SKILL.md)

## 从当前任务开始

1. **继续已有页面。** 用 `getWorkspace`（或 `listWorkspaces` 找回任务）取得页面句柄，用 `reattachPage` 读当前观察。普通已登录标签需要一个命名的空工作区。创建后先保存 `eventCursor.nextCursor`，请用户在目标标签的扩展中选择任务并点击「让 Agent 操作此页」。用 `waitForEvent` 传 `workspaceId`、`kind:"page_bound"`、`after`，再用事件的 `pageId` 调用 `reattachPage`。等待超时可沿用原游标。
2. **新开页面。** 用 `open` 传明确的任务 `name` 和 `url`，保存返回的工作区与页面 ID，再 `observe`。在已有任务中增加页面用 `openPage`。并行 Agent 可以传各自的 `agentName`。
3. **人工交回。** 用户处理登录或弹窗时用 `handOff`。用原句柄调用 `reattachPage` 并传 `waitMs:30000`，用户点击「交回 Agent」后直接使用返回的观察。工作区的 `mode` 表示控制权，页面的 `readyForAgent` 表示当前是否可操作。

## 执行动作

macOS 和 Linux 使用本 Skill 的 `scripts/open-browser`，Windows 使用 `scripts/open-browser.cmd`。首次调用会探测本机服务并按需启动应用。连续任务优先复用 SDK 客户端或运行启动器的 `session` 命令，每行发送 `{"id":1,"method":"…","params":{…}}`。

用最新观察的控件 ref 调用 `observeAndAct`，传唯一 `operationId`、`actions`、`observeAfter:"delta"` 和 `waitMs:3000`。完成时先读取回执的 `outcome.after`，它是稳定的操作后结果。旧版 `delta` 仅用于兼容。回执仍为 queued 或 running 时，用同一个操作号调用 `getOperation` 并传 `waitMs`（最多 10000 毫秒）。`outcome_unknown` 先核对站点结果。密码使用工作区绑定的 `credentialRef`。任务完成前调用 `finishWorkspace`，通过 `keepPageIds` 指定交付页面。

找不到工作区、授权失效或需要封装 CLI 时，参阅[页面恢复与错误处理](references/recovery.md)。画布、跨框架、上传下载及多账号操作见[操作与授权](references/operations.md)。用 `--schema` 查看本机版本支持的参数。

<!-- source-sha256: ef825c4d737656e2f551e6790f8087536802a5d3c2642f0a4d9d2a99e609fd4e -->
