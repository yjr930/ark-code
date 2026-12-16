# agent-service

本文记录 `packages/agent-service` 的启动结构、协议入口、数据布局、pi 集成与更新机制。代码位置以 `app/packages/agent-service/` 为基准。

## 进程入口与启动顺序

入口为 `src/index.ts`，构建输出为 `dist/index.js`。启动顺序如下。

1. 安装 SSE 响应规范化处理后，读取包版本。
2. 初始化组件服务与 Web 根目录，执行 agent 目录迁移并设置 `PI_CODING_AGENT_DIR`。
3. 读取配置与 TLS 证书，创建 Fastify 实例与各业务服务。
4. 注册认证钩子与路由，启动监听并启动日志轮转。

服务使用 HTTPS 与自签名证书，监听地址来自 `config.json`，默认 `127.0.0.1:8444`。请求体上限与 WebSocket 载荷策略在创建实例时设置，其中 WebSocket 载荷不设上限，用于容纳一条消息中的大附件。

关闭流程由 `shutdown` 统一处理，覆盖 `SIGINT`、`SIGTERM`、`SIGBREAK` 与 IPC 消息，停止组件监视、关闭终端与代理、终止连接，并限制关闭等待时间。

## 配置与环境

配置目录为 `<ARKCODE_HOME>`，默认 `~/.arkcode`，配置文件为 `config.json`。该文件保存监听配置、TLS 路径、认证信息、工作区列表与全局偏好。配置写入通过队列串行执行并使用临时文件替换。

常用环境变量与代码位置的对应关系如下。

| 环境变量 | 作用 | 位置 |
| --- | --- | --- |
| `ARKCODE_HOME` | 配置与数据目录 | `src/config.ts` |
| `ARKCODE_AGENT_DIR` | pi 全局目录，默认 `<ARKCODE_HOME>/pi-agent` | `src/config.ts` |
| `ARKCODE_WEB_DIR` | Web 产物目录 | `src/index.ts` |
| `ARKCODE_INSTALL_PREFIX` | 安装目录 | `src/components.ts` |
| `ARKCODE_RELEASE_FEED` | 更新源地址 | `src/components.ts` |
| `ARKCODE_BASE_PATH` | 子路径部署时的 Cookie 路径前缀 | `src/auth.ts` |
| `ARKCODE_SESSION_IDLE_TIMEOUT_MS` | 会话空闲回收时间 | `src/agents.ts` |

应用启动时会执行两类迁移。一类是旧版桌面设置与凭据的迁移，另一类是旧版 agent 目录的迁移。迁移逻辑位于 `src/config.ts`，桌面凭据解密迁移位于 `packages/agents/src/electron-main/agents-migration.ts`。

## 认证与接口层

认证使用会话 Cookie，`onRequest` 钩子保护 `/api/` 与 `/ws/` 路径，健康检查、登录与具备管理权限的组件接口例外。请求头中的客户端标识用于记录连接的客户端，供组件管理与更新判断兼容性。

接口分为以下类别，路由注册集中在 `src/index.ts`。

- 健康与认证，包含健康检查、登录、登出与会话查询。
- 工作区与目录，包含工作区列表、创建、修改、移动与删除。
- 设置，包含全局设置、模型与 provider、模型预设、系统提示、项目指令、终端、技能、MCP、扩展与 provider 插件。
- 工作区文件，包含列表、搜索、内容、图片、下载与文件链接解析。
- 终端，包含创建、列表、关闭以及 WebSocket 数据流。
- 会话，包含列表、状态、分组、重命名、分叉、回滚、队列、重新加载、中断、问题答复与工具审批。
- 工作区记忆，由 `src/memory-routes.ts` 单独注册。
- 组件管理，包含组件状态、候选版本、更新与回滚任务、重启交接与取消。

事件通过 SSE 广播，包含 `/api/events` 与 `/api/components/events` 两个端点，共用同一个广播器。事件类型包含会话状态变化、任务变化与组件变化。

WebSocket 端点包含会话流与终端流，心跳与超时在 `src/websocket-heartbeat.ts` 中处理。会话流的命令处理集中在 `src/index.ts` 与 `src/agents.ts`。

## pi 集成

pi 核心封装在 `src/pi-core.ts`、`src/settings.ts` 与 `src/agents.ts` 中。

- 模型与 provider 设置由 `SettingsService` 统一管理，安装级设置与工作区级设置合并，工作区设置可以覆盖模型配置。
- 模型目录优先使用已保存的目录，刷新在后台进行，避免启动时等待网络请求。
- 资源加载器位于 `src/resource-loader.ts`，向 pi 提供工作区路径、全局 agent 目录、系统提示、技能目录、MCP 配置、provider 插件与扩展。
- 技能来源包含工作区 `.pi/skills`、仓库各级 `.agents/skills`、全局技能目录、内置技能目录与工作区 `.arkcode/agents/skills`，同名技能保留第一个发现的结果。内置技能随服务归档发布，位于 `skills/` 目录。
- `src/skills.ts`、`src/mcp.ts` 与 `src/extensions.ts` 提供列表、选择与重新加载能力。
- `src/subagents.ts` 与 `src/subagent-store.ts` 实现子代理委派。委派目标包含子模型档位与思考等级，运行记录保存在工作区下的 `subagent-runs` 目录，服务加载时把残留的活动任务标记为中断状态。
- `src/workspace-memory.ts` 实现工作区记忆的读取、保存、提案与导出。
- 旧版会话与委派记录可以直接读取，读取逻辑在 `src/session-reader.ts`、`src/session-list.ts` 与 `src/subagent-store.ts`。

流式事件的处理见 `src/agents.ts`。服务把模型产生的增量转换为精简事件，避免重复发送完整消息内容导致传输量随回复长度快速增长。会话空闲回收的条件也在该文件中定义。

MCP 客户端连接由 `app/patches/@earendil-works+pi-coding-agent+1.8.0.patch` 改为按 agent-service 进程共享。共享键由服务器名称、会话的工作区目录与传输配置组成，同一组键上的多个会话复用同一个 MCP 子进程与工具集合。会话结束时只解除该会话的订阅，最后一个订阅解除后连接保持一段空闲时间再关闭，服务器被移除或重新配置时立即关闭。`src/mcp.ts` 负责服务器配置的列表、选择与重新加载。

设计理由。上游的 MCP 扩展工厂原本为每个会话创建一套连接，并在会话启动时启动 MCP 子进程，会话数增长时子进程数量与内存占用按会话数线性增长。共享连接让整个服务进程保留一套 MCP 子进程，同时不同工作区或不同传输配置的会话保持隔离。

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
| 会话文件 | `<workspace>/.arkcode/agents/sessions` | `src/session-list.ts` |
| 会话元数据 | `<workspace>/.arkcode/agents/sessions-meta.json` | `src/session-metadata.ts` |
| 工作区设置 | `<workspace>/.arkcode/agents/settings.json` | `src/workspace-settings-file.ts` |
| 附件 | `<workspace>/.arkcode/agents/attachments` | `src/agents.ts` |
| 子代理记录 | `<workspace>/.arkcode/agents/subagent-runs` | `src/subagent-store.ts` |

服务日志由服务进程内部轮转，因为标准输出与错误输出直接指向日志文件，代码注释说明了这一原因。

## 组件更新与重启

安装方式下，服务与 CLI 通过 `<prefix>/components.json` 共享组件状态，任务记录保存在 `<prefix>/run/jobs`，控制令牌与客户端记录位于 `<prefix>/run`。

更新流程分为安装与切换两个阶段。服务接口接受更新或回滚请求后创建任务，启动分离的 CLI 进程执行下载、校验与暂存，并在注册表写入等待重启的事务。重启阶段由 CLI 进程记录接管信息，服务确认接管后结束自身进程。切换助手信息与超时常量位于 `src/index.ts` 与 `src/components.ts`。

服务提供 Web UI 管理所需的组件状态、候选版本与任务查询接口。候选版本查询会调用 CLI 的检查命令，并按前缀缓存结果。客户端版本与服务接口版本记录在客户端注册表，用于判断更新兼容性。

开发启动器与安装方式的完整流程见 [release-and-update.md](release-and-update.md) 与 [项目管理规范](../standard/README.md)。

## 日志

访问日志由 `src/access-log.ts` 统一生成，每个请求一条记录，跳过健康检查、静态查询与成功的事件流请求，失败请求始终记录。相同的重复失败在时间窗口内合并为汇总记录。日志轮转由 `src/log-rotation.ts` 在服务进程内执行，默认按大小保留多个历史文件。
