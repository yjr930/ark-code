# Ark Code Terminal 交互设计

状态：提案已确认，待实施
日期：2026-12-15
适用仓库：`app`（IDE 包 `app/packages/agents`，Web 包 `app/packages/agents-web`，主机服务 `app/packages/agent-service`）
依据材料：`app/docs/standard/README.md`、`app/docs/spec/environment.md`
所有路径以工作区 `D:/workspace/arkcode` 为基准。
本文用 `现状` 标注当前代码的事实，用 `提案` 标注本次设计新增的行为；没有标注的条目属于通用规则或已确认的决策。

## 1 摘要与目标

### 1.1 摘要

`现状` Ark Code 的 Terminal 在 IDE 与 Web 界面中分别提供前端实现，IDE 与 Web 都使用 `@xterm/xterm` `^5.5.0` 与 `@xterm/addon-fit` `^0.10.0`（`app/packages/agents/package.json:25-26`，`app/packages/agents-web/package.json:14-15`），主机侧共用 `agent-service` 的 PTY 服务。
`现状` 当前交互覆盖选择、工具栏复制与粘贴、`Ctrl+Shift+C` 或 `Cmd+C` 复制、`Ctrl+C` 中断和输入法保护，缺少右键菜单、多行粘贴确认、粘贴大小上限、字体缩放快捷键、标签页快捷键、链接打开、鼠标上报模式下的选区保留，并且桌面端键盘事件被 Theia 的捕获阶段键位处理截获，导致复制与粘贴行为与主流终端不一致。
`提案` 本文定义与 VS Code 集成终端、Windows Terminal、macOS Terminal 接近的交互规则，覆盖选择、复制、粘贴、右键、快捷键、鼠标与链接、设置项和平台差异位置，并给出分阶段实施建议与验收标准。

### 1.2 目标

- 让 macOS、Windows 与 Linux 上的复制、粘贴、中断行为符合各自平台的键盘习惯，同时保证 `Ctrl+C` 在存在选区时按平台规则复制或中断。
- 让右键菜单、多行粘贴确认、括号粘贴模式、粘贴大小上限和退出终端处理在 IDE 与 Web 界面中保持一致。
- 补全终端范围的快捷键，包括标签页新建与关闭与切换、查找、清空、字体缩放，并明确与 xterm 默认键位及应用快捷键的冲突处理方式。
- 统一显示给用户的快捷键文字，保证文字由客户端平台决定，并在 Web 外壳连接另一主机平台时仍按客户端平台显示。
- 把平台差异集中在仓库规定的实现位置，保持主机平台判断与客户端平台判断分离。
- 让复制粘贴的 RPC 路径具备明确的编码方式、大小限制和失败反馈。

### 1.3 非目标

- 不修改主机侧 PTY 实现、shell 探测与 shell 配置逻辑。
- 不引入 xterm 之外的渲染引擎，不引入新的终端插件。
- 不实现终端分屏、终端与编辑器联动、shell 命令历史补全。
- 不改变 `agent-service` 的 REST 与 WebSocket 接口形状，输入消息仍为 `{ type: "input", data }`。
- 不在本文实现代码，本文只给出设计与验收标准。

## 2 现状与问题

### 2.1 前端与主机结构

`现状` IDE 前端入口位于 `app/packages/agents/src/electron-browser/terminal-app.tsx:30-102`，它把 Theia 主题、存储和工作区路径传给 `TerminalPage`，并在 Theia 工作区变化时调用 `selectWorkspace`。
`现状` IDE 页面 `TerminalPage` 位于 `app/packages/agents/src/ui/terminal/terminal-page.tsx:193-658`，左侧为终端列表、右侧为标题栏、工具栏、状态条和 xterm 面板，面板在切换标签页时保持挂载以保留缓冲区（`terminal-page.tsx:136-190`）。
`现状` IDE 的 xterm 封装位于 `app/packages/agents/src/ui/terminal/terminal-client.ts:83-396`，输入与调整大小通过 Theia 的 `AgentsService` 代理走 `agent-service` 的 RPC（`app/packages/agents/src/electron-browser/agents-electron-frontend-module.ts:27-31`）。
`现状` Web 前端位于 `app/packages/agents-web/src/components/Terminal.tsx:52-230`，横向标签栏加工具栏，xterm 封装位于 `app/packages/agents-web/src/terminal-client.ts:27-247`，输入通过浏览器 WebSocket 直接连接 `agent-service` 的 `/ws/terminal/:workspaceId/:terminalId`。
`现状` 主机侧 PTY 服务位于 `app/packages/agent-service/src/terminal.ts:43-195`，shell 探测与环境位于 `app/packages/agent-service/src/terminal-shells.ts:33-115`。

### 2.2 选择与复制

`现状` 选择依赖 xterm 内置行为，未设置选择相关选项，选中后通过 `onSelectionChange` 更新 `hasSelection` 状态（`app/packages/agents/src/ui/terminal/terminal-client.ts:124`，`app/packages/agents-web/src/terminal-client.ts:41`）。
`现状` IDE 的复制函数读取 `terminal.getSelection()`，调用 `navigator.clipboard.writeText`，失败时通过通知提示错误（`terminal-client.ts:214-231`）。
`现状` Web 的复制函数与 IDE 相同（`app/packages/agents-web/src/terminal-client.ts:96-105`）。
`现状` IDE 与 Web 前端的工具栏复制按钮在 `hasSelection` 为假时禁用，IDE 提示文字包含平台相关的 `TERMINAL_COPY_SHORTCUT`（`terminal-page.tsx:580-586`），Web 提示文字固定写为 `Copy selection (Ctrl+Shift+C / ⌘C)`（`Terminal.tsx:203`）。
`现状` 没有 `copyOnSelection` 设置，没有在选区变化时自动写入剪贴板的逻辑。

### 2.3 粘贴

`现状` IDE 的粘贴函数先检查 `canInput()`，再调用 `navigator.clipboard.readText()`，然后把文本交给 `terminal.paste(text)` 并恢复焦点（`terminal-client.ts:237-254`）。
`现状` IDE 的 `paste()` 在等待剪贴板读取完成后没有再次检查 `canInput()`，连接状态在等待期间变化时仍会调用 `terminal.paste(text)`。
`现状` Web 的粘贴函数在剪贴板读取完成后再次检查 `canInput()`，并在连接变化时提示用户重新粘贴（`app/packages/agents-web/src/terminal-client.ts:107-118`）。
`现状` IDE 与 Web 前端都没有多行粘贴确认、粘贴大小上限或剪贴板读取失败时的替代路径，剪贴板错误只显示通知（`terminal-client.ts:249-253`，`app/packages/agents-web/src/terminal-client.ts:115-117`）。
`现状` 退出状态与关闭状态的终端由 `canInput()` 拒绝输入（`terminal-client.ts:196-198`，`app/packages/agents-web/src/terminal-client.ts:83-85`），IDE 工具栏粘贴按钮在 `canPaste` 为假时禁用（`terminal-page.tsx:503`，`terminal-page.tsx:587-592`）。
`现状` 桌面端 `Ctrl+V` 或 `Cmd+V` 在 Theia 捕获阶段被键位注册表处理（`node_modules/@theia/core/lib/browser/common-frontend-contribution.js:754-761`），Theia 的命令处理器只替换输入框文本或调用 `document.execCommand('paste')`（`common-frontend-contribution.js:433-451`），`AgentsPasteContribution` 只在 Agent 输入框获得焦点时接管粘贴（`app/packages/agents/src/electron-browser/agents-paste-contribution.ts:22-47`），终端获得焦点时不会调用 `TerminalClient.paste()`。
`现状` Web 前端的终端没有 `paste` 事件或 `Ctrl+V` 的自定义处理，依赖浏览器默认粘贴事件交给 xterm 的文本框处理，工具栏粘贴走 `navigator.clipboard.readText()`。

### 2.4 右键与上下文菜单

`现状` IDE 与 Web 的终端代码中都没有 `contextmenu` 事件处理，也没有终端菜单项注册（`terminal-page.tsx`、`terminal-client.ts`、`Terminal.tsx`、`terminal-client.ts` 中均无相关处理）。
`现状` IDE 与 Web 前端创建 xterm 时都没有设置 `rightClickSelectsWord`、`macOptionClickForcesSelection` 等鼠标选项（`app/packages/agents/src/ui/terminal/terminal-client.ts:107-118`，`app/packages/agents-web/src/terminal-client.ts:35`），xterm 默认在 macOS 上将右键用于选词（xterm 默认选项 `rightClickSelectsWord` 在 macOS 为真），在 Windows 与 Linux 上右键不执行终端操作。
`现状` IDE 运行在 Electron 中，页面没有注册右键菜单，右键在 xterm 区域内没有可见响应；Web 界面右键触发浏览器默认菜单。

### 2.5 键盘处理

`现状` IDE 与 Web 前端都通过 `attachCustomKeyEventHandler` 注册键位处理函数，只识别复制组合键：`Ctrl+Shift+C`（不带 Meta）或 `Cmd+C`（不带 Ctrl），带 Alt 时不处理（`terminal-client.ts:180-194`，`app/packages/agents-web/src/terminal-client.ts:71-81`）。
`现状` 键位处理在输入法组合期间直接返回真，不拦截组合键（`terminal-client.ts:181-183`，`app/packages/agents-web/src/terminal-client.ts:72`）。
`现状` 桌面端 `Ctrl+C` 与 `Cmd+C` 由 Theia 的 `ctrlcmd+c` 键位在捕获阶段截获，`AgentsTerminalCopyContribution` 接管 `core.copy` 命令，焦点位于终端时 macOS 执行复制，Windows 与 Linux 执行 `interrupt()`（`app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts:20-32`，`terminal-client.ts:64-73`）。
`现状` `interrupt()` 直接发送 `\x03`（`terminal-client.ts:232-235`）。
`现状` 没有标签页快捷键，也没有字体缩放、查找、清空、新建标签页与关闭标签页的终端快捷键；标签页按钮获得焦点时支持方向键与 Home 与 End 切换（`terminal-page.tsx:445-465`，`app/packages/agents-web/src/components/Terminal.tsx:184-195`）。
`现状` 没有 `Shift+Insert`、`Ctrl+Insert` 等常见终端键位处理。

### 2.6 工具栏与提示

`现状` IDE 工具栏包含复制、粘贴、适配窗口按钮，复制提示包含 `TERMINAL_COPY_SHORTCUT`，粘贴提示只有 `Paste from clipboard`，适配提示为 `Fit terminal to the window`（`terminal-page.tsx:580-599`）。
`现状` IDE 的提示组件 `TerminalToolbarTip` 在指针进入与获得焦点时打开，按 Escape 或失焦时关闭（`terminal-page.tsx:84-116`）。
`现状` Web 工具栏包含复制、粘贴、适配窗口按钮，并额外在标签栏右侧显示连接详情弹出层（`Terminal.tsx:202-221`）。
`现状` Web 的提示组件 `TerminalTooltip` 使用 portal 渲染，支持悬停延迟关闭、Escape 关闭和交互式弹出层的点击固定（`app/packages/agents-web/src/components/TerminalTooltip.tsx:16-103`）。
`现状` IDE 与 Web 前端的复制与粘贴按钮都没有右键长按菜单、也没有显示快捷键的粘贴提示。

### 2.7 链接

`现状` IDE 与 Web 前端都没有注册 xterm 的 `registerLinkProvider`、`linkHandler` 或 OSC 8 链接处理，也没有把终端链接交给外部浏览器打开的逻辑（`terminal-client.ts:107-166`，`app/packages/agents-web/src/terminal-client.ts:34-58`）。
`现状` 主机侧存在工作区文件链接解析接口，但终端输出没有接入该接口。

### 2.8 缩放与字体

`现状` IDE 的外观设置只有 `fontFamily` 与 `fontSize`，默认 `fontSize` 为 `14`，范围 `10` 到 `30`，旧默认外观会在读取时迁移到当前默认值（`app/packages/agents/src/ui/terminal/terminal-appearance.ts:1-44`）。
`现状` Web 的外观设置也只有 `fontFamily` 与 `fontSize`，默认 `fontSize` 为 `13`，范围 `10` 到 `30`，保存在 `localStorage` 的 `arkcode-terminal-appearance` 键中（`app/packages/agents-web/src/terminal-preferences.ts:1-56`）。
`现状` IDE 与 Web 前端的设置界面都提供字体族、字体大小与恢复默认按钮，修改后立即应用到已打开面板并重新适配尺寸（`app/packages/agents/src/ui/terminal/terminal-settings.tsx:230-267`，`app/packages/agents-web/src/components/TerminalSettings.tsx:148-156`，`terminal-client.ts:269-277`，`app/packages/agents-web/src/terminal-client.ts:129-135`）。
`现状` 没有缩放快捷键，没有滚轮缩放，没有大小显示或当前缩放比例显示；默认字号在 IDE 与 Web 中不一致。

### 2.9 标签页生命周期

`现状` IDE 在页面挂载时读取主机终端列表，列表为空且当前前端会话尚未为该工作区自动创建过终端时创建终端（`terminal-page.tsx:21`，`terminal-page.tsx:314-345`）。
`现状` IDE 在每个工作区路径下把当前标签页保存到 `terminal.active:<path>`，侧栏宽度保存在 `terminal.sidebarWidth`，外观保存在 `terminal.appearance`（`terminal-page.tsx:10-12`，`terminal-page.tsx:349-390`）。
`现状` IDE 关闭标签页调用 `closeTerminal`，主机侧 `release` 结束进程并清理输出缓存，页面关闭失败时显示通知（`terminal-page.tsx:417-438`，`app/packages/agent-service/src/terminal.ts:149-164`）。
`现状` 关闭正在运行命令的终端不弹出确认框，快捷键也不触发新建或关闭标签页。
`现状` Web 在首次加载且没有终端时创建终端，标签页在窗口获得焦点、文档可见性变化与每 10 秒定时轮询时同步（`Terminal.tsx:124-156`），当前标签页保存在 `localStorage` 的 `arkcode-terminal-active:<pathname>:<workspaceId>` 键中（`Terminal.tsx:53`，`Terminal.tsx:92-97`）。
`现状` IDE 与 Web 前端的标签标题来自主机分配的 `Terminal <n>`，Web 界面把标题显示为 `Tab <n>`（`Terminal.tsx:12`，`app/packages/agent-service/src/terminal.ts:72-73`）。

### 2.10 复制粘贴数据路径与编码限制

`现状` IDE 复制路径为 `TerminalClient.copy()` 读取 xterm 选区后调用 `navigator.clipboard.writeText`，不经过主机 RPC（`terminal-client.ts:214-231`）。
`现状` IDE 粘贴路径为 `TerminalClient.paste()` 读取剪贴板文本后调用 `terminal.paste(text)`，xterm 触发 `onData`，`sendInput` 调用 `AgentsService.writeTerminal(id, data)`（`terminal-client.ts:200-211`，`terminal-client.ts:237-254`）。
`现状` IDE 的 `writeTerminal` 在 `agents-backend-service.ts:593-603` 中转发给 `TerminalStream.write`，`TerminalStream` 通过代理 WebSocket 发送 JSON 文本消息 `{ type: "input", data }`（`app/packages/agents/src/backend/agent-service/terminal-stream.ts:104-109`，`terminal-stream.ts:145-152`）。
`现状` `agent-service` 侧解析该 JSON 并对运行中的终端调用 `process.write(message.data)`，没有长度校验（`app/packages/agent-service/src/terminal.ts:121-139`）。
`现状` Web 粘贴路径为 `terminal.paste(text)` 触发 `onData`，`sendInput` 通过浏览器 WebSocket 发送同样的 JSON 文本消息 `{ type: "input", data }`（`app/packages/agents-web/src/terminal-client.ts:87-94`）。
`现状` 输出方向由 `processPty.onData` 生成，主机按 UTF-16 码元长度累计 `offset`，缓存 `chunks` 并按订阅广播 `{ type: "output", data, offset }`（`app/packages/agent-service/src/terminal.ts:78-82`）。
`现状` 输出缓存没有上限，只有关闭终端时才清空（`terminal.ts:149-164`）。
`现状` 重连时客户端按 `offset` 请求 `attach`，主机用二分查找取出缺失后缀并在 `ready` 帧中回放（`terminal.ts:99-119`，`terminal-stream.ts:54-105`，`terminal-client.ts:343-380`，`app/packages/agents-web/src/terminal-client.ts:196-238`）。
`现状` 编码方式在服务边界都是 JSON 字符串，偏移量按 UTF-16 码元计数，剪贴板与 RPC 之间没有字节级转换。
`现状` 大小限制方面，Fastify 的 HTTP `bodyLimit` 为 `1024 * 1024` 字节（`app/packages/agent-service/src/index.ts:65`），该限制作用于 REST 请求体，不作用于 WebSocket 输入消息；WebSocket 的 `maxPayload` 为 `28 * 1024 * 1024` 字节（`index.ts:135`），单条文本消息超过该值时连接会被 WebSocket 层关闭。
`现状` 终端输入、粘贴文本与 xterm 输出写入都没有客户端侧的长度检查与分片发送逻辑。

### 2.11 问题列表

| 编号 | 现象 | 原因与证据 |
|---|---|---|
| P-01 | Windows 与 Linux 上选中文本后按 `Ctrl+C` 发送中断信号，选区没有被复制 | `AgentsTerminalCopyContribution` 在非 macOS 一律调用 `client.interrupt()`（`app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts:20-32`） |
| P-02 | 桌面端复制依赖 Theia 捕获阶段命令与 `focusedTerminalClient()` 的文本框焦点匹配，焦点判定失败时落到 Theia 默认复制空文本框 | `terminal-client.ts:64-77`，`common-frontend-contribution.js:754-761` |
| P-03 | 桌面端 `Ctrl+V` 或 `Cmd+V` 绕过 `TerminalClient.paste()`，不执行退出状态检查、括号粘贴统一入口与错误提示 | `common-frontend-contribution.js:433-451`，`agents-paste-contribution.ts:22-47`，`terminal-client.ts:237-254` |
| P-04 | 复制与粘贴直接调用 `navigator.clipboard`，在 Electron 或非安全上下文 Web 中拒绝访问后没有替代实现 | `terminal-client.ts:214-254`，`app/packages/agents-web/src/terminal-client.ts:96-118` |
| P-05 | IDE 粘贴在等待剪贴板读取后没有重新检查连接与运行状态，可能在终端关闭后调用 `terminal.paste` | `terminal-client.ts:237-254`，对比 `app/packages/agents-web/src/terminal-client.ts:110-112` |
| P-06 | 多行粘贴没有确认提示与大小上限，未开启括号粘贴模式的程序会逐行执行命令，超过 WebSocket 上限的文本会断开连接 | `terminal-client.ts:237-254`，`app/packages/agents-web/src/terminal-client.ts:107-118`，`index.ts:135` |
| P-07 | IDE 与 Web 前端都没有终端右键菜单，macOS 右键默认变成 xterm 选词，Windows 与 Linux 右键没有终端操作，Web 界面弹出浏览器菜单 | `terminal-client.ts:107-118`，`app/packages/agents-web/src/terminal-client.ts:35`，IDE 与 Web 前端都没有 `contextmenu` 处理 |
| P-08 | 显示给用户的快捷键文字不统一，Web 工具栏固定显示 `Ctrl+Shift+C / ⌘C`，Web 设置页文字同时列出 macOS 与 Windows 组合 | `Terminal.tsx:203`，`app/packages/agents-web/src/components/TerminalSettings.tsx:157`，规则见 `app/docs/standard/README.md:101` |
| P-09 | IDE 设置页提示文字称 `Ctrl+C` 中断命令，在实现“有选区时复制”后该文字与行为不一致 | `app/packages/agents/src/ui/terminal/terminal-settings.tsx:269-272` |
| P-10 | 缺少缩放、新建标签页、关闭标签页、切换标签页、查找与清空终端的快捷键 | IDE 与 Web 前端只处理复制组合键（`terminal-client.ts:180-194`，`app/packages/agents-web/src/terminal-client.ts:71-81`） |
| P-11 | 终端输出中的 URL 与 OSC 8 链接无法点击打开 | IDE 与 Web 前端均未注册链接提供器或链接处理器 |
| P-12 | 全屏程序开启鼠标上报后，没有说明与设置项让用户通过修饰键保留文本选区 | IDE 与 Web 前端未设置鼠标相关 xterm 选项，也没有提示 |
| P-13 | IDE 与 Web 默认字号不一致，分别为 `14` 与 `13`，同一用户在 IDE 与 Web 界面中看到不同字号 | `terminal-appearance.ts:14`，`terminal-preferences.ts:5` |
| P-14 | 关闭正在运行命令的终端直接结束进程，没有确认机制，误触关闭按钮会丢失正在执行的命令 | `terminal-page.tsx:417-438`，`Terminal.tsx:158-177`，`terminal.ts:149-164` |

问题列表共 14 条。

## 3 交互设计总则

### 3.1 决策优先级

`提案` 终端区域内出现按键或鼠标事件时，按以下顺序决定处理方式，排在前面的规则优先：
1. 输入法组合期间的事件交给输入法处理。
2. 客户端平台的显式终端快捷键表（第 7 节）处理该事件。
3. 文本选区与剪贴板操作规则（第 4 节与第 5 节）处理该事件。
4. 鼠标上报模式（应用启用鼠标追踪时）的规则（第 8 节）处理该事件。
5. 应用键盘模式（应用光标键模式等）的规则交给 xterm 默认处理。
6. 其余按键、滚轮与字符输入交给 xterm，再由 xterm 发送给 PTY。

### 3.2 选区优先规则

`提案` 文本选区属于用户层，选区存在时，复制类动作优先作用于选区，中断信号仅在平台规则要求时发送。
`提案` 选区在终端输出追加、标签页切换与字体缩放时保持，只有当用户点击其他位置、按下普通字符键或调用清除选区动作时才清除。
`提案` 标签页切换不会清除隐藏面板中的选区，切换回原标签页后仍可复制该选区。

### 3.3 鼠标上报模式规则

`提案` 应用启用鼠标上报模式时，普通左键拖动、单击与滚轮事件发送给应用。
`提案` 用户在鼠标上报模式下按住 `Shift` 再按下左键或拖动时，xterm 进入绕过鼠标上报的选区模式，选区事件由终端界面处理。
`提案` 用户在鼠标上报模式下使用右键菜单或右键粘贴时，终端界面处理菜单与粘贴动作。
`提案` 终端界面在鼠标上报模式开启时通过状态提示告知用户按住 `Shift` 可以选择文本，提示文字由客户端界面语言决定。

### 3.4 应用键盘模式规则

`提案` 应用启用应用光标键模式或应用数字键区模式时，方向键、Home、End、PageUp、PageDown 与数字键区按键继续由 xterm 按应用模式编码，快捷键表不占用这些按键。
`提案` 快捷键表只占用带 `Ctrl`、`Command`、`Shift`、`Alt` 的组合键，普通字符键、功能键与单独修饰键都不占用。
`提案` `Alt` 组合键默认发送给应用，终端界面不把 `Alt` 组合键用于复制、粘贴、缩放或标签页操作。
`提案` 当快捷键组合与 xterm 默认键位冲突时，以第 7 节的快捷键表为准，并由自定义键位处理函数返回假值阻止 xterm 再次处理；第 7 节没有列出的组合键继续沿用 xterm 默认行为。

### 3.5 平台差异总则

`提案` 快捷键行为与显示文字读取客户端平台，主机平台只用于 shell 与路径判断，该原则遵循 `app/docs/standard/README.md:104`。
`提案` macOS 客户端使用 `Command` 作为主要修饰键，复制使用 `Cmd+C`，粘贴使用 `Cmd+V`，中断固定使用 `Ctrl+C`。
`提案` Windows 与 Linux 客户端使用 `Ctrl+Shift` 作为复制、粘贴、新建标签页、关闭标签页与查找的修饰键组合，`Ctrl+C` 在无选区时发送中断、在有选区时复制选区。
`提案` 所有平台上的显示文字都来自平台辅助函数，Web 界面新增与 IDE 等价的平台辅助模块，界面组件不得内联平台快捷键文字。

## 4 选择与复制

### 4.1 选择触发方式

`提案` 鼠标左键拖动创建字符选区，双击选择单词，三击选择整行，`Shift+单击` 扩展选区，这些行为使用 xterm 默认实现与默认单词分隔符。
`提案` 终端获得焦点后 `Ctrl+A` 在 Windows 与 Linux 上发送到应用并由 shell 处理行首，在 macOS 上 `Cmd+A` 执行终端全选；全选动作不发送输入字节。
`提案` 用户按下 `Shift+PageUp` 与 `Shift+PageDown` 时，在回滚缓冲区中翻页，该行为遵循 xterm 默认键位。
`提案` 复制动作不改变现有选区，复制完成后选区保持可见，直到用户点击终端、输入字符或切换标签页。

### 4.2 复制动作与剪贴板写入

`提案` 复制动作读取 `terminal.getSelection()`，选区为空时显示通知并结束动作。
`提案` IDE 前端优先使用 Theia 的 `ClipboardService` 写入文本，该服务在 Electron 中由桌面外壳提供剪贴板实现；写入失败时回退到 `navigator.clipboard.writeText`，上述写入方式都失败时显示错误通知。
`提案` Web 前端优先使用 `navigator.clipboard.writeText`；在非安全上下文中回退到隐藏文本框加 `document.execCommand('copy')`；仍然失败时显示错误通知，并提示用户在系统菜单中复制。
`提案` 复制成功时不显示持续通知，改为通过工具栏图标短时反馈或状态文本反馈，避免每次复制都覆盖状态条中的错误信息。
`提案` 开启 `copyOnSelection` 时，用户在 xterm 中松开鼠标且存在选区后，延迟 100 毫秒自动执行复制动作；拖选过程中不重复写入剪贴板，自动复制失败时不重复弹出通知。

### 4.3 平台复制规则

`提案` macOS 客户端中 `Cmd+C` 复制选区，`Ctrl+C` 在存在选区时仍发送中断信号，不执行复制。
`提案` Windows 与 Linux 客户端中 `Ctrl+Shift+C` 复制选区，`Ctrl+C` 在存在选区时复制选区，在不存在选区时发送中断信号。
`提案` Windows 与 Linux 客户端中 `Ctrl+Insert` 复制选区，`Shift+Insert` 粘贴剪贴板文本，这些键位作为传统键位补充。
`提案` 桌面端 `core.copy` 命令处理器在焦点位于终端时统一调用终端复制逻辑，Windows 与 Linux 的 `Ctrl+C` 在无选区时调用终端中断逻辑。
`提案` 复制快捷键在终端面板获得焦点时生效，焦点位于设置对话框、标签页按钮或工具栏按钮时不生效，此时使用对应的界面默认行为。

## 5 粘贴

### 5.1 平台快捷键与入口

`提案` macOS 客户端使用 `Cmd+V` 粘贴，Windows 与 Linux 客户端使用 `Ctrl+V` 与 `Shift+Insert` 粘贴。
`提案` 工具栏粘贴按钮与右键菜单粘贴项调用与快捷键相同的粘贴入口，入口统一为 `TerminalClient.paste()` 或 Web 对应的同名方法。
`提案` Web 前端处理 xterm 文本框的原生 `paste` 事件时，把事件中的 `clipboardData` 文本交给统一粘贴入口，并在该入口中执行确认、大小上限与连接状态检查。
`提案` 桌面端 `core.paste` 命令处理器在焦点位于终端时把剪贴板文本交给终端统一粘贴入口，并阻止 Theia 默认处理器向 xterm 文本框执行 `insertText`。
`提案` 所有粘贴文本先经过统一入口的检查与确认，再交给 `terminal.paste(text)`；界面代码不直接把文本写入 `sendInput`。

### 5.2 剪贴板读取

`提案` IDE 前端优先通过 Theia 的 `ClipboardService.readText()` 读取剪贴板文本，失败时回退到 `navigator.clipboard.readText()`；Web 前端使用 `navigator.clipboard.readText()`。
`提案` 剪贴板读取失败且浏览器提供原生粘贴事件时，界面提示用户使用浏览器或系统菜单中的粘贴命令，并在提示中显示当前平台的粘贴快捷键文字。
`提案` 剪贴板读取完成后重新检查终端状态，状态不再是运行中或连接已断开时显示错误通知并放弃发送，不写入任何字节。
`提案` 剪贴板文本为空时静默结束粘贴动作，不显示错误通知。

### 5.3 多行粘贴与括号粘贴模式

`提案` 粘贴入口通过 `terminal.modes.bracketedPasteMode` 判断当前应用是否开启括号粘贴模式。
`提案` 括号粘贴模式开启时，`terminal.paste(text)` 按 xterm 规则用 `ESC[200~` 与 `ESC[201~` 包裹文本，文本中的换行按粘贴内容发送，不触发逐行执行。
`提案` 括号粘贴模式关闭时，`pasteConfirmation` 的默认值 `multiline` 对包含换行的文本显示确认对话框，对话框列出文本行数与前几行预览，用户确认后发送，用户取消后不发送任何字节。
`提案` `pasteConfirmation` 取值为 `always` 时，任何包含换行的文本都显示确认对话框，即使括号粘贴模式已经开启；取值为 `off` 时不显示确认对话框。
`提案` 确认对话框的标题为当前终端标题，按钮文字来自界面本地化文本，默认焦点位于取消按钮。
`提案` 粘贴确认对话框显示期间，终端不接收键盘输入，对话框关闭后焦点返回终端。

### 5.4 粘贴大小上限与分片发送

`提案` 粘贴文本长度以 UTF-16 码元计数，单次粘贴上限为 `1048576` 码元，该值低于 WebSocket 的 `28 * 1024 * 1024` 字节限制，并为括号包裹留出余量。
`提案` 文本超过上限时，界面显示错误通知并说明上限值，不截断文本，也不发送部分内容。
`提案` 通过检查的文本按 `8192` 码元分片发送，分片在客户端按顺序调用 `sendInput`，IDE 的分片依次调用 `writeTerminal`，Web 的分片依次写入同一 WebSocket。
`提案` 括号粘贴模式下首片包含起始标记，末片包含结束标记，分片边界不插入额外字符。
`提案` 发送分片期间终端进入关闭或断开状态时，界面停止后续分片并显示错误通知。

### 5.5 退出终端与关闭终端的处理

`提案` 已退出、已关闭或正在关闭的终端拒绝粘贴，工具栏粘贴按钮、右键菜单粘贴项与快捷键都显示内容相同的错误通知，通知文字说明需要新建终端或重新连接。
`提案` 退出终端的缓冲区保持可见并允许选择与复制，复制动作不受终端退出状态限制，只有在终端已被远端移除而界面仍保留缓冲区时复制仍可用。

## 6 右键行为

### 6.1 各平台默认行为

`提案` 所有平台默认把右键绑定到 `menu`，在鼠标位置弹出终端上下文菜单，不把右键直接用于粘贴，避免与浏览器右键习惯差异过大以及误粘贴。
`提案` macOS 客户端关闭 xterm 的 `rightClickSelectsWord` 选项，右键选择单词行为改由菜单中的 `Select Word` 项提供，避免用户想打开菜单时意外改变选区。
`提案` Windows 与 Linux 客户端默认右键同样打开终端上下文菜单，与 VS Code 集成终端的默认行为一致。
`提案` Web 界面在 xterm 区域内阻止浏览器默认右键菜单，保证终端菜单在所有浏览器中一致。

### 6.2 可配置取值与行为

`提案` 用户可通过设置项 `rightClickBehavior` 配置右键行为，允许取值为 `menu`、`paste`、`copyPaste` 与 `none`，默认值为 `menu`。
`提案` 取值为 `menu` 时，右键打开上下文菜单（第 6.3 节）。
`提案` 取值为 `paste` 时，右键直接执行粘贴入口，粘贴仍遵循连接状态检查、多行确认与大小上限。
`提案` 取值为 `copyPaste` 时，存在选区则执行复制并清除选区，不存在选区则执行粘贴入口。
`提案` 取值为 `none` 时，终端区域不处理右键，界面不显示菜单也不发送粘贴。
`提案` 右键菜单打开时保持当前选区，点击菜单外部关闭菜单并恢复终端焦点。

### 6.3 菜单项与启用条件

| 菜单项 | 启用条件 | 行为 |
|---|---|---|
| Open Link | 右键位置存在链接 | 在外部浏览器打开该链接，见第 8 节 |
| Copy | 存在选区 | 执行复制动作，写入剪贴板 |
| Paste | 终端运行中且连接状态为已连接且不在关闭中 | 执行粘贴入口，包含确认与上限检查 |
| Select All | 终端缓冲区存在内容 | 执行 xterm 全选，不改变剪贴板 |
| Select Word | 始终可用 | 选中右键位置的单词作为选区，不写入剪贴板 |
| Find | 始终可用 | 打开终端查找栏，见第 7 节 |
| Clear | 终端缓冲区存在内容 | 清空 xterm 缓冲区并保留当前提示行，不向 PTY 发送字节 |
| New Terminal | 页面可创建终端 | 新建标签页 |
| Close Terminal | 标签页不在关闭中 | 请求关闭当前标签页，运行中命令显示确认 |

`提案` 菜单项顺序固定为打开链接、复制、粘贴、分隔线、全选、选词、查找、清空、分隔线、新建终端、关闭终端，打开链接项只在右键位置存在链接时出现。
`提案` 菜单项显示对应快捷键文字，文字由客户端平台辅助函数生成。
`提案` 菜单使用 role 为 `menu` 的容器与 role 为 `menuitem` 的条目，支持上下方向键移动、Enter 执行、Escape 关闭，并在关闭后把焦点返回 xterm。

## 7 快捷键表

### 7.1 终端快捷键

| 动作 | macOS 客户端 | Windows 与 Linux 客户端 | 行为与冲突处理 |
|---|---|---|---|
| 复制选区 | `Cmd+C` | `Ctrl+Shift+C`、`Ctrl+C`（有选区）、`Ctrl+Insert` | 有选区时复制，无选区时 `Ctrl+C` 中断；拦截 xterm 默认复制与 Theia 默认复制 |
| 粘贴 | `Cmd+V`、`Shift+Insert` | `Ctrl+V`、`Shift+Insert` | 统一进入粘贴入口，执行确认与上限检查 |
| 中断命令 | `Ctrl+C` | `Ctrl+C`（无选区） | 发送 `\x03`，有选区时由复制规则优先 |
| 挂起进程 | `Ctrl+Z` | `Ctrl+Z` | 始终发送给应用，不进快捷复制规则；macOS 上不占用 `Cmd+Z` |
| 清空终端 | `Cmd+K` | `Ctrl+Shift+K` | 清空 xterm 缓冲区并保持当前行提示符，不向 PTY 发送控制字符 |
| 放大字号 | `Cmd+=` | `Ctrl+Shift+=` | 等效于 `Cmd++` 与 `Ctrl+Shift++`，按缩放步长调整并重新适配 |
| 缩小字号 | `Cmd+-` | `Ctrl+Shift+-` | 按缩放步长调整并重新适配 |
| 重置字号 | `Cmd+0` | `Ctrl+Shift+0` | 缩放比例恢复 `100`，基础字号保持用户设置 |
| 新建标签页 | `Cmd+T` | `Ctrl+Shift+T` | 创建终端并切换到新标签页，尺寸沿用当前活动终端 |
| 关闭标签页 | `Cmd+W` | `Ctrl+Shift+W` | 关闭当前标签页，运行中命令先显示确认 |
| 切换到后一标签页 | `Ctrl+Tab`、`Cmd+Shift+]` | `Ctrl+Tab` | 循环切换标签页并聚焦终端 |
| 切换到前一标签页 | `Ctrl+Shift+Tab`、`Cmd+Shift+[` | `Ctrl+Shift+Tab` | 循环切换标签页并聚焦终端 |
| 查找 | `Cmd+F` | `Ctrl+Shift+F` | 打开终端查找栏，`Enter` 跳转到后续匹配、`Shift+Enter` 跳转到前面匹配、`Escape` 关闭 |
| 打开链接 | `Cmd+单击` | `Ctrl+单击` | 使用系统浏览器打开，见第 8 节 |
| 绕过鼠标上报选区 | 按住 `Shift` 拖动 | 按住 `Shift` 拖动 | 在鼠标上报模式下创建文本选区 |

### 7.2 冲突处理规则

`提案` 快捷键在终端面板内通过 xterm 自定义键位处理函数与 Theia 键位注册表配合实现；桌面端与终端相关的键位注册使用终端焦点上下文，只有焦点位于活动终端文本框时才匹配。
`提案` `Ctrl+C` 与 `Ctrl+V` 在 Theia 捕获阶段的默认匹配由终端命令处理器接管；处理器返回后不再执行 Theia 核心复制与粘贴逻辑，`Ctrl+Z` 与 `Ctrl+Shift+Z` 在 Windows 与 Linux 上不占用，`Cmd+Z` 在 macOS 上不占用。
`提案` 字体缩放快捷键只在终端面板获得焦点时调整终端字号，不触发 Theia 工作台缩放；焦点位于编辑器或 Agent 页面时继续使用工作台缩放。
`提案` 查找快捷键只打开终端查找栏，不触发编辑器查找或页面内查找；查找栏打开时按键先交给查找输入框。
`提案` `Ctrl+Tab` 与 `Ctrl+Shift+Tab` 只在终端页面内生效，不切换到其他 Theia 视图。
`提案` 应用开启鼠标上报或应用键盘模式时，第 3.4 节列出的方向键、Home、End、PageUp、PageDown 与功能键继续交给应用，终端快捷键表不拦截这些按键。
`提案` 输入法组合期间所有快捷键都不触发，组合结束后恢复。

### 7.3 快捷键显示文字

`提案` IDE 继续从 `app/packages/agents/src/ui/keyboard.ts` 导出平台判断常量与快捷键文字常量，新增 `TERMINAL_PASTE_SHORTCUT`、`TERMINAL_NEW_TAB_SHORTCUT`、`TERMINAL_CLOSE_TAB_SHORTCUT`、`TERMINAL_FIND_SHORTCUT`、`TERMINAL_ZOOM_IN_SHORTCUT`、`TERMINAL_ZOOM_OUT_SHORTCUT`、`TERMINAL_ZOOM_RESET_SHORTCUT` 与 `TERMINAL_LINK_SHORTCUT`。
`提案` Web 新增 `app/packages/agents-web/src/keyboard.ts`，按相同的导出名称与相同的平台判断方式生成文字，判断依据为客户端 `navigator` 信息。
`提案` 工具栏提示、右键菜单、设置页提示与确认对话框中的快捷键文字都读取上述常量，界面组件不写死平台组合。

## 8 鼠标与链接

### 8.1 文本选择与鼠标上报

`提案` 普通模式下左键拖动选择字符，双击选择单词，三击选择整行，右键长按或拖动不改变选区。
`提案` 应用启用鼠标上报模式时，xterm 默认把鼠标事件发送给应用，用户按住 `Shift` 再点击或拖动时由 xterm 创建文本选区，终端界面不额外拦截修饰键。
`提案` 鼠标上报模式开启时，工具栏下方显示提示条，文字说明按住 `Shift` 可以选择文本，提示条在当前终端关闭鼠标上报模式或终端切换后消失。
`提案` macOS 上按住 `Option` 点击不创建选区，`Option` 点击保持 xterm 默认的移动光标行为；绕过鼠标上报的选区动作只使用 `Shift`。

### 8.2 滚轮与回滚

`提案` 普通模式下滚轮按 xterm 默认的 `scrollSensitivity` 滚动回滚缓冲区，回滚缓冲区保留 `100000` 行，该值保持当前代码设置（`terminal-client.ts:114`，`app/packages/agents-web/src/terminal-client.ts:35`）。
`提案` 应用启用鼠标上报模式时，滚轮事件优先发送给应用；按住 `Shift` 滚动时由终端界面滚动回滚缓冲区。
`提案` 按下 `Shift+PageUp` 与 `Shift+PageDown` 翻页，按下 `Ctrl+Home` 或 `Cmd+Up` 跳转到回滚顶部，按下 `Ctrl+End` 或 `Cmd+Down` 跳转到底部。
`提案` 用户位于回滚缓冲区时，新输出追加不改变视口位置；用户回到顶部或底部后恢复自动跟随行为。
`提案` 字体大小或缩放比例变化导致列行变化时，若视图位于底部则保持底部跟随，否则保持当前视口行号，该规则沿用当前 `fit()` 逻辑（`terminal-client.ts:325-341`，`app/packages/agents-web/src/terminal-client.ts:161-177`）。

### 8.3 链接识别与打开

`提案` 终端界面为 xterm 注册链接提供器，识别 http 与 https URL 以及符合路径格式的工作区文件引用。
`提案` 链接在鼠标悬停到对应文本上时显示下划线，状态栏或提示泡显示目标地址。
`提案` macOS 客户端使用 `Cmd+单击` 打开链接，Windows 与 Linux 客户端使用 `Ctrl+单击` 打开链接；修饰键未按下时单击保持普通点击行为，不打开链接。
`提案` 外部链接交给现有外部链接打开逻辑，IDE 走 `openExternal` 接口，Web 走 `window.open` 并设置 `noopener`。
`提案` 工作区文件链接先调用工作区文件链接解析接口，解析成功后打开编辑器，解析失败时显示错误通知。
`提案` 链接打开动作不向 PTY 发送任何字节，也不改变终端选区。
`提案` OSC 8 超链接在 xterm 解析后使用相同打开规则，链接文本显示在状态栏提示中。

## 9 设置项

`提案` 以下设置保存在客户端，IDE 存入 `AgentsUiPlatform` 存储，Web 存入 `localStorage`；设置作用于读取它的客户端与浏览器，不写入主机侧终端设置。

| 名称 | 默认值 | 允许取值 | 作用范围 | 说明 |
|---|---|---|---|---|
| `copyOnSelection` | `false` | `true`、`false` | 客户端全局，立即生效 | 选中文本松开鼠标后自动写入剪贴板，失败时不重复提示 |
| `rightClickBehavior` | `menu` | `menu`、`paste`、`copyPaste`、`none` | 客户端全局，立即生效 | 见第 6.2 节；所有平台默认值为 `menu`，macOS 关闭 `rightClickSelectsWord` |
| `pasteConfirmation` | `multiline` | `multiline`、`always`、`off` | 客户端全局，立即生效 | `multiline` 在括号粘贴模式关闭且文本包含换行时确认 |
| `fontSize` | `14` | `10` 到 `30` 的整数像素 | 客户端全局，立即生效 | 基础字号；Web 旧存储的 `13` 保持为用户值 |
| `zoom` | `100` | `50` 到 `200` 的整数百分比 | 客户端全局，立即生效，重置按钮恢复 `100` | 快捷键按 `10` 个百分点步长调整；实际字号为 `fontSize` 与 `zoom` 的乘积四舍五入后限制在 `10` 到 `30` |

`提案` `fontSize` 与 `zoom` 的乘积计算由共享的 `effectiveFontSize(fontSize, zoom)` 工具函数完成，IDE 与 Web 使用相同公式与范围限制。
`提案` 缩放快捷键修改 `zoom` 并持久化；`Reset font defaults` 按钮把 `fontFamily`、`fontSize` 与 `zoom` 一并恢复到默认值。
`提案` 设置界面新增交互设置分组，包含复制选区自动复制、右键行为与粘贴确认选择控件，分组文字来自本地化文本，快捷键说明按客户端平台生成（替代 `app/packages/agents/src/ui/terminal/terminal-settings.tsx:269-272` 与 `app/packages/agents-web/src/components/TerminalSettings.tsx:157` 中的固定文字）。
`提案` 设置项读取时执行类型与范围校验，非法值回退到默认值；`copyOnSelection` 在 Web 非安全上下文且剪贴板写入不可用时仍保持可选，但启用时显示首次提示说明浏览器限制。

## 10 平台差异实现位置

`提案` 平台差异只出现在仓库规定的实现位置，新增差异按以下清单放置：
- 客户端快捷键文字与平台判断常量：`app/packages/agents/src/ui/keyboard.ts`（IDE，沿用 `IS_MAC_CLIENT`）与新增的 `app/packages/agents-web/src/keyboard.ts`（Web，读取 `navigator` 判断客户端平台）；Theia 包中需要判断桌面平台的位置继续使用 `@theia/core/lib/common/os` 的 `isOSX`（遵循 `app/docs/standard/README.md:101`）。
- 桌面端 Theia 命令与键位接管：`app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts` 与新增的终端粘贴与快捷键贡献，放在 `electron-browser` 目录。
- 终端界面交互实现：`app/packages/agents/src/ui/terminal/` 与 `app/packages/agents-web/src/`，该层只读取客户端平台辅助函数的常量，不直接判断 `process.platform`。
- 主机侧 shell、路径与平台环境：保持现有位置 `app/packages/agent-service/src/terminal-shells.ts`、`terminal.ts`、`node-pty-spawn-helper.ts`，本次交互设计不新增主机平台判断。
- 终端设置持久化：IDE 的 `terminal-appearance` 模块扩展为包含交互设置的外观与交互偏好模块，Web 的 `terminal-preferences.ts` 同步扩展，IDE 与 Web 的存储键与默认值保持一致。
- 文档更新：`app/docs/standard/README.md` 的跨平台规则列表在实施 Web 平台辅助模块时补充 `packages/agents-web/src/keyboard.ts`，双平台冒烟清单第 7 条在实施完成后补充右键粘贴与多行确认检查项。

`提案` 按照跨平台规则，涉及平台相关位置的改动在提交说明中写明已验证的平台，其余平台的验证列入待验证事项。

## 11 分阶段实施建议与验收标准

### 11.1 阶段划分

| 阶段 | 内容 | 主要文件 |
|---|---|---|
| 阶段 1 | 统一复制粘贴入口、剪贴板回退、多行确认、大小上限、分片发送、平台快捷键文字 | `terminal-client.ts`、`keyboard.ts`、`terminal-settings.tsx`、`agents-terminal-copy-contribution.ts`、新增粘贴贡献、`agents-web/src/terminal-client.ts`、`agents-web/src/keyboard.ts`、`TerminalSettings.tsx` |
| 阶段 2 | 右键行为与上下文菜单、菜单启用条件、macOS 关闭 `rightClickSelectsWord` | `terminal-page.tsx`、`Terminal.tsx`、IDE 与 Web 的 `terminal-client.ts`、新增菜单组件 |
| 阶段 3 | 标签页、缩放、查找、清空快捷键，链接提供器与鼠标上报选区提示 | `terminal-page.tsx`、`Terminal.tsx`、`keyboard.ts`、IDE 与 Web 的 `terminal-client.ts`、快捷键贡献 |
| 阶段 4 | `copyOnSelection` 与设置分组、关闭运行中终端确认、文档与冒烟清单更新 | 设置组件、IDE 与 Web 偏好模块、`app/docs/standard/README.md` |

`提案` 各阶段独立提交，阶段之间不破坏现有快捷键与工具栏按钮，阶段 1 优先解决 `Ctrl+C` 与粘贴失败问题。

### 11.2 验收标准

以下验收项要求操作者启动新快照后验证；源码改动只能通过新快照进入运行实例，操作者执行 `node scripts/arkcode-dev/arkcode.mjs build --label <label>` 后再执行 `node scripts/arkcode-dev/arkcode.mjs start <label>`，或者执行 `node scripts/arkcode-dev/arkcode.mjs preview` 启动并行实例（遵循 `app/docs/standard/README.md:57-66`）。
验收在 macOS 主机与 Windows 主机分别执行，Web 界面额外验证连接到另一平台主机时的快捷键行为按客户端平台变化。

阶段 1 验收项：
1. macOS 客户端：在运行中的终端执行 `echo hello`，选中输出文本按 `Cmd+C`，粘贴到文本编辑器得到完全相同文本，终端保持原选区；按 `Ctrl+C` 时命令收到中断信号，剪贴板内容不变。
2. Windows 客户端：选中输出文本按 `Ctrl+Shift+C` 复制成功；保持选区按 `Ctrl+C` 后剪贴板内容为选区文本且不发送中断；清除选区后按 `Ctrl+C` 后正在运行的命令被中断。
3. 各平台粘贴：运行中终端按平台粘贴快捷键发送剪贴板文本；剪贴板包含 `echo one\necho two` 且应用未开启括号粘贴时出现确认对话框，取消后终端没有新增输出，确认后文本按原样发送到终端。
4. 各平台粘贴上限：剪贴板文本超过 `1048576` 码元时出现错误通知，终端没有收到任何字节；粘贴 `200000` 码元文本时分片发送完成且内容顺序正确。
5. 退出终端：执行 `exit` 后按粘贴快捷键与点击工具栏粘贴按钮都显示需要新建终端的通知，终端没有新输入。
6. 快捷键文字：macOS 上工具栏复制提示显示命令键符号与 `C`，粘贴提示显示 `Cmd+V`；Windows 上分别显示 `Ctrl+Shift+C` 与 `Ctrl+V`；Web 界面在 macOS 客户端连接 Windows 主机时仍显示 macOS 组合。
7. 桌面端非终端焦点：在 Agent 输入框按 `Ctrl+V` 或 `Cmd+V` 粘贴文本与图片的行为与当前一致，终端粘贴逻辑不拦截该事件。

阶段 2 验收项：
1. macOS 与 Windows 上在终端内点击右键显示终端上下文菜单，菜单包含复制、粘贴、全选、查找、清空、新建终端与关闭终端；复制项在无选区时禁用，粘贴项在终端退出后禁用。
2. macOS 上右键不再改变选区文本，右键菜单打开后按 Escape 关闭并把焦点返回终端。
3. 把 `rightClickBehavior` 设为 `paste` 后右键直接粘贴并执行多行确认；设为 `copyPaste` 后存在选区时右键复制并清除选区，无选区时右键粘贴；设为 `none` 后右键没有菜单与粘贴动作。
4. Web 界面在终端区域右键时浏览器默认菜单不出现，终端菜单正常显示。

阶段 3 验收项：
1. macOS 上 `Cmd+T` 新建终端并切换，`Cmd+W` 关闭当前终端，`Cmd+Shift+]` 与 `Cmd+Shift+[` 切换相邻标签页；Windows 上 `Ctrl+Shift+T`、`Ctrl+Shift+W`、`Ctrl+Tab` 与 `Ctrl+Shift+Tab` 行为一致。
2. macOS 上 `Cmd+=` 放大字号，`Cmd+-` 缩小字号，`Cmd+0` 重置为 `100` 百分比；Windows 上对应的 `Ctrl+Shift+=`、`Ctrl+Shift+-`、`Ctrl+Shift+0` 生效；缩放时顶部状态条显示当前百分比，终端重新适配列行并保持底部跟随。
3. macOS 上 `Cmd+F` 与 Windows 上 `Ctrl+Shift+F` 打开终端查找栏，输入文本后 `Enter` 跳转到后续匹配，`Escape` 关闭并返回终端。
4. 运行 `printf '\e[?1000h'` 开启鼠标上报后拖动鼠标不创建选区，按住 `Shift` 拖动创建选区并可复制，界面显示按住 `Shift` 的提示。
5. 终端输出 `https://example.com` 后按住 `Cmd` 单击（macOS）或 `Ctrl` 单击（Windows）在系统浏览器打开该地址，终端没有收到输入字节。
6. 在 `vim` 中开启应用光标键模式后，方向键与 PageUp 行为保持应用内移动，快捷键表未拦截这些按键。

阶段 4 验收项：
1. 开启 `copyOnSelection` 后拖选文本松开鼠标，剪贴板内容为选区文本且没有重复通知；关闭该设置后拖选不写入剪贴板。
2. 设置界面显示复制选区自动复制、右键行为、粘贴确认与缩放重置控件，修改后刷新页面或重启应用仍保持；重置字体默认值后基础字号恢复 `14`、缩放恢复 `100`。
3. 关闭正在运行 `sleep 30` 的终端时出现确认对话框，取消后命令继续运行并保留标签页，确认后进程结束且标签页关闭。
4. 各平台冒烟清单第 7 条通过：默认 shell 启动、粘贴、复制选区（macOS `Cmd+C`，Windows `Ctrl+Shift+C`）与 `Ctrl+C` 中断命令都按本文规则工作。

### 11.3 已确认事项

日期：2026-12-15

以下事项已在 2026-12-15 的评审中确认：
- Windows 与 Linux 的右键默认行为确认选择 `menu`，与 VS Code 集成终端的默认行为一致；macOS 的右键默认行为同样选择 `menu`，并关闭 xterm 的 `rightClickSelectsWord`。
- 右键行为确认可通过设置项 `rightClickBehavior` 配置，允许取值为 `menu`、`paste`、`copyPaste`、`none`，默认值为 `menu`，所有平台一致。
- `pasteConfirmation` 的默认值确认选择 `multiline`，仅在括号粘贴模式关闭且粘贴文本包含换行时显示确认对话框。
- 关闭运行中终端的确认规则确认保留，只要终端处于运行中且当前命令尚未结束，就显示确认对话框。
- 基础字号默认值确认选择 `14`，Web 旧存储的 `13` 作为已有用户的值保留。
