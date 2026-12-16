# macOS 支持

状态：开发版可在 macOS 上构建、运行和使用开发启动器；安装脚本可在 macOS 上安装发行版并创建精简的应用 bundle；dmg、Developer ID 签名与公证仍待处理

日期：2026-12-08

相关文档：`docs/standard/README.md`（跨平台开发规则与双平台冒烟清单）、`docs/spec/environment.md`（macOS 环境）

## 0. 结论

- 代码不需要重写。Theia、Electron、pi 都是跨平台的，业务代码中的平台判断原本就覆盖了 macOS。
- macOS 需要的改动集中在 Electron 外壳（标题栏、快捷键）与开发启动器，两个平台共用同一套代码。
- 后续功能只写一遍；只有改到平台相关的位置时，才需要在两个平台分别验证。
- 发行归档的安装与 IDE 更新已经支持 macOS：安装脚本在 `<home>/Applications/Ark Code.app` 创建精简的启动 bundle，`arkcode update ide` 与 Ark Code 的 About 对话框在安装目录内完成 IDE 的更新与回滚。dmg、Developer ID 签名与公证仍待处理。

## 1. 已完成的适配

| 事项 | 问题 | 处理 | 位置 |
|---|---|---|---|
| AppBar 标题栏 | Theia 在 macOS 上强制使用原生标题栏并隐藏 `#theia-top-panel`，AppBar 位于该面板中，四个应用无法切换 | 主窗口使用 `titleBarStyle: 'hidden'`，红绿灯按钮垂直对齐 AppBar；macOS 上保持 top panel 可见，左侧留出红绿灯空间，空白区域可拖动窗口，全屏时取消留白 | `packages/app-bar/src/electron-main`、`packages/app-bar/src/electron-browser`、`app-bar.css` |
| Windows 自绘标题栏 | AppBar 重构把 top panel 排除在布局之外，Windows 上窗口控件与鼠标拖动区消失，面板最大化遮罩覆盖菜单行、应用栏与状态栏 | 新增 32 像素高的标题条带与控件宿主，把 Theia 创建的 `#window-controls` 移入宿主；拖动区规则改为两个平台共用；按实际布局重算遮罩边界 | `packages/app-bar/src/browser/application-shell-with-app-bar.ts`、`app-bar.css` |
| 终端复制 | Theia 在捕获阶段处理 `ctrlcmd+c`，核心 copy 命令复制获得焦点的 textarea 的选区，即空的 xterm 输入框，`Cmd+C` 复制不到终端选区 | 终端获得焦点时由 `AgentsTerminalCopyContribution` 接管 copy 命令：macOS 复制选区，Windows/Linux 发送 `Ctrl+C` 中断 | `packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts`、`terminal-client.ts` |
| 快捷键文字 | 界面写死 `Ctrl+Shift+C`、`Ctrl+Enter` | 按客户端平台显示 `⌘C`、`⌘Enter` | `packages/agents/src/ui/keyboard.ts`、`markdown-block-editor.tsx` |
| 终端自定义 shell 占位符 | 只显示 Windows 路径示例 | 按主机平台显示 | `terminal-settings.tsx` |
| 终端无法启动 | node-pty 1.1.0 的 npm 包把 `prebuilds/darwin-*/spawn-helper` 发布成 0644，`pty.spawn` 在 macOS 上抛 `posix_spawnp failed.`，Terminal 应用新建终端直接失败 | 服务启动时给解析到的 `spawn-helper` 补执行位（失败只记日志），`pty.spawn` 失败返回可读错误；`npm ci` 的 postinstall 修复所有 node-pty 副本；发布检查拒绝缺少执行位的归档 | `packages/agent-service/src/node-pty-spawn-helper.ts`、`packages/agent-service/src/terminal.ts`、`scripts/fix-node-pty-permissions.mjs`、`scripts/check-release.mjs` |
| 开发启动器 | 依赖 `cmd.exe`、`taskkill`、PowerShell、`.cmd` 用户脚本 | 非 Windows 平台使用 POSIX 构建脚本；先收集进程树再结束（Theia backend 以 detached 方式运行在独立进程组）；macOS 用 `open -a` 激活窗口；提供 `.command` 用户脚本模板 | `scripts/arkcode-dev/arkcode.mjs`、`scripts/arkcode-dev/macos` |
| 安装与启动入口 | 安装器缺少 macOS 用户级启动入口，用户需要在终端手工运行 `arkcode-ide` | 安装包含 IDE 的归档时，安装器在 `<home>/Applications/Ark Code.app` 创建精简应用 bundle；bundle 的 shell 启动脚本优先使用 `ARKCODE_NODE`，随后是 Homebrew `node@24` 的路径与 `PATH` 上的 `node`，再调用 `<prefix>/bin/arkcode-ide.mjs launch`；安装器对 bundle 做 ad-hoc 签名并校验；`launch` 恢复最近工作区、忽略 `-psn_*` 参数、把运行中的 IDE 记录到 `<prefix>/run/ide.json`，并用 `open -a` 激活已运行的实例 | `install.mjs`、`bin/arkcode-ide.mjs` |
| IDE 更新与回滚 | 安装方式下没有 IDE 更新入口 | 安装目录内由 `arkcode update ide`、`rollback ide` 与 `arkcode __switch --job` 完成，入口位于 Ark 菜单的 About Ark Code 对话框；`__switch` 停止记录的旧 IDE 进程、沿用同一工作区启动目标版本，新进程存活 3 秒后提交注册表，否则启动回滚版本 | `bin/arkcode.mjs`、`packages/app-bar/src/node/ide-update-backend-service.ts`、`packages/app-bar/src/browser/ark-about-dialog.ts` |

不需要改动的部分：

- 原生应用菜单：Theia 在 macOS 上把菜单设置到系统菜单栏，含 Quit（`Cmd+Q`）与 Edit 菜单的 cut/copy/paste 角色；`BrowserViewManager` 启动时清空菜单，前端随后重新设置。
- 终端 shell：shell 列表只显示可用项，Windows 专属的 Git Bash、WSL、PowerShell 在 macOS 上不出现；默认 `/bin/zsh`，语言环境 `en_US.UTF-8`。
- 外部链接（`open`）、路径大小写、SSH 配置路径、数据目录（`~/.arkcode`）。
- 两个 patch-package 补丁与平台无关。

## 2. macOS 验证结果

环境：macOS 26.1 arm64，Node.js 24.23.0，Electron 42.3.0。

- `npm ci`、`npm run build` 成功；原生模块 rebuild 成功；93 个插件同步。
- 主窗口进入 ready；AppBar 显示在标题栏，四个应用都能切换。
- Terminal：zsh 启动，`Cmd+V` 粘贴，`Cmd+C` 复制选区，`Ctrl+C` 中断命令。
- Agent：新建会话，输入框 `Cmd+V` 粘贴文字。
- Browser：WebContentsView 加载页面，视口位置正确。
- 原生菜单：Quit、Edit 角色和快捷键正确。
- 开发启动器：`build`、`start`、`list`、`restart`、`stop`、`focus` 正常，结束后没有残留进程。

验证方式是 CDP 驱动的按键、点击和截图。窗口外观（红绿灯位置、拖动、双击缩放）需要人工目测确认。

## 3. Windows 验证结果

验证环境为 Windows，构建快照为 `versions/0.2.3`，完整数据与截图见工作区的开发记录 `devlog/2026-12-08-windows-title-bar.md`。

- 终端 `Ctrl+C` 通过：`ping -t 127.0.0.1` 运行期间发送 `Ctrl+C` 后输出 `Control-C` 与 ping 统计信息并回到提示行，`Ctrl+Shift+C` 复制选中的六行输出后 ping 继续运行。
- 启动器 Windows 路径通过：`start`、`restart`、`stop` 正常，启动到 ready 的耗时分别为 3629 毫秒、9175 毫秒（含 5 秒等待）与 4128 毫秒，每次停止后没有 `electron.exe` 残留。
- 标题栏在 AppBar 重构后出现退化，已在 `versions/0.2.3` 快照中修复。
- 修复前 top panel 被排除在布局之外，Theia 把 `#window-controls` 追加到该节点，Windows 上窗口控件与拖动区消失。
- 修复后控件宿主位于右上角，视口 1647 × 1034 下的矩形为 `1503,0,144,32`，三个按钮为 48 × 32，菜单行空白与全区域标题条带的 `WM_NCHITTEST` 为 `HTCAPTION`，可点击元素（菜单项、应用栏按钮、状态栏条目）返回 `HTCLIENT`。
- 面板最大化遮罩与标题栏修复一并处理，遮罩为 `top: 32`、`left: 48`、`bottom: 22`，不遮挡菜单行、应用栏与状态栏。
- macOS 侧需要复验的标题栏行为包括以下内容（菜单行空白拖动与菜单项点击、全区域应用标题条带与红绿灯位置、控件宿主为空时不占位、面板最大化遮罩边界、应用栏顶部留白拖动）。

## 4. 待办与待决定事项

- 已决定：Editor 下方的页面内菜单栏在 macOS 上保留，与 Windows 保持一致，不隐藏；macOS 系统菜单栏继续提供 Quit 与 Edit 等系统角色。
- 已知问题（两个平台都有，Windows 影响更大）：Agents 终端获得焦点时，Theia 的其他 `ctrlcmd` 快捷键（如 `Ctrl+A`、`Ctrl+X`、`Ctrl+Z`）仍会被 Theia 拦截。Windows 上这些按键到不了 shell；macOS 上对应的是 `Cmd` 组合键，shell 的 `Ctrl` 组合键不受影响。
- 安装包现状：发行归档由安装脚本安装，macOS 上创建精简的 `<home>/Applications/Ark Code.app` 启动 bundle 并做 ad-hoc 签名，Windows 上创建开始菜单快捷方式；IDE 的更新与回滚已在安装目录内实现，入口是 Ark 菜单的 About Ark Code 对话框。
- 安装包待办：dmg（macOS）与 NSIS 安装器（Windows）、arm64/x64 分发构建、Developer ID 签名、公证与 entitlements。
- 验证待办：Windows 主机上的安装脚本、启动入口与 IDE 更新流程验证；macOS 上带签名与公证的分发验证。
- CI：GitHub Actions 同时运行 `windows-latest` 与 `macos-14` 的构建。
