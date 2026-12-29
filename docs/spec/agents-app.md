# 桌面 Agent 应用

本文记录 `packages/agents` 的分层、与服务进程的连接方式、界面结构与扩展点。代码位置以 `app/packages/agents/` 为基准。

## 分层与入口

包声明三个 Theia 扩展入口，见 `package.json` 的 `theiaExtensions`。

| 层 | 目录 | 入口 | 职责 |
| --- | --- | --- | --- |
| Electron 主进程 | `src/electron-main` | `agents-electron-main-module.ts` | 迁移旧版桌面设置到 `<ARKCODE_HOME>` |
| Theia 后端 | `src/backend` | `agents-backend-module.ts` | 服务连接管理、每窗口服务门面、会话数据流、本地终端宿主与终端设置 |
| 桌面前端 | `src/electron-browser` | `agents-electron-frontend-module.ts` | Agent 与 Terminal 应用、命令、状态栏与平台适配 |
| 共享定义 | `src/common` | `agents-api.ts`、`agent-service-api.ts` | RPC 命令名、帧类型与接口 |
| 共享界面 | `src/ui` | `index.ts`、`platform.ts` | 会话、输入、设置、记忆、终端与样式组件 |

`src/common/agents-api.ts` 定义 RPC 路径 `/services/arkcode-agents` 与命令名列表，该列表需要与 `AgentsService` 以及服务端请求分发保持一致。该文件同时定义 `selectTerminalWorkspace(path)` 命令，用于把 Theia 工作区目录绑定到 IDE 本地终端宿主。`src/common/agent-service-api.ts` 定义服务连接 RPC 路径 `/services/arkcode-agent-service`。

## 服务连接与生命周期

Theia 后端持有一个 `AgentServiceConnection`，见 `src/backend/agent-service/connection.ts`。该对象负责服务地址发现、登录信息缓存、进程生命周期命令、健康探测与状态通知。

- 服务地址从 `<ARKCODE_HOME>/config.json` 的监听配置读取，默认使用 `https://127.0.0.1:8444`。
- 连接提示保存在 `<ARKCODE_HOME>/ide-service.json`，包含地址、用户名、记住的会话、持久客户端标识。
- 进程生命周期通过 `ARKCODE_AGENT_CLI` 或仓库的 `bin/arkcode.mjs` 执行启动、停止与重启，执行时设置 `ARKCODE_HOME`。
- 健康探测访问 `/api/health` 与 `/api/auth/session`，请求头携带客户端标识、版本与所需 `serviceApi`。
- 连接状态包含 `unknown`、`stopped`、`unreachable`、`unauthorized`、`incompatible` 与 `connected`。探测结果缓存 2 秒，后台降级探测间隔 30 秒。用户手动重试时，`AgentServiceConnectionServiceImpl` 会将 `force` 参数传给 `AgentServiceConnection`，以便立即探测服务。Remote-SSH 隧道的恢复由 IDE 的本机后端负责，见 [IDE 外壳](ide-shell.md)。

Theia 后端为每个工作区页面的 RPC 连接创建独立的 `AgentsBackendService`，见 `src/backend/agents-backend-service.ts`。该门面绑定当前工作区，为每个会话维护独立的 WebSocket 流，并把服务数据转换为前端帧。终端相关的 RPC 方法委托给 `LocalTerminalHost` 与 `IdeTerminalSettings`，终端帧通过 `AgentsService` 的 RPC 推送客户端发送到前端。一个门面的帧只发送给自己的 RPC 客户端。

设计理由。服务进程与 IDE 分离后可以独立更新与重启，IDE 通过连接与后端门面获取会话数据。工作区页面各自维护会话流，页面的 RPC 连接关闭时，后端会释放对应的会话流。终端宿主位于 Theia 后端，IDE 终端在 agent-service 未连接时仍然可以使用。

前端通过 `AgentsServiceContribution` 展示服务状态并提供启动、连接与停止命令，通过 `AgentServiceFrontendStatus` 获取最新状态。状态栏条目位于 `agents-service-contribution.ts` 与 `agents-status-bar-contribution.ts`。

`AgentServiceAboutTab` 实现 `@arkcode/app-bar` 的 `ArkAboutTabContribution`，向 Ark 菜单 > About Ark Code 对话框提供 `Agent Service` 标签页。对话框包含 `Ark Code` 与 `Agent Service` 两个标签页，两个标签页共用顶部的版本卡片与来源标识，来源标识显示 `Installed release` 或 `Source build`，并显示对应的来源说明。`Agent Service` 标签页的 Updates 卡片提供 Check for updates、Include pre-releases 复选框（默认勾选）、候选版本信息与 Update 按钮，回滚入口位于次要操作区并在展开确认区后执行。任务卡片显示实时耗时、进度条、Check、Download、Verify、Install、Restart 五个步骤，以及 ready、重启确认倒计时、取消与失败重试流程。Installation details 默认折叠，列出服务版本、来源、Service API、当前与上一发行路径、随服务捆绑的 Web UI 路径、更新源、已连接 IDE 客户端与任务日志。`Agent Service` 界面只显示一个组件条目，Web UI 包含在 Agent Service 发行内容中，源码运行时更新与回滚入口不可用。标签页界面位于 `src/ui/about/agent-service-maintenance.tsx`，桌面入口位于 `src/electron-browser/agent-service-about-tab.tsx`。
Web UI 的 Settings > Maintenance 页面继续提供服务更新与回滚入口，并在 Agent service 区域显示 Web UI 随 Agent Service 一同发布。

## 前端应用与外壳

`AgentsAppV2` 实现 `AppContribution` 并注册为 Agent 应用。`TerminalApp` 实现 `AppContribution` 并注册为 Terminal 应用。两个应用都由 `@arkcode/app-bar` 的应用切换条承载。

Agent 应用的外壳结构如下。

- 左侧栏包含会话列表、宽度调整条与底部的 Memory 页面入口。Sessions 标题栏的右端提供齿轮图标按钮，点击后主区域在 Settings 页面与当前页面之间切换。
- 主区域按当前页面显示会话、设置、Memory 或空状态。
- 服务未连接或不兼容时，主区域显示对应面板与操作按钮。
- 外壳状态与会话存储位于 `AgentsShellSession`，不随 React 页面卸载而销毁，因此切换应用后仍保留会话、页面与设置状态。
- `AgentsPlatform` 封装打开文件、切换应用与写入导航历史的操作。
- `src/electron-browser/agents-file-drop-contribution.ts` 在窗口捕获阶段处理外部文件拖放，按当前应用把文件打开到 Editor、把绝对路径插入输入框或粘贴到 Terminal，规则见 [IDE 外壳](ide-shell.md#应用切换模型)。

`agents-app-v2.tsx` 中的导航状态包含工作区、会话、消息、页面、设置分区与活动的会话搜索状态，通过 `NavigationHistoryService` 与 Editor 的导航记录共同工作。活动搜索状态记录查询、过滤条件与视图，历史恢复会恢复搜索行的打开状态、查询内容、过滤条件与视图，缺少搜索状态的历史条目会清除并隐藏搜索结果视图。

## 界面组件地图

共享界面位于 `src/ui/`，按功能分为以下目录。

| 目录 | 内容 |
| --- | --- |
| `client` | `AgentsClient` 状态存储、IndexedDB 会话缓存与流式事件应用 |
| `conversation` | 会话视图、输入区、消息与轮次、工具调用、审批与问题卡片、子代理徽标、草稿与附件 |
| `pages` | Memory 页面、条目编辑、提案审阅与设置分区 |
| `settings` | 设置页面与对话框、分区列表、搜索过滤、模型预设、provider 插件、审批、项目指令与会话自动化 |
| `about` | About Ark Code 对话框的 Agent Service 标签页，显示服务来源、更新、回滚、重启与安装详情 |
| `terminal` | 终端页面、终端客户端、外观、设置、查找、上下文菜单与对话框 |
| `controls` 与 `style` | 下拉控件、等级标签、样式与调色板生成文件 |

界面组件与 Web UI 的对应组件在交互上保持一致。桌面界面使用 `--arkcode-agents-*` 前缀的调色板变量，Web 界面使用不带前缀的同一组角色，生成来源都在 `packages/palette`。

Agent 设置页面由 `src/ui/settings/settings-dialog.tsx` 的 `AgentsSettingsDialog` 渲染。桌面端以 `page` 模式挂载在 `packages/app-bar/src/browser/settings-page.tsx` 的共享设置外壳 `SettingsPage` 上，Web 端继续使用对话框模式。页面分类与作用域由 `src/ui/settings/settings-types.ts` 的 `agentsSettingsSections` 定义，左侧只列出当前作用域可用的分类，右侧一次只渲染当前分类，内容区按作用域与分类的组合分别保留滚动位置。各分区通过 `AgentsSettingsSectionProps` 的 `scope` 属性裁剪到当前作用域的内容块。作用域切换提供 Global 与 Workspace 两个选项，工作区未打开时 Workspace 不可用，工作区关闭时页面回退到 Global。桌面端页面使用共享外壳的页头、搜索框、作用域切换与单分类滚动内容区，页头的刷新与关闭按钮使用共享页头按钮样式的图标按钮。设置行采用左侧名称与说明、右侧控件的两列布局，多行字段与审批自动拒绝消息字段使用占满字段宽度的堆叠布局，操作按钮与操作行也占满内容宽度并靠右对齐。内容按钮高度与输入框、选择器一致为 30 像素，禁用的主按钮与次要按钮采用相同的中性外观，空状态采用无边框的扁平样式。页面顶部的分类标题、分区标题与作用域分组标题采用递减字号，带操作按钮的分区标题保持标题行高度并把按钮对齐到内容区右边缘。MCP 服务器元数据表按来源、传输路径、暴露范围与已注册操作四列布局，传输路径列占用剩余宽度。模型预设的层级编辑行分为两行，第一行显示层级名称、模型与思考等级，第二行显示占满宽度的描述输入框。

搜索框只过滤当前分类的行，过滤规则位于 `src/ui/settings/settings-search.tsx`。命中的行带 `data-settings-search-item` 标记，标题命中的行通过 `SettingsHeadingScope` 保留其全部子行，设置页面内打开的对话框通过 `SettingsSearchUnfiltered` 跳过过滤，分类内没有命中行时外壳显示统一的空状态。

Agent 界面提供会话内检索与跨会话检索。会话标题栏右侧的搜索按钮与全局 Find 命令共同打开会话内查找栏，快捷键为 macOS 上的 `⌘F` 与其它系统上的 `Ctrl+F`，查找栏组件位于 `src/ui/conversation/session-find-bar.tsx`，匹配、高亮与展开逻辑位于 `src/ui/conversation/conversation-find.ts`，全局命令路由位于 `src/electron-browser/agents-conversation-find-contribution.ts`。查找栏按 AI 消息、User 消息、Tool calls 与 Sub-agent 分类过滤，默认开启 AI 与 User，关闭 Tool calls 与 Sub-agent，并使用 CSS Custom Highlight 标记全部匹配与当前匹配。Tool calls 覆盖非 Sub-agent 工具调用的参数、工具返回内容与 Compact 或 Branch summary 行，Sub-agent 调用继续归入 Sub-agent 类别；查找栏开启 Tool calls 时会挂载尚未展开的工具详情内容，并在命中折叠的工具调用行时展开对应工具序列与详情。新的查询或过滤条件默认选中最后一个匹配，从搜索结果定位目标消息时优先让消息开头显示在顶部边缘下方。

Sessions 标题栏的搜索按钮打开会话列表顶部的搜索输入行，主区域显示 `src/ui/session-search-page.tsx` 中的分组结果。过滤控件位于 `src/ui/session-search-controls.tsx`，结果通过 `AgentsClientStore.searchSessions` 与 agent-service 的会话检索接口读取。会话搜索的视图状态包含 `results` 与 `session` 两种值。点击结果后外壳保留搜索行的查询内容与过滤条件，将视图切换为 `session` 并按消息位置打开目标会话，会话标题栏在标题前显示返回按钮。会话名称命中的结果标记为 `Session` 类别，点击后打开该会话并直接显示最新位置。搜索期间结果页保持挂载并在会话视图中隐藏，因此响应内容、加载状态与滚动位置在返回结果页后继续保留。`src/ui/session-search-cache.ts` 维护最多 8 条按工作区标识、规范化查询与过滤条件索引的模块级响应缓存，重新挂载的结果页直接显示同一查询的缓存响应，重试操作会清除对应缓存并重新请求。搜索结果页成为独立的历史条目，点击结果会为带搜索视图 `session` 的目标会话写入历史条目，服务端扫描上限位于 `session-search.ts`。标题前的返回按钮在前一条历史记录为匹配的搜索结果条目时优先调用 `navigationHistory.back()`，否则显示缓存结果并记录新的历史条目。在会话视图中编辑查询或过滤条件会切回 `results` 视图。前端输入使用防抖并忽略过期响应。

输入框的撤销与重做由 `src/ui/conversation/composer-history.ts` 记录草稿快照与纯文本光标位置。浏览器的原生撤销栈会把脚本插入的粘贴并入相邻步骤，并且 `src/ui/conversation/composer.tsx` 重建引用与附件节点后该栈失效，所以输入框拥有焦点时 `agents-text-editing-contribution.ts` 把快捷键、编辑菜单与右键菜单的撤销与重做交给这份历史，其他输入控件继续使用浏览器原生命令。

输入框草稿还包含片段引用段，共享模型位于 `@arkcode/references`，草稿信封版本 3 保存引用对象。粘贴时从剪贴板 HTML 标记还原引用 chip，提示文本在位点生成引用标记并在末尾追加引用清单，`user-message-text.ts` 在消息回显时去掉清单并把标记还原为引用部分，`reference-card.tsx` 把引用部分渲染为引用卡片。会话内选区的右键菜单位于 `conversation-view.tsx` 与 `conversation-context-menu.tsx`，引文采集与剪贴板写入位于 `conversation-reference.ts`。右键菜单在选区内提供 Copy 与 Copy Reference，在链接上提供 Copy Link，链接地址来自外部链接的 `href`、会话链接的定位串或文件链接的路径属性。终端页面的链接右键菜单提供 Open Link 与 Copy Link，复制逻辑位于 `terminal-client.ts`。平台接口的 `openFile` 接受行列、块标识与引文，`openSession` 接受引文高亮；文件定位交给 `@arkcode/app-bar` 的 `FileRevealService`，会话高亮通过 `reference-highlight.ts` 的临时注册表传递。

## 会话与数据流

会话数据由 `AgentsBackendService` 通过 WebSocket 驱动，见 `src/backend/agent-service/session-stream.ts`。连接参数支持快照、起始偏移、历史消息定位与仅快照模式。`SessionStream` 在当前连接上保存最近的快照，供同一连接的命令超时时使用。后端在连接关闭或会话删除时释放快照。重连使用原工作区与打开参数来请求新的快照。

`AgentsShellSession` 让状态栏和 Agent 页面共用工作区的初始化请求。`AgentsClientStore` 直接采用选择工作区时返回的状态。Remote-SSH 窗口优先加载选中的会话，跳过其他会话的快照预取。显式打开会话时，`SessionStream` 通过 RPC 的返回值传送首次快照，自动重连时则通过会话帧推送快照。

`readSessionSnapshot` 在后台预取时附加 `oneShot=1`。服务可以直接返回用于显示的历史页。信息栏根据 `stats.scope` 区分本页的用量和会话的总用量。

前端通过 `AgentsClientStore` 保存会话快照与界面状态，`session-cache.ts` 在 IndexedDB 中按工作区和会话保存快照。各工作区共用缓存容量，切换页面时前端按当前工作区读取快照。`session-cache.ts` 在写入排队前按序列化后的字节数检查容量。同一会话的排队写入共用完成通知，写入时读取最新的快照。`agent-events.ts` 把服务事件应用到本地状态。工作区状态变化通过 `/api/events` 的 SSE 通知。`src/backend/agent-service/shared-status-events.ts` 让使用相同 HTTP 客户端、地址及认证请求头的页面共用连接和重连任务。各页面分别筛选工作区事件并刷新状态。最后的订阅者离开时，后端关闭连接。

`AgentsClientStore` 分开管理界面状态与可重新获取的会话快照。会话离开活动位置后，前端可以关闭空闲会话的 WebSocket 流，让 agent-service 回收会话运行时。可回收的非活动快照按最近使用顺序共享容量。前端把较大的快照存成字符串，超出容量时先释放最久未使用的正文。前端保留需要继续处理的状态（正在执行的任务、待处理的交互、草稿、历史分支与局部消息窗口）。

切回会话时，前端优先恢复仍在内存中的快照。正文已释放时，前端可以显示 IndexedDB 的缓存，并向服务请求最新内容。两处缓存均未命中时，页面等待服务返回快照。会话视图单独保留折叠状态。Markdown 组件在挂载期间复用渲染结果。

待发送消息保存在客户端出站记录中，实现在 `src/ui/conversation/outbox-store.ts`，记录包含客户端生成的 `clientId`、文本、编码后的附件、创建时间、状态与自动发送次数。出站记录随会话缓存保存到 IndexedDB 的 `outbox` 仓库，切换会话与重启后恢复，每个会话保留 20 条，超出时先移除最早创建且处于失败或拒绝状态的记录。附件编码后超过 2 MiB 的记录只留在内存中。记录状态包含 `scheduling`、`failed` 与 `rejected`。

出站记录的处理方式取决于已连接服务的 `serviceApi`。服务支持 `prompt-ack` 时，也就是 `serviceApi` 大于等于 2 时，前端在收到同一 `clientId` 的 `promptAck` 帧，或者权威队列中出现同一 `clientId` 的队列项时移除对应记录。直接投递的记录在服务确认接受后移除，此时助手轮次可以仍在运行。状态为 `scheduling` 的记录在 15 秒内没有收到确认时，如果自动发送次数少于 4 次就用同一 `clientId` 重发，否则转为 `failed`。连接断开时，状态为 `scheduling` 的记录转为 `failed` 并标记该会话等待重连后的快照。会话帧在断线后重新到达快照时，状态为 `scheduling` 或 `failed` 且自动发送次数少于 4 次的记录用同一 `clientId` 重发，状态为 `rejected` 的记录等待用户处理。重启后恢复的记录如果状态为 `scheduling`，先转为 `failed` 并标记错误原因 `Connection lost`，等待下一次快照到达时重发，恢复为 `failed` 的记录也会在下一次快照到达时重发。

已连接服务的 `serviceApi` 为 1 或者尚未确定时，客户端使用旧版出站发送语义。记录仍会创建并保存到 IndexedDB，发送请求成功返回后客户端立即移除记录，不启动确认计时器，也不在超时或者重连快照到达时自动重发。发送请求失败时记录转为 `failed` 并保留错误原因，用户可以通过重发操作再次发送，重发成功后移除记录。重连快照到达时，`failed` 记录保持失败状态，供用户手动重发。重启后恢复的 `scheduling` 记录转为 `failed` 并标记错误原因 `Connection lost`，同样等待用户手动重发。

重发时的文本与首次发送给服务的文本一致，包含附件标记与引用标记。出站记录在输入区上方的队列面板与对话末尾各显示一份，显示文本、调度状态与错误原因，失败与拒绝的记录提供复制、取回输入框、重发与删除操作。对话末尾的记录来自本地缓存，不写入会话记录。

`src/ui/conversation/conversation-window.tsx` 按对话轮次挂载视口附近的内容，并保留最近的交互。切换页面时，视图记录消息所在的轮次及其在视口中的偏移。全文查找、目标定位和原生选区需要访问完整的已加载内容。视图会在这些操作期间恢复相关内容。窗口内的消息使用实际布局高度，以便在全选时保留滚动位置。

`src/ui/conversation/preview-image.tsx` 负责按可见性分配图片源及释放预览 URL。附件的文件对象属于草稿，视图可以独立回收预览。

终端数据由 Theia 后端的 `LocalTerminalHost` 处理，实现在 `src/backend/terminal/terminal-service.ts`。每个 Theia 后端进程持有单个 `LocalTerminalHost`，它按工作区目录路径管理 `node-pty` 终端，并使用 `src/backend/terminal/terminal-history.ts` 保存近期的输出。重新连接时，`src/ui/terminal/terminal-client.ts` 按累计偏移恢复输出。请求位置早于保留范围时，客户端先显示提示，再回放现存的输出。`LocalTerminalHost` 提供 `rename` 方法，校验去除首尾空白后的标题并把新标题更新到内存中的终端信息。shell 解析与进程启动复用从 agent-service 适配的文件 `src/backend/terminal/terminal-shells.ts` 与 `src/backend/terminal/node-pty-spawn-helper.ts`，自定义 shell 可执行文件路径在解析时展开开头的 `~` 段。IDE 终端设置由 `src/backend/terminal/terminal-settings.ts` 中的 `IdeTerminalSettings` 保存在 `<ARKCODE_HOME>/ide-terminal.json`。

`AgentsBackendService.attachTerminal()` 直接向 RPC 调用方返回回放快照。后端的订阅表只保留解除订阅的函数，以便在传送结束后释放回放正文。重新订阅时，后端依据函数的身份区分新旧订阅。切换到其他工作区目录后，后端解除原目录的订阅。`LocalTerminalHost` 继续管理原目录的终端和历史。

`src/ui/terminal/terminal-replay.ts` 负责休眠后的回放。客户端对普通输出保留有容量上限的序列。在完整恢复存在风险时（交互程序、屏幕尺寸变化或回放容量耗尽），客户端保留当前的 xterm。终端宿主的选择与异常处理见[架构说明](architecture.md#终端回放)。

`src/common/agents-api.ts` 中的 `selectTerminalWorkspace(path)` RPC 把当前 Theia 工作区目录绑定到终端宿主，`renameTerminal(id, title)` RPC 由 `AgentsBackendService` 委托给 `LocalTerminalHost` 更新终端标题。前端 `src/electron-browser/terminal-app.tsx` 调用 `selectTerminalWorkspace(path)` 命令并直接渲染 `TerminalPage`，终端页面不依赖 agent-service 的连接状态。`src/ui/terminal/terminal-page.tsx` 通过 `workspacePath` 属性接收工作区路径。终端页面负责渲染、查找、上下文菜单与设置，并支持双击标签标题或按 F2 内联重命名终端标签，上下文菜单提供 Rename Terminal 入口，按 Enter 或失焦提交，按 Escape 取消。`TerminalApp` 启用 `keepAlive`，切换到其他应用时 `TerminalPage` 与 xterm 实例继续保留在隐藏容器中，返回 Terminal 时无需重新加载。

终端设置是 `TerminalPage` 内的页面内视图，由 `src/ui/terminal/terminal-settings.tsx` 的 `TerminalSettingsDialog` 渲染在共享设置外壳 `SettingsPage` 上，分类为 Shell、Appearance 与 Interaction，作用域只有 Global。终端侧栏标题行的齿轮按钮在设置视图与终端视图之间切换，打开设置视图时终端面板保持挂载并隐藏，返回终端后 xterm 实例与终端输出保持原样。设置视图的搜索框只过滤当前分类的行，页头的关闭按钮使用共享页头按钮样式的图标按钮。作用域选择控件在只有 Global 一个选项时隐藏。设置行使用共享行样式，控件列宽于其他设置页面，字体族行的控件列更宽，Shell 分类的保存操作靠右对齐，Interaction 分类以定义列表列出键盘快捷键。

## 平台适配

平台差异集中在以下文件。

- `src/electron-browser/agents-platform.ts` 处理前端平台判断与文件打开。
- `src/electron-browser/agents-paste-contribution.ts`、`agents-terminal-copy-contribution.ts` 与 `agents-text-editing-contribution.ts` 处理各平台的粘贴、复制与文本编辑快捷键。
- `src/backend/agent-service/external-links.ts` 处理外部链接打开。
- `src/ui/keyboard.ts` 与 Web 的 `packages/agents-web/src/keyboard.ts` 按客户端平台生成快捷键文字。

快捷键的通用规则见 [项目管理规范](../standard/README.md#跨平台开发规则)。
