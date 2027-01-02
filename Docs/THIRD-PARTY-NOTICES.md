# open-browser 第三方组件声明

| 分发组件 | 来源与许可资料 |
| --- | --- |
| Node.js 22.23.5 | 随附 Node 官方归档中的完整 `LICENSE`，包含 Node 与内置第三方库的声明。macOS 位于 `Contents/Resources/node/LICENSE`，便携版位于 `node/LICENSE`。[Node.js 发行目录](https://nodejs.org/dist/v22.23.5/) |
| Chromium | 基于 Chromium 源码构建并应用平台采集补丁，版本为 161.0.8217.0（r1770805）。[对应源码](https://chromium.googlesource.com/chromium/src/+/9e1c716984a430f19d25b9f7ba02dc99d01f1a30/)。macOS 版定制应用标识、界面资源和钥匙串服务名。open-browser 在 Windows 专用引擎的 chrome.exe 和 chrome.dll 中替换应用图标资源。引擎目录保留随附的许可和归属文件。在运行的浏览器中打开 `chrome://credits/` 查看 Chromium 与第三方组件条款。`chrome://version/` 显示产品与版本。[Chromium 源码许可](https://chromium.googlesource.com/chromium/src/+/main/LICENSE) |
| Model Context Protocol TypeScript SDK | MIT。随附 SDK 包保留其许可文本。[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) |
| pngjs 7.0.0 | MIT。用于在本机解码、遮盖并编码 PNG。完整版权和许可声明随 `node_modules/pngjs/LICENSE` 分发。[pngjs](https://github.com/lukeapage/pngjs) |
| 其他 npm 包 | 每份构建的 `app/third-party-packages.json` 记录实际打入的包路径、版本、声明许可和同目录的许可/归属文件；原始文本随各包分发。macOS 的 app 目录位于 `Contents/Resources/app`。 |

Chromium 二进制与内含组件各有相应分发条款，公开发行前需按所选平台核对二进制归属、商标及再分发条件。open-browser 自身使用 Apache License 2.0，完整文本见根目录 `LICENSE`。

发行包不包含浏览器自动化兼容层，浏览器控制由仓库内的 Native CDP 实现负责。第三方运行时和构建工具按各自许可证处理。
