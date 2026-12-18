# 桌面 Agent 应用

本文记录 `packages/agents` 的分层、与服务进程的连接方式、界面结构与扩展点。代码位置以 `app/packages/agents/` 为基准。

## 分层与入口

包声明三个 Theia 扩展入口，见 `package.json` 的 `theiaExtensions`。

| 层 | 目录 | 入口 | 职责 |
| --- | --- | --- | --- |
| Electron 主进程 | `src/electron-main` | `agents-electron-main-module.ts` | 迁移旧版桌面设置到 `<ARKCODE_HOME>` |
| Theia 后端 | `src/backend` | `agents-backend-module.ts` | 服务连接管理、每窗口服务门面、会话与终端数据流 |
| 桌面前端 | `src/electron-browser` | `agents-electron-frontend-module.ts` | Agent 与 Terminal 应用、命令、状态栏与平台适配 |
| 共享定义 | `src/common` | `agents-api.ts`、`agent-service-api.ts` | RPC 命令名、帧类型与接口 |
| 共享界面 | `src/ui` | `index.ts`、`platform.ts` | 会话、输入、设置、记忆、终端与样式组件 |

`src/common/agents-api.ts` 定义 RPC 路径 `/services/arkcode-agents` 与命令名列表，该列表需要与 `AgentsService` 以及服务端请求分发保持一致。`src/common/agent-service-api.ts` 定义服务连接 RPC 路径 `/services/arkcode-agent-service`。

## 服务连接与生命周期

Theia 后端持有一个 `AgentServiceConnection`，见 `src/backend/agent-service/connection.ts`。该对象负责服务地址发现、登录信息缓存、进程生命周期命令、健康探测与状态通知。

- 服务地址从 `<ARKCODE_HOME>/config.json` 的监听配置读取，默认使用 `https://127.0.0.1:8444`。
- 连接提示保存在 `<ARKCODE_HOME>/ide-service.json`，包含地址、用户名、记住的会话、持久客户端标识。
- 进程生命周期通过 `ARKCODE_AGENT_CLI` 或仓库的 `bin/arkcode.mjs` 执行启动、停止与重启，执行时设置 `ARKCODE_HOME`。
- 健康探测访问 `/api/health` 与 `/api/auth/session`，请求头携带客户端标识、版本与所需 `serviceApi`。
- 连接状态包含 `unknown`、`stopped`、`unreachable`、`unauthorized`、`incompatible` 与 `connected`。探测结果缓存 2 秒，后台降级探测间隔 30 秒。

每打开一个窗口，Theia 后端创建一个 `AgentsBackendService`，见 `src/backend/agents-backend-service.ts`。该门面绑定当前工作区，为每个会话与终端维护独立的 WebSocket 流，并把服务数据转换为前端帧。一个门面的帧只发送给自己的 RPC 客户端。

设计理由。服务进程与 IDE 分离后可以独立更新与重启，IDE 只持有连接与状态。窗口门面隔离工作区与会话流，切换工作区时关闭旧流，避免多个窗口互相收到对方的数据。

前端通过 `AgentsServiceContribution` 展示服务状态并提供启动、连接与停止命令，通过 `AgentServiceFrontendStatus` 获取最新状态。状态栏条目位于 `agents-service-contribution.ts` 与 `agents-status-bar-contribution.ts`。

`AgentServiceAboutTab` 实现 `@arkcode/app-bar` 的 `ArkAboutTabContribution`，向 Ark 菜单 > About Ark Code 对话框提供 `Agent Service` 标签页。对话框包含 `Ark Code` 与 `Agent Service` 两个标签页，两个标签页共用顶部的版本卡片与来源标识，来源标识显示 `Installed release` 或 `Source build`，并显示对应的来源说明。`Agent Service` 标签页的 Updates 卡片提供 Check for updates、Include pre-releases 复选框（默认勾选）、候选版本信息与 Update 按钮，回滚入口位于次要操作区并在展开确认区后执行。任务卡片显示实时耗时、进度条、Check、Download、Verify、Install、Restart 五个步骤，以及 ready、重启确认倒计时、取消与失败重试流程。Installation details 默认折叠，列出服务版本、来源、Service API、当前与上一发行路径、随服务捆绑的 Web UI 路径、更新源、已连接 IDE 客户端与任务日志。`Agent Service` 界面只显示一个组件条目，Web UI 包含在 Agent Service 发行内容中，源码运行时更新与回滚入口不可用。标签页界面位于 `src/ui/about/agent-service-maintenance.tsx`，桌面入口位于 `src/electron-browser/agent-service-about-tab.tsx`。
Web UI 的 Settings > Maintenance 页面继续提供服务更新与回滚入口，并在 Agent service 区域显示 Web UI 随 Agent Service 一同发布。

## 前端应用与外壳

`AgentsAppV2` 实现 `AppContribution` 并注册为 Agent 应用。`TerminalApp` 实现 `AppContribution` 并注册为 Terminal 应用。两个应用都由 `@arkcode/app-bar` 的应用切换条承载。

Agent 应用的外壳结构如下。

- 左侧栏包含会话列表、Memory 页面入口、Settings 页面入口与宽度调整条。
- 主区域按当前页面显示会话、设置、Memory 或空状态。
- 服务未连接或不兼容时，主区域显示对应面板与操作按钮。
- 外壳状态与会话存储位于 `AgentsShellSession`，不随 React 页面卸载而销毁，因此切换应用后仍保留会话、页面与设置状态。
- `AgentsPlatform` 封装打开文件、切换应用与写入导航历史的操作。

`agents-app-v2.tsx` 中的导航状态包含工作区、会话、消息、页面与设置分区，通过 `NavigationHistoryService` 与 Editor 的导航记录共同工作。

## 界面组件地图

共享界面位于 `src/ui/`，按功能分为以下目录。

| 目录 | 内容 |
| --- | --- |
| `client` | `AgentsClient` 状态存储、IndexedDB 会话缓存与流式事件应用 |
| `conversation` | 会话视图、输入区、消息与轮次、工具调用、审批与问题卡片、子代理徽标、草稿与附件 |
| `pages` | Memory 页面、条目编辑、提案审阅与设置分区 |
| `settings` | 设置对话框、分区列表、模型预设、provider 插件、审批、项目指令与会话自动化 |
| `about` | About Ark Code 对话框的 Agent Service 标签页，显示服务来源、更新、回滚、重启与安装详情 |
| `terminal` | 终端页面、终端客户端、外观、设置、查找、上下文菜单与对话框 |
| `controls` 与 `style` | 下拉控件、等级标签、样式与调色板生成文件 |

界面组件与 Web UI 的对应组件在交互上保持一致。桌面界面使用 `--arkcode-agents-*` 前缀的调色板变量，Web 界面使用不带前缀的同一组角色，生成来源都在 `packages/palette`。

输入框的撤销与重做由 `src/ui/conversation/composer-history.ts` 记录草稿快照与纯文本光标位置。浏览器的原生撤销栈会把脚本插入的粘贴并入相邻步骤，并且 `src/ui/conversation/composer.tsx` 重建引用与附件节点后该栈失效，所以输入框拥有焦点时 `agents-text-editing-contribution.ts` 把快捷键、编辑菜单与右键菜单的撤销与重做交给这份历史，其他输入控件继续使用浏览器原生命令。

输入框草稿还包含片段引用段，共享模型位于 `@arkcode/references`，草稿信封版本 3 保存引用对象。粘贴时从剪贴板 HTML 标记还原引用 chip，提示文本在位点生成引用标记并在末尾追加引用清单，`user-message-text.ts` 在消息回显时去掉清单并把标记还原为引用部分，`reference-card.tsx` 把引用部分渲染为引用卡片。会话内选区的右键菜单位于 `conversation-view.tsx` 与 `conversation-context-menu.tsx`，引文采集与剪贴板写入位于 `conversation-reference.ts`。右键菜单在选区内提供 Copy 与 Copy Reference，在链接上提供 Copy Link，链接地址来自外部链接的 `href`、会话链接的定位串或文件链接的路径属性。终端页面的链接右键菜单提供 Open Link 与 Copy Link，复制逻辑位于 `terminal-client.ts`。平台接口的 `openFile` 接受行列、块标识与引文，`openSession` 接受引文高亮；文件定位交给 `@arkcode/app-bar` 的 `FileRevealService`，会话高亮通过 `reference-highlight.ts` 的临时注册表传递。

## 会话与数据流

会话数据由 `AgentsBackendService` 通过 WebSocket 驱动，见 `src/backend/agent-service/session-stream.ts`。连接参数支持快照、起始偏移、历史消息定位与仅快照模式。

前端通过 `AgentsClient` 保存会话快照与界面状态，`session-cache.ts` 使用 IndexedDB 缓存快照与会话列表，`agent-events.ts` 把服务事件应用到本地状态。工作区状态变化通过 `/api/events` 的 SSE 通知，后端收到通知后拉取会话状态并推送给前端。

会话视图按打开过的会话常驻在 `AgentsClient` 中，切换会话时直接读内存，不重新请求。为降低常驻内存，会话离开活动位置时有两种处理。第一种是关闭该会话的后端 WebSocket 流，让 agent-service 可以回收会话运行时，视图与快照继续保留。第二种是把估算大小达到阈值的非活动快照存成序列化字符串，切回时同步解析恢复。带进行中操作的会话不关闭流也不压缩。`session-cache.ts` 对超过单条字节上限的快照跳过序列化与写入。会话视图的折叠状态与 Markdown 渲染结果按消息对象缓存。

设计理由。渲染进程的内存主要来自多个会话的完整快照对象图，把非活动快照存成字符串能显著降低同等内容的占用，同步解析的时间远小于重新请求快照的等待，因此切换体验与视图全部常驻一致。关闭后台会话流解决的是 agent-service 侧的会话运行时占用。

终端数据由 `TerminalStream` 与 `terminal-client.ts` 处理，终端页面负责渲染、查找、上下文菜单与设置。

## 平台适配

平台差异集中在以下文件。

- `src/electron-browser/agents-platform.ts` 处理前端平台判断与文件打开。
- `src/electron-browser/agents-paste-contribution.ts`、`agents-terminal-copy-contribution.ts` 与 `agents-text-editing-contribution.ts` 处理各平台的粘贴、复制与文本编辑快捷键。
- `src/backend/agent-service/external-links.ts` 处理外部链接打开。
- `src/ui/keyboard.ts` 与 Web 的 `packages/agents-web/src/keyboard.ts` 按客户端平台生成快捷键文字。

快捷键的通用规则见 [项目管理规范](../standard/README.md#跨平台开发规则)。
