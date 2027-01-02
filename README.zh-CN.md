<h1 align="center"><img src="Docs/assets/open-browser-wordmark.png" width="288" alt="open-browser"></h1>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**让多个 Agent 在浏览器后台各做各的任务，需要时，你可以直接接管它正在操作的那一页。**

open-browser 是一个本机运行的开源 Agent 浏览器，自带 Chromium。你可以让一个 Agent 登录后台导出报表，让另一个在不同标签里核对表单，同时继续使用前台标签。左侧按「Agent 名称 · 任务名」分组，任务结束后，选中的结果页留在浏览器里。

[快速开始](#快速开始) · [试一次人工接管](#试一次人工接管) · [接入 CLI、SDK 或 MCP](#sdkcli-与-mcp) · [总体架构](Docs/Agent浏览器总体架构.md) · [隐私审计](Docs/open-browser隐私与开源审计.md) · [贡献指南](CONTRIBUTING.md) · [相关链接](#相关链接)

![open-browser 产品概览：多个 Agent 在自己的标签组中工作，用户可在当前页接管](Docs/assets/open-browser-cover-zh-CN.png)

## 用它做什么

- **后台并行处理网页。** 不同工作区可以同时推进，同一页的动作按顺序执行。服务保证同页动作按顺序执行，同时允许不同工作区并发。可运行 `npm run test:unit` 和 `npm run test:contract` 重现本机回归套件。
- **把打开的标签页交给 Agent。** 同一桌面资料的所有已连接 Agent 均可通过 `listOrdinaryTabs` 查看普通 HTTP(S) 网页的标题和来源，凭 `tabId` 调用 `moveTabToWorkspace` 将原页移入自己的空白私有工作区并操作。也可右键左侧标签，选择「交给 Agent」，点选空任务或输入名称直接创建。重启后应用尝试重新关联可核验的原标签。任务结束后原页保留，并重新出现在普通页列表。私密浏览请使用独立资料。
- **人和 Agent 接力完成任务。** 登录需要你确认时，接管原标签就能继续操作，保留当前表单和登录态。交回后，Agent 重新观察页面再继续。你也可以预先为指定站点绑定凭据，让常规登录自动完成。[工作区与接管](Docs/控制台分组与接管方案.md)
- **Agent 操作时锁定页面输入。** Agent 控制标签页时，该页会拒绝人工鼠标、触控板和键盘输入，同时显示任务边框和动作光标。每次 Agent 动作结束后立即恢复锁定。点击 **人工接管** 只接管当前标签页，Agent 可继续操作同一任务的其他页面。完成后点击 **交回 Agent** 交回当前页。
- **站点安全验证暂停。** 检测到站点返回安全验证挑战时，工作区会停止 Agent 操作并显示“需要人工验证”。请在原标签完成验证。临时验证交接后，成功返回结果页且用户未继续操作时可自动恢复。主动接管时请自行点击「交回 Agent」。普通标签由用户直接操作。遇到异常流量提示时，请参考 [Google 搜索帮助](https://support.google.com/websearch/answer/86640?hl=zh-Hans)。open-browser 不隐藏自动化信号，也不绕过验证。
- **新标签页就是任务控制台。** 每个新标签页只显示正在运行的 Agent 和运行历史，包含 Agent 名称、任务状态、最近步骤和时间。页面底部悬浮栏只保留人工接管和一键「结束」，结束时保留现有页面并撤销任务分组，不再弹出交付窗口。
- **给 Agent 刚好够用的权限。** 给核对结果的助手授予只读权限，给填写表单的助手授予控制权限。Agent 有任务读取权限后，可直接截取任务已授权站点的受管页面，无需再次确认。[接口与权限](Docs/open-browser-api.d.ts)
- **断线后查清上一步。** CLI 进程退出后，工作区由本机服务继续管理。连接恢复时，可以凭操作 ID 查询回执。遇到提交结果未知的情况，先核对站点，避免把同一张表单再交一次。[任务评测指南](Docs/open-browser任务评测指南.md)
- **分块读取交付结果。** 用户保留下载后会生成本地 manifest，Agent 可以用 `readOutput` 按 64 KiB 分块读取。manifest 24 小时后过期，数据保留在本机。

## 快速开始

桌面控件、扩展、CLI、Skill 指南和 MCP 工具说明均支持简体中文和英文。在新标签页 Agent 控制台或本地网页控制台的「语言」中可选「跟随系统」「简体中文」或「English」。跟随系统时，其他语言回退到英文。切换后已打开的控件立即更新，选择保存在当前配置中，新启动的 CLI 和 MCP 也会读取。要为单次启动指定语言，可设置 `OPEN_BROWSER_LOCALE=zh-CN` 或 `OPEN_BROWSER_LOCALE=en`。例如，运行 `OPEN_BROWSER_LOCALE=en node cli.mjs skill` 可阅读英文指南。

源码开发需要 Node.js 22.23.5 或更新版本。先按[构建说明](Docs/跨平台试用与发行.md)准备指定版本的 Chromium 源码、原生工具链和 depot_tools。在仓库根目录执行以下命令。已安装发行包的用户无需编译。

```sh
npm ci
export CHROMIUM_SRC=/path/to/chromium/src
npm run browser:install
```

**先试控制接口**，运行下面的用例。它启动临时本机服务与测试站，通过 CLI 创建工作区，再由 MCP 读取同一页。测试使用临时资料，你可以直接看到通过或失败的结果。

```sh
node --test service.integration.test.mjs
```

**打开稳定桌面浏览器**，运行 `npm start`。开发构建使用 `npm run start:dev`，它会隔离开发状态目录、PID、socket、回执和 macOS 应用标识。macOS 首次启动会构建签名应用，需要 Xcode 命令行工具和 Developer ID Application 证书。公开发布 GitHub DMG 和 ZIP 时，配置 notarytool 钥匙串配置或 CI 凭据，运行 `npm run build:release-macos:arm64` 或 `npm run build:release-macos:x64`，再运行 `npm run release:verify-macos`。Windows、Linux 支持从源码启动和 x64 便携包。仅需无头服务时运行 `node service.mjs --headless`。[各平台构建、系统依赖与校验](Docs/跨平台试用与发行.md)

**macOS Stable 源码版。** 运行 `npm run stable:source`。启动器只接受包含当前采集时钟补丁的引擎，依次检查已安装的签名应用和 `dist` 中的 Stable 构建。找不到匹配版本时，使用已验证的本地缓存或 `CHROMIUM_SRC` 指定的源码重新构建。启动前会检查补丁标记、架构、二进制摘要和签名。切换前先正常退出旧实例，启动器会沿用原有 Stable 资料。重新生成应用、ZIP 和 DMG 可运行 `npm run package:macos`。

**仅在本机运行 macOS Stable。** 准备好带补丁的引擎后，运行 `npm run build:stable:local`。构建使用 macOS ad hoc 签名，无需 Developer ID。正常退出旧实例后运行 `npm run stable:local`，等价于 `npm run stable:source -- --local`。启动器会校验 App、引擎和本次构建记录。请将 arm64 版 `dist/open-browser-local.app` 和仓库的 `.open-browser` 目录保留在原位。该版本仅供本机使用，沿用原有 Stable 资料，退出后保留登录。新资料使用模拟钥匙串，不使用系统钥匙串保护 Cookie。已有资料如果使用系统钥匙串，请继续使用 Developer ID 签名版本。

**预编译 Stable 源码启动器。** macOS 构建 Stable 时会运行预检并缓存原生启动器。也可在旧实例运行期间执行 `npm run stable:source -- --prepare` 强制预检和编译，本地签名版使用 `npm run stable:source -- --local --prepare`。这一步不会打开窗口或重启服务。源码、依赖或运行环境变化后，下一次冷启动会自动重新准备。缓存命中时仍校验引擎、签名及启动器摘要。

后台启动本地签名版可运行 `npm run stable:source -- --local --background`。已有实例时不会唤起窗口。冷启动时如果有保存的会话，Chromium 仍会恢复窗口和标签。首次连接新启动的 Chromium 失败时，服务在原有时限内最多重试两次。主动退出后不会自动重启。

**macOS Stable 源码版手动浏览。** 安装正式版引擎后，运行 `npm run stable:manual` 打开独立窗口。此窗口不启用远程调试或 Agent 控制扩展，登录状态独立保存在 `~/.open-browser/manual-browser-profile/`，不会同步到 Agent 窗口。

**macOS Dev 手动浏览。** 在访达中按住 Option 启动 Dev，或在安装到用户应用目录后运行 `open -n ~/Applications/open-browser-dev.app --args --manual`。手动窗口不启动 Agent 服务或控制扩展，Cookie 和历史记录单独保存在 `~/.open-browser/dev/manual-browser-profile/`。这里的标签不能交给 Agent。需要交接任务时，正常启动 Dev。网站仍可要求本人验证。

默认的 Agent 模式使用原生 CDP 控制 Chromium。它通过 `DevToolsActivePort` 直接连接 Chromium，原生驱动负责语义观察、表单动作、视觉截图与输入、target 恢复和生命周期事件。`native-browser-host.mjs` 直接启动 Chromium 并管理协议会话。

纯 Canvas 页面需要页面提供 `globalThis.__openBrowserCanvasSnapshot` 才能返回节点和消息的结构化语义。没有该桥接时，存在支持标记的页面会返回 DOM 语义，纯 Canvas 页面会明确报告不支持，并可使用经过遮盖的截图和视觉输入。

本地生成可安装的 macOS 默认包可运行 `npm run package:macos`，它会同时生成 `.app`、ZIP 和带 `Applications` 快捷方式的 DMG。只需要 DMG 时运行 `npm run package:macos:dmg`。Windows、Linux 包分别使用 `npm run package:windows:x64` 和 `npm run package:linux:x64`。

## 试一次人工接管

1. 使用 CLI 或 SDK 打开一个需要凭据的本机测试页。任务会出现在浏览器原生 Agent 分组和新标签页控制台中。
2. 选中等待中的标签，点击页面底部或扩展里的 **人工接管**。直接在原页完成表单，再点击 **交回 Agent**。
3. Agent 会重新观察当前文档并沿用现有登录态继续执行。点击一次 **结束** 可收起活动任务组，同时保留选中的结果标签。

## 隐私与账号

- 浏览器使用 open-browser 自有资料，与个人 Chrome 隔离。同一份桌面资料下，普通标签和工作区可以共享同站 Cookie。需要分开两个账号时，用 `OPEN_BROWSER_PROFILE` 分别启动两份资料。
- 默认 `strict` 配置限制 Chromium 的后台服务。新建本机任务未指定来源清单时，默认可跨站浏览 HTTP(S) 网页并跟随重定向。领取的标签页可在原页跨站跳转。浏览新站点不会自动扩大跨域框架、凭据和文件权限。配对客户端自己创建的任务仍默认限于首个站点。普通标签使用 Chromium 自身的网络设置。
- 站点凭据按工作区和来源保存在服务内存中。观察结果会遮盖已绑定的凭据和常见令牌格式。网页正文仍可能包含业务信息，外部 Agent 是否把观察结果发送给模型由其客户端决定。
- 默认配置不启用产品遥测、广告脚本或远程账号服务。可用 `echo '{"method":"capabilities"}' | node cli.mjs activity` 查看实际配置，用 `node benchmarks/privacy-audit.mjs` 在本机复核回环任务的连接。Chromium 自身可能在启动阶段访问内置服务，详见[隐私与开源审计](Docs/open-browser隐私与开源审计.md)。

## SDK、CLI 与 MCP

CLI 和 MCP 都通过同一个 SDK 调用本机 API。原生 CDP 为两个入口统一负责观察、输入、页面生命周期和操作回执。
每个新工作区都必须填写清晰的 `name` 任务名称，该名称会显示在 Agent 控制台、原生侧栏和浏览器标签组中。

Scoped npm 包提供同一套实现的多个入口。运行 `npm install @seekskyworld/open-browser` 后，使用 `open-browser` 调用 CLI，使用 `open-browser-mcp` 配置 MCP stdio 服务，或使用 `open-browser-mcp-http` 启动经过 Bearer 认证的本机回环 MCP 地址。JavaScript 客户端可以从 `@seekskyworld/open-browser` 导入 `OpenBrowserClient`。

Agent 使用 [open-browser Skill](skills/open-browser/SKILL.md) 时，通过 `skills/open-browser/scripts/open-browser` 调用 CLI。启动器按需启动本机应用或便携服务。如果服务尚未接收请求，就绪后会重试一次。写操作发出后回包中断时会返回 `RESPONSE_LOST`，请先核对工作区或操作回执。设置 `OPEN_BROWSER_AUTOSTART=0` 可要求服务必须已运行。希望先打开桌面窗口时，也可以手动启动应用或执行 `npm start`。运行 `open-browser skill` 可以直接输出当前安装包对应平台的 Skill 指南，不会启动服务。

本机服务每次启动以及首次调用 Skill 时，open-browser 会检测已经存在的 Codex、Claude Code、Cursor、Windsurf、Gemini CLI、Cline、Roo Code 和 OpenCode Skill 目录，并在其中创建 `open-browser` 相对符号链接。已有文件和指向其他内容的链接会保留。Windows 账号缺少创建符号链接的权限时，会使用目录联接。Skill 会复用最近十分钟内的成功扫描。新装的 Agent 会在服务下次启动或缓存过期后的首次调用时补链。在包目录运行 `node skill-links.mjs` 可立即扫描。Windsurf 的标准目录 `~/.codeium/windsurf/skills` 和旧版目录 `~/.windsurf/skills` 都支持。设置 `OPEN_BROWSER_AUTO_INSTALL_SKILLS=0` 可关闭自动安装，也可以通过 `OPEN_BROWSER_AGENT_SKILL_DIRS` 路径列表补充其他 Agent 的 Skill 目录。

需要 URL 形式 MCP 配置时，可运行 `open-browser-mcp-http`。它只监听本机回环地址 `/mcp`，默认读取当前 profile 的 token 作为 Bearer 认证，端口可用 `OPEN_BROWSER_MCP_HTTP_PORT` 设置。

先启动应用或执行 `npm start`。用 `node cli.mjs --schema` 查看七个入口，用 `echo '{"method":"getWorkspace"}' | node cli.mjs workspace` 列出工作区。

只打开一个明确网址时，Agent 可以用一次 `open` 调用创建工作区并打开页面。该快捷入口使用 Chromium 的正常页面网络，避免跨域 CSS、脚本、字体和图片造成页面失真。Agent 观察和操作仍绑定到目标工作区与来源。新开受管页需要严格网络隔离时，使用 `createWorkspace` 并提供非空的 `allowedOrigins`，可同时设置 `resourceOrigins`。

```sh
printf '%s\n' '{"url":"https://example.org","name":"网页检查"}' | node cli.mjs open
```

接口版本 3 统一为 7 个入口、34 项操作。SDK、CLI、MCP 和本地服务需一起升级。`open` 传 `name` 新建任务，传 `workspaceId` 在已有任务开页。`workspace` 的 `getWorkspace` 不传 ID 时列出工作区，传 ID 时查详情。`act` 接受已观察的动作、`observeBefore:true` 先观察再执行，或带来源限制的 `workflow`。重试沿用原 `operationId`。`activity` 的 `getOperation` 在失败时附带诊断，`listEvents` 加 `cursorOnly:true` 可单独读取游标。

已有观察结果时，向 `act` 传页面句柄、`documentId`、`controlGeneration`、唯一 `operationId`、`actions` 和 `waitMs:3000`。直接读取回执，仍在排队或执行时再用 `activity` 的 `getOperation` 查询。向 `act` 单独传 `{"describe":"wait"}` 或 `{"describe":"spatial"}` 查看单个动作参数，传 `{"describe":"workflow"}` 查看工作流请求，传 `{"describe":"all"}` 查看全部执行格式。[查看示例](skills/open-browser/references/operations.md)。

连续任务可以运行 `open-browser session`，按行发送带 `id`、`method` 和 `params` 的 JSON。该模式复用一个 Node 客户端和本地连接，减少每个动作的进程启动成本。

需要跨多步复用工作区时，使用完整的 SDK 生命周期。

```sh
node --input-type=module <<'JS'
import { OpenBrowserClient } from './sdk.mjs';
const api = new OpenBrowserClient();
const { workspaceId } = await api.workspace({method:'createWorkspace', params:{name: 'SDK 试用'}});
try {
  const page = await api.open({workspaceId, url:'https://example.org'});
  console.log((await api.observe(page)).text);
} finally {
  await api.workspace({method:'closeWorkspace', params:{workspaceId}});
  api.close();
}
JS
```

目标明确时可按 `name` 或 `locator` 直接查找。探索时用 `api.observe({...page, brief:true})` 获取优先控件、提示和命名区域。传入 `area` 可展开该区域。Agent 可直接选控件、用 `nextCursor` 翻页，或按 `overview.expand` 展开细节。遇到弹窗，可传 `expand:["geometry","background"]` 查看控件位置和只读背景。截图按需获取。

用 `page` 的 `captureVisual` 获取脱敏截图，或用 [recordVisual](skills/open-browser/references/operations.md#标签页录制) 录制单个受控标签页的 MP4，默认包含该页声音。启动时传入 `audio: false` 可静音录制。画面脱敏不处理音频。macOS 默认保留 Chromium 原生刷新和后台节流，录制期间临时阻止系统空闲睡眠。采集需要刷新时，定制内核临时切换合成器时钟，最后一次采集结束后恢复。仅排查兼容性时可设置 `OPEN_BROWSER_BACKGROUND_CAPTURE=1` 并彻底退出重启，切换到兼容模式。该模式为整个浏览器选择限速计时器，并关闭浏览器界面预渲染，可能影响采集以外的功耗。取消该变量并重启可恢复默认设置。系统实际睡眠时任务暂停。

七个入口都接受相同格式的 JSON 对象。直接调用 `open`、`observe`、`act`。其余操作通过 `workspace`、`page`、`files` 或 `activity` 调用。向 `files` 传 `{"method":"listDownloads","params":{"workspaceId":"…"}}` 查询下载，传 `{"method":"listDownloads","describe":true}` 只查参数。CLI 会话示例为 `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`。

MCP 客户端使用 stdio。下面的示例假设已把应用移到 `/Applications`。直接运行 `dist` 内的应用时，将两处路径替换为应用包的绝对路径。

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

服务默认在 `~/.open-browser/` 下保存本地令牌，并使用当前用户的 Unix socket 或 Windows 命名管道。结果交给外部 Agent 后，其模型服务的数据处理由客户端决定。受管标签限制 WebSocket、工作线程和脚本弹窗，第三方登录流程可能需要人工接管。[接口类型](Docs/open-browser-api.d.ts) · [总体架构](Docs/Agent浏览器总体架构.md)

<details>
<summary>已有资料、macOS 钥匙串与隐私配置</summary>

桌面资料默认保存在 `~/.open-browser/open-browser-profile-v2/`（macOS）或 `~/.open-browser/open-browser-profile/`（Windows、Linux）。macOS 新建的桌面资料使用系统钥匙串。稳定版和开发版分别使用 `open-browser Keychain` 和 `open-browser Dev Safe`。旧版原生启动器创建的无标记资料沿用原来的模拟钥匙串模式。切换模式可能导致浏览器无法读取已保存的 Cookie。备份或迁移时请保留整个资料目录（含隐藏文件）和原钥匙串。构建机可以通过 `OPEN_BROWSER_SIGN_IDENTITY` 选择签名证书。macOS 公证凭据从 `OPEN_BROWSER_NOTARY_PROFILE` 或 CI 提供的 API Key、Apple ID 变量读取。[构建校验](desktop/brand-keychain.py)

</details>

### 读取表格、列表、正文和表单

读取数据时向 observe 传页面句柄和 `extract:{"mode":"table"}`，也支持 list、article、form。弹窗后的页面用 scope:"background"。检查 data.next，将它和原 mode、scope、index 组合续读。一次性批量操作用 act workflow version 2。检查 pages、stopReason，及时用 files → exportDataset 导出。

默认 scope 为 active，有弹窗时优先读取弹窗。background 排除弹窗，all 按文档顺序查找。index 从 0 开始，选择一个可见的 table、ul/ol、article/main 或 form。普通表单值、业务编号、简单的 URL 路由片段按页面内容提取。密码框、凭据库中的值和显式私密区域仍受保护。

每块最多 100 行、4000 个单元格和 24000 个字符。next 是下一个零基行、列和字符位置。用新位置替换旧位置，未提供的列和偏移按零处理。跨块的同一单元格按顺序拼接。页面发生变化后应重新读取。

```json
{"kind":"paginate","extract":{"mode":"table","index":0},"next":{"role":"button","name":"Next"},"maxPages":5}
```

上例是工作流末尾的一步。v2 支持 fill、select 和 setChecked。翻页每批 2 至 10 页，整个批次展开后最多 32 步。truncated 表示需要续读当前页，unconfirmed 表示未确认下一页，已采集的数据仍可读取。检查实际页数，避免把部分结果当作全集。

在同页回执失效前调用 files 的 exportDataset，传 workspaceId、pageId、原 act 的 operationId 和 format（json 或 csv）。用 output.id 调用 readOutput。JSON 保留页面和行结构。CSV 每行首列是页序号，可能被表格软件解释为公式的文本会加前置单引号。导出只含已采集的数据。

## 交付结果、账号和客户端权限

完成任务时，点悬浮栏的 **结束**，或在扩展的工作区面板中结束任务。服务保留当前文档和表单状态，选中的结果标签会继续作为普通标签使用；同一文档已有的沙箱策略持续到下一次导航，服务不会自动刷新表单结果页。关闭应用后，回执可以按工作区和操作 ID 查询。标签是否在下次启动时恢复由 Chromium 会话设置决定。

服务和调用端使用相同的 `OPEN_BROWSER_PROFILE` 选择账号资料。例如在两个终端分别执行以下两条命令，可并行使用两个独立账号。名称支持小写字母、数字、下划线和短横线，最长 48 字符。未指定时使用原有资料。

```sh
OPEN_BROWSER_PROFILE=work node service.mjs --chromium
OPEN_BROWSER_PROFILE=personal node service.mjs --chromium
```

本机管理者可以从终端配对客户端。以下命令在仓库根目录运行；把令牌文件路径交给对应客户端。每个客户端使用自己的 `OPEN_BROWSER_CLIENT_TOKEN_FILE` 运行 SDK、Skill CLI 或 MCP。管理接口使用另一份本机令牌；具有同一 OS 账号文件读取权限的进程仍可读取其他令牌，需要 OS 级隔离时应使用不同系统账号。

```sh
printf '%s\n' '{"name":"检查助手","tokenFile":"/tmp/open-browser-reviewer.token"}' | node cli.mjs admin.pair
echo '{"method":"getWorkspace"}' | OPEN_BROWSER_CLIENT_TOKEN_FILE=/tmp/open-browser-reviewer.token node cli.mjs workspace
printf '%s\n' '{"principalId":"客户端ID","workspaceId":"工作区ID","permission":"read"}' | node cli.mjs admin.grant
printf '%s\n' '{"principalId":"客户端ID","workspaceId":"工作区ID"}' | node cli.mjs admin.revoke
```

Agent 控制期间从获准站点发起的下载会自动交付给任务，有读取权限的客户端可以读取输出。扩展支持一次选择多个文件或文件夹，供本任务在指定站点复用，随时可在面板撤销。

`read` 允许查询、观察和在 Agent 控制期间截图，`control` 允许操作。撤回控制委托时，活动任务进入人工接管，原有动作受同一个交接屏障约束。可用 `admin.list` 列举配对项，`admin.revokeClient` 注销整个令牌。项目管理者可对已经结束的工作区调用 `admin.clearHistory`，传入 `workspaceId`，清理回执、事件和历史权限关系。默认保留期为七天；本地诊断可用 `listEvents` 按游标导出，无需把页面正文、凭据或截图写入诊断文件。

跨站样式、图片、字体和媒体可通过 `resourceOrigins` 声明。受信面板也可按实际阻断的来源和类型临时放行，仅在该任务有效。在限制站点的任务中，导航授权只对指定来源有效。更多调用示例见 [Agent 技能](skills/open-browser/SKILL.md) 和 [API 类型](Docs/open-browser-api.d.ts)。

任务组显示在左侧竖排标签栏。open-browser 隐藏书签栏中的已保存标签组入口，这项 Chromium 偏好对该资料中的所有分组生效。Agent 在整项任务结束时调用 `finishWorkspace`，服务撤销分组并把选定的结果留为普通标签，单步操作完成或等待人工接管时仍保留活动分组。

### 视觉操作、负载与协作

本机管理员可以运行 `node cli.mjs admin.scheduler` 查看进程内执行槽、待处理数、累计等待及执行时间。每个工作区最多容纳 128 个在途请求，每个服务合计 512 个，等待执行槽的工作区轮流获得机会。同页动作按请求顺序执行。默认并发为 4；部署者可在启动服务前设置 `OPEN_BROWSER_LOW_MEMORY_MIB`。系统可用内存低于该值时减半并发，超过 1.5 倍时恢复，设为 0 使用固定并发。浏览器使用项目专属的资料。恢复后的普通网页仍可被同一资料中的 Agent 发现和移入任务。

视觉截图与空间动作的 CLI 用法见 [open-browser Skill](skills/open-browser/SKILL.md)。双节点部署、租户密钥和派发结果待核实的处理见[托管服务说明](hosted/README.md)。桌面隐私与性能实测见[评测指南](Docs/open-browser任务评测指南.md)。

## 参与开发

欢迎贡献可复现的站点用例。例如，两个同名「保存」按钮出现在不同订单行时，Agent 能否只修改指定订单？可以用本机测试页描述初始状态、执行步骤和站点实际收到的结果。现有评测提供了同名控件、上传、登录和交接的样例。[贡献指南](CONTRIBUTING.md) · [任务评测指南](Docs/open-browser任务评测指南.md)

修改源码后运行 `npm run test:unit` 执行快速套件，合并前运行 `npm run test:all` 覆盖托管与只读契约。运行 `npm run build:verify` 会校验版本并生成桌面构建，`npm run clean` 可清理 `dist` 和本地引擎缓存。安全与隐私问题请通过私下渠道报告。[安全报告说明](SECURITY.md)

open-browser 项目代码采用 Apache License 2.0。随包分发的 Chromium、Node.js 和其他组件适用各自的许可条款。[项目许可证](LICENSE) · [第三方组件声明](Docs/THIRD-PARTY-NOTICES.md)

## 相关链接

<a href="Docs/assets/open-browser-logo.png"><img src="Docs/assets/open-browser-logo.png" width="48" alt="open-browser"></a>

- [Linux DO 社区](https://linux.do/)
- [工作区架构](Docs/Agent浏览器总体架构.md) · [隐私审计](Docs/open-browser隐私与开源审计.md)
- 项目标识可下载[龙形图标](Docs/assets/open-browser-logo.png)或[含项目名称的横版标识](Docs/assets/open-browser-wordmark.png)。
