# IDE 外壳

本文记录桌面 IDE 外壳的结构、三个应用的组织方式以及编辑器、Markdown、主题与插件相关的关联。代码位置以 `app/packages/` 为基准。

## 应用切换模型

IDE 有三个应用，分别是 Editor、Agent 与 Terminal。应用通过 `packages/app-bar/src/browser/app-bar-contribution.ts` 定义的 `AppContribution` 接口接入，`AppBarWidget` 从 `ContributionProvider<AppContribution>` 渲染应用切换按钮。

| 应用 | 实现 | id | order | area |
| --- | --- | --- | --- | --- |
| Editor | `packages/editor-app/src/browser/editor-app.ts` | `editor` | 20 | `shell` |
| Agent | `packages/agents/src/electron-browser/agents-app-v2.tsx` | `agents` | 10 | `full` |
| Terminal | `packages/agents/src/electron-browser/terminal-app.tsx` | `terminal` | 30 | `full` |

`area` 区分应用占用整个工作区还是只占用工作台外壳区域。Agent 与 Terminal 覆盖工作区，Editor 保留工作台的外壳区域供资源管理器与搜索使用。

`ApplicationShellWithAppBar` 替换了 Theia 的 `ApplicationShell`，负责在切换应用时保留工作区栏与导航状态。`NavigationHistoryService` 记录各应用的导航状态，Agent 与 Editor 都向该服务写入状态，`NavigationHistoryContribution` 提供前进与后退入口。

`AppContribution` 提供可选的 `keepAlive` 标记。`packages/app-bar/src/browser/app-host-widget.tsx` 中的 `AppHostWidget` 把访问过的 `keepAlive` 应用保留在隐藏容器中，切换应用时只改变容器的显示状态。`packages/agents/src/electron-browser/terminal-app.tsx` 中的 `TerminalApp` 启用该标记，因此终端页面的 React 状态、xterm 实例与 DOM 在应用切换后继续保留，切回 Terminal 时无需重新加载或回放输出。

Editor 的导航记录以主编辑区域的当前标签页为目标。文件标签页记录资源 URI 与文本编辑器的视图状态，视图状态包含光标、选区与滚动位置。图片预览与 Markdown 编辑器按资源 URI 记录，设置页等非文件控件按控件标识记录。切换标签页时追加一条记录。关闭当前标签页时把接管显示位置的标签页追加为一条记录，因此紧接着的后退会重新打开刚关闭的文件并恢复光标位置。关闭最后一个标签页时追加一条空编辑器记录。同一文件内的跨行光标移动按 1 秒窗口合并，同一行内的光标移动、输入引起的位移与滚动位置更新当前记录。布局初始化完成前跳过记录，初始化完成后把恢复的活动标签页写入当前记录。恢复记录时优先激活已存在的标签页，标签页已关闭时重新打开文件并应用视图状态，文件不存在时跳过该记录并提示一次。鼠标侧键与 Theia 的 Go Back 与 Go Forward 命令都调用这条统一历史。

设计理由。Agent 与 Terminal 需要独占整个工作区，同时保留工作区切换能力，因此外壳采用应用切换条加常驻工作区栏的结构。应用切换保留会话与页面状态，状态存储位于 React 组件树之外，见 `packages/agents/src/electron-browser/agents-app-v2.tsx` 中的 `AgentsShellSession`。

外部文件拖放由 `packages/agents/src/electron-browser/agents-file-drop-contribution.ts` 在窗口捕获阶段处理，监听器依据 `dataTransfer.types` 中的 `Files` 识别来自操作系统的文件，编辑器标签、会话列表与资源管理器中的内部拖动保持原有处理。当前应用为 Editor 时，拖入文件通过 `OpenerService` 打开，文件类型判断、大文件与二进制文件确认弹窗、图片预览与 Markdown 编辑器沿用已有打开规则。当前应用为 Agent 时，每个文件的绝对路径按行分隔插入当前会话输入框的草稿文本。当前应用为 Terminal 时，每个文件的绝对路径按空格分隔粘贴到当前活动终端。桌面端的文件路径解析使用 Electron 的 `getPathForFile`，Web UI 没有这项处理。

## 标题栏、菜单与窗口

`packages/app-bar/src/browser/title-bar-menu-registry.ts` 维护标题栏菜单，`ArkGlobalMenusContribution` 注册全局菜单项。`EditorModeCommandRegistry` 替换 Theia 的 `CommandRegistry`，让菜单、命令面板与快捷键读取后端命令可见性。

Electron 侧的模块分布如下。

- 主进程模块 `packages/app-bar/src/electron-main/app-bar-electron-main-module.ts` 按平台替换主应用与窗口实现。macOS 隐藏原生标题栏，让应用条占据标题栏位置。Windows 与 Linux 保留 Theia 的自定义标题栏。
- 电子前端模块 `packages/app-bar/src/electron-browser/app-bar-electron-frontend-module.ts` 替换原生上下文菜单渲染器，使所有菜单共用同一外观，并注册 macOS 应用菜单工厂。
- 预加载脚本 `packages/app-bar/src/electron-browser/workspace-preload.ts` 为本地页面暴露工作区页面接口、性能指标接口与剪贴板写入接口 `window.arkClipboard`，主进程处理器位于 `packages/app-bar/src/electron-main/clipboard-contribution.ts`。

Windows 的任务栏按钮使用应用名称。`WorkspaceElectronWindow` 将工作区页面的标题与原生窗口的标题分开。`windows-main-application.ts` 与 `windows-taskbar.ts` 为安装版的进程、窗口及默认快捷方式指定相同的 AppUserModelID。开发快照使用独立的标识，避免覆盖安装版的菜单。`windows-jump-list.ts` 负责注册任务和最近工作区。

`SshTunnels` 在本机后端持有 Remote-SSH 的转发端口。同一连接中的工作区页面共用该端口。SSH 连接中断后，`SshRecoveryContribution` 通过本机 RPC 读取状态并发出手动操作，等待阶段的重试由 `SshTunnels` 自己的定时器驱动，页面关闭或卡在启动阶段时重试仍会继续。`ssh-recovery-service.ts` 使用当前页面的认证通道处理手动重连，自动重连只使用无需交互的认证方式。重连过程中，本机后端保留原端口，并将新的 SSH 连接注册到 Theia 的 `RemoteConnectionService`。用户主动关闭连接时，本机后端释放端口并取消重连。

重连时 `connectAndSetup` 先只建立 SSH 连接，检查主机解析结果与客户端状态，再通过 `forwardOut` 探测上一次附着的远端后端端口。探测成功时直接把原端口作为 `remote.remotePort` 返回，跳过远端安装与清理步骤，页面 socket 重连后由 Theia 的 `RECONNECT` 协商恢复原前端通道，无需重新加载页面。探测失败时执行完整的 `remoteSetup.setup` 流程并启动新的远端后端，页面在新的后端中找不到原前端标识，随后按重连重载流程重新加载。

`LightRemoteContribution` 提供单独的轻量入口。Electron 主进程核对本机 IDE 的 IPC 来源，并在隔离的窗口内加载远端 Agent Service 的 Web UI。`LightRemoteTunnel` 在本机回环地址监听临时端口。每条 TCP 连接通过 OpenSSH 的 `-W` 访问远端回环地址。主进程先通过 SSH 获取服务证书，随后将证书校验限制在该窗口的临时会话中。关闭窗口时，主进程释放转发连接。使用方式见[安装指南](../guides/install.md)。

`SshTunnels` 的重试与超时规则如下。网络类错误按 2 秒、4 秒、8 秒、16 秒与 30 秒的间隔退避重试，之后保持 30 秒间隔持续重试，直到连接恢复或用户关闭连接。认证失败进入 `authentication` 阶段并等待手动重连，主机解析结果变化等不可重试的错误进入 `failed` 阶段。每次连接尝试在 60 秒没有进展时超时，总时长上限为 20 分钟，`remoteSetup.setup` 阶段的进度更新会重置无进展计时，因此慢速上传不会被误判为超时。初次连接的进度提示可以取消，取消后连接尝试中止并释放已建立的 SSH 连接。中止信号会传递到远端初始化的每一步，包括下载 Node.js、上传归档、执行远端命令与解压，中止后对应的 HTTP 请求、文件流与 SSH 通道都会结束，未完成的临时文件会被删除。等待阶段由本机后端的定时器按退避时间发起重试，页面轮询只读取状态并在联网时用 `online` 提前触发。`pause` 取消当前尝试和重试定时器，`retry` 取消当前尝试并重新启动交互式连接，`restored` 只在连接仍存活时重置尝试计数。`status`、`auto` 与 `online` 请求不会在已有尝试进行时启动第二个并行尝试。SSH 存活而工作区 socket 长时间未建立时，`auto` 请求在 10 秒保护期之后触发重新连接。过期的自动重试不会覆盖较新的状态。

`ArkRemoteSetupService` 替换 Theia 的 `RemoteSetupService` 绑定，负责远端 IDE 的安装目录与陈旧内容管理。远端根目录固定为 `~/.arkcode-remote`，其下包含 `ide/<version>`、`node/<nodeDirectory>` 与 `staging/<timestamp>-<token>` 三个子目录。IDE 版本与 Node.js 运行时由暂存目录解压后移动到对应目录，安装成功后删除暂存目录。远端根目录采用 `~/.arkcode-remote`，避免与 agent-service 使用的 `~/.arkcode` 混用。

远端后端由 `startApplication` 通过独立会话启动，POSIX 使用 `nohup` 与 `sh -c` 脱离 SSH 通道，Windows 使用隐藏窗口的 PowerShell `Start-Process`。启动前截断 `ide/<version>/run/backend.log`，把进程号、监听端口与启动时间写入同目录的 `backend.json`。远端后端继承环境变量 `FRONTEND_CONNECTION_TIMEOUT=600000`，使 Theia 在主通道断开后保留前端连接记录 10 分钟，供 SSH 恢复后的 `RECONNECT` 协商复用；最后一个前端连接断开后由 `--remote-auto-shutdown` 在默认 5 分钟后退出。

远端安装成功并启动后端后执行清理。清理保留当前 IDE 版本与当前 Node.js 运行时，保留进程命令行指向的活跃 IDE 版本与活跃 Node.js 运行时，并在保护项之外按版本号保留最新的两个 IDE 版本与两个 Node.js 运行时。遗留安装目录 `.ark-code-<version>-remote` 中超过 10 分钟且没有活跃进程的目录会被删除，超过 1 小时的暂存目录会被删除。进程列表获取失败时清理跳过删除步骤。清理失败不影响已经建立的连接。目录名称校验、版本比较、保留计划与跨平台脚本生成位于 `packages/app-bar/src/node/remote-layout.ts`，安装与清理流程位于 `packages/app-bar/src/node/ark-remote-setup-service.ts`。

Theia 在预加载阶段通过 `ElectronWebSocketConnectionSource` 建立工作区连接。`SshConnectionSource` 复用这个实例。若前端模块重新绑定该实例，后端会收到相同页面标识的重复连接请求，随后关闭原连接，导致前端启动停滞。`ssh-preload.test.cjs` 按预加载顺序检查连接实例和创建次数。

`SshConnectionSource` 在远程页面初始化时接管该实例的重连协商。Theia 确认原连接仍然有效时，页面恢复通信并刷出写缓冲。远程后端失去原连接记录时，页面丢弃旧连接的待发送数据并触发重载，重载使用当前窗口的 `window.location.reload()`，避免主进程关闭审批在远端通道失效时阻塞。重新协商会取消上一次尚未完成的协商监听，连接反复中断时不会累积监听器。自动重载在每个断线与重连周期内请求一次。`reconnectNow()` 在 socket 未连接时先断开再连接，用于本机后端报告恢复后立即跳过 socket.io 退避。

远程窗口通过 `theiaExtensions` 的 `frontendPreload` 扩展模块 `ssh-recovery-preload-module` 在 Theia 的 `Preloader` 之前加载 `ssh-recovery-preload.ts`。该模块只在同时包含有效 `port` 与 `localPort` 参数时激活，创建本机后端连接代理并把全屏恢复遮罩挂到页面。遮罩按阶段显示 `SSH disconnected`、`Reconnecting to SSH…`、`SSH connected. Loading remote workspace…` 等文案，提供 `Reconnect Now` 与 `Close Remote Connection` 按钮，并在页面派发 `arkcode:remote-ready` 事件后移除。预加载代理保存在 `window.__arkSshRecovery`，前端 `SshRecovery` 绑定优先复用它，避免同一服务路径在通道复用器中重复打开。`patches/@theia+core+1.74.0.patch` 为 `OSPreloadContribution` 的 `getBackendOS` 调用增加 1.5 秒超时与本地平台兜底，远端后端暂时不可达时预加载仍能完成。`patches/@theia+ai-core+1.74.0.patch` 让 `SkillPromptCoordinator.onStart` 不再等待技能扫描完成，技能命令在扫描结束后异步注册。

本地后端与远端后端都使用 `packages/app-bar/src/node/ark-websocket-endpoint.ts` 中的 `ArkWebsocketEndpoint` 创建 socket.io 服务，并把心跳间隔设为 10 秒、心跳超时设为 20 秒，页面约 30 秒可以发现失效的连接。`SshConnectionSource` 记录连接引擎的心跳时间，连续 45 秒没有心跳时主动重建连接。页面在获得焦点、从隐藏变为可见与恢复联网时复核连接状态，三种触发共享 5 秒的节流间隔。Theia 的连接状态探测在 `patches/@theia+core+1.74.0.patch` 中为 ping 请求增加了 `offlineTimeout` 超时，后端不响应 ping 时状态栏切换到 `Offline`。

远程页面的操作反馈分为等待提示与失败提示两部分。`RemoteRequestMonitor` 包装 `RpcProtocol.prototype.sendRequest`，记录所有挂起的 RPC 请求及其开始时间，并在存在挂起请求时每 500 毫秒通知一次。在 SSH 连接正常时，`SshRecoveryContribution` 通过 Theia 的 `MessageService.showProgress` 提示持续等待的请求，以免连接横幅遮挡输入区。组件在同一段等待期间只提示一次，并在请求恢复或连接中断时撤回通知。连接横幅用于展示连接故障和恢复操作，位于窗口右下角，外观与通知 toast 一致，并保持在对话框层下方。未处理的 UI 操作失败由 `RemoteFailureContribution` 监听 `unhandledrejection` 事件并以通知展示。连接丢失或网络异常导致的失败显示 `Remote connection lost. The operation did not complete (<原因>).` 并提供 `Reconnect` 动作，选择该动作会执行 `arkcode.remote.reconnect`；其他失败显示 `Operation failed: <原因>`。取消类错误会被忽略，相同的提示在 10 秒内只显示一次。该监听只在远程窗口内注册。

远程窗口通过命令面板与 Ark 菜单提供四条手动指令，这四条指令只在远程窗口内可见，在任何连接状态下都可以执行。`arkcode.remote.reconnect` 显示为 `Remote: Reconnect to Remote`，立即向本机后端请求一次交互式重连。`arkcode.remote.reload` 显示为 `Remote: Reload Remote Workspace`，直接请求重新加载当前页面，不受重载标志与页面是否位于前台的限制。`arkcode.remote.reset` 显示为 `Remote: Reset Remote Connection`，先请求重连再重新加载页面，页面在新 SSH 连接建立后继续通过原端口恢复通信。`arkcode.remote.disconnect` 显示为 `Remote: Close Remote Connection`，关闭远程连接并返回本机工作区。手动操作通过本机 RPC 发出，5 秒内没有响应时横幅显示 `Local backend not responding`，同时继续轮询后端状态。`restored` 通知返回的状态会直接应用到页面，后端报告的状态不是 `connected` 时页面保持监控。

`WorkspaceElectronWindow` 管理窗口中的工作区页面，`WorkspaceSessionStore` 保存本机的窗口状态。Remote-SSH 的转发端口会随连接发生变化，因此 `DirectoryWorkspaceService` 使用连接类型、主机名和远程用户主目录来识别远程环境，并按远程环境和目录区分 Theia 的工作区存储。`WorkspaceRailContribution` 从前台页面保存工作区的排列顺序和当前选择。`DirectoryWorkspaceService` 通过本机的 `SshRecovery` 读取和保存远程窗口的状态。`SshTunnels` 根据当前连接的转发端口找到原始的 SSH 登录目标。`SshHistory` 在本机的 Theia 配置目录中按登录目标保存状态，使不同版本的 IDE 能够共享记录。远程目录的访问历史与窗口中打开的目录分开保存。`ArkGettingStartedWidget` 和 `WorkspaceRailContribution` 共用 `DirectoryWorkspaceService.recentEntries()` 提供的列表。`RecentSshContribution` 在新窗口中连接选中的机器。重新连接时，`WorkspaceElectronWindow` 先恢复选中的工作区，再按需创建其余页面。同一连接内的页面可以复用，切换后端时窗口会先检查各页面是否允许关闭。

`workspace-dormancy.ts` 按空闲时间选择后台的子页面。窗口隐藏符合条件的页面并释放可回收的渲染缓存。页面保留 JavaScript 的状态与连接。重新选中时，窗口恢复页面的可见性和焦点。开发验证时可用 `ARKCODE_WORKSPACE_DORMANCY=0` 关闭空闲清理。

IDE 更新入口的后端服务位于 `packages/app-bar/src/node/ide-update-backend-service.ts`，前端对话框位于 `packages/app-bar/src/browser/ark-about-dialog.ts`。

`ark-about-dialog.ts` 实现 About Ark Code 对话框，`ark-about-tab.ts` 定义 `ArkAboutTabContribution`，其他包通过该接口贡献标签页，对话框按 `order` 排序并惰性挂载标签页的 React 内容。`packages/agents` 通过 `agent-service-about-tab.tsx` 贡献 `Agent Service` 标签页，详细内容见 [About Ark Code 对话框](#about-ark-code-对话框)。

## About Ark Code 对话框

About Ark Code 对话框的内容宽度最大为 `min(920px, 92vw)`，最大高度为 `84vh`，顶部提供 `Ark Code` 与 `Agent Service` 两个标签页。标签页内容位于 `packages/app-bar/src/browser/ark-about-dialog.ts` 与 `packages/agents/src/ui/about/agent-service-maintenance.tsx`，样式位于 `packages/app-bar/src/browser/style/app-bar.css`。

两个标签页共用同一套卡片结构。顶部卡片显示版本、来源标识与一行来源说明，来源标识显示 `Installed release` 或 `Source build`，安装方式显示 `Runs from a packaged release installed on this computer.`，源码方式显示 `Runs from local source files. Source changes or removal cannot affect an installed release.`。Updates 卡片提供 Check for updates 按钮、默认勾选的 Include pre-releases 复选框、候选版本卡片与更新按钮，候选版本卡片显示版本、大小、来源、归档名称与兼容性说明，存在兼容问题时更新按钮不可用。回滚入口位于 Updates 卡片的次要操作区，点击后展开内联确认区，确认按钮显示目标版本。任务卡片显示任务标题、状态标签、目标版本、实时耗时与下载进度条，并列出 Check、Download、Verify、Install、Restart 五个步骤及各步骤的起止时间与状态。每个标签页都有默认折叠的 Installation details 区域；`Agent Service` 的详情显示版本、来源、Service API、当前与上一发行路径、随服务捆绑的 Web UI 路径、更新源配置、已连接的 IDE 客户端与最新任务日志。

`Ark Code` 标签页的 Installation details 显示版本、来源、通道、安装前缀、发行路径或源码路径与上一发行路径。IDE 后端根据实际运行的发行目录是否位于 `<prefix>/releases/ide/` 下，并结合注册表中的 `ide` 条目与安装启动标记判断来源，源码快照报告 `installed: false` 与 `origin: "source"`，安装前缀为空，即使进程继承了安装版的环境变量也按源码方式显示。`Installed release` 下检查更新、更新与回滚入口可用，`Source build` 下界面显示源码提示并禁用这些入口，命令行与后端返回 `Ark Code updates require an installed release.`。

`Ark Code` 标签页的任务进入 ready 状态后显示版本就绪卡片与 Restart to Update 按钮，点击后在卡片内展开重启确认区，确认后请求重启并关闭窗口。等待重启的任务可以取消，失败或回滚的任务显示失败步骤、错误文本、日志路径与 Try again 按钮。

`Agent Service` 标签页显示单个 Agent Service 组件条目，Web UI 包含在 Agent Service 发行内容中。Updates 卡片检查预发布版本与更新请求会把 Include pre-releases 的取值传给服务接口，该复选框默认勾选，使 IDE 可以更新 agent-service 的预发布版本。任务进入 ready 状态后显示重启确认区，勾选确认项后 Restart now 开始 5 秒倒计时，倒计时结束后请求重启并轮询 `/api/health` 直到服务报告目标版本，界面显示 `Reload to use the updated Web UI.`。Agent Service 的重启与取消沿用服务的任务状态与错误提示，失败时显示失败步骤、错误文本、日志路径与 Try again 按钮。

## 状态栏资源指标

状态栏最右侧的资源读数按固定间隔轮询，显示当前分组的 CPU 百分比与内存大小。条目可以点击，点击后在 IDE 进程树与 agent-service 进程树之间切换，所选分组保存在 `localStorage`。悬浮提示列出两个分组的 CPU、内存与进程数，并标出当前显示的分组。渲染侧实现在 `packages/app-bar/src/browser/ark-status-bar-contribution.ts`，协议定义位于 `packages/app-bar/src/common/ide-metrics.ts`。

读数由 Electron 主进程计算，渲染进程通过预加载脚本暴露的 `window.arkIdeMetrics` 取得结果。`packages/app-bar/src/electron-main/process-metrics.ts` 读取主机进程表，`packages/app-bar/src/electron-main/ide-metrics-contribution.ts` 按父子关系聚合进程树并计算 CPU 与内存。IDE 分组包含主进程及其全部后代，例如渲染进程、GPU 进程、network utility 进程、Theia 后端、插件宿主与语言服务。agent-service 分组取命令行匹配 `agent-service` 下 `dist/index.js` 的进程及其后代，包含 MCP 子进程。CPU 由相邻两次采样的累计 CPU 时间差计算，累加后的 CPU 百分比除以主机的逻辑 CPU 数量，使 100% 对应全部逻辑 CPU 均处于忙碌状态，进程表不可用时回退到 Electron 自身报告的进程数据。

设计理由。Electron 的 `app.getAppMetrics()` 只报告 Electron 自己启动的进程，以 `ELECTRON_RUN_AS_NODE` 启动的 Theia 后端与插件宿主、语言服务，以及独立运行的 agent-service 都不在其中，只累加该接口会漏掉接近一半的占用。条目同时提供纯文本的 `accessibilityInformation`，因为 Theia 状态栏在缺少该字段时会把状态栏文字与 tooltip 对象拼接成 aria-label。

## Editor 应用

`packages/editor-app/src/browser/editor-app-frontend-module.ts` 绑定 Editor 应用及其配套服务。

- `EditorApp` 声明应用入口，工作台左侧只保留 Explorer、Search 与 Source Control 三个视图，不显示右侧与底部面板。
- Explorer 由 `explorer/` 下的组件定制，包含内联重命名、批量删除确认与移除 git 装饰。相关绑定在 `editor-app-frontend-module.ts` 中替换 Theia 的默认实现。内联编辑输入框自行处理键盘事件，因此在重命名或新建过程中输入字符不会触发树自带的搜索过滤与键盘操作。Explorer 只在显式执行 Reveal in Explorer 时定位并展开目录，触发入口包括标签页右键菜单、对应快捷键与双击文件标签页，Theia 的自动定位订阅、新建资源触发的定位与 Auto Reveal 命令和工具栏入口在 Editor 中已停用。Explorer 右键菜单在根目录提供新建文件、新建文件夹、粘贴与刷新入口，在普通节点提供剪切、复制与粘贴入口。Explorer 容器中 Folders 分区标题栏的右键菜单在 `explorer-view-container-context-menu` 下提供作用于工作区根目录的新建文件、新建文件夹、粘贴、刷新与复制路径入口，这些命令不依赖当前选择。`ApplicationShellWithAppBar` 将 `Open Editors` 与 `Folders` 两个分区保持常驻，包装分区的 `setHidden` 与容器的 `restoreState`，并移除分区的显示切换菜单项、隐藏菜单项与 `Views` 工具栏子菜单。`ArkFileNavigatorWidget` 在右键菜单阶段同步全局选择，使依赖 `SelectionService` 的 Explorer 命令作用于右键节点。剪切记录工作区文件 URI 并在粘贴时移动文件，复制在粘贴时生成副本，内部剪贴板与系统文本剪贴板同时写入 URI 文本。
- Search 视图由 `search/ark-search-in-workspace-result-tree-widget.ts` 中的 `ArkSearchInWorkspaceResultTreeWidget` 扩展，在 Theia 内容检索结果之外，通过 `FileSearchService` 匹配工作区内文件路径中的文件名与目录名，并把路径命中显示为可打开的合成结果行。该组件尊重大小写、包含与排除 glob、忽略文件设置与搜索取消，路径结果不计入替换操作，点击路径结果会打开文件顶部；相关结果树绑定在 `editor-app-frontend-module.ts` 中替换 Theia 的默认实现。Search 视图的默认排除项在根目录 `package.json` 的 `theia.frontend.config.preferences` 中以 `search.exclude` 声明，其中保留 `**/node_modules` 并加入 `.arkcode`。
- 左侧栏顶部固定显示 Explorer、Search 与 Source Control 三个视图按钮，顺序由 `ApplicationShellWithAppBar` 按 `EDITOR_DEFAULT_LEFT_VIEWS` 整理。这组标签关闭了拖动、溢出隐藏与溢出重排，点击当前标签不会触发布局折叠，因此重复点击或切换按钮不会改变按钮位置与左侧栏宽度。左侧栏标题行还显示设置齿轮按钮，账户菜单不显示在这一行，本机的左侧栏宽度通过 `arkcode.editorLeftPanelWidth` 保存到 `localStorage`，Remote-SSH 窗口按远程工作区保存左侧栏宽度，视图切换时按当前记录的宽度保持面板宽度。Source Control 视图的 Repositories 区域始终显示并保持展开，布局恢复的隐藏与折叠状态不会隐藏该区域。
- Editor 应用激活时，`ctrlcmd+b` 绑定到 `core.toggle.left.panel` 命令，用于折叠与展开左侧边栏，在 macOS 上对应 Cmd+B，在 Windows 与 Linux 上对应 Ctrl+B。快捷键通过上下文键 `arkcodeEditorAppActive` 限定在 Editor 应用内生效。折叠时左侧边栏宽度收为 0 并完全隐藏，主区域占据释放的空间，展开时恢复之前的宽度。
- Editor 主内容区域标签栏的最左侧固定显示一个用于折叠与展开左侧边栏的小图标按钮，按钮图标与提示随左侧边栏状态变化。没有打开文件标签时，主内容区域保留同样样式的常驻标签栏行并显示该按钮。
- 标签栏由 `ArkTabBarRenderer` 与 `ArkTabBarToolbarRegistry` 定制，双击文件标签页执行 Reveal in Explorer 命令。`TabIconActionContribution` 与 `TabBarToolbarItemFilter` 是对外扩展点，`markdown-editor` 通过这些扩展点向 Markdown 标签加入切换与工具栏项。
- 图片预览由 `ImagePreviewOpenHandler`、预览组件与后端端点组成。后端 `packages/editor-app/src/node/image-preview-endpoint.ts` 提供 `/arkcode-image` 端点，Markdown 编辑器复用该端点的 URL 生成函数。
- `QuickInputPasteContribution` 处理快速输入框的粘贴。代码注释说明核心的捕获阶段快捷键会截获粘贴事件，因此这里注册透传的快捷键与粘贴处理器。
- 文件 palette 由 `EditorQuickFileSelectService` 替换 Theia 的 `QuickFileSelectService`。输入支持绝对主机路径、`~` 前缀的家目录路径与工作区相对路径。`packages/editor-app/src/browser/home-path.ts` 的 `expandHomePath` 把输入开头的 `~` 段展开为家目录，`packages/editor-app/src/browser/home-directory.ts` 的 `HomeDirectoryService` 从后端环境服务读取家目录路径并缓存。已存在的文件给出打开条目，缺失路径给出新建条目，目录不给出条目，工作区相对路径在没有匹配时补充新建条目。
- 设置页面由 `settings/ark-preferences-widget.tsx` 的 `ArkPreferencesWidget` 实现，`editor-app-frontend-module.ts` 将 Theia 的 `PreferencesWidget` 重绑定为该组件，并把 Theia 的偏好编辑区与偏好树控件替换为轻量占位实现。页面把偏好树模型的复合分类构建为多级分类目录，选择父分类时显示其全部设置，选择子分类时只显示该子分类的设置，相关说明见[设置页面外壳](#设置页面外壳)。

## 设置页面外壳

Editor、Agent 与 Terminal 三处设置页面共用 `packages/app-bar/src/browser/settings-page.tsx` 提供的 `SettingsPage`，样式位于 `packages/app-bar/src/browser/style/settings-page.css`，类名统一使用 `arkcode-settings-` 前缀。页面由四部分组成。页头显示标题与操作按钮，操作按钮共用 `arkcode-settings-header-button` 样式，Terminal 的关闭按钮与 Agent 的刷新、关闭按钮以图标按钮形式使用该样式。工具栏包含搜索框与作用域标签，作用域标签按页面提供的范围渲染，页面提供的选项少于两个时隐藏。主体左侧是分类导航，右侧是单个内容区，内容区占据全部可用宽度并拥有自己的滚动容器。搜索框只过滤当前分类的行，`SettingsSearchContext` 把解析后的查询词传给内容区，Agent 与 Terminal 页面通过 `useSettingsSearch` 判断行是否匹配，Editor 页面在挂载偏好节点前按同一查询词过滤，内容区没有命中行时外壳显示统一的空状态。行与分组使用共享的章节标题与设置行基础样式。

分类导航支持嵌套分类。`SettingsCategoryOption` 通过 `children` 声明子分类，带子分类的条目显示展开与折叠箭头，子分类列表带左侧引导线并按层级缩进，当前分类位于子分类时自动展开其父分类。需要区分安装级与工作区级的页面提供 Global 与 Workspace 两个作用域选项，工作区未打开时 Workspace 不可用，Agent 页面按作用域与分类的组合分别记录内容区滚动位置。终端设置只提供 Global，作用域选择控件不显示。页头与工具栏保留左侧 24 像素与右侧 32 像素内边距，内容区使用 `scrollbar-gutter: stable` 并在右侧保留 22 像素内边距，因此内容行、页头按钮与作用域控件的右边缘处于同一位置，可滚动与不可滚动的页面没有水平位移。导航列宽为 248 像素，分类标签在宽度不足时换行显示，完整名称通过 `title` 属性提供，分类标签的左边缘与页头标题及搜索框的左边缘对齐。

Editor 设置页面由 `packages/editor-app/src/browser/settings/ark-preferences-widget.tsx` 的 `ArkPreferencesWidget` 承担，该组件扩展 Theia 的 `PreferencesWidget` 并挂载在共享设置页面上。分类目录由 `PreferenceTreeModel` 的复合分类节点构建，顶层分类与包含子项的复合子分类分别成为父分类与子分类。选择父分类时，内容区遍历该分类下的全部节点，按子分类分组显示全部设置。选择子分类时，遍历范围限于该子分类的子树。遍历使用 `pruneSiblings` 限制在选中子树内，并按偏好标识去重，同一偏好只挂载一行。只有直接包含可见偏好行的复合分类才显示分组标题，仅包含子分类的复合分类不渲染标题。内容区复用 Theia 的偏好节点渲染器，按作用域有效性与搜索词过滤后逐行挂载，偏好行采用左侧名称与说明、右侧控件的两列布局，控件列宽度为 320 像素，控件顶部与偏好名称所在行对齐，长说明行不会把控件推到说明文字的中部，偏好值变化时通知已挂载的渲染器刷新。已修改偏好的标记以 2 像素左侧内嵌边线显示在行边缘，悬停齿轮按钮位于行外左侧。作用域标签的 Global 对应 `PreferenceScope.User`，Workspace 对应 `PreferenceScope.Workspace`。切换作用域与输入搜索词都会同步到 Theia 的作用域标签栏与搜索栏控件，因此通过 Theia 命令或其它入口修改搜索词与作用域时页面随之更新。切换分类、作用域或搜索词时内容区回到顶部。页头的 Open Settings (JSON) 按钮执行 Theia 的用户设置或工作区设置 JSON 命令。`packages/editor-app/src/browser/settings/ark-preference-open-handler.ts` 的 `ArkPreferenceOpenHandler` 替换 Theia 的 `PreferenceOpenHandler`。打开偏好地址时该处理器先打开设置页面，再选择包含目标偏好的最具体子分类并清除搜索词，目标偏好在当前作用域无效而用户级有效时切到 Global，最后把目标行滚动到可见区域并聚焦。

设计理由。Theia 的偏好页面把布局、分类树、搜索与作用域切换绑定在自身的 DOM 结构上，扩展声明的偏好项则依赖 Theia 的节点渲染器与命令。自定义页面保留 Theia 的偏好模型、渲染器与命令，只替换页面布局，使扩展定义的偏好项可以继续显示和编辑，同时让 Editor、Agent 与 Terminal 的设置页面拥有一致的外观、分类导航与搜索行为。

## Markdown 编辑器

`packages/markdown-editor` 打开 `.md` 与 `.markdown` 文件，OpenHandler 优先级为 500。

结构由三个部分组成。

1. `MarkdownDocumentModel` 保存源文本、解析后的块、当前编辑块与保存状态。
2. `MarkdownEditorWidget` 渲染文档，渲染块使用 `react-markdown` 与 remark 插件，单个块进入编辑状态时切换为 CodeMirror 编辑区。
3. `MarkdownViewSwitcher` 在渲染视图与 Theia 源码编辑器之间切换。

块解析使用 `unified` 与 `remark-parse`、`remark-gfm`、`remark-frontmatter`，Mermaid 图表由 `markdown-mermaid.tsx` 渲染，文档内查找与替换由 `markdown-find-contribution.ts` 与 `markdown-find.ts` 实现。偏好项在 `markdown-width.ts` 与 `markdown-line-breaks.ts` 中声明。列表项、表格行与表格单元格编辑时，`MarkdownDocumentModel` 记录宿主块的稳定标识，`parseMarkdownBlocks` 在输入期间保持该标识，使 React 子树与 CodeMirror 实例不会因块标识变化而重新挂载。`MarkdownBlockEditor` 在输入法组合期间暂缓通知模型，并在 `compositionend` 后同步一次源文本，外部源文本同步在组合期间跳过。块、列表项、表格行与表格单元格的编辑按钮统一为 20 像素大小。块级编辑按钮位于内容左侧留白栏，列表项按钮位于列表项左侧，表格行按钮位于首列左侧留白栏，表格单元格按钮位于单元格右上角。隐藏状态的编辑按钮不响应指针事件，列表项与表格首列通过伪元素覆盖左侧留白区域，鼠标从条目内容移向按钮时保持悬停与点击可达性，窄屏布局沿用块级按钮的右侧放置规则。

目录由 `markdown-outline.ts` 解析 Markdown 源文本中的标题层级、源码偏移与纯文本，目录侧边栏由 `markdown-outline-panel.tsx` 渲染。渲染视图工具栏包含 Save 与 Contents 两个图标按钮，两个按钮的文字说明位于 tooltip，Contents 按钮控制目录侧边栏的显示，Reading 文字菜单由 `markdown-view-menu.tsx` 渲染，菜单包含宽度选项 Compact、Wide、Full 与 Keep line breaks 开关。面板顶部按钮切换目录停靠到左侧或右侧，并把选择保存到 `markdown-toc-side.ts` 中声明的偏好 `arkcode.markdown.tocSide`（默认值为 `left`）。点击目录条目后，渲染视图滚动到对应的标题。目录面板与文档之间的分隔条可以拖动以调整目录宽度，宽度保存到 `markdown-toc-width.ts` 中声明的偏好 `arkcode.markdown.tocWidth`（范围为 160 到 480 像素，默认值为 240）。

渲染视图的链接与图片目标由 `markdown-links.ts` 的 `resolveMarkdownLink` 解析，支持文档相对路径、绝对主机路径与 `~` 前缀路径，家目录路径来自 `HomeDirectoryService`。`resolveMarkdownImageSource` 把图片目标转换为图片端点地址。

设计理由。这样可以在保留 Markdown 源文本的同时提供近似阅读器的排版，单块编辑让源码修改与渲染结果保持同步。选型依据见 [调研文档](../research/markdown-editor-selection.md)。

## 片段引用

片段引用把会话消息、Editor 选区与 Markdown 渲染视图中的选区变成可回到来源的引用对象。共享模型与字符串规则位于 `packages/references`（包名 `@arkcode/references`），包含引用对象类型、标签规则、定位字符串、剪贴板编解码与提示文本清单的生成与解析。该包不依赖其它工作区包，桌面端三个界面与 Node 测试共同引用它。

采集入口分为三处。会话消息的右键菜单在 `packages/agents/src/ui/conversation/conversation-view.tsx` 与 `conversation-reference.ts` 中，多选消息按消息内容元素切分并记录消息标识列表。Editor 的命令 `arkcode.editor.copyReference` 由 `packages/editor-app/src/browser/editor-reference-contribution.ts` 注册到 `EditorContextMenu.CUT_COPY_PASTE`。Markdown 渲染视图的右键菜单由 `markdown-reference-contribution.ts` 与 `markdown-editor-widget.tsx` 提供，渲染块带 `data-block-id`，渲染文本到源码范围的映射位于 `markdown-reference.ts`。Markdown 渲染视图的右键菜单在选区上提供 Copy 与 Copy Reference，在链接上提供 Copy Link，链接目标来自渲染链接节点的 `href` 属性。

剪贴板携带 HTML 标记与纯文本两种格式。Editor 与 Markdown 渲染视图通过 `window.arkClipboard` 让主进程调用 Electron 的 `clipboard.write`，写入过程不改动页面选区。会话采集复用输入框 chip 的离屏节点写法。输入框粘贴时从 HTML 标记还原引用 chip，草稿格式版本 3 在信封中保存引用对象。提示文本在位点留下引用标记并在末尾追加引用清单，服务端不感知引用，用户消息解析清单并渲染为引用卡片。

定位回到来源统一经过 `packages/app-bar/src/browser/file-reveal-service.ts` 的 `FileRevealService`。`editor-app` 与 `markdown-editor` 向该服务注册各自控件的定位处理器，Agents 平台在打开文件后把定位参数交给该服务。跨包使用该注册表的原因是 Agents 包与 Markdown 编辑器包之间没有依赖关系。会话来源的引文高亮由 `packages/agents/src/ui/conversation/reference-highlight.ts` 的临时注册表传递，高亮不进入导航历史与快照。

设计记录见 [片段引用功能设计](../archive/design/fragment-reference.md)。

## 主题与调色板

颜色来源分为调色板与工作台主题两层。

- `packages/palette/src/index.ts` 定义颜色角色与五套调色板，并通过 `scripts/generate-palette-css.mjs` 生成 Agents 与 Web 使用的 CSS 变量。
- `packages/ide-themes` 读取调色板生成工作台主题与语法主题。主题注册、内置主题移除与 `data-arkcode-palette` 属性写入位于 `src/browser/ide-themes-frontend-module.ts`。
- 自定义调色盘保存在偏好 `arkcode.theme.customPalettes`，`custom-palette.ts` 为每套自定义调色盘注册独立主题，`palette-resolution.ts` 按主题 id、偏好映射与主题类型解析调色板。
- Theme Designer 位于 `theme-designer-window.ts`，界面分组的名称与角色说明在 `palette-role-info.ts`。

设计理由。VS Code 颜色键缺少 Agents 会话卡片、运行卡片与工具卡片所需的角色，因此由调色板补齐这些角色，并把调色板颜色映射为工作台颜色键，让工作台与 Agents 界面显示同一套颜色。见 `packages/ide-themes/src/browser/themes.ts` 与 `packages/ide-themes/src/browser/ide-themes-frontend-module.ts` 中的注释。

## 插件层

`packages/plugin-ext` 是本地维护的 `@theia/plugin-ext` 1.74.0 副本。该目录保存移除了 debug、task 与 console 模块后的预编译产物与资源，`node_modules/@theia/plugin-ext` 指向该工作区包。升级 Theia 时需要按原流程重新复制并再次移除这些模块。相关理由见归档设计文档 [editor-app-final.md](../archive/design/editor-app-final.md) 与 `packages/plugin-ext/README.md`。

`packages/editor-app/src/browser/editor-plugin-demand.ts` 将 Editor 的使用状态传给插件层。默认启动方式保持原有流程。在 IDE 页面的 `localStorage` 中将 `arkcode.deferEditorPlugins` 设为字符串 `true` 并重新加载页面，可以试用按需启动。插件层先完成元数据同步并发出 `willStart`。打开 Editor、恢复编辑器或请求激活插件时，插件层启动宿主，并在启动完成后发出 `didStart`。升级本地副本时应保留这些改动，并运行 `scripts/editor-resources.test.mjs`。

`packages/plugin-ext/lib/main/browser/documents-main.js` 的 `ModelReferenceCollection` 按保留时间、数量与文本长度回收空闲的 Monaco 引用。正在打开、已经挂载或包含未保存编辑的模型保持可用。

根目录的 `theiaPluginsExcludeIds` 记录不随 IDE 分发的插件清单，`scripts/prune-plugins.mjs` 依据该清单清理插件目录。`scripts/electron-start.js` 把 `THEIA_DEFAULT_PLUGINS` 指向发布目录下 `plugins` 目录的绝对路径，Dock 启动入口把工作目录切换到发布目录。

## 构建与快照的关系

`lib/` 存放 Theia 构建产物与 Web UI 构建产物。开发启动器创建快照时复制 `app/lib` 与 `app/package.json`，并让快照的 `node_modules` 指向 `app/node_modules`。Theia 扩展包的源码由 `npx theia build --mode development` 打包进 `app/lib/frontend` 与 `app/lib/backend`，这些产物属于快照，改动后需要重新打包并重建快照。只存在于 `packages/<包>/lib` 的构建产物由所有快照共享。详细流程见 [release-and-update.md](release-and-update.md) 与 [项目管理规范](../standard/README.md)。
