# 参与 open-browser

从项目根目录运行以下命令。使用 Node.js 22.23.5 或更新的受支持版本、npm 和本机 Chromium 所需系统库。

```sh
npm ci
npm run browser:install
node --test service.integration.test.mjs
```

这个用例启动临时本机服务，通过 CLI 创建工作区，再用 MCP 观察本机登录站。它使用独立资料与合成账号。失败输出包含测试名和断言位置。遇到引擎启动错误时，先检查安装命令的输出，并按目标 Linux 发行版的包管理器补齐 Chromium 所需系统库。

修改控制接口时，更新方法描述、SDK 类型和项目内 Skill。用 `node cli.mjs --schema` 查看 CLI、MCP 与服务使用的方法描述。修改任务执行时，请给出站点收到的结果、执行前后所用场景和复跑命令。截图、账号资料、令牌与真实站点正文留在本机。

修改界面文案或 Skill 后运行 `npm run check:i18n`。扩展和网页控制台的固定文字在 HTML 中使用 `data-i18n` 或 `data-i18n-attrs` 标记，中文译文放在 `browser-extension/messages.js`。Skill 的英文原文更新后，核对对应的中文指南，并把检查输出的 SHA-256 写入该译文末尾的 `source-sha256` 注释。

快速回归使用 `npm run test:unit`，合并前使用 `npm run test:all`。桌面签名、目标平台打包和 SHA-256 核对步骤见[跨平台试用与发行](Docs/跨平台试用与发行.md)。本地评测口径见[任务评测指南](Docs/open-browser任务评测指南.md)。安全或隐私问题请按[私下报告流程](SECURITY.md)联系维护者。

### macOS 从源码启动 Dev

运行 `npm run dev` 直接启动 Chromium 和源码中的 Node 服务。无需构建应用包。要求已安装官方 `/Applications/open-browser.app`，且其 Chromium 版本与源码匹配。服务会校验引擎路径、标识符和发布团队，使用独立的 Dev 资料目录，保留现有全局 Skill 链接。启动前先退出使用相同资料目录的 Dev 实例。

从另一终端执行 CLI 或集成测试时，设置 `OPEN_BROWSER_BUILD_PROFILE=dev` 和 `OPEN_BROWSER_LOCAL_DEV=1`。修改服务代码后重启 Dev 进程即可。

### macOS 使用 Stable 登录资料调试源码

退出占用 Stable 资料目录的实例后，运行 `npm run stable:source`。服务和工作区扩展从源码启动，复用已安装的签名 Chromium 和 Console 的原安装路径，沿用该资料目录已有的新标签页选择。此命令不打包、不复制登录资料，也不重设其他扩展的确认状态。请勿在这个资料目录运行测试套件。

Console 的新标签页外壳独立维护版本。常规应用升级只更新主扩展，保留 Console 的公钥、版本、安装路径和新标签页入口。`node desktop/verify-version.mjs` 会检查标识、版本和入口。如果确实需要变更外壳，请在升级测试中核对原有“保持现状”选择，并在有界面的 Chromium 中复测提示。

在 macOS 上，两个源码启动命令均使用 Xcode 命令行工具临时编译 AppKit 启动器和底部控制条。请使用上述 npm 命令启动，直接运行 `node service.mjs --chromium` 会缺少原生控制条。控制条仅在前台任务标签中显示。

### 恢复本机任务与复用页面

`npm run stable:source` 和 `npm run dev` 设置 `OPEN_BROWSER_RESTORE_WORKSPACES=1`。Chromium 恢复窗口和浏览历史，本机服务按来源和浏览器历史条目标识的哈希匹配标签，重新绑定未结束的本地任务、分组和页面控制权。恢复表不保存网址参数、页面正文和凭据。历史条目不匹配、无法唯一定位或已经授权其他客户端的任务不会自动交给 Agent。中断的输入与下载不会自动重放。浏览器尚未写盘的内容可能丢失。

桌面栏默认开启恢复，设置 `OPEN_BROWSER_RESTORE_WORKSPACES=0` 可关闭托管任务和人工接管标签的恢复。由普通标签移入工作区后再交给人的页面，单独记录在 `human_resume`，只恢复本地未委托的人工控制状态。登录跳转替换历史条目时，最多额外等待约 9 秒，核对原来源、唯一同名绿色人工分组、组内唯一标签和浏览器目标。匹配失败时保留普通标签，不按域名猜测。原生分组匹配不能授予 Agent 控制权。

回归测试可运行 `node --test --test-concurrency=1 console-upgrade.test.mjs managed-restore.test.mjs tab-recovery.test.mjs tab-crash-recovery.test.mjs ordinary-tabs.integration.test.mjs tab-adoption.integration.test.mjs`。macOS 上的升级用例使用临时资料和两版主扩展验证 Console 入口。对已有“保持现状”选择，另在有界面的 Stable 中比较升级前后的确认状态，并打开新标签页检查提示。不要写入用户的 Secure Preferences。

已有 Agent 标签内跳转时，先 observe，再把 workspaceId、pageId、documentId、controlGeneration 以及已授权的目标 url 一起交给 open。省略 pageId 会新增标签。新标签页和 Skill 中提供恢复提示。

### 编译前回归检查

在源码仓库运行 `npm run test:prebuild` 可单独检查，不启动日常工作区，也不生成安装包。请先运行 `npm ci` 和 `npm run browser:install`。源码启动入口 `npm run dev`、`npm run stable:source` 在需要新启动时执行检查。唤醒已有进程时无需重新编译。macOS 构建和 Windows/Linux 便携构建也直接调用 `desktop/prebuild.mjs`。版本不一致、必需测试文件缺失或用例失败都会中止后续步骤。

测试使用临时资料、本地页面和模拟事件。核心检查覆盖控件识别、遮挡与对话框、下载归属、交接权限和失败阻断。桌面集成还验证下载文件、原标签复用、工作区分组与崩溃恢复。macOS 使用已安装的签名引擎验证 Console 升级和悬浮栏。若没有安装 `/Applications/open-browser.app`，macOS 只执行核心检查并打印提示，首次安装后应再跑完整检查。维护测试清单时同步更新 `desktop/prebuild.mjs`，并用 `node --test prebuild.test.mjs` 验证失败时能阻止编译。

### 导出和控件回归测试

普通浏览器模式下，异步导出可能先触发 Page.windowOpen，随后由未提交文档的临时目标发起附件下载。按发起页会话、opener、目标 ID 和下载 URL 摘要匹配。请求与目标事件可交错，单次匹配后消费，主文档导航时清空。附件仍须通过工作区来源校验。地址经重定向变化时，桌面端内置扩展通过 downloads 权限，仅按该次下载的 GUID 暂存路径查询。起始地址摘要必须匹配发起请求，最终地址摘要必须匹配下载事件。缺少 opener、记录不唯一、页面已跳转或超时均不猜测归属。严格网络模式的拦截策略独立生效。

网页兼容性修复应按浏览器行为编写。用不同结构的本地页面复测同一行为，并加入容易误判的反例。原生控件和显式 ARIA 角色优先。推断单选和日期控件时，结合容器语义、可见内容、交互状态和日期有效性。组件类名只作辅助判断。普通表格、禁用项和相邻月份的标记日期不可误选。临时 iframe 的下载归属记录在主文档跳转时清空。

点击目标被非对话框元素遮挡时，可滚动目标并重新命中测试。仍有遮挡时保留错误，避免重复提交。测试覆盖临时下载、跨工作区隔离、固定页头遮挡和原标签恢复。

```sh
OPEN_BROWSER_STABLE_SOURCE=1 OPEN_BROWSER_AUTO_INSTALL_SKILLS=0 node --test native-cdp-adapter.test.mjs downloads-origin.test.mjs managed-popup.test.mjs downloads.test.mjs native-browser-features.test.mjs managed-restore.test.mjs observation-layers.test.mjs
```

### 手动交接与分组

「交给 Agent」绑定单标签权限时，普通窗口中未固定、未分组的标签应加入工作区分组。已有用户分组、固定标签和不支持分组的窗口保留原状。结束任务时只解除该任务创建并管理的分组。修改后运行 `node --test ordinary-tabs.integration.test.mjs`，同时用 `node desktop/verify-version.mjs` 确认扩展脚本版本与清单一致。
