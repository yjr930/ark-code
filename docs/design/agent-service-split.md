# Ark Code Agent 服务拆分设计

状态：方案待审阅（v2，按 2026-12-10 决策修订）
日期：2026-12-10
参照实现：pi-ark 0.1.22-dev.5，提交 `503cdef60354fcc275050dd41ca3cb6b7b6b8bfc`，本地副本位于 `research/pi-ark-0.1.22-dev.5`
依据材料（`research/pi-ark-0.1.20-service-notes.md`、`research/arkcode-agent-service-inventory.md`、`research/pi-ark-0.1.22-dev.5-arkcode-adaptation.md`）

## 1. 摘要与决策

v1 方案的路线是把 Ark Code 现有运行时改造成服务，并按职责拆出多个新包。
v2 方案改变路线：直接移植 pi-ark 0.1.22-dev.5 的 `apps/server` 与 `apps/web`，把 Ark Code 的差异集中到小型适配层。
[infer] 采用这条路线的依据是 Ark Code 与 pi-ark 的代码同源，设计同源，作者相同；复制成本低于逐处改造现有运行时的成本。
服务与 Web 先交付，桌面端随后改为服务客户端，pi-ark 的后续版本再按固定流程合入本仓库。

| 编号 | 决策 |
|---|---|
| D1 | 服务是 pi-ark 0.1.22-dev.5 `apps/server` 的移植，包含 pi SDK 1.8.0、Fastify 路由、会话运行时、终端、认证与静态 Web 托管；Web UI 是 `apps/web` 的移植；Ark Code 改动放在小型适配层 |
| D2 | 服务是机器级单实例进程；一台机器只有一个 agent 服务，使用一个 `ARKCODE_HOME`（默认 `~/.arkcode`）与一个端口（默认 8444）；服务维护一个工作区列表，会话归属于工作区，服务按 `workspaceId:sessionId` 路由；不提供实例登记、实例端口池、实例级 Provider 隔离或跨实例工作区所有权 |
| D3 | IDE 与 Electron 按工作区运行；同一个工作区建议只打开一个 IDE 或 Electron 实例，重复打开只输出 warning，不阻止启动；不同工作区可以并行运行；一个 IDE 窗口只对应一个工作区；IDE 与 agent 服务属于独立进程族；agent 服务按机器单实例运行，多个 IDE 窗口共享同一个服务 |
| D4 | 桌面端不自动启动服务；服务启动是独立 CLI 命令；IDE 提供 `启动服务`、`连接服务`、`停止服务`、`服务状态`、`断开连接`；这些命令执行服务 CLI 或连接已运行服务；桌面适配层经 Theia 后端访问服务的 REST 与 WebSocket 接口 |
| D5 | 认证沿用 pi-ark：用户名与口令登录，Web UI 与桌面适配层都使用 `arkcode_session` Cookie；`连接服务` 提示输入凭据，用户选择记住时由 Electron main 通过 safeStorage 保存，并经窄 IPC 通道提供给 Theia backend；通道不可用时 backend 使用服务 home 下 `0600` 的凭据文件；会话 Cookie 保存在 backend 的 Cookie 罐；不引入 Bearer 令牌与 CORS 允许清单；Web UI 由服务同源托管 |
| D6 | 数据目录为 `ARKCODE_HOME`，默认 `~/.arkcode`；服务配置为 `config.json`，字段结构沿用 pi-ark；登录会话在 `auth-sessions.json`；TLS 在 `tls/`；pi SDK 数据在 `pi-agent/`；日志在 `logs/`；运行状态在 `run/`；工作区状态保留在 `<workspace>/.arkcode/agents/`，目录内的 pi-ark 文件名不变；公开链接 scheme 为 `agent://`，解析器同时接受 `pi-ark://`；工具名为 `read_link`；Cookie 为 `arkcode_session`；默认端口为 8444；环境变量使用 `ARKCODE_*`，SDK 专用的 `PI_CODING_AGENT_DIR` 保留 |
| D7 | Web UI 从 pi-ark 复制并由服务托管；保留 pi-ark 的结构与组件；只调整品牌、链接 scheme、存储键前缀、发布面板的仓库与通道常量、Ark Code 路径常量；旧 Web UI `app/packages/agents/src/web` 在迁移结束时退役 |
| D8 | 整个仓库统一使用 pi SDK 1.8.0；旧桌面运行时在同一工作内升级到 1.8.0，或在桌面适配层完成后删除并由服务适配层替代；不保留旧 SDK 版本并行运行；旧桌面与新服务可以访问同一工作区，不设置迁移期互斥 |

v1 中继续有效的结论包括以下方面（桌面适配层、工作区绑定、进程分离、里程碑推进）。

v1 中撤回的内容如下。

| 撤回项 | 撤回原因 |
|---|---|
| `agent-core`、`agent-client`、`agents-ui` 包拆分 | 与 pi-ark 目录结构偏离，增加将来合入 upstream 的冲突面 |
| Bearer 令牌与 CORS 允许清单 | 服务同源托管 Web UI，桌面适配层走 Cookie，跨源浏览器不在目标范围 |
| 把 Ark Code 现有运行时改造成服务底座 | 现有运行时来自 0.1.12 时期，与 0.1.22-dev.5 的路由与 SDK 差距过大，逐处改造的成本高于复制 |
| 桌面端与 Web UI 共享 React 组件 | Web UI 用 pi-ark 的组件，桌面 UI 继续用 Theia 组件，桌面端与 Web UI 通过协议连接 |

## 2. 目标与非目标

### 2.1 目标

- 交付可独立运行的服务，覆盖 pi-ark 0.1.22-dev.5 的以下能力（认证、工作区、会话、终端、设置、Skills、MCP、Extensions、Provider 插件、Memory、Notebook）。
- 交付与 pi-ark 形态一致的 Web UI，支持以下操作（登录、工作区切换、会话流式输出、终端、设置、文件浏览）。
- 服务按机器单实例运行，用一个 `ARKCODE_HOME` 与一个端口管理多个工作区。
- 保持 Ark Code 的以下约定（路径、包名、数据目录顶层、工作区状态目录），让现有会话可以直接读取。
- 为 pi-ark 后续版本建立固定的合入流程，以 `app/docs/UPSTREAM-pi-ark.md` 记录基线提交与改动文件清单。
- 在服务与 Web 可用后，把桌面端改为服务客户端，并提供 IDE 内的服务命令。

### 2.2 范围之外

- 组织级的多租户与配额，以及按用户隔离的权限模型。
- 容器编排与 Kubernetes 部署，以及水平扩容。
- pi-ark 的 Linux systemd 安装器与 `releases/<version>` 发布体系的完整复制；Ark Code 继续使用自己的启动器与版本角色。
- 把 Theia 编辑器与终端改造成服务的一部分。
- 在 M0 到 M2 期间删除旧桌面运行时。
- 在服务端实现跨源浏览器界面与第三方 Cookie 方案。

### 2.3 成功标准

- 服务启动一次即可加载多个工作区，每个工作区可以独立开启会话与终端。
- Web UI 登录后可以看到全部注册工作区，并在多个工作区之间切换而不中止另一个工作区的运行任务。
- 桌面端连接服务后可以看到服务端已有会话，关闭桌面不停止服务。
- 旧桌面在迁移期仍可启动并读写自己的工作区。

## 3. 现状与差距

当前拓扑如下。

```text
Electron main ──> Theia backend ──stdio JSON Lines──> agents host（每个 backend 一个）
                        │                                  └─ 可选 Web 网关（ARKCODE_WEB_PORT）
                        └─ Theia RPC ──> Theia frontend
浏览器 ──HTTPS/WS──> host 内的网关 ──直接调用同一个运行时对象
```

backend 用 `process.execPath` 派生 `lib/agents-host.mjs`，参数只有工作区与 home（`app/packages/agents/src/backend/agents-host-bridge.ts:106` 与 `app/packages/agents/src/backend/agents-host-bridge.ts:111`）。
host 从命令行取一个工作区（`app/packages/agents/src/node/host-main.ts:30`），在设置 `ARKCODE_WEB_PORT` 时于同进程启动网关（`app/packages/agents/src/node/host-main.ts:130`）。
运行时只有一个活动工作区字段 `current`（`app/packages/agents/src/node/agent/runtime.ts:254`），切换工作区会关闭其他工作区的句柄（`app/packages/agents/src/node/agent/runtime.ts:382` 与 `app/packages/agents/src/node/agent/runtime.ts:405`）。
会话与终端方法没有工作区参数，入口固定使用 `current`（`app/packages/agents/src/common/agents-api.ts:218`、`app/packages/agents/src/common/agents-api.ts:227`、`app/packages/agents/src/node/agent/runtime.ts:1281`）。
下行帧没有工作区标识（`app/packages/agents/src/common/agents-api.ts:192` 与 `app/packages/agents/src/common/agents-api.ts:197`）。
backend 把每一帧广播给全部 RPC 客户端（`app/packages/agents/src/backend/agents-host-bridge.ts:211`）。

Ark Code 旧桌面运行时来自 pi-ark 0.1.12 时期，pi SDK 原为 1.5.0（`app/packages/agents/package.json:28`），现已升级到 1.8.0。
pi-ark 0.1.22-dev.5 使用 pi SDK 1.8.0（`research/pi-ark-0.1.22-dev.5/apps/server/package.json:14` 与 `research/pi-ark-0.1.22-dev.5/apps/server/package.json:15`）。
0.1.12 到 0.1.22-dev.5 的规模差距体现在核心模块（`agents.ts` 从 836 行增长到 1492 行，`index.ts` 从 372 行增长到 477 行，HTTP 路由从 78 条增长到 107 条）。
0.1.20 新增了以下能力（增量快照 `stream=2`、Provider 插件与 Provider 实例、Workspace Memory、模型预设、Session 级 cache retention、自动命名与自动分组、项目指令投递、删除命令审批、交互式问题、`subagent_message`）。
[infer] 这些能力与 pi-ark 的 Web UI 紧密耦合，逐项移植到 Ark Code 现有运行时的成本高于直接复制服务端。

| 差距 | 现有位置 | 影响 |
|---|---|---|
| 单工作区运行时 | `app/packages/agents/src/node/agent/runtime.ts:254` | 多客户端看不同工作区时互相中止 |
| 会话方法缺工作区参数 | `app/packages/agents/src/common/agents-api.ts:226` | 无法按工作区路由会话 |
| 帧缺工作区标识 | `app/packages/agents/src/common/agents-api.ts:192` | 客户端无法分派快照与状态 |
| 网关嵌在 host 内 | `app/packages/agents/src/node/host-main.ts:130` | 服务生命周期与 agent 进程绑定 |
| 发布与安装耦合 | `app/scripts/arkcode-dev/arkcode.mjs:46` | 服务需要独立的启动与生命周期管理流程 |

[infer] 复制 pi-ark 服务端的做法可以覆盖上述差距。
复制后的服务直接拥有以下能力（多工作区句柄表、资源式 REST、按会话的 WebSocket、终端、Memory）。
Ark Code 的改动集中在以下位置（路径常量、品牌、链接 scheme、认证 Cookie、端口、桌面适配层）。
[infer] 以 Ark Code 与 pi-ark 的代码同源为前提，复制后的维护成本主要体现在 upstream 合入时的冲突处理，逐处改造现有运行时的长期成本更高。

## 4. 目标架构

```text
浏览器                    桌面（可多个窗口，每个窗口一个工作区）     其他 HTTP 客户端
  │ HTTPS + WS + Cookie          │ Theia RPC                        │ HTTPS + Cookie
  │                              ▼                                  │
  │                 Theia backend（服务适配层）                      │
  │                              │ HTTPS + WS + Cookie              │
  └──────────────────────────────┴──────────────────────────────────┘
                                 ▼
                    arkcode（单实例，127.0.0.1:8444）
      ┌──────────────────────────────────────────────────────────────┐
      │ Fastify：认证、静态站点、REST 路由、WS 升级                    │
      │ AgentService：工作区句柄表、帧路由、子会话配额                 │
      │ 服务内共享：设置、凭据、模型运行时、认证流程、登录会话          │
      └──────┬────────────────────┬────────────────────┬────────────┘
             ▼                    ▼                    ▼
      工作区 A 会话句柄       工作区 B 会话句柄       工作区 C 会话句柄
             │                    │                    │
   <wsA>/.arkcode/agents  <wsB>/.arkcode/agents  <wsC>/.arkcode/agents
             └────────── ARKCODE_HOME（配置、凭据、日志、运行状态）──────────┘
```

服务进程只有一个 Fastify 实例，同时托管工作区列表内的全部工作区（对照 `research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:477`）。
每个已开启的 Session 对应一个 `AgentSession`，句柄键为 `${workspace.id}:${sessionId}`（`research/pi-ark-0.1.22-dev.5/apps/server/src/agents.ts:204` 与 `research/pi-ark-0.1.22-dev.5/apps/server/src/agents.ts:240`）。
终端由 `node-pty` 在服务进程内创建，工作目录为工作区路径（`research/pi-ark-0.1.22-dev.5/apps/server/src/terminal.ts:49`）。
静态 Web 站点由服务进程读取构建目录并返回（`research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:435` 与 `research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:448`）。

IDE 服务与 agent 服务属于独立进程族。
IDE 服务继续由 Theia backend 与 Electron 管理；同一个工作区建议只打开一个 IDE 或 Electron 实例，重复打开由启动器输出 warning 并继续启动。
不同工作区可以并行运行多个 IDE 或 Electron 实例；一个 IDE 窗口绑定一个工作区，多个 IDE 窗口连接同一个 agent 服务。
agent 服务由独立 CLI 启动，按机器单实例运行，不进入启动器的 `versions/running.json`。
IDE 实例按工作区启动，agent 服务按机器单实例运行。本地测试实例的启动方式见 `docs/standard/README.md` 的阶段 1。

| 进程族 | 启动方 | 并行规则 | 数据位置 |
|---|---|---|---|
| IDE 与 Electron | 启动器 | 每个工作区一个，重复打开只输出 warning；不同工作区并行 | `versions/` 与 Theia 用户数据 |
| agent 服务 | `arkcode` CLI 或 IDE 命令 | 每台机器一个，多个 IDE 窗口共享 | 单个 `ARKCODE_HOME` |

## 5. 代码布局与上游同步

| 包 | 目标内容 | 来源 | 运行位置 |
|---|---|---|---|
| `app/packages/agent-service` | Fastify 应用、认证、路由、AgentService、终端、CLI、服务生命周期 | pi-ark `apps/server/src` | 服务进程 |
| `app/packages/agents-web` | React SPA、登录页、会话视图、终端、设置页 | pi-ark `apps/web/src` | 浏览器 |
| `app/packages/agents` | Theia 前端、Electron 适配与 Theia backend 服务客户端 | Ark Code 现有代码改造 | 桌面 |
| `app/packages/agent-service/src/arkcode.ts` | 服务常量（路径、端口、Cookie、链接 scheme、仓库、品牌） | 新增 | 服务构建期 |
| `app/packages/agents-web/src/arkcode.ts` | Web 常量（路径、API 前缀、存储键、链接 scheme、品牌） | 新增 | Web 构建期 |

不新增以下包（`agent-core`、`agent-client`、`agents-ui`）。
服务运行时保留在 `agent-service` 内，与 pi-ark 的 `apps/server/src` 文件一一对应。
Web UI 保留在 `agents-web` 内，与 `apps/web/src` 文件一一对应。
桌面适配层放在 `packages/agents/src/backend`，不拆成独立包。

服务模块与 Web 模块各自定义常量，Web 包不能导入服务模块。
服务模块导出服务常量（数据目录、agent 目录、端口、Cookie 名、链接 scheme、Web 构建目录、发布仓库、CLI 名）。
Web 模块导出 Web 常量（API 前缀、品牌文案、链接 scheme、存储键前缀、仓库地址、路径提示）。
复制后的 pi-ark 文件从对应模块导入常量；路径拼接与少量文案留在原文件。

构建时运行 `app/scripts/check-arkcode-constants.mjs`，断言共享值一致（数据目录名、Cookie 前缀、链接 scheme、端口、仓库）。
脚本读取服务与 Web 的 `arkcode.ts` 导出值，发现差异时以非零码退出。
每个改动点在 `app/docs/UPSTREAM-pi-ark.md` 的改动文件清单中登记。

该文件覆盖服务包与 Web 包，并记录以下内容。

| 字段 | 内容 |
|---|---|
| 基线仓库 | `https://github.com/yjr930/pi-ark` |
| 基线提交 | `503cdef60354fcc275050dd41ca3cb6b7b6b8bfc` |
| 基线版本 | `0.1.22-dev.5` |
| 复制范围 | `apps/server/src`、`apps/web/src`、`apps/web/public`、必要的构建配置 |
| 改动文件清单 | 每个文件、改动类型与对应适配常量 |
| 最近合入日期 | 每次合入后更新 |

合入新版本 pi-ark 的流程如下。

1. 拉取目标标签，检出对应提交，并把该提交的 `apps/server/src` 与 `apps/web/src` 复制到临时基线目录。
2. 用 `git diff <基线提交> <目标提交>` 得到 upstream 变更集。
3. 用三方合并把变更集应用到 `agent-service/src` 与 `agents-web/src`，合并基线取上一次复制的 pi-ark 目录。
4. 按改动文件清单重新应用服务与 Web 各自的 `arkcode.ts` 常量与品牌替换，并运行常量扫描脚本。
5. 构建服务与 Web，执行第 12 节的最小验收，更新 `UPSTREAM-pi-ark.md` 的基线提交与清单。

常量扫描脚本检查以下模式（`PI_ARK_`、`pi-ark://`、`pi_ark_session`、`.pi-ark`、`31415`、`Pi-Ark`、`yjr930/pi-ark`、`apps/web/dist`）。
扫描命中时输出文件与行号，作为合入检查的一部分。

## 6. 服务端移植

移植步骤如下。

1. 复制 `apps/server/src` 到 `app/packages/agent-service/src`，保留文件与目录名。
2. 复制 `apps/server/package.json` 的依赖与脚本，包名改为 `@arkcode/agent-service`。
3. 新建 `src/arkcode.ts`，集中定义服务常量，并把复制文件中的常量引用改为导入。
4. 把工作区状态路径改为 `workspaceStateDir(workspace)`，默认返回 `<workspace>/.arkcode/agents`。
5. 把静态站点目录改为 `webDist`，指向构建期或部署期的 `agents-web` 产物。
6. 增加单服务启动参数与工作区列表加载，保留 pi-ark 的路由与运行时逻辑。

服务构建分为类型检查与产物构建两步。
类型检查使用 `tsc -p tsconfig.json --noEmit`，与 pi-ark 的 `check` 脚本一致。
产物构建使用 `tsc -p tsconfig.json`，输出 `app/packages/agent-service/dist`，入口为 `dist/index.js`。
服务 CLI 入口为 `app/bin/arkcode.mjs`，只使用 Node 内置模块。
开发机的服务版本目录为 `<Ark Code 源码目录>/agent-versions/<version>` 加 `current`；服务器的服务版本目录为 `/opt/arkcode/releases/<version>` 加 `current`。
这里的源码目录指 Ark Code 源码检出目录，与 agent 工作区 `<workspace>` 不同。
后台运行由 `start` 直接派生的服务进程负责；健康检查使用回环地址 `127.0.0.1`；日志写入 `<home>/logs/arkcode.log`，运行状态写入 `<home>/run/arkcode.json`。

服务 CLI 的命令如下。

| 命令 | 作用 |
|---|---|
| `arkcode setup` | 生成 `config.json`、口令哈希、自签证书与初始工作区；转发到服务包的 `scripts/setup.mjs` |
| `arkcode start` | 在后台启动服务，等待健康检查通过，输出 PID、URL、home 与日志路径 |
| `arkcode stop` | 停止状态文件记录的进程树，删除状态文件 |
| `arkcode restart` | 依次执行 `stop` 与 `start` |
| `arkcode status` | 输出运行状态、健康状态、PID、URL、home、日志路径与配置字段的 JSON |
| `arkcode logs [--lines <n>] [--follow]` | 输出日志尾部；`--follow` 持续输出追加内容 |
| `arkcode serve` | 在当前终端前台运行服务，继承标准输入输出，用于调试 |
| `arkcode build` | 先构建 Web UI（`app/lib/agents-web`），再构建服务（`app/packages/agent-service/dist`） |
| `arkcode desktop <args...>` | 转发到桌面开发启动器 `app/scripts/arkcode-dev/arkcode.mjs` |
| `arkcode version` | 输出 app 版本、服务版本与 pi SDK 版本 |
| `arkcode help` | 输出帮助 |

`arkcode-agent` 保留为可选命令别名，与 `arkcode` 指向同一入口。
`passwd`、`mcp`、`workspace` 属于后续命令，当前版本由服务设置页与现有脚本承担。

`arkcode setup` 从命令行参数读取用户名、口令与工作区，只把 scrypt 哈希写入 `config.json`，并输出服务 URL。

`start` 与 `serve` 从 `ARKCODE_HOME` 读取 home（默认 `~/.arkcode`），从 `<home>/config.json` 的 `listen.port` 读取端口（默认 8444）。
`start` 把运行状态写入 `<home>/run/arkcode.json`，把日志写入 `<home>/logs/arkcode.log`。
`ARKCODE_HOME` 与端口只用于部署配置，不用于并行运行多个服务。
检测到端口占用时，`start` 输出服务日志尾部并以非零码退出。
服务保留 pi-ark 的 `ARKCODE_BASE_PATH` 子路径托管能力，默认值为空。
服务默认只监听 `127.0.0.1`。
绑定非回环地址需要显式修改 `config.json` 的 `listen.host`，并提供主机名匹配的证书。

`config.json` 沿用 pi-ark 字段。

```json
{
  "listen": { "host": "127.0.0.1", "port": 8444 },
  "tls": { "keyPath": "tls/server.key", "certPath": "tls/server.crt" },
  "auth": { "username": "admin", "passwordHash": "scrypt$..." },
  "workspaces": [
    { "id": "w1a2b3c4w5d6e7f8", "name": "arkcode", "path": "D:\\workspace\\arkcode" }
  ],
  "preferences": {}
}
```

认证沿用 pi-ark 的 scrypt 口令哈希与哈希化会话令牌（`research/pi-ark-0.1.22-dev.5/apps/server/src/auth.ts:39` 与 `research/pi-ark-0.1.22-dev.5/apps/server/src/auth.ts:76`）。
登录会话保存在 `<home>/auth-sessions.json`，默认有效期 30 天，续期节流 1 小时（`research/pi-ark-0.1.22-dev.5/apps/server/src/auth.ts:8` 与 `research/pi-ark-0.1.22-dev.5/apps/server/src/auth.ts:9`）。
Cookie 名为 `arkcode_session`，属性取以下值（`httpOnly`、`secure`、`sameSite=strict`）（`research/pi-ark-0.1.22-dev.5/apps/server/src/auth.ts:126`）。
TLS 材料位于 `<home>/tls/server.key` 与 `<home>/tls/server.crt`，服务启动时读取并以 HTTPS 监听（`research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:36`）。
本机回环地址允许桌面适配层信任自签证书；非回环地址要求证书与主机名匹配。

工作区状态映射如下。

| 数据 | 目标路径 |
|---|---|
| 会话 | `<workspace>/.arkcode/agents/sessions/*.jsonl` |
| 会话元数据 | `<workspace>/.arkcode/agents/sessions-meta.json` |
| 删除审批覆盖、模型范围与模型预设 | `<workspace>/.arkcode/agents/settings.json` |
| 附件 | `<workspace>/.arkcode/agents/attachments/<sessionId>` |
| 子会话记录 | `<workspace>/.arkcode/agents/subagent-runs/<runId>.json` |
| Notebook | `<workspace>/.arkcode/agents/notebook.md` |
| Workspace Skill | `<workspace>/.arkcode/agents/skills` |

链接 scheme 改为 `agent://workspace/<id>/session/<id>/message/<id>`。
解析器同时接受 `pi-ark://`，并保留 Ark Code 旧的无工作区形式 `agent://session/<id>`，该形式只在调用方提供当前工作区时解析。
工作区 id 使用 Ark Code 现有的 FNV-1a 路径哈希（`app/packages/agents/src/node/agent/paths.ts:107`），覆盖 pi-ark 的 slug 生成（`research/pi-ark-0.1.22-dev.5/apps/server/src/workspaces.ts:65`）。
这样既保留旧 `agent://` 链接的可读性，也让新服务继续使用相同的 workspace id 方案。

工具集保留 pi-ark 的文件工具与扩展工具，链接工具改名为 `read_link`。
文件工具集（`read`、`bash`、`edit`、`write`、`ls`、`grep`、`find`）保持不变（`research/pi-ark-0.1.22-dev.5/apps/server/src/agents.ts:48`）。
父会话额外启用以下工具（`read_link`、`webfetch`、`subagent`、`subagent_message`、`question`、`question_background`）（`research/pi-ark-0.1.22-dev.5/apps/server/src/agents.ts:1107`）。

测试专用 Provider 只在 `ARKCODE_AGENTS_FAKE=1` 时注册，入口放在 `app/packages/agent-service/src/testing/fake-provider.ts`，不进入生产路由。
该入口在 `src/index.ts` 注册路由之前按环境变量条件加载。
该 Provider 复用旧运行时的 fake provider 行为（`app/packages/agents/src/node/agent/runtime.ts:281`），为 A2 与 A3 提供无需真实 API key 的模型响应。

服务端能力（Provider 插件、Memory、Notebook）直接复制，路径改到 Ark Code 的数据目录。
Provider 插件目录为 `<agentDir>/provider-plugins`，插件记录为 `<agentDir>/provider-instances.json`（`research/pi-ark-0.1.22-dev.5/apps/server/src/provider-plugins.ts:7`）。
Memory 文件为 `<home>/memory/<storeId>.json`（`research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:60`）。

计划让发布面板在 M1 与 M2 只显示版本信息。
服务返回 `installedRelease: false` 与当前包版本。
更新接口与回退接口返回 409。
Web UI 在 `installedRelease` 为 false 时隐藏更新按钮（对照 `research/pi-ark-0.1.22-dev.5/apps/web/src/components/Settings.tsx:612`）。
兼容细节以 `research/pi-ark-0.1.22-dev.5-arkcode-adaptation.md` 第 1 节为准，包括以下值（`ARKCODE_HOME`、`arkcode_session`、8444、`agent://`、`.arkcode/agents`、`yjr930/ark-code`）。
M4 再决定是否建立与 `RELEASE.json` 配套的服务发布目录。

移植时把服务端与 Web 的品牌字符串统一改为 `Ark Code`，CLI 与 MCP 提示改为 `arkcode`；`arkcode-agent` 保留为可选命令别名。
复制后的服务路由按领域分组，完整清单见 `research/pi-ark-0.1.20-service-notes.md` 第 6 节。

## 7. Web 端移植

Web 端移植步骤如下。

1. 复制 `apps/web/src` 与 `apps/web/public` 到 `app/packages/agents-web`，保留目录与组件名。
2. 复制 `apps/web/package.json` 与 `vite.config.ts`，包名改为 `@arkcode/agents-web`。
3. 把 `apps/web/dist` 输出改为 `app/lib/agents-web`，由服务静态托管。
4. 新建 `src/arkcode.ts`，替换以下内容（品牌、链接 scheme、存储键前缀、仓库常量、路径提示）。
5. 移除旧 Web UI 的登录二维码与旧入口文件，保留 pi-ark 的登录页。

`agents-web` 使用自己的 Vite 构建与 React 19 依赖（`research/pi-ark-0.1.22-dev.5/apps/web/package.json:18` 与 `research/pi-ark-0.1.22-dev.5/apps/web/package.json:26`）。
`packages/agents` 保持 Theia 1.74 与现有 React 解析（`app/package.json:61` 与 `app/package-lock.json:17192`）。
各包不互相导入，Web UI 由服务以独立页面托管。
设计上，React 19 与 Theia 前端使用独立的 React 树与 hook 运行时。
Theia 1.74 已使用 React 19.2.8（`app/package-lock.json:17192`），与 Web 的 React 19.2 属于同一主版本；是否出现第二份 React 副本尚未验证。
M0 在 app 顶层执行 `npm ls react`，并在安装 `agents-web` 后构建 Theia 前端。
如果 Web 包产生第二份 React 副本，把 Web 依赖安装到包内，或为 Vite 构建使用独立安装目录。

静态托管沿用 pi-ark 的规则。
带内容哈希的文件返回一年期不可变缓存，其余返回 `no-cache`。
路径不含扩展名且文件缺失时返回 `index.html`，实现前端路由回退（`research/pi-ark-0.1.22-dev.5/apps/server/src/index.ts:448`）。
Vite 的 `base` 为 `./`，页面可以从任意 URL 前缀加载（`research/pi-ark-0.1.22-dev.5/apps/web/vite.config.ts:5`）。
Web UI 在回环地址使用 HTTPS 与自签证书，浏览器首次访问需要信任该证书。
文档需要给出信任步骤，桌面适配层继续使用回环地址例外。

登录流程与 pi-ark 一致。
页面启动时调用 `GET /api/auth/session`，未登录时渲染登录页（`research/pi-ark-0.1.22-dev.5/apps/web/src/App.tsx:87`）。
登录成功后服务写入 `arkcode_session` Cookie，页面加载工作区列表。
`fetch` 使用 `credentials: "same-origin"`，WebSocket 复用同一 Cookie（`research/pi-ark-0.1.22-dev.5/apps/web/src/api.ts:10`）。

Web UI 的改动范围如下。

| 项目 | 改动 |
|---|---|
| 品牌 | `Pi-Ark` 改为 `Ark Code`；登录页、侧栏、标题与对话框同步 |
| 链接 | `pi-ark://` 改为 `agent://`；`data-pi-ark-link` 改为 `data-arkcode-link` |
| 存储键 | `pi-ark-*` 改为 `arkcode-*`；IndexedDB 前缀同步 |
| 发布面板 | 仓库改为 `yjr930/ark-code`；M1 隐藏更新按钮 |
| 服务名 | `pi-ark mcp` 改为 `arkcode mcp` |
| 图标 | `pi-ark.svg` 改为 `arkcode.svg` |
| Skill 来源 | `pi-ark` 改为 `arkcode`；`Pi-Ark global` 改为 `Ark Code global` |

Web UI 的界面部分（组件结构、样式、会话视图、终端、设置页、Memory 页、Notebook 页）保持 pi-ark 0.1.22-dev.5 的形态。
API 路径保持 `/api` 与 `/ws` 前缀，服务同源托管，不需要 CORS。
浏览器只使用 Cookie，桌面适配层的 Node 客户端在请求头中携带同一 Cookie。

## 8. 单实例与多工作区

agent 服务按机器单实例运行。
服务使用一个 `ARKCODE_HOME`（默认 `~/.arkcode`）、一个端口（默认 8444）与一个工作区列表。
服务内的会话与终端绑定工作区；多个工作区共享同一组 Provider 凭据、模型目录、Provider 插件、Skills 与 MCP 定义。
可用模型、默认模型与模型预设按工作区保存在 `<workspace>/.arkcode/agents/settings.json` 的 `models` 与 `modelPresets` 字段，字段缺失时继承安装默认值。
服务不提供实例登记、实例端口池、实例级 Provider 隔离或跨实例工作区所有权锁。
`--home` 与 `--port` 只作为部署配置，不用于并行运行多个服务。

服务启动时加载 `config.json` 的工作区列表。
端口冲突的处理如下。

| 场景 | 行为 |
|---|---|
| 8444 被其他进程占用 | `start` 输出占用端口，建议 `--port`，退出码非零 |
| `--port` 指定的端口被占用 | 输出占用端口，退出码非零 |
| `config.json` 含无效工作区 | 跳过该工作区并在日志中记录原因 |

同一工作区被重复打开时，启动器输出 warning 并继续启动。
该 warning 属于 IDE 启动器行为；服务不检查 IDE 工作区占用，也不建立工作区所有权锁。
不同工作区可以并行运行多个 IDE 实例，并共享同一个 agent 服务。

## 9. 桌面接入与 IDE 命令

Theia backend 保留 `AgentsService` 的 RPC 门面（`app/packages/agents/src/backend/agents-backend-service.ts:40`）。
实现类从 `AgentsHostBridge` 改为 `AgentServiceClient`，方法签名保持不变。
`AgentServiceClient` 负责连接管理（基址解析、Cookie 罐、REST 调用、按会话建立 WebSocket、帧解码、重连）。
Cookie 罐保存 `arkcode_session`。
Theia backend 是 Node 进程，不能直接调用 Electron safeStorage。
用户选择记住时，Electron main 通过 safeStorage 保存凭据。
Electron main 经窄 IPC 通道把凭据提供给 Theia backend；通道不可用时 backend 使用服务 home 下 `0600` 的凭据文件。

RPC 门面按连接创建，每个 Theia 前端连接持有一个工作区绑定。
`ensureWorkspace(path)` 在首次调用时把工作区路径解析为服务端工作区 id，后续缺工作区参数的方法都使用该绑定。
现有单例绑定改为按连接创建（`app/packages/agents/src/backend/agents-backend-module.ts:13`）。
帧转发按工作区过滤，backend 只把绑定工作区的帧转给对应前端客户端。
聊天页与终端页共用同一个 `workspaceId`，取消各自切换活动工作区的行为（`app/packages/agents/src/electron-browser/agents-app-v2.tsx:266` 与 `app/packages/agents/src/electron-browser/terminal-app.tsx:87`）。

方法映射按领域汇总如下，逐方法表见 `research/pi-ark-0.1.22-dev.5-arkcode-adaptation.md` 第 4 节。

| 领域 | 方法数 | 主要路由 | 适配方式 |
|---|---|---|---|
| 状态与工作区 | 4 | `/api/workspaces`、`/api/directories`、`/api/settings/*` | 组合响应；`ensureWorkspace` |
| 会话与分组 | 14 | `/sessions` 与 `/session-groups` | 直连；`openSession` 用首个快照 |
| 会话控制 | 12 | `/fork`、`/rollback`、`/queue`、`/questions` | 直连；WebSocket 命令 |
| 模型与设置 | 9 | `/api/settings/*` | 组合或拆分设置对象 |
| 资源 | 7 | `/api/skills`、`/api/mcp`、`/api/extensions` | 直连 |
| 文件与终端 | 10 | `/files`、`/terminals`、`/ws/terminal` | 直连加终端 WebSocket |
| 其他 | 4 | `openExternal`、`clearSession`、`exportSession`、`closeSession` | 适配或新增路由 |

帧翻译如下。

| pi-ark 帧 | Ark Code 帧 | 说明 |
|---|---|---|
| `snapshot` | `snapshot` | 映射 `session` 字段；丢弃无对应字段 |
| `snapshot` 的问题字段 | `questions` | `questions` 与 `backgroundQuestions` 合并；`approvals` 暂转 `notice` |
| `agent-event` | `event` | 原样转发；增量片段先合并 |
| `queue-state` | `queue` | 取队列与 revision |
| `subagent-state` | `subagents` | 原样转发 |
| `model-presets` | 无 | 更新缓存；需要提示时发 `notice` |
| `model-speed` | 无 | 丢弃 |
| `notice` | `notice` | 补入 `sessionId` |
| `session-deleted` | `sessionDeleted` | 补入 `sessionId` |
| `ping` | 无 | 心跳处理 |
| `error` | `notice` | 同时拒绝待完成请求 |
| `session-statuses` 轮询 | `status` | 适配层每秒合成 |
| `auth` 流程轮询 | `auth` | 适配层合成 |

登录与重连流程如下。
`连接服务` 默认使用 `https://127.0.0.1:8444`，也接受手动输入的服务 URL。
选择服务 URL 后提示用户名与口令，登录成功即保存 Cookie；选择记住时由 Electron main 通过 safeStorage 保存凭据。
服务断开后适配层按 500 毫秒到 10 秒退避重连，重连成功重新拉取工作区与会话列表。
Cookie 过期时前端显示登录提示，未发送的草稿保留在本地。

IDE 启动时读取上次使用的服务 URL。
该 URL 可用时自动连接，不启动服务。
该 URL 未运行时显示离线状态，并提供 `启动服务` 与 `连接服务` 入口。
没有上次连接时保持未连接状态，等待用户选择。

IDE 解析服务 CLI 的顺序如下。
先读 `ARKCODE_AGENT_CLI`。
未设置时读取已安装的 `agent-versions/current`，服务器部署读取 `current` 符号链接。
这些位置都不存在时，使用 `npm link` 后的全局 `arkcode` 命令或源码入口 `app/bin/arkcode.mjs`。

`连接服务` 通过服务端工作区列表解析当前工作区，服务不检查工作区所有权锁。
多个 IDE 窗口连接同一个服务，并各自绑定自己的工作区。
同一工作区已有 IDE 窗口时，启动器输出 warning 并继续启动。

| 命令 ID | 标签 | 界面位置 | 行为 | 失败处理 |
|---|---|---|---|---|
| `arkcode.service.start` | 启动服务 | 命令面板、Agents 视图空状态、状态栏菜单 | 执行 `arkcode start`，轮询健康检查 | 端口冲突时显示占用者；服务未运行时显示日志入口 |
| `arkcode.service.connect` | 连接服务 | 命令面板与状态栏菜单 | 连接默认 URL 或手动 URL，登录并绑定当前工作区 | 同一工作区已有 IDE 窗口时输出 warning，不阻止连接；凭据错误时保留对话框并提示；证书错误时提示服务地址 |
| `arkcode.service.stop` | 停止服务 | 命令面板与状态栏菜单 | 执行 `arkcode stop`，断开连接 | 有运行任务时先确认；停止失败时显示日志尾部 |
| `arkcode.service.status` | 服务状态 | 状态栏与命令面板 | 显示服务 URL、版本、工作区、活动会话与 TLS 状态 | 健康检查失败时显示离线与日志入口 |
| `arkcode.service.disconnect` | 断开连接 | 命令面板与状态栏菜单 | 清除连接与 Cookie 罐，保留服务运行 | 无 |

## 10. 数据与迁移

| 旧数据 | 新位置 | 迁移方式 |
|---|---|---|
| `<home>/server/server.json` | `<home>/config.json` | 转换工作区、认证与 TLS 字段 |
| `<home>/server/web/auth.json` | `config.json` 的 `auth.passwordHash` | 读取 `passwordHash` 与用户名 |
| `<home>/server/web/auth-sessions.json` | `<home>/auth-sessions.json` | 指纹一致时复制 |
| `<home>/server/web/tls/key.pem` 与 `cert.pem` | `<home>/tls/server.key` 与 `server.crt` | 复制并改名 |
| `<home>/settings.json` 版本 3 | `config.json` 与 `<agentDir>/settings.json` | 按字段拆分 |
| `<home>/credentials.json` | `<agentDir>/auth.json` | 按 provider 转换 |
| `<home>/pi-agent/` | 同一路径 | 保留；迁移前备份 |
| 旧 Web UI 的 localStorage 与 IndexedDB | 不迁移 | 新 Web UI 使用 `arkcode-*` 前缀，旧键保留在浏览器 |
| `<workspace>/.arkcode/agents/` | 同一路径 | 保留；会话与元数据直接读取 |

迁移前把 `<home>` 复制到 `<home>-backup-<timestamp>`。
迁移只在 `config.json` 缺失时执行，旧文件保持原位。
迁移完成后启动服务，读取一个已有会话与一个新建会话，确认消息与元数据可见。
旧桌面在迁移期继续读取 `settings.json` 与 `credentials.json`，新服务读取 `config.json` 与 `pi-agent/auth.json`。
旧服务的 `ARKCODE_HOME` 指向服务目录（默认 `~/.arkcode/server`），新服务的 `ARKCODE_HOME` 指向数据顶层目录（默认 `~/.arkcode`）；迁移脚本遇到该目录内有 `server.json` 时，把上级目录作为新的数据顶层目录。

旧桌面与新服务可以访问同一工作区，两者之间不设迁移期互斥，也不新增跨运行时锁。
M2 完成桌面切换后，服务使用 `~/.arkcode`；M3 删除旧运行时。

## 11. 里程碑

### M0 复制与适配

- 范围与产物：复制 `apps/server/src` 与 `apps/web/src` 到 `agent-service` 与 `agents-web`；建立服务与 Web 的常量模块；加入测试专用 fake provider；替换品牌与兼容配置（Cookie、端口、链接 scheme）；旧桌面运行时已升级到 pi SDK 1.8.0；产出可构建的服务与 Web 骨架。
- 验收：服务以开发配置启动一次，健康检查通过；Web 构建产物包含 `index.html` 与 `assets/*`；在 app 顶层执行 `npm ls react` 并构建 Theia 前端；旧桌面在 1.8.0 下构建通过。
- 回滚：删除新包与构建产物，恢复 `app/package.json` 的脚本与 workspace 列表。
- 测试范围：服务启动与健康检查；Web 静态页面；React 依赖解析；旧桌面启动；不执行完整回归。

### M1 单实例与多工作区及 Web 对齐

- 范围与产物：单服务启动与工作区列表加载；Web 功能（登录、工作区切换、会话流、终端、设置页）；旧桌面与服务统一使用 pi SDK 1.8.0。
- 验收：单服务同时加载工作区 A 与工作区 B；Web 登录后切换工作区不中止运行任务；端口冲突给出明确错误；旧桌面与服务都报告 1.8.0。
- 回滚：停止服务并恢复 `config.json` 备份；工作区列表回到迁移前状态。
- 测试范围：服务启动一次覆盖工作区 A 与工作区 B；Web 登录一次；终端附着一次。

### M2 桌面适配层与命令

- 范围与产物：桌面适配层（`AgentServiceClient`、按连接绑定工作区、帧翻译、登录、重连、登录凭据存储）与 IDE 服务命令。
- 验收：先启动服务再启动桌面时自动附着；桌面窗口 A 与窗口 B 绑定不同工作区时互不干扰；服务停止后桌面显示离线，恢复后重连。
- 回滚：保留 `AgentsHostBridge` 与 `agents-host.mjs`，用环境变量切回旧 host 模式。
- 测试范围：桌面启动一次，服务启动一次，覆盖连接与断开，以及重连。

### M3 桌面功能对齐与旧运行时删除

- 范围与产物：桌面功能对齐（设置与凭据迁移、文件预览、终端、Memory 与 Notebook 入口）；删除旧运行时与旧构建入口。
- 删除范围：旧运行时（`app/packages/agents/src/server`、`app/packages/agents/src/web`、`app/packages/agents/src/node/agent`）；旧构建入口（`app/packages/agents/scripts/build-host.mjs`、`app/packages/agents/scripts/build-web.mjs`、`app/lib/agents-host.mjs`）；旧检查与脚本入口（`app/scripts/verify-agents-bundle.mjs`、`app/package.json` 与 `app/packages/agents/package.json` 中的相关条目）。
- 保留 `src/ui` 供 Theia 桌面 UI 使用。
- 删除只在桌面适配层通过 M2 验收后执行。
- 验收：旧 `settings.json` 与 `credentials.json` 迁移后模型可用；旧会话可读；桌面功能（聊天、文件、终端）对齐；仓库内检索上述路径与 `AgentsHostBridge` 无引用。
- 回滚：恢复旧运行时构建与桥接文件，服务退回开发配置。
- 测试范围：迁移一次，桌面启动一次，服务启动一次，只验证桌面功能（设置、会话、文件、终端）。

### M4 发布与上游同步

- 范围与产物：服务发布（安装目录、`RELEASE.json`、启动器命令）；上游记录（`app/docs/UPSTREAM-pi-ark.md`、常量扫描脚本）；启动器按工作区记录 `versions/running.json`，并对重复工作区输出 warning。
- 验收：同一工作区重复启动输出 warning 且继续启动；不同工作区并行启动时 `running.json` 分别记录。
- 验收要求以下命令依次成功（`arkcode start`、`arkcode status`、`arkcode logs`、`arkcode stop`）。
- 验收还要求 IDE 快照由开发启动器生成，服务产物进入独立版本目录，`UPSTREAM-pi-ark.md` 记录基线提交与改动清单。开发与发布流程见 `docs/standard/README.md`。
- 回滚：`current` 指回上一版本目录；启动器忽略服务安装目录。
- 测试范围：构建受影响包，启动器生成目录一次，服务启动一次；不执行完整测试矩阵。

## 12. 验收清单

| 编号 | 场景 | 步骤 | 通过标准 | 启动次数 |
|---|---|---|---|---|
| A1 | 服务启动与健康 | 以开发配置启动服务 | `/api/health` 返回 `{"status":"ok"}` | 服务一次 |
| A2 | 多工作区会话 | 设置 `ARKCODE_AGENTS_FAKE=1`，注册工作区 A 与工作区 B，各开一个会话并发送提示词 | 各会话独立流式输出，互不干扰 | 服务一次 |
| A3 | 单服务多工作区 | 在单服务内切换工作区 A 与工作区 B，分别打开会话与终端 | 两个工作区的会话与终端互不干扰；服务进程保持一个 | 服务一次 |
| A4 | Web 登录与会话 | 浏览器登录并新建会话 | Cookie 写入，会话出现在列表，消息可发送 | 服务一次 |
| A5 | 桌面连接 | 先启动服务，再启动桌面并绑定工作区 | 桌面列出服务端已有会话 | 服务一次加桌面一次 |
| A6 | IDE 启动服务 | 在未连接状态执行 `启动服务` | 服务启动并自动连接，状态栏显示在线 | 服务一次 |
| A7 | IDE 停止服务 | 执行 `停止服务` | 服务停止，桌面显示离线，草稿保留 | 服务一次 |
| A8 | 重复 IDE 工作区 | 对同一工作区再次执行启动脚本 | 启动器输出 warning 并继续启动；不同工作区可并行 | 桌面两次 |
| A9 | 端口冲突 | 占用 8444 后启动服务 | 命令非零退出并输出占用提示 | 服务一次 |
| A11 | 测试专用 Provider | 仅在设置 `ARKCODE_AGENTS_FAKE=1` 时启动服务，不配置真实 API key | 会话返回测试响应；未设置该变量时服务不注册该 Provider | 服务一次 |

## 13. 风险与待定项

| 风险 | 影响 | 建议默认值 |
|---|---|---|
| 旧运行时 SDK 行为差异 | 旧桌面的事件字段与工具行为在 1.8.0 下变化 | M0 已升级到 1.8.0 并完成构建；M2 跑桌面冒烟；M3 删除旧运行时 |
| 工作区状态路径仍有 `.pi-ark` 常量 | 会话与附件写到错误目录 | 全部改为 `workspaceStateDir()`；构建后扫描常量 |
| 适配映射仍有未列出的字段 | 桌面视图缺字段或渲染错误 | 以第 4 节映射表为基线；M2 逐项补齐 |
| 桌面缺少工具审批视图 | 审批请求只在 Web UI 可见 | M2 把审批转成 `notice`；后续里程碑视需要补桌面视图 |
| 设置迁移覆盖旧文件 | 旧桌面设置丢失 | 迁移前备份；迁移只在 `config.json` 缺失时执行 |
| 发布面板指向错误仓库 | 更新按钮下载错误产品 | M1 隐藏更新按钮；M4 接入 Ark Code 发布流程 |
| TLS 自签证书与浏览器信任 | 桌面 Node 客户端与浏览器拒绝连接 | 桌面适配层信任回环地址；文档给出浏览器信任步骤；非回环地址要求有效证书 |
| 链接 scheme 与工作区 id | 旧链接失效或指向错误工作区 | `agent://` 为公开形式；解析器兼容 `pi-ark://`；工作区 id 使用 FNV |
| 多 IDE 窗口与 running.json | 不同工作区并行时启动器记录重叠，状态显示过期 | 按工作区追加与清理记录；warning 不阻止启动 |
| 上游合入冲突 | pi-ark 新版本难以合并 | 保持文件结构；改动集中在服务与 Web 的 `arkcode.ts`；`UPSTREAM-pi-ark.md` 记录清单 |
| React 副本重复 | Web 包安装第二份 React 时出现 hook 运行时不一致 | M0 执行 `npm ls react` 并构建 Theia 前端；必要时把 Web 依赖安装到包内或使用独立安装目录 |
| 测试专用 Provider 泄漏到生产 | 生产服务暴露 fake 模型 | 只在 `ARKCODE_AGENTS_FAKE=1` 时加载；入口放在 `src/testing`；A11 验证未设置变量时不注册 |
| 重复 IDE 工作区并发写入 | 同一工作区被两个 IDE 窗口打开时可能同时写会话与文件，warning 不阻止 | 启动器输出 warning；文档说明该风险；M2 验证会话恢复 |
