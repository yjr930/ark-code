# 总体架构

本文记录 Ark Code 的组件划分、运行时拓扑、通信方式与数据位置。具体的路由、字段与常量以代码为准。

## 组件地图

仓库根目录是 Theia 应用 `ark-code`，`packages/` 下是自研包与本地维护的上游包。

| 包 | 角色 | 入口 |
| --- | --- | --- |
| `packages/app-bar` | IDE 外壳。应用切换条、标题栏菜单、导航历史、远程连接与 IDE 更新入口 | `src/browser/app-bar-frontend-module.ts`、`src/electron-main/app-bar-electron-main-module.ts` |
| `packages/editor-app` | Editor 应用与 Explorer、标签栏、图片预览 | `src/browser/editor-app-frontend-module.ts`、`src/node/editor-app-backend-module.ts` |
| `packages/markdown-editor` | Markdown 渲染视图与块级源码编辑 | `src/browser/markdown-editor-frontend-module.ts` |
| `packages/ide-themes` | 基于调色板生成工作台与语法主题、主题设计工具 | `src/browser/ide-themes-frontend-module.ts` |
| `packages/palette` | 调色板数据与 CSS 变量生成的来源 | `src/index.ts` |
| `packages/plugin-ext` | 本地维护的 `@theia/plugin-ext` 1.74.0，移除了 debug、task 与 console 模块 | `src/main` 资源与 `lib/` 预编译产物 |
| `packages/agents` | 桌面 Agent 应用与 Terminal 应用，运行在 Theia 前端、后端与 Electron 主进程 | `src/electron-browser/agents-electron-frontend-module.ts`、`src/backend/agents-backend-module.ts`、`src/electron-main/agents-electron-main-module.ts` |
| `packages/agents-web` | Web UI 源码包，由 `agent-service` 托管，版本跟随服务版本 | `src/main.tsx`，构建产物写入 `app/lib/agents-web`，发布时进入服务发行目录的 `dist/agents-web/` |
| `packages/agent-service` | HTTPS 服务进程，托管 pi 会话、设置、文件、记忆、组件更新、Web UI 终端与随服务发布的 Web UI | `src/index.ts`，构建产物写入 `packages/agent-service/dist` |
| `packages/browser` | 空目录占位，当前没有源码 | 无 |
| `lib/` | Theia 构建产物与 `lib/agents-web` Web 源码构建产物 | `app/package.json` 的 `main` 指向 `lib/backend/start.js` |

## 运行时拓扑

系统有四个运行时位置。

1. Electron 主进程。加载 `packages/app-bar` 与 `packages/agents` 的 electron-main 模块，负责窗口、菜单、工作区页面与会话迁移。
2. Electron 渲染进程。加载 Theia 前端模块与各包的 browser、electron-browser 模块，包含 Editor、Agent、Terminal 三个应用。
3. Theia 后端。加载各包的 node 与 backend 模块，包含 `packages/agents/src/backend`、IDE 本地终端宿主与 `editor-app` 的图片端点。它通过 RPC 向渲染进程暴露 `AgentsService` 与 `AgentServiceConnection`。
4. `agent-service` 进程。独立运行在 Node.js 中，通过 HTTPS 提供 REST、SSE 与 WebSocket，托管 pi 核心、Web UI 静态文件与 Web UI 终端，Web UI 来自服务发行目录的 `dist/agents-web/` 或源码构建产物 `app/lib/agents-web`。

桌面 IDE 与 Web UI 使用同一个 `agent-service`。桌面 IDE 的 Theia 后端通过 `AgentServiceConnection` 发现并管理服务进程，桌面前端通过 Theia RPC 访问后端门面，后端门面再通过 HTTP、SSE 与 WebSocket 访问服务。桌面 IDE 的终端由 Theia 后端的本地终端宿主运行，Web UI 的终端通过 agent-service 的终端接口运行。Web UI 直接以同源方式访问服务的 HTTP、SSE 与 WebSocket。

服务进程可以由开发启动器或安装目录的 `arkcode` CLI 启动，IDE 后端也会调用该 CLI 执行启动、停止与重启。两者共用 `<ARKCODE_HOME>` 下的配置。

## 通信路径

| 路径 | 位置 | 作用 |
| --- | --- | --- |
| Theia RPC `/services/arkcode-agents` | `packages/agents/src/common/agents-api.ts` | 前端到 Theia 后端的 Agent 门面，命令名列表与服务方法保持同步 |
| Theia RPC `/services/arkcode-agent-service` | `packages/agents/src/common/agent-service-api.ts` | 前端到 Theia 后端的服务连接管理，包含状态、连接、启动、重启与停止 |
| 服务发现 | `packages/agents/src/backend/agent-service/connection.ts` | 读取 `<ARKCODE_HOME>/config.json` 的监听地址，读取并写入 `<ARKCODE_HOME>/ide-service.json` 的连接提示 |
| 健康与兼容性探测 | `packages/agents/src/backend/agent-service/connection.ts` | 访问 `/api/health` 与 `/api/auth/session`，用请求头携带客户端标识与所需 `serviceApi` |
| 会话事件流 | `packages/agents/src/backend/agent-service/events.ts`、`packages/agents-web/src/api.ts` | 订阅 `/api/events` 的 SSE，收到工作区状态变化后拉取会话状态 |
| 会话数据流 | `packages/agents/src/backend/agent-service/session-stream.ts`、`packages/agents-web/src/components/Chat.tsx` | `/ws/agent/{workspaceId}/{sessionId}`，传输快照、增量事件与命令 |
| 终端数据流（Web UI） | `packages/agent-service/src/terminal.ts`、`packages/agents-web/src/terminal-client.ts` | 通过 agent-service 的终端接口与 `/ws/terminal/{workspaceId}/{terminalId}`，传输输出、输入、调整大小与退出事件 |
| 终端数据流（IDE） | `packages/agents/src/backend/terminal/terminal-service.ts` | 在 Theia 后端本地运行 `node-pty` 终端，通过 `AgentsService` RPC 推送终端帧，并按绝对偏移回放近期的输出 |

### 终端回放

IDE 和 Web 的终端宿主各自使用同目录的 `terminal-history.ts` 保存有容量上限的回放窗口。两个宿主随各自的组件独立分发，`scripts/terminal-history.test.mjs` 核对实现的一致性，`scripts/terminal-reconnect.test.mjs` 核对宿主与客户端的恢复行为。历史窗口滚动时，宿主保留累计偏移，并在回放起点过期时通知客户端，以便客户端区分历史截断与实时传输中断。

`node-pty` 是默认的终端实现。IDE 和 Web 可以通过 `packages/agents/src/backend/terminal/rust-pty.ts` 选择共享的 `arkcode-pty-host --shell`。共享范围是各自的 Node 主进程。宿主通过标准管道传送实时输出，Node 负责历史回放。宿主缺失或确认创建失败时，适配器可用 `node-pty` 创建终端。传输异常且命令可能已经执行时，适配器向相关终端报告退出。下次创建终端时可以重新启动宿主。

`--serve` 与 `--multi` 供固定程序的对照实验使用。对应的 Rust 历史缓冲区位于 `rust/terminal-history`。实际 Shell 的对照使用 `scripts/pty-shell-memory.mjs`。

### Session 的查询进程

Agent Service 默认使用 TypeScript。可选的 Rust 程序通过标准管道交换 JSONL。`source_status` 负责记忆来源及分页索引。`session_search` 负责全文搜索的候选行。服务保留工作区与文件的定位逻辑，并负责最终的显示投影。详情见 [Agent Service](agent-service.md)。有关进程内 Node-API 的实验与采用条件，见[迁移计划](../plans/rust-migration.md)。

### 接口版本

`serviceApi` 是服务与客户端的接口版本，当前值为 2。服务在 `/api/health` 返回该版本，IDE 与 Web 在启动时检查兼容性。加入队列消息的 `prompt-ack` 帧与 `clientId` 幂等处理后，服务接口发生破坏性变化，`serviceApi` 从 1 升为 2。IDE 支持 `serviceApi` 1 与 2，以便先更新 IDE 再更新服务。IDE 连接 `serviceApi` 1 的服务时发送提示词后不等待确认帧，按旧版发送语义在发送完成后移除本地出站记录。Web UI 随服务发布，只支持 `serviceApi` 2。版本清单在 `packages/agent-service/src/components.ts`、`packages/agents/src/backend/agent-service/connection.ts` 与 `packages/agents-web/vite.config.ts`。

## 共享与依赖关系

- `packages/palette` 是 IDE 主题与 Web 主题共用的颜色来源。`scripts/generate-palette-css.mjs` 从该包生成 Agents 与 Web 使用的 CSS 文件，`ide-themes` 直接读取调色板数据生成工作台主题。
- `packages/agents-web` 复用 `packages/agents` 的文件链接规则与 `packages/agent-service` 的共享类型。跨包引用发生在源码路径，构建时由 Vite 处理。
- `packages/agents` 的桌面前端复用 `packages/agents/src/ui` 中的界面组件，Web UI 的实现与桌面界面保持功能对应。
- `packages/editor-app` 与 `packages/markdown-editor` 通过 `TabIconActionContribution` 与 `TabBarToolbarItemFilter` 协作，`markdown-editor` 复用 `editor-app` 的图片端点工具。
- `packages/ide-themes` 依赖 `app-bar` 提供的菜单注册入口，向 Ark 菜单加入 Theme Designer。
- `packages/plugin-ext` 以工作区包形式覆盖 npm 上的同名包，`node_modules/@theia/plugin-ext` 指向该目录，用于减少安装的插件模块数量。

## 数据与状态位置

| 位置 | 内容 | 代码位置 |
| --- | --- | --- |
| `<ARKCODE_HOME>`，默认 `~/.arkcode` | 服务配置、TLS 证书、认证会话、日志、记忆、安装位置索引、pi 全局目录 | `packages/agent-service/src/config.ts` |
| `<ARKCODE_HOME>/pi-agent` | pi 的全局设置、认证、模型缓存、provider 插件与技能 | `packages/agent-service/src/config.ts` |
| `<ARKCODE_HOME>/ide-terminal.json` | IDE 终端设置 | `packages/agents/src/backend/terminal/terminal-settings.ts` |
| `<workspace>/.arkcode/agents` | 会话 JSONL、会话元数据、工作区设置、附件、subagent 记录、工作区技能 | `packages/agent-service/src/config.ts` |
| `<prefix>` | 安装目录，包含组件注册表 `components.json`、本地更新源 `feed`、服务与 IDE 发行目录、运行目录与日志，服务发行目录的 `dist/agents-web/` 保存随服务发布的 Web UI | `bin/platform.mjs` |
| 远端主目录的 `~/.arkcode-remote` | Remote-SSH 远端 IDE 的版本目录 `ide/<version>`（其中 `run/` 保存远端后端日志与启动状态）、共享 Node.js 运行时 `node/<nodeDirectory>` 与暂存目录 `staging` | `packages/app-bar/src/node/ark-remote-setup-service.ts` |
| 工作区 `release/` | 源码检出的快照、更新源、状态与运行实例记录 | `scripts/arkcode-dev/arkcode.mjs` |

## 版本与发布

系统包含两个发布组件：`ide` 与 `agent-service`。IDE 版本写在 `app/package.json`，服务版本写在 `packages/agent-service/package.json`。`packages/agents-web` 的版本跟随服务版本，Web UI 发布时写入服务发行目录的 `dist/agents-web/`，随 `agent-service` 的归档、发行目录与更新源条目一起发布和更新。

版本、快照、更新与安装的详细说明见 [release-and-update.md](release-and-update.md)。
