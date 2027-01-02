# agent-service

本文记录 `packages/agent-service` 的启动结构、协议入口、数据布局、pi 集成与更新机制。代码位置以 `app/packages/agent-service/` 为基准。

## 进程入口与启动顺序

入口为 `src/index.ts`，构建输出为 `dist/index.js`。启动顺序如下。

1. 安装 SSE 响应规范化处理后，读取包版本。
2. 初始化组件服务与 Web 根目录，执行 agent 目录迁移并设置 `PI_CODING_AGENT_DIR`。
3. 读取配置与 TLS 证书，创建 Fastify 实例与各业务服务。
4. 注册认证钩子与路由，启动监听并启动日志轮转。

服务使用 HTTPS 与自签名证书，监听地址来自 `config.json`，默认 `127.0.0.1:8444`。服务在创建实例时设置请求体上限与 WebSocket 的入站载荷策略。入站 WebSocket 消息可以携带大附件。出站积压由 `src/outbound-flow.ts` 按连接管理。

关闭流程由 `shutdown` 统一处理，覆盖 `SIGINT`、`SIGTERM`、`SIGBREAK` 与 IPC 消息，停止组件监视、关闭终端与代理、终止连接，并限制关闭等待时间。

## 安装版与源码版的隔离

服务 CLI 的 `source` 命令在 `app/bin/arkcode.mjs` 中选择源码检出的构建产物、独立的默认配置目录与 `ARKCODE_SOURCE_MODE=1` 标记。`src/components.ts` 根据实际运行的服务模块目录判断来源。只有模块目录的真实路径位于 `<prefix>/releases/agent-service/` 下、`<prefix>/components.json` 存在且没有 `ARKCODE_SOURCE_MODE=1` 时，服务才报告 `installed: true` 与 `origin: "installed"`。其他情况下服务报告 `installed: false` 与 `origin: "source"`，不读取安装目录的组件注册表与任务记录，管理令牌写入 `<ARKCODE_HOME>/run/control.token`。源码服务即使继承了安装版的环境变量，也报告 `origin: "source"` 与 `installed: false`。
配置与环境变量可以在源码版与安装版之间共享，来源标识以实际运行的发行路径为准，About 对话框据此显示 `Installed release` 或 `Source build`。安装版发行目录包含独立文件，源码目录的删除、移动或故障不会影响安装版。
`src/pi-core.ts` 为源码实例生成对应的管理命令。`src/mcp.ts` 在初始化时将内置 MCP 的启动路径指向当前服务的程序文件和依赖目录。该步骤用于处理工作区迁移和发行版本切换产生的旧路径，早期发行版本保存的 Electron 启动器条目也会改写为当前服务的 Node 可执行文件与路径。自定义的启动命令保留原配置。

## 配置与环境

配置目录为 `<ARKCODE_HOME>`，默认 `~/.arkcode`，配置文件为 `config.json`。该文件保存监听配置、TLS 路径、认证信息、工作区列表与全局偏好。配置写入通过队列串行执行并使用临时文件替换。

常用环境变量与代码位置的对应关系如下。

| 环境变量 | 作用 | 位置 |
| --- | --- | --- |
| `ARKCODE_HOME` | 配置与数据目录 | `src/config.ts` |
| `ARKCODE_AGENT_DIR` | pi 全局目录，默认 `<ARKCODE_HOME>/pi-agent` | `src/config.ts` |
| `ARKCODE_WEB_DIR` | Web 产物目录 | `src/index.ts` |
| `ARKCODE_INSTALL_PREFIX` | 安装目录 | `src/components.ts` |
| `ARKCODE_SOURCE_MODE` | 源码模式标记，值为 `1` 时跳过安装目录解析 | `src/components.ts` |
| `ARKCODE_RELEASE_FEED` | 更新源地址 | `src/components.ts` |
| `ARKCODE_BASE_PATH` | 子路径部署时的 Cookie 路径前缀 | `src/auth.ts` |
| `ARKCODE_SESSION_IDLE_TIMEOUT_MS` | 会话空闲回收时间 | `src/agents.ts` |
| `ARKCODE_SESSION_WARM_MAX_COUNT`、`ARKCODE_SESSION_WARM_MAX_BYTES`、`ARKCODE_SESSION_WARM_GRACE_MS` | 已断开连接的空闲会话的数量、历史文件总字节数与超出容量时的最短保留时长 | `src/session-runtime-budget.ts` |
| `ARKCODE_MCP_IDLE_MS` | 最后一个订阅者离开后的空闲时间（默认值为 `60000`） | pi 的 MCP 补丁 |
| `ARKCODE_RUST_SESSION_SOURCE` | 为记忆来源和已关闭 Session 的链接分页选择 Rust | `src/rust-session-source.ts` |
| `ARKCODE_RUST_INDEX_DIR` | Rust 的可重建索引的私有目录（绝对路径） | `rust/session-pages/examples/source_status/cache.rs` |
| `ARKCODE_RUST_SESSION_SEARCH` | 为全文搜索选择 Rust 的候选条目筛选器 | `src/rust-session-search.ts` |
| `ARKCODE_RUST_PTY` | 为新终端选择 Rust 宿主 | `src/rust-pty-loader.ts` |

`src/home-path.ts` 的 `expandHomePath` 把用户输入开头的 `~` 段展开为服务主机的家目录，覆盖 `~`、`~/` 与 Windows 的 `~\`，其他写法保持原样。该规则用于工作区新增、目录建议、文件链接解析与自定义终端可执行文件路径。健康检查响应中的 `osHome` 报告服务主机的家目录。

应用启动时会执行两类迁移。一类是旧版桌面设置与凭据的迁移，另一类是旧版 agent 目录的迁移。迁移逻辑位于 `src/config.ts`，桌面凭据解密迁移位于 `packages/agents/src/electron-main/agents-migration.ts`。

## 认证与接口层

认证使用会话 Cookie，`onRequest` 钩子保护 `/api/` 与 `/ws/` 路径，健康检查和登录允许匿名访问。服务也接受来自本机回环地址的管理令牌，授权范围包括安装方式下的组件管理接口，以及不带查询参数的工作区列表和关闭操作。清除工作区记忆需要会话 Cookie。请求头中的客户端标识用于记录连接的客户端，供组件管理与更新判断兼容性。

服务 CLI 的 `remote-agents` 命令通过本机的 OpenSSH 转发现有 Agent Service 的 Web UI。用户可以直接使用远端服务，完整的编辑器仍通过 Remote-SSH 连接。使用方法见[安装指南](../guides/install.md#轻量远端连接)。

服务 CLI 在 `bin/arkcode.mjs` 中通过 HTTPS 读取运行中的工作区列表并按 ID 关闭工作区。服务在 `src/components.ts` 中生成管理令牌，安装方式使用 `<prefix>/run/control.token`，源码方式使用 `<ARKCODE_HOME>/run/control.token`。
CLI 与 Web 共用 `src/index.ts` 中的工作区变更队列。关闭操作先保存注册信息的变更，再等待会话、终端、文件索引和 MCP 资源的释放，避免重新注册的工作区复用正在关闭的资源。
操作步骤见[查看工作区与释放目录占用](../guides/install.md#查看工作区与释放目录占用)。

接口分为以下类别，路由注册集中在 `src/index.ts`。

- 健康与认证，包含健康检查、登录、登出与会话查询。
- 内存诊断由 `src/memory-diagnostics.ts` 注册，沿用会话 Cookie 的认证方式。接口按需汇总现有的运行时统计，避免采样影响 Session 的空闲回收。进程树的外部测量见[内存优化与 Rust 迁移计划](../plans/rust-migration.md)。
- 工作区与目录，包含工作区列表、创建、修改、移动与删除。
- 设置，包含全局设置、模型与 provider、模型预设、系统提示、项目指令、终端（供 Web UI 使用）、技能、MCP、扩展与 provider 插件。
- 工作区文件，包含列表、搜索、内容、图片、下载与文件链接解析。
- 终端，包含创建、列表、关闭以及 WebSocket 数据流，终端接口与 WebSocket 端点供 Web UI 使用。
- 会话，包含列表、状态、分组、重命名、分叉、回滚、队列、重新加载、中断、问题答复、工具审批与会话检索。
- 工作区记忆，由 `src/memory-routes.ts` 单独注册。
- 组件管理，包含组件状态、候选版本、更新与回滚任务、重启交接与取消。

事件通过 SSE 广播，端点（`/api/events` 与 `/api/components/events`）共用 `src/outbound-flow.ts` 的广播器。事件类型包含会话状态变化、任务变化与组件变化。

`src/outbound-flow.ts` 根据传输层的待发字节数限制慢连接的积压。WebSocket 发送首份大型快照期间，服务为随后的增量消息保留发送空间。积压越过容量限制时，服务结束对应连接，让客户端在重连后重新同步，避免跳过增量消息后继续使用过期的状态。

WebSocket 端点包含会话流与终端流，心跳与超时在 `src/websocket-heartbeat.ts` 中处理。会话流的命令处理集中在 `src/index.ts` 与 `src/agents.ts`。会话流的 `prompt` 命令接受客户端生成的 `clientId`，服务在入队或直接投递后只向发起命令的连接回复 `prompt-ack` 帧，帧中包含 `clientId`、状态 `queued`、`delivered` 或 `rejected`、队列项 id 与错误原因。直接投递的 `prompt-ack` 在 pi 的预检接受消息时发送，也就是预检返回 `handled`、`queued` 或 `started` 后发送，助手运行的结束不参与确认时机。服务通过 Session 的状态字段单独记录运行过程中的错误。服务按会话保存已接受 `clientId` 的回执，保留时间为 10 分钟，上限为 200 条，重复的 `clientId` 直接返回原回执，避免客户端重发造成重复入队。被拒绝的 `clientId` 不写入回执，便于客户端修改后重新提交。队列项与 `queue-state` 帧携带 `clientId`，客户端按它把本地记录与服务端队列对应起来。拒绝消息时服务仍按原格式发送 `error` 帧，旧客户端继续可以显示错误。该协议属于服务接口的破坏性变化，服务的 `serviceApi` 为 2。终端流端点与终端 API 供 Web UI 的终端页面使用，桌面 IDE 的终端由 Theia 后端本地运行。`src/terminal.ts` 使用 `src/terminal-history.ts` 限制每个终端保留的历史。`src/index.ts` 向终端宿主传递 Web 客户端的回放能力。旧版客户端请求的历史过期时，宿主提示用户刷新页面并结束连接，避免客户端反复请求已经过期的历史。

## pi 集成

pi 核心封装在 `src/pi-core.ts`、`src/settings.ts` 与 `src/agents.ts` 中。

- 模型与 provider 设置由 `SettingsService` 统一管理，安装级设置与工作区级设置合并，工作区设置可以覆盖模型配置。
- 模型目录优先使用已保存的目录，刷新在后台进行，避免启动时等待网络请求。
- 资源加载器位于 `src/resource-loader.ts`，向 pi 提供工作区路径、全局 agent 目录、系统提示、技能目录、MCP 配置、provider 插件与扩展。
- 技能来源包含工作区 `.pi/skills`、仓库各级 `.agents/skills`、全局技能目录、内置技能目录与工作区 `.arkcode/agents/skills`，同名技能保留第一个发现的结果。内置技能随服务归档发布，位于 `skills/` 目录。
- `src/skills.ts`、`src/mcp.ts` 与 `src/extensions.ts` 提供列表、选择与重新加载能力。
- `src/agent-tools/question.ts` 与 `src/agent-tools/subagent.ts` 将提问工具和委派工具设为 `model-only`，由模型直接调用。`pi-codemode` 的补丁在脚本尝试调用这些工具时向模型返回拒绝原因和直接调用的提示，避免脚本捕获异常后隐藏提示。
- `src/subagents.ts` 与 `src/subagent-store.ts` 实现子代理委派。委派目标包含子模型档位与思考等级，运行记录保存在工作区下的 `subagent-runs` 目录，服务加载时把残留的活动任务标记为中断状态。调用表在工具返回与后台任务都结束后释放对应条目，后续重试通过运行记录识别既有任务。工作区内的 Session 正常关闭后，服务等待记录写入结束并释放该工作区的历史缓存。`src/agents.ts` 通过 `SubagentStore` 的摘要索引识别会话列表和空闲压缩扫描中的子会话，避免长期保留无关的任务正文。服务在打开 Session 或处理委派记录时按需读取相关父会话的详情。子会话的状态包含同一父会话的其他委派，因此读取范围按父会话划分。
- `src/workspace-memory.ts` 实现工作区记忆的读取、保存、提案与导出。
- `src/session-reader.ts` 在解析 `read_link` 与记忆来源时优先读取活动 Session 的管理器。对于已关闭的大型 Session，`src/session-file-index.ts` 按文件位置索引分支和消息，按需读取目标正文。索引按文件中的条目顺序定位消息标识，分页使用分支上的显示顺序。`src/agents.ts` 在关闭工作区或结束服务时清理索引。
- `src/session-preview.ts` 为 `snapshotsOnly=1&oneShot=1` 提供临时的文件投影。IDE 在预取最近一页时使用这条路径。指定历史分支时，服务也支持按消息或起始位置定位。服务在读取前后检查运行时状态。活动会话或含复杂交互的记录可以改用 SDK。预览的 `stats.scope` 为 `displayPage` 时，统计只覆盖返回的消息。持续订阅和命令使用常规会话流。
- `src/session-list.ts` 按目录管理扫描任务与最近的列表。工作区关闭时，服务释放目录的内存状态。服务通过注册信息和扫描对象的身份阻止旧任务覆盖重新打开的目录。磁盘上的摘要用于后续恢复。
- `src/subagent-summary-index.ts` 在 `<ARKCODE_HOME>/subagent-summary-index` 中保存已经结束的任务摘要。服务核对工作区的身份及各记录的文件信息。发生冲突或遇到损坏的缓存时，服务重新读取原始记录。需要恢复中断任务或处理委派时，服务仍读取对应的正文。
- `src/rust-session-source.ts` 为源码和含有原生组件的安装包提供可选的查询进程。`SessionReader.memorySourceStatus()` 与链接分页共用 `source_status` 的进程及文件索引。Rust 提供字节范围与分支关系。TypeScript 检查文件身份并按需读取原文。启用磁盘缓存后，Rust 在解析追加的内容前先核对原有文件前缀。缓存的正文来源始终是原始 JSONL。
- `src/session-search.ts` 可以在搜索期间启动 `session_search`。Rust 根据活动分支筛选候选行，TypeScript 按原有规则计算匹配类别与摘要。遇到格式兼容性问题或进程异常时，服务回退到 SDK。构建与开关见[安装指南](../guides/install.md#源码版的-rust-查询实验)。
- `src/agents.ts` 分开管理会话运行时与可重建的显示缓存。最后的客户端断开时，服务清理消息显示结果和派生的问题分组。空闲扫描还会清理已连接且无待处理工作的会话的显示缓存，保留客户端的增量发送位置。下次发送快照时，服务从会话管理器重建显示内容。
- `src/session-runtime-budget.ts` 按最近使用时间回收可重新打开的空闲运行时。默认值分别为数量上限 `8`、历史文件总量 `64 MiB` 和容量回收前的最短空闲时长 `120000 ms`。文件大小用于估计历史负载。服务在回收前重新检查连接、进行中的操作、队列、交互和委派任务。常规的空闲超时独立生效，默认值为 `600000 ms`。
- 旧版会话与委派记录可以直接读取，读取逻辑在 `src/session-reader.ts`、`src/session-list.ts` 与 `src/subagent-store.ts`。

会话检索由 `src/session-search.ts` 实现，对应 `GET /api/workspaces/:workspaceId/session-search` 路由。检索复用会话列表摘要与 `buildSessionDisplayMessages` 的消息投影，按关键词与 AI 消息、User 消息、Tool calls、Sub-agent 四个过滤项扫描会话文件，返回按会话分组的结果与消息定位标识。子代理会话默认跳过，开启 Sub-agent 过滤后纳入检索，其命中的消息统一归入 Sub-agent 类别。会话检索同时匹配会话的显式名称，名称命中的结果使用 `session` 类别与空消息标识，即使消息正文没有命中仍返回该会话分组。普通会话的 Tool calls 过滤项默认关闭，开启后覆盖非 Sub-agent 工具调用的名称与参数、工具返回内容以及 Compact 或 Branch summary 行，`subagent` 工具的调用与返回不计入 Tool calls；普通会话的 AI 消息过滤项覆盖助手文本消息。查询参数 `ai`、`user`、`tool` 与 `subagent` 分别对应四个过滤项。检索实现设置候选会话数量、单文件大小、总读取字节、并发数、每会话匹配数、总匹配数与时间预算上限，触达上限时在响应中返回截断标记。

流式事件的处理见 `src/agents.ts`。服务把模型产生的增量转换为精简事件，避免重复发送完整消息内容导致传输量随回复长度快速增长。会话空闲回收的条件也在该文件中定义。

pi 的 MCP 补丁按服务进程复用连接。默认的共享条件包括服务器名称、工作目录及传输配置。最后的订阅者离开后，连接进入空闲期。新订阅会取消计时。关闭工作区时，`src/agents.ts` 调用 `closeWorkspaceMcpConnections` 释放本工作区的订阅。其他工作区仍在使用的共享连接继续运行。

跨工作区的共享只适用于管理员明确选择的公开工具服务。全局配置需要设置 `shareStatelessTools: true` 和 `protocol: "2026-07-28"`。补丁还会核对 HTTPS 地址、配置字段及工具能力。共享传输使用匿名请求，跳过 OAuth 和工作区目录的传递。包含凭据或工作区覆盖项的连接以及 stdio 连接继续按工作区隔离。使用前应核对服务运营方和域名的可信性。

## 工作区迁移

工作区的标识随目录保存，服务用当前登记的路径定位文件。这样可以在移动工作区之后继续使用已有的会话链接和委派记录。服务在首次启动时沿用已有登记的 ID，为新工作区分配随机 ID。实现见 `src/workspace-identity.ts` 与 `src/workspaces.ts`。

服务将迁移所需的登记密钥与对外提供的工作区信息分开保存。旧目录消失且密钥匹配时，`src/index.ts` 释放旧目录的资源并更新登记，保留原有的 Memory 关联。原目录仍然存在时，服务拒绝登记同标识的副本。显式移除登记与更新路径是不同的操作。安装环境负责管理 Memory 与全局配置。

会话目录决定会话归属。pi 补丁让 Ark Code 的会话目录独立于历史路径，同时保留 pi 在共享目录中的工作目录筛选规则。服务在运行时传入当前目录。新会话头省略 `cwd`，分支的来源使用文件名。服务读取旧会话时忽略历史的 `cwd`，保留消息原文。

会话列表的持久化缓存以文件名索引摘要，`src/session-list.ts` 在响应时填入当前路径。工作区内的文件引用（附件、项目指令文件）使用相对于工作区的路径。操作步骤见[移动 Ark Code 工作区](../guides/pi-ark-session-migration.md#移动-ark-code-工作区)。

## 存储布局

| 数据 | 位置 | 代码位置 |
| --- | --- | --- |
| 服务配置与全局偏好 | `<ARKCODE_HOME>/config.json` | `src/config.ts` |
| 认证会话 | `<ARKCODE_HOME>/auth-sessions.json` | `src/auth.ts` |
| TLS 证书 | `<ARKCODE_HOME>/tls` | `scripts/setup.mjs` |
| pi 全局设置与认证 | `<ARKCODE_HOME>/pi-agent` | `src/config.ts` |
| provider 插件 | `<ARKCODE_HOME>/pi-agent/provider-plugins` | `src/provider-plugins.ts` |
| 工作区记忆 | `<ARKCODE_HOME>/memory` | `src/workspace-memory.ts` |
| 服务日志 | `<ARKCODE_HOME>/logs/arkcode.log` | `src/log-rotation.ts` |
| 工作区标识 | `<workspace>/.arkcode/workspace.json` | `src/workspace-identity.ts` |
| 会话文件 | `<workspace>/.arkcode/agents/sessions` | `src/session-list.ts` |
| 会话元数据 | `<workspace>/.arkcode/agents/sessions-meta.json` | `src/session-metadata.ts` |
| 工作区设置 | `<workspace>/.arkcode/agents/settings.json` | `src/workspace-settings-file.ts` |
| 附件 | `<workspace>/.arkcode/agents/attachments` | `src/agents.ts` |
| 子代理记录 | `<workspace>/.arkcode/agents/subagent-runs` | `src/subagent-store.ts` |

服务日志由服务进程内部轮转，因为标准输出与错误输出直接指向日志文件，代码注释说明了这一原因。

## 组件更新与重启

组件只有 `agent-service` 与 `ide`。安装方式下，服务发行目录为 `<prefix>/releases/agent-service/<version>/`，其中 `dist/agents-web/` 保存随服务发布的 Web UI，包含 `index.html`、`arkcode.svg` 与 `assets`，发布与安装校验不要求该目录存在独立的 `RELEASE.json`。源码包 `packages/agents-web` 的版本跟随服务版本，Web UI 随 `agent-service` 的归档、发行目录、更新源条目与更新任务一起发布和更新。

安装方式下，服务与 CLI 通过 `<prefix>/components.json` 共享组件状态，注册表包含 `agent-service` 与 `ide` 两个组件条目，任务记录保存在 `<prefix>/run/jobs`，控制令牌与客户端记录位于 `<prefix>/run`。旧版分体发行留下的 `agent-web` 注册表条目与 `pending.webPayload` 字段仍然可以读取，并在下一次注册表写入时移除。

服务更新与回滚只处理一个 `agent-service` 组件，Web UI 随服务发行目录一起切换，没有单独的 Web 组件条目、任务组件或回滚事务。回滚到旧版分体发行时，如果服务发行目录没有 `dist/agents-web/`，运行时会回退到 `<prefix>/releases/agents-web/<同一版本>/`。清理程序不删除旧版 `releases/agents-web` 与 `feed/agent-web` 目录，以便旧版本可以继续回滚。

Web UI 静态文件的目录选择顺序为 `ARKCODE_WEB_DIR`、服务发行目录旁边的 `dist/agents-web/`、源码检出的 `app/lib/agents-web`。服务不再从组件注册表查找 `agent-web` 条目，实现位于 `src/components.ts` 与 `src/index.ts`。

更新流程分为安装与切换两个阶段。服务接口接受更新或回滚请求后创建任务，启动分离的 CLI 进程执行下载、校验与暂存，并在注册表写入等待重启的事务。重启阶段由 CLI 进程记录接管信息，服务确认接管后结束自身进程。切换助手信息与超时常量位于 `src/index.ts` 与 `src/components.ts`。

服务提供 Web UI 管理所需的组件状态、候选版本与任务查询接口。候选版本查询会调用 CLI 的检查命令，并按安装前缀与是否包含预发布版本缓存结果。候选版本查询与更新请求接受 `allowPrerelease` 参数，省略时默认允许预发布版本，显式传入 false 时只检查稳定版本。组件状态视图包含 `installed`、`origin` 与服务组件信息，其中 `origin` 取值为 `installed` 或 `source`。客户端版本与服务接口版本记录在客户端注册表，用于判断更新兼容性。

开发启动器与安装方式的完整流程见 [release-and-update.md](release-and-update.md) 与 [项目管理规范](../standard/README.md)。

## 日志

访问日志由 `src/access-log.ts` 统一生成，每个请求一条记录，跳过健康检查、静态查询与成功的事件流请求，失败请求始终记录。相同的重复失败在时间窗口内合并为汇总记录。日志轮转由 `src/log-rotation.ts` 在服务进程内执行，默认按大小保留多个历史文件。
