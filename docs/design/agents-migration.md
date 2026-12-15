# Ark Code Agents 迁移设计（草案）

> 本文描述服务拆分之前的架构，自 2026-12-11 起由 `docs/design/agent-service-split.md` 取代。

状态：已按 2026-11-14 决策修订并加入 Web 访问设计，待审阅

日期：2026-11-14

参照实现：[pi-ark 0.1.12](https://github.com/yjr930/pi-ark/tree/e512a769ad1a111ab94682553f0216f51d4643ce)，源码提交 `e512a769ad1a111ab94682553f0216f51d4643ce`。文中的 `apps/` 路径相对于该提交的仓库目录。

目标仓库：`app`（Eclipse Theia 1.74.0，electron target，自研包 `app/packages/agents`）。

## 0. 摘要

- 迁移方式：把 pi-ark 服务端的 agent 模块直接复制进 `app/packages/agents`，只改集成点；运行时挂在 Theia backend 拉起的 host 进程中，桌面端与 Web 端共用。
- 运行时：改用 `@earendil-works/pi-coding-agent` 1.5.0，会话文件改为 SDK 的 JSONL 会话树，路径为 `<workspace>/.arkcode/agents/sessions`。
- 能力：会话树、compaction、fork、rollback、队列、skills、MCP、codemode、extensions、subagents、questions、attachments 按阶段迁入。
- 界面：保留现有三栏结构与 app-bar 入口，会话视图采用 pi-ark 的 turn 分段、工具折叠、推理块、压缩概览、提问卡片与子会话状态。
- 替代关系：桌面端沿用 Theia 的终端、编辑器、文件搜索、URI 与存储服务；Web 端沿用 pi-ark 的浏览器路由、会话缓存与响应式布局。
- Web 访问：桌面端与手机浏览器共用同一 host 运行时，Web 网关默认关闭，开启后提供 pi-ark 形态的登录页与响应式界面。
- 远程服务端：桌面端通过 Theia Remote 的 SSH 连接整体使用远端 backend，编辑器、终端、文件与 Agents 共用远端工作区；浏览器连接 host 内的网关。
- 界面共享：桌面端与 Web 端使用 `src/ui` 的同一套 React 组件与样式变量，平台能力通过注入提供。
- 权限：首版不开发权限确认，工具调用直接执行，`tool_call` 扩展点留给后续阶段。
- 设置：Provider 凭据与系统提示保存在 `ARKCODE_HOME`（默认 `~/.arkcode`），模型范围与模型预设按工作区保存在 `<workspace>/.arkcode/agents/settings.json`；远程模式下 `ARKCODE_HOME` 在服务器。
- 决策：已确认的决策与远程方案记录在第 11 节。

## 1. 目标与范围

### 1.1 当前状态

`app/packages/agents` 使用 `@earendil-works/pi-agent-core` 1.5.0，自建 6 个工具与扁平会话文件（`<workspace>/.arkcode/agents/sessions.json`，version 2）。

现状能力包括：三栏 Agents 界面、逐次工具权限确认、会话重命名与置顶归档、safeStorage 加密凭据、运行阶段进度、结构化错误视图、OAuth 设备码登录、`agent://session/<id>` URI。

pi-ark 具备而现状缺失的能力集中在会话模型与 agent 资源：会话树与分支、compaction、skills、MCP、codemode、extensions、subagents、questions、attachments、steering 队列、fork 与 rollback。

### 1.2 参照实现

pi-ark 使用 `@earendil-works/pi-coding-agent` 1.5.0，通过常驻 HTTPS 服务提供 agent 会话，Web 前端通过 WebSocket 消费会话快照与 agent 事件。

pi-ark 的 agent 侧实现由四部分组成：

- 会话运行时：`apps/server/src/agents.ts`（836 行）管理 Session 生命周期、snapshot、队列、fork、rollback、附件与工具注册。
- 会话派生逻辑：`session-display.ts`、`questions.ts`、`subagents.ts`、`subagent-store.ts`、`session-reader.ts`。
- 资源与设置：`resource-loader.ts`、`skills.ts`、`mcp.ts`、`extensions.ts`、`settings.ts`、`config.ts`。
- 界面：`apps/web/src/components/Chat.tsx`（895 行）与配套组件、无副作用函数模块。

### 1.3 迁移目标

- Ark Code 的 Agents 使用 pi-coding-agent 的会话模型：JSONL 会话树、compaction、fork、rollback、队列。
- Agents 具备 pi-ark 的 agent 资源能力：skills、MCP、codemode、extensions、subagents、questions、attachments。
- Agents 界面采用 pi-ark 的会话呈现方式：turn 分段、工具折叠、推理块、压缩概览、提问卡片、子会话状态。
- 保留 Ark Code 现有的 Theia 集成：app-bar 应用入口、`agent://` URI、工作区概念、凭据存储（`credentials.json`，权限 0600）。
- 同一 host 运行时同时服务桌面端与 Web 端（含手机浏览器），Web 端提供登录与响应式界面。
- 桌面端通过 Theia Remote 整体连接远端：编辑器、终端、文件与 Agents 共用远端工作区。
- 桌面端与 Web 端使用同一套界面组件，交互与外观保持一致。
- 权限确认首版不开发，工具的 `tool_call` 扩展点在后续阶段接入。

### 1.4 本次范围之外的内容

- pi-ark 的 PTY 终端与终端 WebSocket：桌面端使用 Theia 终端，Web 端首版不提供终端。
- pi-ark 的 Files 写操作与编辑器能力：桌面端使用 Theia 编辑器，Web 端只提供只读预览。
- pi-ark 的发布更新、系统安装脚本与多实例部署：Ark Code 走 Electron 打包发布。
- pi-ark 的浏览器缓存（IndexedDB）、URL 路由与应用外观设置：桌面端由 Theia 的存储与偏好服务承担，Web 端沿用 pi-ark 的实现。
- 工具权限确认系统：首版不开发，工具调用直接执行。
- 独立服务端的自动更新与多实例编排：首版提供单实例服务端与手工部署方式。
- Theia 的 Dev Containers 与 WSL 远程形态：复用 `@theia/remote` 的 SSH 路径，容器与 WSL 不做产品化流程。

## 2. 总体方案

### 2.1 方案比较

| 方案 | 做法 | 评估 |
|---|---|---|
| A | 把 pi-ark 服务端的 agent 模块复制进 `packages/agents`，运行时由 Theia backend 拉起的 host 进程承载；桌面端与 Web 端共用 `src/ui` 组件 | 运行时只有一份；桌面端本地直连，远程经 Theia Remote 的 SSH 代理；浏览器连接网关 |
| B | 在 Electron 内嵌 pi-ark 的 Fastify 服务，Theia 前端也通过 HTTP 与 WebSocket 访问 | 保留 pi-ark 原样代码，代价是桌面端也要处理跨源、证书与 cookie，且与 Theia 的终端、文件、设置重复 |
| C | 把 pi-ark 发布为 npm 库后依赖 | pi-ark 是应用仓库，没有库入口与版本发布流程，需要先做包拆分 |

本设计采用方案 A；桌面端支持本地与远程两种连接，远程使用 Theia Remote 的 SSH 机制。

### 2.2 分层结构

```text
Browser / 手机（Web 界面）
  └─ src/web
        │  HTTPS + WebSocket
Desktop（Theia 前端，React）
  └─ Agents app：src/ui 共享组件 + Theia 平台服务
        │  Theia RPC（本地直连；远程经 SSH 代理）
Theia backend（本机或远端服务器）
  ├─ agents backend 扩展：RPC 桥、host 监管、版本握手
  └─ 子进程
agent host（本机或远端）
  ├─ 运行时（pi-coding-agent）
  └─ Web 网关（可选）：认证、TLS、静态资源
```

远程模式下，Theia 前端、远端 backend 与 host 之间的 RPC 由 Theia Remote 的代理携带；同一工作区只运行一个 host。

### 2.3 代码归属

`app/packages/agents` 按职责分为 common、node、server、backend、ui、electron-main、electron-node、electron-browser、web 九个目录，具体职责与产物见 7.4。
共识模块（协议、命令表、无副作用逻辑）放在 `src/common`，运行时放在 `src/node`，界面组件放在 `src/ui`，两端外壳只保留平台适配。

依赖事实：`@earendil-works/pi-coding-agent` 1.5.0 是 ESM 包，要求 Node >= 22.19.0；Electron 42.3.0 内置 Node 24.15.0，满足要求。

## 3. 运行时设计

### 3.1 进程模型

- Theia backend 启动时拉起一个 agent host 子进程（Node），承载全部工作区与会话运行时。
- 本地模式 backend 在本机；远程模式 backend 在服务器，host 跟随 backend 在同一台机器。
- host 入口为 `app/lib/agents-host.mjs`，由 backend 以子进程启动，不依赖 Electron。
- host 启动顺序：初始化数据目录 → 设置 `PI_CODING_AGENT_DIR` → 构造 CredentialStore → 构造 ModelRuntime → 发送 `ready`。
- host 内可选启动 Web 网关；网关与运行时同进程，backend 退出时网关随 host 退出。
- backend 记录 host 退出原因；host 崩溃后由 backend 重启并恢复打开中的会话。
- 窗口关闭与进程退出时先释放子会话、再释放会话运行时、最后关闭 MCP 子进程。

### 3.2 会话服务

会话运行时保持 pi-ark 的模型：`handles: Map<"workspaceId:sessionId", AgentHandle>`，`opening` 去重 Promise，`scheduledSnapshots` 合并同一轮的多次快照调度。

会话打开规则：

- 会话文件位于 `<workspace>/.arkcode/agents/sessions/<sessionId>.jsonl`。
- 打开时用 `SessionManager.list` 定位文件，命中则 `SessionManager.open`。
- 子会话文件缺失但存在委派记录时，用 `SessionManager.create(..., { id })` 重建并追加 `arkcode.subagent-origin` 自定义条目。
- 会话 id 由 Ark Code 生成并传给 SDK，`agent://session/<id>` 链接在迁移后继续指向同一会话。

会话操作沿用 SDK 调用面：`session.setSessionName`、`session.setModel`、`session.setThinkingLevel`、`session.compact`、`session.abort`、`session.reload`、`manager.createBranchedSession`、`session.navigateTree`、`session.sendCustomMessage`。

### 3.3 工具集合

工具分三层，与 pi-ark 一致：

| 层 | 内容 | 活动状态 |
|---|---|---|
| 内建工具 | `read`、`bash`、`edit`、`write`，可选 `grep`、`find`、`ls` | 默认活动 |
| 迁移工具 | `question`、`question_background`、`subagent`、`webfetch`、`read_link` | 默认活动 |
| 资源工具 | MCP 工具（`codemode` 暴露方式）、extensions 注册的工具 | 由资源加载决定，`codemode` 初始不活动 |

`read_link` 是 pi-ark `read_pi_ark_link` 的改名版本，读取 `agent://session/.../message/...` 链接指向的会话内容。
内建工具的工作目录为会话所属工作区，`bash` 在 host 进程内执行并继承工作区路径。

测试模式：保留 fake provider，`createAgentSession({ model })` 接受 faux model，界面与协议的诊断可以在不调用真实 provider 的情况下运行。

`createAgentSession` 调用参数：

```ts
createAgentSession({
  cwd: workspace.path,
  agentDir: agentDirectory,
  modelRuntime,
  model,
  thinkingLevel,
  tools: activeToolNames,
  customTools,
  resourceLoader,
  sessionManager,
  settingsManager,
});
```

### 3.4 工具执行策略

首版不开发权限确认系统。pi-coding-agent 的工具调用直接执行，界面不出现确认卡片，协议不包含权限帧与方法。

保留 `tool_call` 扩展点作为后续接入位置：将来需要确认时，在 `DefaultResourceLoader` 的 `extensionFactories` 中增加一个内联扩展，按工具名与注解返回 `{ block: true, reason }`。

首版承担的风险：`bash`、`edit`、`write` 由模型直接执行，写文件与执行命令在运行期间立即生效。该限制在开发记录中注明，接入权限确认后取消。

旧运行时的确认卡片随旧 worker 在 P6 移除。

### 3.5 队列、压缩、fork 与 rollback

- 队列：`steering` 与 `followUp` 两类，来自 `session.getSteeringMessages()` 与 `session.getFollowUpMessages()`，配合 `queue_update` 事件重建；队列编辑通过 `clearQueue` 后重放实现，并递增 `queueRevision`。
- 压缩：`session.compact()`，仅空闲会话可压缩；输入框 `/compact` 直接调用该接口；压缩结束后写入 `arkcode.compaction-timing` 自定义条目，用于界面展示耗时与 token 组成。
- fork：用 `SessionManager.open` 打开源文件，`createBranchedSession(entryId)` 生成新分支，再实例化新会话。
- rollback：用 `session.navigateTree(parentId, { summarize: false })` 回到指定节点，写入 `arkcode.rollback` 自定义条目；restore 用 `navigateTree(restoreEntryId)` 撤销。

### 3.6 子会话

沿用 pi-ark 的 `SubagentService`：全局 8 个并发槽位、每个父会话 4 个，FIFO 等待队列，支持 AbortSignal 取消。

- 子会话文件写入同一 `sessions` 目录，带 `arkcode.subagent-origin` 自定义条目。
- 委派记录写入 `<workspace>/.arkcode/agents/subagent-runs/<runId>.json`，启动时把遗留 `queued` 与 `running` 改为 `interrupted`。
- 结果按 4096 字节与 200 行截断，返回 `sessionId`、`state`、`result`、`truncated`、`sessionLink`、`resultLink`、`leafEntryId`、`usage`。
- 子会话不注册 `subagent` 与提问工具。

### 3.7 提问

沿用 pi-ark 的问题模型：问题状态从会话消息派生，入口是 `question`（阻塞）与 `question_background`（后台返回 token）。

- 阻塞提问用进程内 Promise 等待用户回答，`AbortSignal` 触发时结算为 `aborted`。
- 后台提问的答案通过 `sendCustomMessage` 写回会话，`customType` 为 `arkcode.question-answer`。
- 会话打开时执行悬挂修复：对有调用无结果的提问工具补一条 `unanswered` 结果。
- 未作答原因沿用 `dismissed`、`user_prompt`、`aborted`、`superseded`、`deleted`、`rollback`。

### 3.8 事件、快照与 revision

运行时订阅 `AgentSession` 事件，并把事件转发为下行帧：

| SDK 事件 | 运行时处理 |
|---|---|
| `agent_start` / `agent_end` / `agent_settled` | 更新运行状态，`agent_settled` 递增 `updateRevision` |
| `message_start` / `message_update` / `message_end` | 原样转发；`message_end` 后调度一次权威 snapshot |
| `tool_execution_start` / `tool_execution_update` / `tool_execution_end` | 原样转发，界面更新活动行 |
| `auto_retry_start` / `auto_retry_end` | 转发重试提示，结束时记录最终错误 |
| `compaction_start` / `compaction_end` | 记录耗时，结束后推送 snapshot |
| `queue_update` | 重建队列元数据并推送 `queue` 帧 |
| `session_info_changed` | 推送 snapshot，刷新会话名与列表 |

计数器沿用 pi-ark 的语义：`statusRevision` 表示状态变化，`updateRevision` 表示内容完成，`queueRevision` 表示队列变化。界面用 `updateRevision` 计算未读。

### 3.9 资源加载

资源加载沿用 pi-ark 的来源表，目录按 Ark Code 的约定调整：

| 来源 | 目录 | 作用域 |
|---|---|---|
| 内置 skill | `packages/agents/skills`（构建时随包发布） | builtin |
| 全局 skill | `<ARKCODE_HOME>/pi-agent/skills` | global |
| 工作区 skill | `<workspace>/.arkcode/agents/skills` | workspace |
| 项目 skill | `<workspace>/.pi/skills` | workspace |
| 用户 skill | `~/.agents/skills` | global |
| 仓库 skill | 工作区内逐级向上到仓库顶层目录的 `.agents/skills` | workspace |

`DefaultResourceLoader` 参数：

- `agentDir` 指向 `<ARKCODE_HOME>/pi-agent`。
- `additionalSkillPaths` 为上述存在目录的集合。
- `skillsOverride` 按来源过滤停用项。
- `appendSystemPromptOverride` 在资源位置说明之后追加用户系统提示。
- `extensionFactories` 包含 `createMcpExtension` 与 `createCodemodeExtension`。
- `resolveProjectTrust` 在运行时返回 true，工作区由用户主动打开。

MCP 配置沿用 pi 的文件格式：全局 `<ARKCODE_HOME>/pi-agent/mcp.json`，工作区 `.pi/mcp.json` 覆盖启用状态与暴露方式。`exa` 默认启用，`playwright` 默认停用。

### 3.10 错误模型

保留 Ark Code 现有的结构化错误字段：`summary`、`message`、`source`、`phase`、`code`、`provider`、`model`、`details`、`occurredAt`。

错误来源映射：

| 场景 | source | 数据来源 |
|---|---|---|
| provider 返回错误 | provider | `agent_end` 中的 assistant 消息 `stopReason === "error"` |
| 工具执行失败 | tool | `tool_execution_end` 的 `isError` 与结果文本 |
| 登录失败 | authentication | `ModelRuntime.login` 抛出的错误 |
| 运行时异常 | service | host 抛出的异常 |
| 界面操作失败 | interface | 前端 RPC 失败 |

错误文本在写入前做脱敏：`Authorization` 头、`access_token`、`refresh_token`、`api_key` 的值替换为占位符。

## 4. 存储设计

### 4.1 目录布局

```text
<workspace>/.arkcode/agents/
├── sessions/<sessionId>.jsonl       pi SessionManager 写入的会话树
├── sessions-meta.json               置顶、归档、分组、更新时间（pi-ark version 2 格式）
├── settings.json                    工作区设置（approvals、models、modelPresets）
├── attachments/<sessionId>/         用户附件
├── subagent-runs/<runId>.json       子会话委派记录
└── skills/                          工作区 skill

<ARKCODE_HOME>/                       运行时 home（本地与服务器同一布局，默认 ~/.arkcode）
├── settings.json                     provider、model、thinking 的安装默认值，systemPrompt（version 3）
├── credentials.json                  provider 凭据（权限 0600）
├── device-id                         OAuth 设备标识
├── server.json                       仅独立服务端：监听、TLS、工作区、认证
├── web/
│   ├── auth-sessions.json           Web 登录会话
│   └── tls/                         自签证书或用户证书
└── pi-agent/                        pi agent 目录（PI_CODING_AGENT_DIR）
    ├── settings.json                pi 行为默认值（compaction、retry、enabledModels 等安装默认值）
    ├── mcp.json                     MCP server 定义
    ├── skills/                      全局 skill
    ├── extensions/                  用户扩展
    ├── SYSTEM.md / APPEND_SYSTEM.md 系统提示文件
    └── trust.json                   工作区信任记录
```

### 4.2 会话数据

会话文件由 SDK 的 `SessionManager` 写入，Ark Code 不改写文件格式。

会话元数据使用新的 `sessions-meta.json`，沿用 pi-ark 的 version 2 格式（`pinned`、`archived`、`groups`、`updatedAt`）。

会话摘要字段与界面列表对应：

| 字段 | 来源 |
|---|---|
| `id` | 会话 id |
| `title` | `session_info` 中的会话名 |
| `updatedAt` | 元数据文件 |
| `status` | 运行时状态 |
| `pinned`、`archived`、`groups` | 元数据文件 |
| `subagentOrigin` | 会话中的 `arkcode.subagent-origin` 条目 |

### 4.3 设置与凭据

Provider 凭据与系统提示属于运行时所在机器的安装级设置，整个安装共用一份。
模型范围（可用模型、默认 Provider、默认模型、思考等级）与模型预设属于每个工作区，保存在该工作区的 `<workspace>/.arkcode/agents/settings.json` 的 `models` 与 `modelPresets` 字段。
`models` 字段包含 `enabledModels`、`defaultProvider`、`defaultModel` 与 `thinkingLevel`；`modelPresets` 字段包含 `defaultPresetId` 与 `presets`。
缺少字段时，该工作区继承安装默认值；删除字段后，该工作区回到继承状态。
模型范围的安装默认值保存在 pi 设置文件 `ARKCODE_HOME/pi-agent/settings.json`（`enabledModels`、默认 Provider 与默认模型、思考等级）；模型预设的安装默认值保存在 `ARKCODE_HOME/config.json` 的 `preferences.modelPresets`。
远程模式下 `ARKCODE_HOME` 位于服务器，桌面端读取服务端设置。

设置文件分为两处职责：

- `ARKCODE_HOME/settings.json` 保存 Ark Code 用户可见的安装级设置，包括系统提示（version 3）。
- `ARKCODE_HOME/pi-agent/settings.json` 保存 pi 行为默认值，由 `SettingsManager` 读写；模型范围的安装默认值从这里读取。

工作区设置：

- `<workspace>/.arkcode/agents/settings.json` 保存该工作区的审批与模型字段（`approvals`、`models`、`modelPresets`），文件缺失时全部使用安装默认值。
- 设置接口接受可选的 `workspaceId`（GET 为查询参数，PUT 为请求体），响应用 `source` 字段说明取值来自 `workspace` 还是 `global`。
- Provider 被移除或断开时，引用该 Provider 的工作区键随之删除，这些工作区回到安装默认值。
- Provider 凭据、订阅登录、API key、Provider 插件与自定义 Provider 实例属于整个安装，存放在 `ARKCODE_HOME`。

凭据存储：

- host 把凭据写入 `ARKCODE_HOME/credentials.json`，权限 0600。
- 本地模式与服务器使用同一实现；需要系统密钥链时作为后续增强。

实现遵循 pi-ai 的 `CredentialStore` 接口（`read`、`list`、`modify`、`delete`），写入使用临时文件与 rename。
OAuth 设备标识存放在 `ARKCODE_HOME/device-id`。

### 4.4 旧数据处置

旧 `sessions.json`（version 2）只包含测试会话，运行时不再读取、不再写入，也不做导入。升级后会话列表从空开始，旧文件留在磁盘上，需要清理时手动删除。

旧数据迁移分两步：

1. electron-main 在升级后的首次启动读取 `<userData>/agents/settings.json`，用 safeStorage 解密凭据，写入 `ARKCODE_HOME/settings.json` 与 `ARKCODE_HOME/credentials.json`（权限 0600）。
2. 写入完成后删除旧文件中的 `encryptedCredentials` 字段并保留其余设置，避免重复迁移。

`ARKCODE_HOME/settings.json` 已存在时跳过迁移；解密失败时提示重新登录 provider。

## 5. 协议设计

### 5.1 服务与命令

RPC 服务路径继续使用 `/services/arkcode-agents`，服务注册在 Theia backend；前端通过标准 RPC 代理访问，本地直连，远程经 Theia Remote 的 SSH 代理。

命令方法（按用途分组）：

| 分组 | 方法 |
|---|---|
| 初始状态 | `getState()` |
| 工作区 | `selectWorkspace(path)`、`listWorkspaceCandidates()`、`createWorkspace(path)` |
| 会话列表 | `listSessions()`、`setSessionPinned(id, pinned)`、`setSessionArchived(id, archived)`、`setSessionGroups(id, groups)` |
| 会话生命周期 | `createSession(title?)`、`openSession(id, options)`、`closeSession(id)`、`renameSession(id, name)`、`deleteSession(id)`、`clearSession(id)`、`exportSession(id)` |
| 运行 | `prompt(id, { text?, attachments? })`、`abort(id)`、`compact(id)`、`loadEarlier(id)` |
| 队列 | `updateQueue(id, itemId, change)`、`takeQueuedMessage(id, itemId)`、`mergeFollowUps(id)` |
| 分支 | `forkSession(id, entryId)`、`rollbackSession(id, entryId)`、`restoreRollback(id)` |
| 提问 | `answerQuestion(id, toolCallId, answers)`、`dismissQuestion(id, toolCallId)` |
| 模型 | `setModel(id, providerId, modelId)`、`setThinkingLevel(id, level)`、`listModels(providerId?)`、`getModelPreferences()`、`saveModelPreferences(input)` |
| 设置 | `saveSettings(input)`、`loginProvider(providerId, authType)`、`respondToAuthPrompt(promptId, value)`、`cancelProviderLogin()`、`logoutProvider(providerId)`、`refreshModels({ providerId?, force?, allowNetwork? })` |
| 资源 | `listSkills()`、`saveSkillSelection(selection)`、`reloadSkills()`、`listMcpServers()`、`setMcpEnabled(name, enabled)`、`listExtensions()`、`reloadExtensions()` |
| 链接 | `resolveFileLinks(paths, basePath?)`、`openExternal(url)` |
| 终端 | `listTerminals()`、`createTerminal({ cols?, rows? })`、`attachTerminal(id, offset?)`、`writeTerminal(id, data)`、`resizeTerminal(id, cols, rows)`、`closeTerminal(id)`、`getTerminalSettings()`、`saveTerminalSettings(settings)` |

`prompt` 的返回值是接受结果（文本、附件数、是否入队），会话内容由下行帧推送。

`saveSettings` 与模型设置相关方法接受可选的 `workspaceId`：带该参数时读写该工作区的设置，不带时读写安装级设置。
登录相关方法作用于当前连接运行时的安装级设置。本地模式为本机，远程模式为服务器。
远程模式下工作区列表由服务端配置决定，`createWorkspace` 只在本地模式可用。

`refreshModels` 先以 `allowNetwork: false` 重新读取 `models.json` 并重建全部 provider，再按需对选中 provider 刷新远端目录。带 `providerId` 的过滤刷新只重组该 provider，不会加入或移除 `models.json` 中新增、删除的其他 provider；因此重新读取本地目录放在过滤刷新之前。设置页在首次进入 Models & providers 时异步执行一次刷新，手动按钮使用 `force: true`。

模型显示选择由 `getModelPreferences` 读取、`saveModelPreferences` 保存；带 `workspaceId` 时勾选结果写入该工作区设置文件中 `models` 的 `enabledModels`，不带时写入 pi 设置的安装默认值，新会话与现有会话的模型菜单都只列出勾选的模型。默认模型必须保持勾选。

订阅登录成功时，设置页只保留 `Subscription connected.` 状态行，授权链接、复制链接与取消按钮随登录过程结束而消失。设备 ID 使用 pi `SettingsManager.getOrCreateDeviceId()` 生成的标准 UUID，满足 ChatGPT 登录对 `ext_agent_host_id` 的要求。

会话显示设置保存在 `<home>/settings.json` 的 `conversation` 字段：`hideReasoning` 默认关闭，`markdownLineBreaks` 默认开启。窗口通过客户端状态接收设置，`Markdown` 在开启换行时加载 `remark-breaks`。

同一张命令表通过两种传输暴露：桌面端（本地与远程）都走 Theia RPC 到 backend，由 backend 转发 host；浏览器走 WebSocket 帧到 host 网关。REST 只承载登录、静态资源与文件预览。

### 5.2 下行帧

前端客户端接口从单一 `onStateChanged(state)` 改为 `onFrame(frame)`，帧类型：

| 帧 | 载荷 | 触发 |
|---|---|---|
| `snapshot` | `{ sessionId, snapshot }` | 打开会话、翻页、`message_end`、`agent_settled`、`compaction_end`、`session_info_changed`、模型切换、rollback |
| `event` | `{ sessionId, event }` | SDK 事件原样转发（流式文本、工具执行、重试） |
| `queue` | `{ sessionId, queue, queueRevision }` | 队列变化 |
| `subagents` | `{ sessionId, state }` | 委派记录变化 |
| `status` | `{ sessions: AgentSessionStatus[] }` | 运行状态、未读计数、`statusRevision` 变化 |
| `notice` | `{ sessionId?, message }` | 模型回退等提示 |
| `sessionDeleted` | `{ sessionId }` | 会话删除 |
| `auth` | `{ flow: AgentAuthFlowView }` | 登录流程状态变化 |
| `terminal` | `{ terminalId, event: 'data' \| 'exit' \| 'closed', data?, offset?, exitCode? }` | 终端输出、进程退出、终端被关闭 |

`snapshot` 字段采用 pi-ark 的结构：`messages`、`messageNumberOffset`、`totalDisplayMessages`、`hasEarlierMessages`、`isStreaming`、`isIdle`、`waitingForAnswer`、`model`、`thinkingLevel`、`availableThinkingLevels`、`queue`、`queueRevision`、`questions`、`subagents`、`rollback`、`stats`。

帧按订阅客户端分发，每个客户端维护自己的窗口起点；桌面端与 Web 端可以同时订阅同一会话。

### 5.3 分页与定位

- 页大小 100 条，起点对齐到 turn 边界（user 消息、压缩摘要、分支摘要）。
- `openSession` 可选参数 `start`、`message`、`leafEntryId` 对应翻页起点、目标消息、历史分支。
- Message ID 沿用 pi-ark 的短 id 生成规则：`(sessionId, entryIndex)` 经 FNV-1a 派生 6 位 36 进制 id，前缀为 `m`。
- `loadEarlier` 只把当前订阅的窗口起点向前移动一页。
- 历史分支只允许 `loadEarlier`，界面隐藏 composer。

### 5.4 会话列表状态

运行时维护每个打开会话的 `statusRevision` 与 `updateRevision`。

前端用 `updateRevision` 与会话已读位置计算未读，会话被查看时把已读位置提升到最新 `updateRevision`。

会话列表刷新来自 `status` 帧，打开会话时调用 `listSessions()` 获取一次全量。会话行支持右键菜单，菜单项与三个点按钮一致；三个点在鼠标悬停、键盘聚焦或菜单展开时显示。

会话行右侧提供 Pin 与 Archive 按钮，归档会话显示 Restore；按钮默认隐藏，行悬停、按钮键盘聚焦或处于 Pin 状态时显示，触屏设备常显。分组弹层内提供 New group 输入，可以直接创建并勾选新分组；弹层状态放在 `SessionList`，创建分组引起的会话行迁移不会关闭弹层。

会话条支持拖放到分组：拖到分组标题或分组区段会把会话加入该分组，拖到 Ungrouped 会移除会话的全部分组关系；拖动已选中的会话时会同时处理整个选中集合。分组是工作区级注册表，一个会话可以属于多个分组。

会话列表支持 Ctrl/Cmd 单击切换选中，Shift 单击按当前渲染顺序连续选择。右键已选中的会话打开批量菜单，Pin/Unpin、Archive/Restore、Copy session links 与 Delete 按选中集合执行；右键未选中的会话会先把选择切换为该会话。Archive 与分组操作后，选择集合会按当前可见范围清理。

会话列表最上方是虚线的 `New session` 入口，样式与 pi-ark 的 notebook 入口一致：整行宽度、1px 虚线边框、加号图标与左对齐标签。点击它创建会话；当前工作区已有草稿会话时，直接重新打开该会话。

### 5.5 草稿会话

新建会话时，`createSessionManager` 先写出带 id 的会话文件头，再交给 SDK 打开，因此草稿会话在磁盘上有文件、可以被重新打开。`listSessions()` 把 `messageCount` 为 0 的会话排除在列表之外，正在打开的句柄若没有显示消息也同样跳过。会话在第一条 prompt 写入后出现在列表里。

前端把草稿会话 id 按运行时工作区记录在 `AgentsClientStore` 的草稿表里，并通过平台的 storage 保存到 `drafts` 键下。新建会话时，如果当前工作区已有草稿会话，界面直接重新打开它，composer 里未发送的文本随 sessionId 的草稿键保留；会话出现在列表后，草稿记录被清除。切换工作区时，界面按新工作区的草稿记录恢复选择，没有草稿则清空选择。Web 端还在自动选择里优先尝试草稿记录，因此页面刷新后同样能回到草稿会话。

## 6. 桌面界面设计

### 6.1 结构

保留现有三栏结构：左侧会话列表，中间会话视图，右侧上下文栏。改动集中在会话视图与设置页。
会话视图、composer、会话列表与设置页来自 `src/ui`，桌面外壳只提供容器、平台服务与 URI 处理，与 Web 端共用同一套组件。

```text
arkcode-agents-app（三栏网格）
├── sidebar：Sessions 标题与操作、虚线 New session 入口、分组与归档会话列表、设置入口
├── main：标题栏、transcript、composer
└── context：Agent context、Connections、Session URI
```

侧栏与主区之间只有一条 1px 分隔线，颜色与 Editor 的侧栏边界一致；分隔线所在的 4px 区域是拖动调整侧栏宽度的把手，悬停或拖动时分隔线变为强调色。外壳不带折叠按钮，侧栏保持展开。

app-bar 入口顺序由 `AppContribution.order` 决定：Agent（10）、Editor（20）、Terminal（30）、Browser（40）。app-bar 不再包含 Git 入口，工作台启动时仍停在 Editor。

### 6.2 会话视图

迁移 pi-ark 的渲染结构：

| 区域 | 内容 | 来源 |
|---|---|---|
| turn 分段 | 用户消息成段；工具轮次折叠；中断的轮次显示 warning | pi-ark `conversation.ts`（86 行，输入与输出均为数据结构） |
| 工具折叠 | 连续工具调用合并，超过 3 个时默认显示最后 3 个 | pi-ark `buildToolCallGroups` 与 `ToolCallSequence` |
| 工具行 | 状态（Running / Completed / Failed / Denied）、参数、结果、耗时 | pi-ark `ToolFeedItem` |
| 推理块 | `thinking` 内容放入可折叠区域，受全局开关控制 | pi-ark `FeedMessage` |
| 压缩概览 | 压缩耗时、前后 token、摘要与保留量 | pi-ark `CompactOverview` |
| 错误 | 沿用 Ark Code 的错误展开视图，挂在 assistant 消息与工具行 | 现有 `ErrorDisclosure` |
| 提问 | 命中问题的工具行替换为提问卡片 | pi-ark `QuestionCard` |
| 子会话 | 顶部徽章、活动列表、父子导航 | pi-ark `SubagentBadge` 与 `subagent-view.ts` |

组件拆分建议（单个文件控制在 300 行以内）：

```text
src/ui/
├── client/                         快照应用、队列、状态、重连
├── conversation/
│   ├── conversation-view.tsx       订阅、滚动、分页、turn 渲染
│   ├── message.tsx                 消息、内容块、错误
│   ├── tool-call.tsx               工具行、工具序列折叠
│   ├── question-card.tsx
│   ├── subagent-badge.tsx
│   └── composer.tsx                输入、附件、模型、队列、slash
├── settings/
│   ├── settings-dialog.tsx
│   ├── providers.tsx
│   ├── skills.tsx
│   ├── mcp.tsx
│   └── extensions.tsx
└── style/agents.css

src/electron-browser/agents-app.tsx   Theia 外壳
src/electron-browser/platform.ts      Theia 平台服务
src/web/app.tsx                      Web 外壳
src/web/platform.ts                  浏览器平台服务
```

### 6.3 composer

- 输入：Enter 发送、Shift+Enter 换行、输入法合成期忽略回车。
- 布局：composer 与 transcript 共用同一个内容列，宽度取两侧 `--arkcode-agents-gutter` 留白后的剩余宽度（内容列上限 1180px），与上方消息列左右对齐。
- 附件：无数量限制、无大小限制、无类型限制，提交时转 base64 传给 `prompt`。
- 建议面板：`/` 触发 skills 与 extensions 命令，`$` 触发 MCP server 与工具，`@` 触发工作区文件补全。
- 模型与 thinking：下拉选择后调用 `setModel` 与 `setThinkingLevel`。
- 队列：展示 steering 与 followUp，支持上移、下移、切换模式、合并 followUp、取回为草稿。
- 中断：运行中显示停止按钮，调用 `abort`。
- subagent 会话不显示 composer；活动中的 subagent 显示父 agent 管理提示与停止按钮。
- 分支：带正文的 assistant 消息页脚提供 fork 与 rollback，rollback 的草稿回填 composer；工具调用卡片与 tool result 不显示分支按钮。
- 快捷召唤：`/` 显示内置 `/compact` 与已启用的 skills、extension commands；`$` 显示已启用的 MCP server 与工具；`@` 显示工作区文件。

### 6.4 设置页

设置页按分类分为多个页面；桌面端与 Web 端都以整页形式打开，设置组件与样式共用。页面左侧是 `PREFERENCES` 分类导航，右侧是 `GLOBAL SETTINGS` 内容；每个分类由若干卡片组成，页头提供刷新按钮。

| 页面 | 内容 | 对应 pi-ark |
|---|---|---|
| Models & providers | 单个 provider 的搜索选择、默认 thinking、API key、OAuth 登录与断开；可用模型搜索、显示复选框与默认模型星标；订阅登录的紧凑入口、并排的操作按钮与回调地址校验；订阅成功后收起登录过程；模型目录的 `Refresh models` 手动刷新与进入页面时的异步刷新 | `Settings.tsx` 的 Providers 与 `SubscriptionLogin.tsx` |
| Agent behavior | 系统提示、steering 与 follow-up 模式、自动压缩与自动重试；会话显示中的隐藏 reasoning 与保留 Markdown 单换行 | `Settings.tsx` 的 General 与 Appearance |
| Skills | 启用数量与说明字符统计、三类来源、启用开关、详情、诊断、刷新 | `SkillsSettings.tsx`（258 行） |
| MCP | server 列表、启用开关、连接状态、来源与传输信息、高级能力、工具与诊断、刷新 | `McpSettings.tsx`（306 行） |
| Extensions | 扩展列表、注册工具与命令、安装目录、诊断、刷新 | `ExtensionsSettings.tsx`（118 行） |

设置页同时展示当前连接运行时的安装级设置与当前工作区的设置：本地模式为本机，远程模式为服务器。
Models & providers 页面分为 `Global` 与 `Workspace` 两个区块；`Global` 区块含 Provider 凭据、Provider 插件与自定义 Provider 实例，`Workspace` 区块含可用模型、默认模型与思考等级、模型预设。
设置页组件位于 `src/ui/settings`，桌面端与 Web 端共用；设置内容来自当前连接的服务器，本地模式读取本机设置。

### 6.5 终端页

终端是独立的 app-bar 应用（`terminal`，顺序 30）。界面沿用 pi-ark 的终端模型：host 内用 node-pty 启动 shell，前端用 xterm.js 渲染，输出按偏移量分块缓存，重新连接时只补发缺失的后缀。

与 pi-ark 的差别是标签的位置：pi-ark 把终端标签放在页面上方的横向标签栏，这里把标签放进左侧栏，与 Agent 应用的会话列结构一致。

- 结构：左侧栏（`TERMINAL` 标题与新建、刷新按钮，虚线 `New terminal` 入口，终端列表，底部 `Settings` 入口）、4px 拖动分隔线、右侧终端区（标题、连接状态、工作区路径、Copy/Paste/Fit 工具栏、xterm 面板）。
- 列表：每行显示标题与状态点（连接中、已连接、断开、已退出），关闭按钮在行悬停时出现；方向键、Home、End 在列表内移动，选中项按工作区路径记在 `terminal.active:<workspacePath>`。
- 空白状态：没有任何终端时显示说明与 `New terminal` 按钮；首次打开应用且该工作区尚未建过终端时自动创建一个。
- 终端行为：Enter 发送、Ctrl+Shift+C 复制、工具栏粘贴、窗口尺寸变化时自动 fit 并同步 `resizeTerminal`；进程退出后状态显示 `Exited (n)`，输入被拒绝并提示，需要新建终端。
- 生命周期：终端属于 host，切换 app-bar 应用或重建页面不会结束进程，重新进入时按偏移量重放输出；关闭应用或关闭标签才结束进程。
- 连接状态：`attachTerminal` 失败时状态为 `Disconnected`，工具栏与列表保留，可点刷新重试。
- 设置：侧栏底部的 `Settings` 打开终端设置对话框，分三块。shell 配置（profile 选择、自定义可执行文件、额外参数 JSON、环境变量 `KEY=VALUE`）、字体（family、size、恢复默认）、快捷键说明。shell 配置保存到 `~/.arkcode/settings.json` 的 `terminal` 字段，只影响新建终端；字体保存在界面 storage，立即应用到已打开的面板。
- 字体：默认 `Consolas, "Cascadia Mono", "SFMono-Regular", "Liberation Mono", monospace`，14px。字体族使用具体的字体名列表；写成 `var(--...)` 时依赖变量在终端的样式作用域内可达，变量缺失会让整条字体声明失效并退回浏览器默认字体。旧版本默认的字体组合在读取时替换为当前默认。
- 配色：背景、前景、光标、选区取自 `--arkcode-agents-*` 变量；浅色主题额外使用一套适合白底的 ANSI 16 色（取值同 VS Code 浅色终端），避免 xterm 默认深色配色里的白色与淡黄在白底上几乎看不见。
- 测试与截图：`verify:agents` 覆盖 host 协议；界面通过 CDP 验证新建、切换、关闭、退出状态、侧栏拖动与宽度持久化。

### 6.6 Theia 能力替换

| pi-ark 能力 | Ark Code 方案 |
|---|---|
| Files 页面、文本与图片预览 | Theia 资源管理器与编辑器；文件链接通过 `openerService` 打开 |
| 文件路径确认接口 | 后端新增 `resolveFileLinks`，复用 pi-ark 的批量确认与缓存逻辑 |
| 会话内部链接 `pi-ark://` | 改为 `agent://workspace/<workspaceId>/session/<id>?message=<messageId>&leaf=<leafEntryId>`；同时接受不带 workspace 的 `agent://session/<id>`、`arkcode://` 与 pi-ark 写法 |
| PTY 终端与终端 WebSocket | 终端页复用 host 内的 node-pty 与 xterm.js，标签改为侧栏；agent 的 `bash` 工具仍在 host 内运行 |
| 文件搜索与快速打开 | 编辑器导航使用 Theia 文件搜索；Agents composer 的 `@` 补全使用 host 的文件搜索服务，与 Web 端共用 |
| IndexedDB 会话缓存与 prefetch | 桌面端使用 Theia `StorageService` 保存草稿与折叠状态；Web 端沿用 pi-ark 的 IndexedDB 缓存 |
| 浏览器 URL 与 history 路由 | Theia URI 与命令；`agent://` 链接完成会话跳转 |
| 浏览器外观设置（主题、字号） | Theia 主题与偏好服务 |
| 剪贴板 | Theia 剪贴板服务 |

### 6.7 样式

- 共享样式放在 `src/ui/style/agents.css`，类名保持 `arkcode-agents-*` 前缀，两端共用同一份组件样式。
- 样式变量统一为 `--arkcode-agents-*`：桌面端由 Theia 主题变量映射，Web 端由主题模块提供同样的值。
- 字号使用共享的字号令牌，桌面端映射到 Theia 编辑器字号。
- 会话视图内部新增类名前缀：`arkcode-agents-feed-*`、`arkcode-agents-tool-*`、`arkcode-agents-question-*`。
- Markdown 渲染继续使用 `react-markdown` 与 `remark-gfm`，不引入 pi-ark 的 `marked` 与 `DOMPurify`。理由是当前包已依赖 `react-markdown`，并且 DOMPurify 方案需要额外的 HTML 净化与全局样式隔离。

## 7. 远程访问、服务端与共享层

### 7.1 场景与目标

- a) 远程服务器长期运行 Ark Code，桌面端整体连接远程：编辑器、终端、文件浏览与 Agents 全部在远端执行。
- b) 本地桌面开发，手机通过本机网关操作同一份会话。

两种场景使用同一套运行时、协议与界面组件。
远程模式下 Agents 与编辑器共用远端工作区，文件路径、终端与 agent 工具都指向服务器。

### 7.2 架构基础

远程能力复用 Theia 1.74.0 的 `@theia/remote`：本地 Electron 前端通过 SSH 连接远端 backend，前端把 RPC 请求经本地代理转发给远端 backend。
远端 backend 是本地安装的打包副本，复制范围由 Theia 的 RemoteCopyContribution 决定，默认包含 `package.json`、`lib/backend/**/*.js`、`lib/frontend` 与 `lib/webview`。
Theia 1.74 的 Remote-SSH 会在远端安装 Node 22.20.0，满足 pi-coding-agent 的 Node >= 22.19.0 要求。

agent 运行时放在 Theia backend 拉起的独立 host 进程（Node）中：

- 本地模式：backend 在本机，host 在本机。
- 远程模式：backend 在服务器，host 跟随 backend 在服务器运行。
- 桌面前端通过 Theia RPC 访问 backend 的 agent 服务；远程模式下该 RPC 自动经 SSH 代理，不需要第二套连接。
- Web 与手机连接 host 内的网关，桌面端连接 backend，两端操作同一个 host。

### 7.3 进程与部署形态

| 形态 | Theia backend | agent host | 桌面端连接 | 浏览器连接 |
|---|---|---|---|---|
| 本地 | 本机 | 本机，backend 拉起 | 本机 Theia 连接 | 本机网关 |
| 远程 attach | 远程服务器，systemd 常驻，固定端口 | 远程，backend 拉起 | SSH 端口转发到 backend 固定端口 | 远程网关 |
| 远程 stock Remote-SSH | 远程，桌面触发安装并启动 | 远程，backend 拉起 | Theia Remote-SSH 代理 | 远程网关（端口可达时） |

同一工作区只允许一个 host。
backend 启动 host 前检查工作区锁文件，发现另一个 host 时提示并拒绝启动。

### 7.4 工程结构

`app/packages/agents` 按职责分目录：

| 目录 | 产物 | 内容 |
|---|---|---|
| `src/common` | tsc（CommonJS） | 协议与命令表、`agent://` 链接、turn 分段与会话状态逻辑 |
| `src/node` | esbuild（ESM） | 运行时、存储、资源、工具、子会话、提问 |
| `src/server` | esbuild（ESM） | Fastify 网关、认证、TLS、静态资源、服务端 CLI |
| `src/backend` | tsc（CommonJS） | Theia backend 扩展：RPC 桥、host 监管、版本握手 |
| `src/ui` | tsc + esbuild | 共享 React 组件、客户端核心、样式 |
| `src/electron-main` | tsc（CommonJS） | Electron main：旧凭据迁移（safeStorage） |
| `src/electron-node` | tsc（CommonJS） | `backendElectron`：attach 连接提供者与远端复制贡献 |
| `src/electron-browser` | tsc（CommonJS）+ React | Theia 前端外壳：平台服务、本地与远程连接入口 |
| `src/web` | esbuild（ESM） | Web 外壳：登录页、路由、平台服务 |

共享界面层与平台注入接口见 7.9。
host 入口构建为 `app/lib/agents-host.mjs`，Web 资产构建为 `app/lib/agents-web/**`；这两个路径是 RemoteCopyContribution 复制到远端的输入。
`package.json` 的 `theiaExtensions` 增加 `backendElectron: lib/electron-node/agents-remote-module`，与现有 `frontendElectron: …`、`electronMain: …` 并列。

### 7.5 Theia backend 与 agent host

- backend 扩展在启动时确定 host home（`ARKCODE_HOME`，默认 `~/.arkcode`）与工作区路径。
- backend 以子进程启动 `lib/agents-host.mjs`，参数为工作区与 home，环境变量包含 `PI_CODING_AGENT_DIR`。
- backend 注册 Theia RPC 服务，把命令转发给 host，把 host 的帧广播给订阅的前端连接；本地与远程共用同一实现。
- host 退出由 backend 重启并恢复打开中的会话；应用退出先关闭网关再关闭 host。
- 远程 stock Remote-SSH 模式由 RemoteCopyContribution 把 `lib/agents-host.mjs` 与 `lib/agents-web/**` 复制到远端，backend 在远端按同样方式拉起 host。

### 7.6 桌面端远程连接

两种连接方式：

- attach（推荐，对应场景 a）：服务器预先安装 Ark Code 并用 systemd 常驻 backend（监听 `127.0.0.1:3000`）与网关（监听 `0.0.0.0:8444`）。桌面端新增 Ark Code Server 连接项，使用 SSH 配置与凭据建立端口转发到远端 backend 端口，注册为 Theia remote connection，跳过 Theia 的复制与安装流程。
- stock Remote-SSH（对应没有预装服务的机器）：使用 Theia 自带的 Remote-SSH 流程，桌面端负责复制 backend 与启动，`remote-auto-shutdown` 默认关闭，断开后 backend 继续运行。

两种方式共用 Theia 的前端代理机制，Agents 前端代码不需要区分本地与远程。
attach 方式需要实现一个自定义 `RemoteConnectionProvider`，复用 Theia 的 SSH 配置、密钥与口令交互，并返回本地代理端口。
前端增加连接到 Ark Code Server 的命令与服务器配置页面，包含地址、用户与 SSH 配置选择。

桌面端增加连接入口：Local、Ark Code Server（attach）与 Remote-SSH；当前连接与远端工作区路径显示在 Agents 侧栏底部。

### 7.7 服务端（长期运行）

- 服务器环境：Node 22.19 或更新版本、SSH 服务、可写的安装目录与数据目录。

- 安装目录：Linux 使用 `/opt/arkcode`，macOS 使用应用安装目录；数据目录由 `ARKCODE_HOME` 指定。
- systemd 运行命令：`node lib/backend/main.js --hostname=127.0.0.1 --port=3000 --remote`，工作目录为安装目录。
- agent host 由 backend 启动；Web 网关监听 `0.0.0.0:8444`。
- `server.json` 位于 `ARKCODE_HOME`，保存 backend 端口、网关端口、TLS、认证与工作区注册表。
- CLI `arkcode-server` 提供 `init`（生成 `server.json`、密码、证书）、`start`（前台运行）、`passwd`、`status`；仓库附带 systemd 与 launchd 示例。
- 会话文件保存在各工作区的 `.arkcode/agents`，与本地模式相同。

### 7.8 认证、TLS 与凭据

- 桌面 attach：SSH 认证，沿用 Theia 的 SSH 配置、密钥与口令交互，不额外登录。
- Web：用户名密码登录，cookie 会话（复制 pi-ark `auth.ts`），TLS 使用自签证书或用户证书。
- 桌面端远程模式不持有 provider 凭据；provider 凭据保存在服务器 host 的 home 中。
- 凭据存储：host 把凭据写入 `credentials.json`，权限 0600；本地与服务器同一实现。
- 旧本地凭据使用 safeStorage 加密；升级时由 electron-main 一次性解密并写入新的 home，写完后切换。
- 登录失败限制：同一 IP 每分钟 5 次。

### 7.9 共享界面与 Web 端

`src/ui` 是桌面端与 Web 端共用的界面层，包含会话视图、composer、会话列表、设置页、Markdown 渲染与文件链接组件。
两端差异通过 `AgentsUiPlatform` 注入：

```ts
interface AgentsUiPlatform {
  openFile(path: string, options?: { basePath?: string }): Promise<void>;
  openSession(sessionId: string, options?: SessionOpenOptions): void;
  copyText(text: string): Promise<void>;
  getStoredValue(key: string): Promise<string | undefined>;
  setStoredValue(key: string, value: string): Promise<void>;
  resolveFileLinks(paths: string[], basePath?: string): Promise<FileLinkResolution[]>;
  getTheme(): AgentsTheme;
}
```

桌面端实现打开文件时调用 Theia 的 `openerService`；远程模式下该调用由 Theia 远程连接带到远端文件系统。
Web 端实现打开文件时进入页面内的只读预览。

Web 界面使用同一套组件，外壳只提供登录、路由与平台服务。
v1 包含：工作区与会话列表、会话内容、composer、附件、模型与 thinking、队列、中断、compact、fork、rollback、提问卡片、子会话状态、会话管理、Providers、Skills、MCP、Extensions、系统提示与文件只读预览。
Web 端不包含终端（node-pty 与远端 ABI 相关，桌面端已有）与编辑器写操作。

响应式规则：

- 宽度小于 760 px 切换为单栏加抽屉。
- 触屏目标不小于 44 px，hover 之外也要有可见状态。
- 使用 `viewport` meta 与 `safe-area-inset`，避免键盘遮挡。
- 主题沿用 pi-ark 的 5 套主题与字号令牌；桌面端由 Theia 主题变量映射到同一组样式变量。

### 7.10 工作区、文件与单实例

- 远程模式下 Theia 工作区就是服务器路径，编辑器、终端、文件浏览与 agent 工具共用它。
- 本地模式使用本机工作区。
- Web 网关只能访问注册的工作区：本地模式为应用当前工作区与子工作区，服务端为 `server.json` 列出的路径；文件预览复制 pi-ark 的 realpath、工作区范围与 `.arkcode` 目录校验。
- 同一工作区只允许一个 host；backend 与 host 启动时检查锁文件与端口占用。
- 远程 stock 模式不要在服务端已运行 attach 实例时使用，避免两个 host 打开同一会话目录。

### 7.11 版本兼容

backend、host 与 Web 资产来自同一次构建。
attach 连接握手时比较协议版本与运行时版本，不一致时拒绝连接并提示升级。
stock Remote-SSH 由桌面端复制同一版本的 backend，版本天然一致。

## 8. 构建与依赖

### 8.1 依赖变更

`app/package.json` 与 `app/packages/agents/package.json` 增加：

```json
"@earendil-works/pi-coding-agent": "1.5.0"
```

该包会带入 `@earendil-works/pi-codemode`、`@earendil-works/pi-mcp`、`@earendil-works/pi-tui`、`quickjs-wasi`、`undici`、`jiti`、`yaml` 等依赖，版本由 `package-lock.json` 固定。
`packages/agents` 还需要声明 `@theia/remote` 1.74.0，用于 attach 连接提供者与远端复制贡献。

Web 访问相关依赖如下，其中 fastify、cookie、websocket、selfsigned 与 lucide-react 的版本与 pi-ark 0.1.12 一致，`qrcode` 为新增依赖：

```json
"fastify": "^5.6.2",
"@fastify/cookie": "^11.0.2",
"@fastify/websocket": "^11.2.0",
"selfsigned": "^5.5.0",
"qrcode": "^1.5.4",
"lucide-react": "^0.468.0"
```

`qrcode` 只在桌面端界面中使用，用于显示 Web 访问二维码。
`lucide-react` 用于 Web 界面的图标；两端统一使用仓库已有的 React 19.2.8，pi-ark 的 React 19 组件可以直接复制。Web 界面在 `package.json` 中显式声明 `react` 与 `react-dom`，版本与 Theia 保持一致。

`docs/standard/README.md` 的上游依赖清单需要增加 pi-coding-agent 条目，冻结版本 1.5.0。

### 8.2 构建步骤

| 产物 | 生成方式 | 说明 |
|---|---|---|
| `lib/common`、`lib/backend`、`lib/electron-main`、`lib/electron-node`、`lib/electron-browser` | `tsc -b`（CommonJS） | Theia 扩展模块：前端、backend 扩展、electron-main 与 backendElectron 辅助 |
| `app/lib/agents-host.mjs` | `node scripts/build-host.mjs`（esbuild，ESM，打包依赖） | 自包含 host：运行时、资源与网关；远端复制只需要这一个文件与 Web 资产 |
| `lib/node/**` 类型检查 | `tsc -p tsconfig.node.json --noEmit` | ESM 类型检查，不产出文件 |
| `lib/ui` | `tsc -b` | 共享界面组件，供 Theia 打包使用；Web 构建直接打包 `src/ui` 源码 |
| `app/lib/agents-web/**` | `node scripts/build-web.mjs`（esbuild，ESM） | Web 界面入口、样式与静态资源 |
| `lib/server/cli.mjs` | `node scripts/build-server.mjs`（esbuild，ESM） | `arkcode-server` CLI：init、start、passwd、status |

`scripts/copy-worker.mjs` 由 `scripts/build-host.mjs` 取代。

构建脚本顺序：`build:agents` 先执行 `tsc -b`，再执行 `node scripts/build-web.mjs`、`node scripts/build-host.mjs` 与 `node scripts/build-server.mjs`。
host 打包时把 pi 依赖一并放进产物，因为远端复制不会带上 `node_modules`。
attach 连接提供者使用 `@theia/remote` 的 SSH 与代理实现，`ssh2` 随 `@theia/remote` 提供；`packages/agents` 显式声明对 `@theia/remote` 的依赖。

### 8.3 打包验证

Theia 的 electron 打包会把 `node_modules` 一并复制，本地模式不需要额外处理；远端只复制 `package.json`、`lib/backend`、`lib/frontend`、`lib/webview` 与原生依赖。

需要验证四点：host 产物 `app/lib/agents-host.mjs` 与 `app/lib/agents-web` 由 RemoteCopyContribution 复制到远端；backend 扩展在远端可用；host 能从远端启动并监听网关；stock Remote-SSH 与 attach 两种连接都能在远端拉起或连上 backend 并共享工作区。

## 9. 分阶段计划

| 阶段 | 内容 | 验收 | 规模 |
|---|---|---|---|
| P0 依赖与骨架 | 增加依赖、host 打包、Theia backend 扩展与 host 监管、ready 握手、协议与命令表、共享 UI 骨架 | 应用启动后 backend 拉起 host，`getState` 返回工作区、会话列表与全局设置 | M |
| P1 会话主干 | JSONL 会话、create/open/list/delete、prompt/abort、snapshot 与 event 帧、多客户端订阅、共享会话视图 | 新建会话可以对话并流式显示，重启后会话恢复，桌面端与第二个连接可以同时订阅同一会话 | L |
| P2 工具与错误展示 | 内建工具、迁移工具、工具行渲染、结构化错误 | 模型可以调用读写与命令工具，工具行显示参数、输出与错误原文 | L |
| P3 队列、压缩与分支 | steering 与 followUp 队列、队列编辑、compact、fork、rollback、附件 | 运行中追加消息进入队列，压缩后上下文摘要显示，fork 生成新分支，rollback 回填草稿 | L |
| P4 提问与子会话 | question 与 question_background、问题卡片、subagent 工具、子会话状态与导航 | 提问阻塞等待用户选择，子会话并行执行并在状态栏显示进度，结果返回父会话 | L |
| P5 资源与设置 | skills、MCP、codemode、extensions、系统提示文件、设置页 | 启用 exa MCP 后模型可以调用其工具，停用 skill 后不再出现在提示中，extension 注册的工具可用 | L |
| P6 界面收尾与清理 | 会话列表与未读、分组、文件链接、移除旧 worker 与旧存储读写 | 文件链接在 Theia 编辑器打开，旧 worker 与 `sessions.json` 读写被移除 | M |
| W1 Web 网关与登录 | 网关启停、TLS 与认证、静态资源、Web 外壳与共享会话视图 | 手机浏览器登录后可以看到会话并收发消息 | L |
| W2 Web 功能补齐 | 附件、提问、子会话、模型切换、设置页 | Web 端与桌面端看到一致的队列与子会话状态 | L |
| W3 Web 文件与移动端 | 只读文件浏览与预览、文件链接、响应式与触屏调整、二维码 | 手机上可以打开文件链接并浏览目录，小屏布局可用 | M |
| R0 远程可行性验证 | stock Remote-SSH 连接测试机：backend 扩展、host 子进程、远端复制、网关可达 | 远端 backend 拉起 host，远端工作区可以对话，浏览器能登录网关 | L |
| R1 长期服务端与 attach | systemd backend 固定端口、网关端口、attach 连接提供者、SSH 端口转发、版本握手 | 桌面端 attach 后编辑器、终端与 Agents 都在远端；手机直连网关看到同一会话 | L |
| R2 远端打包与单实例 | RemoteCopyContribution、工作区锁、auto-shutdown 策略、部署文档与 systemd、launchd 示例 | stock 与 attach 两种连接可用，同一工作区不会出现两个 host | M |

阶段依赖：P1 依赖 P0；P2 到 P6 依赖 P1；P3 与 P4 可以并行；P5 依赖 P2 的工具集合；P6 依赖 P1 到 P5 的界面就绪。
W1 依赖 P2，W2 依赖 P3 与 P4，W3 依赖 W1；R0 依赖 P2 与 W1，R1 依赖 R0，R2 依赖 R1；W1 到 W3 与 P5、P6 可以并行推进。

### 9.1 验证方式

每个阶段用 Node.js 脚本检查存储与协议行为，用 CDP 脚本检查界面状态。截图存入 `.onetime/<YYYY-MM-DD>/<HHMMSS>-<说明>/`。阶段完成后，在 `devlog/` 的 Markdown 记录中直接写明验证结果和关键数据。
Web 阶段用浏览器自动化检查登录、会话收发与 760 px 以下布局，并保存移动端截图。
远程阶段以本机 WSL 作为远端测试机（在 WSL 内运行 sshd，Windows 侧通过 SSH 连接），分别验证 stock Remote-SSH 与 attach 两种连接，并记录安装、升级与回滚步骤。

## 10. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| pi-ark 源码的来源与许可 | 复制代码进 `app` 仓库后，来源与许可需要可追溯 | 文档记录提交 hash 与文件清单；在仓库顶层目录补充来源说明；许可由你决定 |
| ESM 依赖与 Theia 打包 | `pi-coding-agent` 为 ESM 包，CJS 编译链无法直接 import；远端复制不带 `node_modules` | host 单独打包为自包含 ESM 文件，随 Web 资产一起复制到远端 |
| 工具无确认执行 | `bash`、`edit`、`write` 由模型直接执行，误操作立即生效 | 首版接受该限制并在开发记录中注明；后续通过 `tool_call` 扩展接入确认 |
| MCP 子进程生命周期 | MCP server 是子进程，窗口关闭或崩溃后可能残留 | host 退出时统一关闭；主进程监听 host 退出并清理子进程组 |
| 快照与事件流量 | 每个 token 都产生事件帧，跨进程与远程链路可能积压 | 帧只携带增量事件，快照按事件边界合并；backend 转发时按动画帧合并 |
| 启动耗时 | 当前构建在本机启动到 ready 用时 35.6 秒与 74.0 秒，加入 SDK 资源加载后可能更慢 | P0 阶段先测启动基线；host 懒加载会话运行时与 MCP |
| 会话数据增长 | JSONL 与附件长期累积 | 附件按会话目录管理，删除会话时一并清理；后续提供存储统计 |
| 凭据文件权限 | 凭据以 0600 文件保存，依赖主机账号与文件系统权限 | 文件权限 0600；文档说明；需要密钥链时作为后续增强 |
| 两套设置文件 | Ark Code 全局设置与 pi 设置可能不一致 | 明确字段归属：provider 与 model 归 Ark Code，compaction 与 retry 归 pi |
| 全局设置迁移 | 旧 `<userData>/agents/settings.json` 的凭据需要一次性解密并搬到 `ARKCODE_HOME` | electron-main 在首次升级时解密并写入新位置；失败时提示重新登录 |
| 网络暴露 | 网关可被同一网络的设备访问，登录与路径校验是关键边界 | 默认关闭并绑定 `127.0.0.1`；开启局域网访问时要求设置密码；登录限流；文件接口只读 |
| 自签证书 | 手机首次访问会出现证书警告 | 设置页显示信任步骤；支持导入用户证书 |
| 共享组件的平台差异 | 两端平台能力不同，共享组件需要适配两套平台服务 | 平台能力通过 `AgentsUiPlatform` 注入，样式变量由宿主提供 |
| 静态资源打包 | 远端只复制 `lib/backend` 等目录，host 与 Web 资产需要单独复制 | RemoteCopyContribution 复制 `app/lib/agents-host.mjs` 与 `app/lib/agents-web/**`；打包验证覆盖 |
| 端口与防火墙 | 首次监听会触发系统防火墙提示 | 默认端口固定，设置页显示实际地址与放行说明 |
| 同一工作区两个 host | 本地与远程同时打开同一工作区会写同一份会话文件 | 工作区锁与端口占用检查；检测到另一个 host 时拒绝启动 |
| 移动浏览器后台挂起 | iOS Safari 切到后台后会断开 WebSocket | 重连沿用 pi-ark 的退避与可见性触发，断开期间的状态由 snapshot 恢复 |
| 远程协议版本不一致 | 桌面端或浏览器与服务端版本不同，帧结构可能不兼容 | 握手携带协议版本；不一致时停止订阅并提示升级 |
| 服务端凭据存储 | 远程服务器没有 Electron safeStorage，凭据依赖主机账号与文件权限 | `credentials.json` 权限 0600；文档说明 |
| 服务端部署与守护 | 手工启动的进程在断开 SSH 后退出 | 提供 systemd 与 launchd 示例，由服务管理器托管 |
| 多服务器切换 | 本机与多个远程服务器的同名会话容易混淆 | 服务器列表与连接标识常驻显示，切换时重建订阅 |
| Theia 远端复制范围 | 远端只复制 backend、frontend 与原生依赖，host 与 Web 资产默认不在其中 | RemoteCopyContribution 补齐复制；R0 阶段在真实远端验证 |
| attach 连接提供者 | 自定义 `RemoteConnectionProvider` 依赖 `@theia/remote` 的内部接口，Theia 升级可能变化 | Theia 版本冻结在 1.74.0；R0 先验证接口，失败时退回 stock Remote-SSH |
| 远端 host 打包 | pi SDK 的动态扩展加载与 WASM 资源在单文件 bundle 中可能失效 | host 打包保留资源文件并用启动自检覆盖扩展加载与 codemode |
| 远端 backend 生命周期 | Theia 的 auto-shutdown 默认关闭，backend 会长期驻留 | 显式停止命令与状态检查；systemd 托管时由服务管理器负责重启 |

## 11. 决策

### 11.1 已确认（2026-11-14）

| 编号 | 决策 | 结论 |
|---|---|---|
| Q1 | pi-ark 代码的复用方式 | 能直接复制的模块一律复制，只改路径、协议与链接格式；记录来源提交与文件清单 |
| Q2 | 旧会话 `sessions.json` | 直接丢弃，不迁移、不导入；旧文件留在磁盘，可手动删除 |
| Q3 | MCP、codemode、extensions 的阶段 | 按 P5 实施，先完成核心会话与工具 |
| Q4 | 权限确认系统 | 首版不开发，工具直接执行；保留 `tool_call` 扩展点 |
| Q5 | provider 与 model 设置的作用域 | 保存于运行时 home `ARKCODE_HOME`（默认 `~/.arkcode`），本地与服务器各自一份 |
| Q6 | Web 端功能范围 | 会话、设置与只读文件预览；终端留在桌面端 |
| Q8 | 界面共享程度 | 抽出 `src/ui` 共享组件，桌面端与 Web 端共用同一套交互与外观 |

### 11.2 远程方案（已定）

| 编号 | 决策 | 结论 |
|---|---|---|
| Q7.1 | 桌面端远程模式的范围 | 整体远程：编辑器、终端、文件与 Agents 都在远端，复用 Theia Remote 的 SSH 机制 |
| Q7.2 | 服务端 provider 凭据存储 | `credentials.json` 权限 0600，本地与服务器同一实现 |
| Q7.3 | 服务端分发形态 | Node 进程加 systemd、launchd 示例；Docker 列为后续 |
| Q7.4 | 远程连接认证 | 桌面 attach 走 SSH；Web 使用用户名密码与 cookie |

## 附录 A：pi-ark 模块映射

按 Q1 的结论，模块尽量直接复制 pi-ark 源码，只改路径、协议与链接格式；“处理方式”列列出该模块的复制范围与适配点。

| pi-ark 文件 | 行数 | Ark Code 目标 | 处理方式 |
|---|---|---|---|
| `apps/server/src/agents.ts` | 836 | `src/node/agent-service.ts` | 迁移，去掉 WebSocket 与 HTTP 错误码，改为帧与 RPC 错误 |
| `session-display.ts` | 51 | `src/node/session-display.ts` | 直接迁移 |
| `session-metadata.ts` | 107 | `src/node/session-metadata.ts` | 迁移，文件路径改为 `.arkcode/agents` |
| `compaction-stats.ts` | 43 | `src/node/compaction-stats.ts` | 直接迁移 |
| `session-reader.ts` | 204 | `src/node/session-reader.ts` | 迁移，链接协议改为 `agent://` |
| `internal-links.ts` | 58 | `src/common/internal-links.ts` | 迁移，链接语法改为 `agent://` |
| `questions.ts` | 218 | `src/node/questions.ts` | 直接迁移 |
| `subagents.ts` | 282 | `src/node/subagents.ts` | 迁移，目录改为 `.arkcode/agents` |
| `subagent-store.ts` | 82 | `src/node/subagent-store.ts` | 迁移 |
| `subagent-types.ts` | 43 | `src/node/subagent-types.ts` | 直接迁移 |
| `attachments.ts` | 39 | `src/node/attachments.ts` | 迁移 |
| `resource-loader.ts` | 153 | `src/node/resources/resource-loader.ts` | 迁移，目录改为 Ark Code 约定 |
| `skills.ts` | 148 | `src/node/resources/skills.ts` | 迁移 |
| `extensions.ts` | 187 | `src/node/resources/extensions.ts` | 迁移 |
| `mcp.ts` | 497 | `src/node/resources/mcp.ts` | 迁移配置读写、启用状态与状态映射；`pi mcp list` 子进程与浏览器安装留在 P5 阶段决定 |
| `settings.ts` | 236 | `src/node/settings.ts` | 迁移模型与设置逻辑，改为自定义 CredentialStore |
| `auth-flows.ts` | 80 | `src/node/auth-flows.ts` | 直接迁移 |
| `config.ts` | 215 | `src/node/config.ts` | 拆分工作区状态路径与全局配置 |
| `agent-tools/question.ts` | 74 | `src/node/tools/question.ts` | 迁移，清理文案 |
| `agent-tools/subagent.ts` | 36 | `src/node/tools/subagent.ts` | 迁移 |
| `agent-tools/webfetch.ts` | 163 | `src/node/tools/webfetch.ts` | 直接迁移 |
| `agent-tools/read-pi-ark-link.ts` | 50 | `src/node/tools/read-link.ts` | 迁移，工具改名 |
| `apps/server/src/index.ts` | 372 | `src/server/routes.ts` | 部分复制：认证、agent WebSocket、设置与静态资源路由；终端路由不复制 |
| `workspaces.ts` | 191 | `src/node/workspace-paths.ts`、`src/server/files.ts` | 复制：安全路径校验、目录列表与只读预览 |
| `terminal.ts`、`terminal-shells.ts` | 179 + 115 | 不迁移 | 桌面端用 Theia 终端，Web 端首版不提供 |
| `file-search.ts` | 194 | `src/node/resources/file-search.ts` | 复制：供桌面端与 Web 端的 `@` 补全共用 |
| `pi-core.ts` | 140 | 不迁移 | 发布更新由 Electron 打包承担 |
| `auth.ts` | 130 | `src/server/auth.ts` | 复制：scrypt 密码、cookie 会话与 auth-sessions.json |
| `apps/web/src/components/Chat.tsx` | 895 | `src/ui/conversation/*` | 拆分复制到共享 UI，桌面端与 Web 端共用 |
| `components/Markdown.tsx` | 52 | `src/ui/markdown.tsx` | 复制并改为 `react-markdown`，两端共用 |
| `apps/web/src/conversation.ts` | 86 | `src/common/conversation.ts` | 直接迁移 |
| `components/QuestionCard.tsx` | 73 | `src/ui/conversation/question-card.tsx` | 复制，样式变量由宿主提供 |
| `components/SubagentRun.tsx`、`subagent-view.ts` | 32 + 27 | `src/ui/conversation/subagent-*` | 复制到共享 UI |
| `composer-suggest.ts`、`slash-commands.ts` | 88 + 10 | `src/common/composer-*` | 迁移，MCP 与文件来源改为 RPC |
| `session-status.ts`、`session-selection.ts` | 33 + 15 | `src/common/session-*.ts` | 复制，桌面与 Web 共用 |
| `components/SessionList.tsx` | 127 | `src/ui/session-list.tsx` | 复制 pi-ark 的分组与归档交互 |
| `Settings.tsx`、`McpSettings.tsx`、`SkillsSettings.tsx`、`ExtensionsSettings.tsx` | 479 + 306 + 258 + 118 | `src/ui/settings/*` | 复制到共享 UI，两端共用 |
| `components/Login.tsx`、`styles.css` | 38 + 541 | `src/web/login.tsx`、`src/ui/style/agents.css` | 登录页复制到 Web 外壳；样式合并到共享样式与 Web 覆盖 |
| `session-cache.ts`、`session-prefetch.ts`、`App.tsx` | 500 + 123 + 442 | `src/web/*` | 复制到 Web 外壳：浏览器路由、会话缓存与预取 |
| `api.ts`、`connection-retry.ts` | 95 + 12 | `src/web/transport/*` | 复制并改为共享命令表与 `AgentTransport` |
| `file-links.ts`、`file-link-dom.ts` | 263 + 249 | `src/ui/file-links.ts` | P6 复制：文件路径识别与 DOM 增强，两端共用 |

迁移代码量估算：服务端共 5245 行，其中上表列出的模块合计 5123 行；terminal 与 pi-core 不复制，其余模块按复制加适配处理。
界面侧：共享 UI 按上表列出的组件合计约 2600 行（`Chat.tsx`、会话列表、设置页、Markdown 等），桌面端与 Web 端共用；Web 外壳另需约 1750 行（浏览器路由、会话缓存、登录与样式），桌面外壳在现有 1132 行基础上缩减。

## 附录 B：SDK 调用面

| 能力 | pi-coding-agent 1.5.0 API |
|---|---|
| 创建会话 | `createAgentSession(options)` |
| 会话文件 | `SessionManager.create/open/list/findById/inMemory/parseSessionEntries` |
| 资源加载 | `DefaultResourceLoader`、`loadSkillsFromDir` |
| MCP 与 codemode | `createMcpExtension`、`createCodemodeExtension` |
| 模型运行时 | `ModelRuntime.create({ credentials, modelsPath })`、`login`、`logout` |
| 设置 | `SettingsManager.create(cwd, agentDir)` |
| 工具定义 | `defineTool`、`createReadOnlyTools`、`createBashTool` 等 |
| 截断 | `truncateHead` |
| 权限（后续阶段） | extension `tool_call` 事件返回 `{ block, reason, terminate }` |

## 附录 C：事实来源

- pi-ark 0.1.12 源码：[上游提交](https://github.com/yjr930/pi-ark/tree/e512a769ad1a111ab94682553f0216f51d4643ce)。
- pi-ark 架构文档：[docs/architecture.md](https://github.com/yjr930/pi-ark/blob/e512a769ad1a111ab94682553f0216f51d4643ce/docs/architecture.md)。
- pi-coding-agent 1.5.0 类型声明与文档：安装目录 `C:\Applications\Pi-Ark\app\releases\0.1.12\node_modules\@earendil-works\pi-coding-agent`。
- Ark Code Agents 现状：`app/packages/agents/src/common/agents-protocol.ts`、`src/electron-main/agents-service-impl.ts`、`src/electron-main/pi-agent-worker.mjs`、`src/electron-browser/agents-app.tsx`。
- 启动耗时与 safeStorage 现象：`devlog/2026-11-14-launch-test.md`。
- Theia Remote 的复制范围与连接流程：`app/node_modules/@theia/remote/README.md`、`lib/electron-node/setup/main-copy-contribution.js`、`lib/electron-node/ssh/remote-ssh-connection-provider.js`。
- Electron 运行时版本：`ELECTRON_RUN_AS_NODE` 下读取到 Node 24.15.0、Electron 42.3.0。

## 12. 实施状态（2026-11-14）

已完成：

- P0 到 P5：host 子进程、52 条命令、JSONL 会话、工具与提问卡片、子会话、队列、附件、压缩、分支、Skills、MCP、Extensions、设置页。
- 会话界面补充：compact、fork、rollback、会话分组、composer `@` 文件引用与 `/compact` 命令。
- W1 与 W3：Web 网关、登录、会话、设置、工作区选择、只读目录浏览与文件预览、断线重连、二维码、移动端布局。
- 部分 P6：文件链接、旧 worker 与 `sessions.json` 读写清理、打包校验脚本。
- 部分 R0：本机 WSL 的 stock Remote-SSH 已验证远端 backend、host、复制与工作区同步；远端网关单独验证可达。
- R2 的部分：`RemoteCopyContribution`、工作区锁、systemd 与 launchd 示例、服务端 `start` 命令。

未完成：

- R1：自定义 attach 连接提供者、服务器配置页面、SSH 端口转发到预装服务端。
- R2：关闭 Theia 的 `--remote-auto-shutdown`、安装包生成与真实分发验证。
- 真实模型联调：OpenAI OAuth 凭据失效，工具调用、提问、子会话与附件只完成离线验证。
