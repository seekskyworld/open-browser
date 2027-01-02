---
name: open-browser
description: 通过本机 MCP 或 CLI 操作 Chromium，打开网页、接收授权标签或继续任务。
---

[English](SKILL.md)

复用 MCP 或运行 `scripts/open-browser session` 逐行发送 JSON。直接调用 `open`、`observe`、`act`。分组工具传 `{method,params}`，只查参数传 `{method,describe:true}`。

意外退出后，用原资料目录重新启动。先查 workspace 的 getWorkspace，按恢复的工作区和标签调用 reattachPage、observe，保留人工控制。要在 Agent 创建的原标签跳转，给 open 传 url 和最新的 workspaceId、pageId、documentId、controlGeneration。仅在确有需要时新增标签。重试前核对操作记录和下载结果，切勿因重启自动重发提交。

1. **继续已有页面**。用 workspace 的 getWorkspace、reattachPage。普通页用 listOrdinaryTabs 唯一定位，再 createWorkspace、moveTabToWorkspace。新开网址用 open 加 name 或 workspaceId。
2. **观察**。已知目标用 locator 或 name，探索用 brief:true。核对前景层，按 area 展开或用 cursor 翻页。只用返回的句柄和引用。
3. **操作**。向 act 传 workspaceId、pageId、documentId、controlGeneration、唯一 operationId、actions、waitMs:3000 和 observeAfter:"delta"。查详细用法时只传 `{"describe":"wait"}`，主题也可选 "spatial"、"workflow" 或 "all"。
4. **核实结果**。排队中、执行中或响应丢失时先用 activity 的 getOperation 查回执。用 files 的 listDownloads 核对 kept 和 outputId。完成后用 workspace 的 finishWorkspace。

用 page 的 captureVisual 截图，或用 recordVisual 录制标签页及其声音。音频不脱敏，静音录制时在 start 传入 `audio: false`。结束任务前停止录制，通过 files 的 readOutput 读取 MP4。

密码用 credentialRef。本人验证时 handOff 一次，人工接管后等待交回。

[示例、标签、按键和文件](references/operations.md) · [恢复](references/recovery.md)

读取数据时，向 `observe` 传入页面句柄和 `extract:{"mode":"table"}`。也可选择 `list`、`article` 或 `form`。要读取弹窗背后的页面，使用 `scope:"background"`。续读时，将 `data.next` 和原来的 `mode`、`scope`、`index` 一起传入。一次性批量操作可使用 `act` 的第 2 版工作流。检查 `pages` 和 `stopReason` 后，及时调用 `files → exportDataset` 导出结果。

<!-- source-sha256: 162bf068b5419578df49140ad55e41aa74c7d4af2bbf8f5959fd8ef0b8aedfc5 -->
