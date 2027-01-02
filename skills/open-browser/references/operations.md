# 操作与授权

## 调用方式

本机 Chromium 使用原生 CDP。SDK、CLI、MCP 和服务端共享七个入口。`open`、`observe`、`act` 直接收参数。用 `workspace` 管理标签和任务，`page` 读取画布、处理对话框、截图和录屏，`files` 处理文件，`activity` 查能力、回执和事件。CLI 会话逐行传 `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`。在同一资料和身份下使用 `--schema` 查分组，向组传 `{"method":"getWorkspace","describe":true}` 查参数。

- **使用普通标签**。在桌面资料中调用 `listOrdinaryTabs`，按用户指定的标题和来源匹配。匹配不唯一时先确认目标。用 `createWorkspace` 建立命名空工作区，传 `workspaceId` 和列出的 `tabId` 调用 `moveTabToWorkspace`，使用返回的页面句柄。页面导航后重新列出。手动交接可右键「交给 Agent」，输入名称新建任务或选择已有空任务。用 `getWorkspace` 找新任务，或用已保存的任务游标和 `kind:"page_bound"` 调用 `waitForEvent`。

## 使用观察结果执行动作

用本次观察返回的实际句柄和引用替换示例值。MCP 直接传这个参数对象。CLI 会话中把它放入 method 为 act 的请求的 params 字段。

```json
{"workspaceId":"w","pageId":"p","documentId":"d","controlGeneration":"g","operationId":"save-1","actions":[{"kind":"click","ref":"r1"},{"kind":"wait","text":"已保存"}],"observeAfter":"delta","waitMs":3000}
```

直接读取回执。使用 `observeBefore:true` 时省略 documentId 和 controlGeneration，读取 `{observation,receipt}`。工作流需要这两个字段，用 workflow 代替 actions 和 observeAfter。三种方式都支持 waitMs（1–10000 毫秒），仅限制本次等待回执的时间。若仍在排队或执行，向 activity 传 `{"method":"getOperation","params":{"workspaceId":"w","operationId":"save-1","waitMs":5000}}`。不要因等待超时重复提交。

向 act 单独传 `{"describe":"spatial"}` 或 `{"describe":"wait"}` 查看 actions 数组里的单个动作，传 `{"describe":"workflow"}` 查看完整工作流请求，传 `{"describe":"all"}` 查看全部执行格式。查询在本地完成，无需启动 Chromium。

## Agent 控制时的输入保护

标签页进入 `agent` 状态后，该页会拦截人工鼠标、触控板和键盘输入。服务在派发 Agent 动作时短暂放行，完成后重新锁定。地址栏、标签栏和工作区控制条仍可使用。用户可通过工具栏接管，macOS 也可点击页面底部的 **人工接管**。手动接管只影响当前页。通过 `getWorkspace` 查看各页的 `mode`，其他由 Agent 控制的标签页可以继续操作。点击 **交回 Agent** 后，用 `reattachPage` 获取新观察再继续。

桌面版默认用 `fallback` 在受管页捕获输入。`getWorkspace` 返回的 `security.inputGuard` 表示输入保护方式。`native` 需要带输入保护补丁的 Chromium。两种模式都使用自研原生 CDP 驱动。


新建本机任务未指定来源清单时，默认允许 HTTP(S) 跨站跳转和重定向。需要限制站点时设置 `allowedOrigins`。单标签任务只能操作所选标签，调用 `open` 时带上最新的页面和文档句柄复用原页。任务结束时原页自动保留。用 `previewFinish` 核对 `keptPageIds` 和 `closedPageIds`，将返回的 `previewId` 及原选择传入 `finishWorkspace`。遇到 `finish_preview_changed` 时重新预览。

出现 `observe.canvas` 时先调用 `canvasSnapshot`。可选的 `surfaces` 列出可见画布的标签和 CSS 坐标范围。没有语义数据且 `fallback.visualStatus` 为 `available` 时，直接用 `captureVisual` 获取新画面。画布范围不能作为控件引用。

对于 React Flow 画布或带消息角色标记的聊天区，`canvasSnapshot` 返回已渲染的节点、边、消息和下载链接标签。操作后可再读一次核对结果，`snapshotVersion` 随快照内容或控制代次变化。返回 `unsupported` 时使用普通观察或已授权的画面。

站点可以在受控页面提供 `globalThis.__openBrowserCanvasSnapshot`，返回 `{version,snapshotVersion,nodes,edges,messages,attachments}`。服务会校验来源并限制字段、字符串长度和条目数量，再返回 `adapter: "open-browser-canvas-bridge"`。Godot 等纯 Canvas 页面没有浏览器语义树时不会伪造按钮或文字，`semanticStatus: "unsupported"` 会明确提示使用 `captureVisual` 与 `liveCanvas:true`，或由站点实现这个桥接函数。

可用页面句柄调用 `listConsole` 读取当前文档最多 100 条已脱敏控制台记录。返回项包含 `type`、有界的 `text` 与 `args`、来源 `location`、`documentId` 和数字型 `nextCursor`。未捕获的 JavaScript 异常以 `type: "error"` 返回，工作区未授权来源 frame 的记录会丢弃。结果截断时使用 `after: nextCursor` 继续读取。页面导航会清空当前文档记录，凭据值和 URL 片段不会出现在记录中。

macOS 桌面版把任务页面放进 Chromium 原生标签组。新建工作区仍共享应用专用 profile 内同站点的登录态，判断当前账号时请以页面实际显示为准。仅操作任务返回的页面句柄。登录流程打开新窗口时，从工作区页面清单按 openerPageId 和 openedByOperationId 找到对应子页。脚本工作线程受受管页策略约束。

省略 `agentName` 时可通过 `OPEN_BROWSER_AGENT_NAME` 配置默认名称。MCP 优先读取握手中的客户端标题，再读取名称。CLI 和 SDK 在已知 Codex 会话环境下显示 Codex，其他情况下分别显示 CLI 和 SDK。显示名称用于识别工作区创建者，访问权限由本机服务验证。

需要同时使用两个账号时，先给服务和调用端设置相同的 `OPEN_BROWSER_PROFILE`。每个 profile 使用自己的 Chromium 登录资料、本机服务和回执；同一 profile 的工作区仍共享站点账号。已配对的客户端通过 `OPEN_BROWSER_CLIENT_TOKEN_FILE` 选择自己的令牌。管理者可从本机 CLI 签发、委托和撤销权限，详见仓库 README。

- `act` 支持 `select` 和 `wait`。选择项使用最近观察中 combobox 的 ref 和选项 value。等待条件任选可见文本 `text`、完整页面地址 `url` 或可见元素 `element:{role,name}`，动作等待的 `timeoutMs` 为 1 到 10000。动作请求还可传顶层 `timeoutMs`，它是覆盖排队和执行的 1 到 60000 毫秒 wall budget。提交后等结果页的条件可与点击放在一批。用操作回执和网站结果共同核对业务完成。
- 控件可返回 `checked`、`pressed`、`expanded`、`selected`。其中 `checked` 和 `pressed` 可为 `"mixed"`。用 `{"kind":"setChecked","ref":"…","checked":true}` 要求目标状态，成功后从观察或 `delta.changed` 读回。
- 精确寻找主页面按钮时，传 `observe.locator`，例如 `{"role":"button","name":"Save","within":{"role":"region","name":"Order B"}}`。仅 `match.status:"unique"` 返回可操作引用。重名时查看 `match.candidates` 的容器再缩小范围。存在模态对话框时，`foreground` 给出标题及边界，可操作列表只包含前景内容。
- 在同批点击后用 `{"kind":"wait","navigation":"commit","timeoutMs":3000}`，从回执 `navigation` 区分 `document_committed`、`same_document` 和超时的 `not_committed`。再用 `wait.element` 指定 `checked` 等期望状态，或用 `wait.absent:{role,name}` 等待可操作控件消失。已派发的提交发生超时时，先核对网站结果。
- `observeAfter:"full"` 返回当次操作后的观察，`"delta"` 返回变化的文字和控件。文档或基线更换时可收到全量观察；旧代次、历史回执或页面已变更时，请再次观察。`includeFrames:true` 用于读取已授权的可见一级 frame 文本。需要操作嵌入控件时，传 `frameControls:true`，使用返回的 `frames[].elements[].ref`。框架重新加载后重新观察。
- 交付调用 `finishWorkspace`，传 `workspaceId`、唯一 `operationId` 及 `keepPageIds` 数组。保留的页面脱离任务，未选中的受管页关闭。重试沿用同一操作 ID 和同一页集合；收到 `outcome_unknown` 时先核实页面。用户也可从工作区面板选择保留页。新打开的普通标签无需清理。
- `listOperations` 查询结束的工作区回执；`listEvents` 使用 `after`、`limit` 续读。需要导出完整脱敏历史时调用 `exportWorkspaceHistory`，分别传 `operationsAfter` 和 `eventsAfter`，并设置 `limit`、`maxItems`。这两个上限分别应用于操作和事件。当 `truncated` 为 `true` 时使用返回的 `nextOperationsCursor`、`nextEventsCursor` 继续导出。导出包含成功和失败记录、受限的操作后结果摘要，以及 `schemaVersion`、`exportedAt`、`retention` 和 `range` 元数据。默认保留 7 天。导出不包含凭据、完整动作值、URL、页面正文、截图或 Cookie。使用随机操作 ID，避免把账号、URL 或正文写入 ID。

Godot 等持续重绘且只有一个画布的游戏可在 captureVisual 中传 liveCanvas:true。此帧只接受命中同一画布的输入，键盘操作还要求画布已获得焦点。普通截图仍核对像素是否变化。

画布、拖拽或触摸操作先运行 `capabilities`。Agent 控制期间，有任务读取权限即可在已授权站点直接调用 `captureVisual`，传页面句柄及可选的 `region:{x,y,width,height}` 或最新元素 `ref`。PNG 的左上角对应返回的 `clip.x,clip.y`，坐标均为视口 CSS 像素。返回的 `frameId` 有效 8 秒，可用一次。通过 `act` 传同一帧的文档和控制代次，以及 `{"kind":"spatial","frameId":"<帧 ID>","action":{"type":"click","x":50,"y":50}}`。可用类型包括 click、hover、tap、drag（toX/toY）、scroll（deltaX/deltaY）、key（keys，可选 holdMs 1–5000）和 text（text）。表单控件及私有区域已遮盖，登录继续使用语义引用。遇到 `stale_visual_frame` 时重新截图；若操作回执为 `outcome_unknown`，先核对业务结果。截图无需单独确认，空间操作仍需控制权限。收到 `visual_disabled` 时改用 `observe`。

跨调用按住单个按键时，先聚焦已授权的唯一画布并用 `liveCanvas:true` 截图。用该帧发出单条 `spatial` 动作 `{"type":"keyDown","x":30,"y":30,"key":"w","holdMs":1500}`，保留原始 `frameId` 作为按住凭据。仅支持小写字母、数字、方向键和 Space。期限为 100 至 5000 毫秒。续期需在到期前重新截图，在新帧上使用 `{"type":"keyRenew","x":30,"y":30,"holdId":"原始帧 ID","holdMs":1500}`。松开时用原始 `frameId` 和 `{"type":"keyUp"}`，无需新截图。每条动作单独调用 act，使用不同的 operationId。每个页面同时只允许按住一个键。失焦、到期、撤权或接管会触发释放，遇到 key_release_unknown 应检查页面再决定是否交接。

仅检查已运行的服务时，给 Skill 启动器设置 `OPEN_BROWSER_AUTOSTART=0`。通过 CLI 或 MCP 调用 `capabilities` 并传 `{"probeBrowser":true}`，核对 `connection.service` 和 `connection.browser` 是否为 `ready`。若缺少 `connection`，先核对服务端和客户端版本。外部 CUA 由独立宿主发现浏览器。

PDF 查看器页面会在观察结果中返回 `document`。`status:loading` 表示等待后重新观察，`status:unsupported` 表示 Chromium 内置查看器没有语义文本适配器，应通过页面下载并用 `listDownloads`/`readOutput` 交付。`nextAction` 给出下一步。原生 PDF 文本提取和 OCR 仍需显式能力与授权，不会隐式读取文档。

### 长页面、弹窗和下载

- 已知目标直接按名称或精确定位条件查找。探索时用 `brief:true`，在前 512 个控件中优先展示有区分度的操作和命名区域，默认返回 12 个控件和 480 字符。查看 `overview.alerts`、`dialogOverflow`、`hasFrames` 及 `areas`（最多 8 组）。数量仅统计扫描范围，`partial:true` 提示扫描或分组达到上限。可翻页，或用 `{"area":"账单","brief":true}` 展开区域。大量不同控件缺少明确分组时，可重新观察并提高 `limit`（最多 180），减少逐页读取。同名区域合并，操作前核实目标唯一。
- 用相同筛选条件调用 `act` 加 `observeBefore:true` 加 `observeAfter:"delta"`，检查提示、前景层及控件变化。导出时可在动作末尾追加 `{"kind":"wait","download":{"state":"kept","filename":"report.csv"},"timeoutMs":5000}`。不知道文件名可省略 filename。用 `receipt.download.outputId` 读取并核对内容，超时先检查下载记录再考虑重试。
- 精简增量会比较最多 8000 字符，返回变化附近的短片段。若 `textPartial:true`，请另行核对目标状态。
- 按需组合 `overview.expand` 中的选项。例如 `{"name":"导出","expand":["geometry","background"]}` 返回前景匹配控件的位置、中心点命中情况、是否在视口内、是否有可滚动容器，以及最多 1200 字符的只读背景摘要，不含背景操作引用。精简模式下可用 `"options"` 展开下拉框选项。数组中加入 `"screenshot"` 可同时取脱敏截图，MCP 单独返回图片块。遇到 `screenshotError` 可继续使用文字和控件。
- `observe` 返回 `truncated:true` 和 `nextCursor` 时，把页面句柄与 `cursor:nextCursor` 一起传给下一次 `observe`。知道目标名称时可直接传 `name` 做子串匹配。也可以传 `region:{x,y,width,height}` 按页面视口 CSS 像素选区。每批控件数量可用 `limit` 指定，取值 1 到 180。收到 `stale_cursor` 时重新观察。
- 收到 `target_obscured` 时先核对遮挡物是否就是目标弹窗。遇到同名按钮时，把定位范围限定到前景弹窗，展开 `geometry` 核对位置。必要时用 `spatial` 在弹窗内滚动并重新截图，画面不再变化就停止滚动。只点击清楚可见且已确认的目标。导出后核对下载事件或 `listDownloads`，单次点击完成不能证明导出成功。收到 `inspect_before_retry` 时先查站点结果。
- 登录流程从一次受管点击打开获准的 HTTP(S) 地址后，读操作回执的 `openedPageIds`。延迟开窗时也可通过 `getWorkspace` 找到发起这次操作的子页，以其句柄继续登录。
- Agent 控制期间的下载自动交付。用 `listDownloads` 按 `downloadId` 查询，等到 `state:"kept"` 并获得 `outputId` 后再结束任务。如有错误先处理。人工控制期间下载的文件仍由用户选择是否保留。
- `listOutputs` 返回本地清单。`readOutput` 按 `offset` 和 `limit`（最多 64 KiB）读取 base64 分块，使用 `nextOffset` 续读。输出接口默认保留 24 小时，本地交付副本单独保留。

原生对话框出现时，读取 `getWorkspace.pendingDialogs`，按页面、操作号、来源及对话框类型核实用途。用 `respondDialog` 传工作区、页面、dialogId、controlGeneration、accept，prompt 可另传 text。每个对话框只回应一次。用户可以在工作区扩展接管并处理。多来源的 frame 树无法安全归属时按取消处理。

上传前用 `listUploads` 查已有文件。用户可一次选择多个文件或文件夹。在本任务和目标站点内复用 `fileId`，直到撤销或任务结束。单文件至多 8 MiB，最多 128 份、总量 64 MiB。任务文件可直接用 `prepareUpload` 准备，传页面句柄、当前 `origin`、`documentId`、`controlGeneration` 和 `outputId`，或将 `outputId` 替换为生成文件的 `name` 与 base64 `data`（编码前至多 144 KiB）。通过 `act` 发送 `{"kind":"upload","ref":"当前上传控件引用","fileId":"文件 ID"}`。重试前核对站点结果。

点击前以 `listEvents` 加 `cursorOnly:true` 保存工作区 nextCursor，触发后调用 `waitForEvent`，传同一页面句柄、after、kind（popup / download / dialog）、可选 operationId 和 timeoutMs（1–10000）。也可先发起等待再点击。超时返回 event:null，可从原游标继续；收到事件后使用 nextCursor。resourceId 对应子页、下载或对话框 ID。异步下载只能可靠归到页面时，省略 operationId 过滤。只读委托可查看事件，响应对话框和上传仍需控制权。

- 中断后用 `getRecoverySummary` 传工作区 ID。遇到 `handOff` 时停止重试，按工作区调用一次 `handOff`。遇到 `wait_for_agent_control` 时等待用户交回控制权。对 `observe` 标记的页重新观察，`handle_unavailable` 表示旧句柄已失效。对 `verify_site` 先核对网站结果，`already_completed` 表示已记录完成。交付回执的 `keptPageIds` 记录已移交的标签，`deliveries` 列出已确认保留的下载 ID，`outputs` 列出可续读的本地输出 ID。回执与资料分页分别使用 `nextCursor → after` 和 `nextObjectCursor → objectsAfter`。

- 创建工作区可传 `profileId`，服务核对它与已连接账号资料一致，返回并在接管面板显示资料名。多个账号分别启动对应的 `OPEN_BROWSER_PROFILE` 实例。CLI、MCP 通过同名环境配置连接，SDK 可用 `new OpenBrowserClient({profileId:'work'})` 选择本机已启动的命名实例。

### 按网站运行流程

例如，在键盘工作流的 steps 里填入 `[{"kind":"press","target":{"role":"button","name":"下一步"},"key":"Enter"},{"kind":"expect","target":{"role":"button","name":"继续"},"timeoutMs":3000}]`。每次按键重新定位目标。条件未满足时，流程停止。结果不明时先检查页面，再决定是否重试。

将 [登录后导出](../workflows/login-export.json) 或 [上传后核对](../workflows/upload-verify.json) 保存为本地模板，按实际站点填写精确的 `origin`、控件角色、名称和成功条件。调用 `act` 时传页面句柄、最新 `documentId`、`controlGeneration`、唯一 `operationId`、模板对象 `workflow`，以及本次运行的 `bindings`。例如 `{"attachment":"已授权 fileId"}` 或 `{"password":"已绑定 credentialRef"}`。模板仅保存参数名，每次运行时提供授权引用。服务端逐步重新观察、核对来源和控制权。

用 `getOperation` 查看已完成步数。遇到 `target_ambiguous`、`target_missing` 或 `workflow_origin_changed` 时核对页面和已执行步骤。登录后导出还应读取当前工作区的下载回执，核对交付物。

- 使用 `capabilities` 确认服务提供的方法和限额，`--schema` 输出当前 CLI 的全部方法和参数。遇到不支持的方法时以服务端返回的能力为准。
- `getOperation` 在失败时自动返回脱敏的 `diagnostic`，其他状态可加 `diagnostic:true`，包含已完成步数、是否记录过派发、故障类别和建议处置。桌面工作区面板也可预览并保存同一份脱敏 JSON。结果为 `check_site_result` 时先用页面的业务结果核实是否生效。

如果导出时临时弹窗一闪即逝，请在原工作区查询 `listDownloads`。确认状态为 `kept` 后用 `readOutput` 核对文件大小和内容。只有在核实了发起窗口和下载地址后，浏览器才会把临时弹窗的直接下载归到原任务。不要仅凭磁盘上出现同名文件就认定导出成功。

下载事件为 `origin_denied` 时，在 `getWorkspace.blockedOrigins` 核对实际文件来源。确认后用 `grantOrigin` 授予该来源的 `download` 权限，仅允许接收附件。再次下载前先检查已有文件。单标签授权不支持扩展来源。

当 `observe` 返回 `blockedRequests` 或 `getWorkspace` 返回 `blockedOrigins` 时，先核对来源和资源类型。非单标签工作区可用 `grantOrigin` 传入最新 `controlGeneration`、完整 `origin` 和 `scope`。`resource` 只放行图片、字体、样式和媒体，`navigation` 才允许文档和脚本等完整站点能力。人工接管期间等待交回，再重新 `observe` 并判断是否需要重试。

### 自定义日期范围

页面上没有原生单选框时，检查 `role: radio` 和 `checked`。日历控件可用 `role: gridcell` 与完整日期（如 `2026-12-08`）定位，避免只按日号误选相邻月份。只使用本次观察返回的唯一引用。向后移动日期范围时，若开始日期受旧结束日期限制，先选结束日期。核对两个日期和新表格再取数。

后台标签页的动画可能暂停在透明状态。点击后找不到日期时，先在浏览器窗口内选中原工作区的该标签，无需把浏览器切到系统前台，等动画完成并重新观察。勿反复点击同一开关或根据屏幕坐标猜测日期。

观察结果的 `overview.visibility` 为 `hidden` 且控件因后台动画不能使用时，用 `workspace` 的 `reattachPage` 传原 `workspaceId`、`pageId` 和 `activate: {documentId, controlGeneration}`，后两个值取自最新观察。确认返回 `visible`，等待动画结束并重新观察。默认不切换标签，不接管人工控制的页面。

## 标签页录制

有任务控制权限时，在 Agent 控制的标签页上使用 `page` 的 `recordVisual`。默认录制目标页的画面及声音，不采集麦克风、其他标签页或系统混音。画面遮挡不处理音频，嵌入内容的声音也可能录入。需要静音时在 start 传入 `audio: false`。回执的 `audio` 表示是否包含音轨，网页未播放声音时音轨可能是静音。录制期间 Chromium 可能向网页报告可见状态。用返回的录制 ID 查询或停止该段录制。以下为 CLI 会话示例。

```jsonl
{"id":1,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"start","durationMs":10000,"fps":30}}}
{"id":2,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"status","recordingId":"r"}}}
{"id":3,"method":"page","params":{"method":"recordVisual","params":{"workspaceId":"w","pageId":"p","action":"stop","recordingId":"r"}}}
```

请替换为实际的页面句柄和 recordingId。默认录制 60 秒，每秒最多 30 帧。实际帧率随负载和画面变化而浮动，静态画面可能只有少量帧。时长按毫秒传入，范围 1 至 300 秒，帧率支持 1 至 30。录制中可继续操作。结束任务前停止录制，或等待自动停止。状态为 `completed` 时核对 `frames` 和 `durationMs`，再用 `files` 的 `readOutput` 按返回的 `outputId` 读取 MP4。该文件属于任务输出，最大 128 MiB，保留 24 小时。录制期间隐藏表单控件、私有区域和内嵌框架。人工接管、页面导航、权限撤销或遮挡校验失败会丢弃未完成的录制。响应丢失时先核对任务输出。

<!-- source-sha256: df53841ae21ec0316b06e6fca0c539fce7e20bc66c81b67e702206e996edf7ba -->
