# Ark Code 的内存优化与 Rust 迁移计划

## 目标与范围

[Fact] 用户报告 remote 的内存与 swap 占用接近 3 GB。现场采样覆盖 Agent Service 与 Theia 的进程树，实际读数见下文。{来源：2026-12-24 的调研请求与 Linux 采样}

[infer] 首要目标是降低用户在相同工作负载下承担的常驻开销与峰值开销，同时保留会话恢复和远程开发能力。{依据：用户同时关注本机与 remote 的资源消耗。}

[Fact] 当前桌面 IDE 通过 Theia Backend 连接独立的 Agent Service，Web UI 直接访问服务，双方分别使用自己的 Terminal 宿主。{来源：[总体架构](../spec/architecture.md)}

规划中的长期分工如下。

- TypeScript 负责用户界面与 pi SDK 的集成（模型、扩展、工具与 Agent 的业务流程）。
- Rust 优先承担有独立数据所有权的模块（历史存储、检索、PTY 宿主与远端进程管理）。
- 服务继续提供现有的 HTTP、SSE 与 WebSocket 接口。存储模块按需返回页面或摘要，避免跨语言接口传送完整的历史对象。
- 独立的进程负责需要隔离故障或独立退出的工作。进程内的模块先比较 Node-API 与 TypeScript 的实现成本。运行时同时保留原始数据的完整副本会降低迁移价值。

## 并行开发与验收

下表的编号标识工作范围。独立工作并行实施。共享文件的改动按依赖关系衔接，随后统一构建与回归。性能对照使用相同的负载并分别计入所有参与进程。发布和运行实例的变更遵循[开发与发布流程](../standard/README.md)。

| 工作范围 | 交付内容 | 验收条件与后续决策 | 当前进度 |
| --- | --- | --- | --- |
| P0 资源归属 | 在 Linux 上分别测量 Theia 与 Agent Service 的进程树；在服务内部按类别记录资源量 | 能区分宿主、外部进程与 swap；能够解释空闲后的保留量 | 已在 WSL 关联进程树与服务的认证诊断。工作区关闭后已完成长期空闲采样。现场的完整 IDE 同负载复测仍待进行 |
| P1 资源生命周期 | 限制 Terminal 的历史；让 Session 与 Subagent 的历史按需加载；限制慢连接的发送队列 | Terminal 的历史容量有上限，过期的偏移可以恢复；重复开关工作区后，活动对象与后台进程回到预期范围 | 已接入单次快照的文件读取、Subagent 摘要的增量复用、Session List 的目录清理、空闲运行时的容量管理与 MCP 回收。需要实时状态的订阅继续使用 SDK |
| P2 Rust 数据处理 | 使用相同输入比较 Rust 与优化后的 TypeScript；对持久化的 Session 先实现按页读取和检索原型 | 回放与消息标识一致；记录内存、CPU 和延迟；达到下文的采用条件后接入可切换的实现 | 可选的 Rust 路径支持共享分页索引、磁盘缓存与全文搜索的候选行筛选。默认使用 TypeScript。原始 JSONL 保留完整历史 |
| P3 Rust PTY Host | 以独立进程托管 PTY，批量传输输出，管理慢连接与退出；保留 `node-pty` 路径 | 验证连续输出、缩放、输入、重连、退出、工作区关闭以及宿主异常后的处理；计算整个进程树的开销 | IDE 和 Web 已接入可选的真实 Shell 宿主。Windows 与 WSL 通过重连与清理验证。真实 Bash 的输入 P95 增加，默认使用 `node-pty` |
| P4 轻量 remote 模式 | 先比较直接使用 Agent Service 和完整 Remote-SSH；需要时再实现按需启动的远端文件与终端服务 | Agent 工作流可以独立运行，打开完整编辑器时可恢复插件与 Language Server；比较空闲成本与首次启动延迟 | IDE 已增加隔离的轻量 SSH 窗口。打开完整编辑器时使用独立的 Remote-SSH。插件可以按需启动。完整连接下的空闲退出与复用仍需验证 |
| P5 核心迁移决策 | 评估保留 pi SDK 与重写 Agent 核心的长期成本；单独评估 Electron Renderer 的内存 | 先验证模型、工具、扩展、分支、Compaction 和更新兼容性，再决定扩大范围 | 已比较 Node-API 与独立进程。保留 pi SDK。已接入对话窗口化、图片与终端的资源回收、后台页面休眠和 Monaco 引用清理 |

## 联合验证

[Fact] 本轮使用 Windows x64 和本机 WSL Ubuntu x86_64。以下结果来自源码构建与隔离的测试环境。开发版的开关见[安装指南](../guides/install.md#源码版的-rust-查询实验)，可选组件的打包方式见[开发与发布流程](../standard/README.md#可选的-rust-组件)。{来源：`scripts/native-components.mjs` 与 `scripts/native-components.test.mjs`}

### 工作区的生命周期

[Fact] WSL 测试使用合成的工作区。每轮的 Session 数量为 `6`，终端数量为 `2`。测试执行单次预取并验证终端重连，随后移除工作区。服务的认证诊断与 Linux 的进程树采样相邻执行。表中的 Pss 包含服务及其所有子进程。所有采样的 SwapPss 均为零。{来源：`scripts/service-lifecycle-memory.mjs`，参数为 `--cycles 3 --sessions 6 --terminals 2 --idle-seconds 5,720,1800`}

| 采样点 | 进程数 | 进程树 Pss（MiB） |
| --- | ---: | ---: |
| 冷启动 | 1 | 144.79 |
| 首轮预取后 | 1 | 164.28 |
| 末轮重连后 | 3 | 171.70 |
| 移除工作区后经过 5 秒 | 1 | 169.46 |
| 移除工作区后经过 12 分钟 | 1 | 109.97 |
| 移除工作区后经过 30 分钟 | 1 | 110.88 |

[Fact] 修复前，移除工作区后仍保留的 Session List 文件摘要数量依次为 `6`、`12` 和 `18`。修复后，每轮移除工作区时，服务都释放了相关的运行时、终端和目录缓存。单次预取期间，运行时数量保持为零。{来源：`packages/agent-service/scripts/session-list-release.test.mjs` 与上述 WSL 测试}

[infer] 进程树的占用在工作区关闭后继续变化。对象的生命周期与系统回收内存的时间需要分别观察。此处的降幅描述同一版本的空闲变化。{依据：移除后的诊断计数及相邻采样的 Pss。}

### 检索与 Agent 核心的选择

[Fact] WSL 混合负载使用大小为 `16781254` 字节的会话，交替读取末页与查询来源。每轮请求数为 `25`，每种实现的重复次数为 `5`。下表列出各轮中位数，Rust 列包含额外进程。{来源：`scripts/session-source-memory.mjs --mixed`}

| 指标 | TypeScript | Rust |
| --- | ---: | ---: |
| 采样峰值 Pss（KiB） | 135396 | 124299 |
| GC 后的 Pss（KiB） | 135468 | 124583 |
| 一轮总耗时（ms） | 54.54 | 45.12 |

[Fact] 另一组稀疏搜索使用大小为 `13.5 MiB` 的文件。行数为 `12000`。列表已缓存，计时包含进程启动。SDK 的耗时中位数为 `31.4 ms`，Rust 的耗时中位数为 `12.0 ms`。一致性对照通过次数为 `44`。{来源：`scripts/session-search-parity.mjs --measure`}

[Fact] Node-API 的实验通过相同的 Rust 查询逻辑比较进程内调用与独立进程。每条路径都在独立的 Node 环境中执行。冷查询清空内存索引，热查询复用索引。计时排除启动与清空索引的时间。预热次数为 `3`，采样次数为 `21`。实验使用简化的传输层。{来源：`rust/session-napi/` 与 `scripts/session-napi-benchmark.mjs`，WSL Node.js v24.21.0}

| 查询路径 | 冷查询 P95（ms） | 热查询 P95（ms） | GC 后的合计 Pss（KiB） |
| --- | ---: | ---: | ---: |
| TypeScript | 15.874 | 0.957 | 148293 |
| 独立 Rust 进程 | 6.821 | 0.561 | 122588 |
| Node-API | 8.816 | 0.741 | 121045 |

[infer] 采用独立的可选 Rust 进程，并保留 pi SDK 对模型、工具与扩展的管理。Node-API 的同步扫描占用 Node 事件循环，且与服务共享故障范围。独立进程的冷查询与热查询 P95 在本次实验中均低于 Node-API。混合查询的采样峰值 Pss 降幅为 `8.20%`。默认路径的切换仍需完整适配器的跨平台 P95 与进程树对照。{依据：上表与下文的采用条件。}

### 真实终端

[Fact] WSL 使用相同的 `TerminalService` 运行交互式 Bash。每个 Shell 的输入探测次数为 `100`，输出大小为 `4194313` 字节。进程树包括 Node、所选的宿主与 Shell。目标采样间隔为 `5 ms`。每种组合的重复次数为 `5`。表中列出中位数。{来源：`scripts/pty-shell-memory.mjs --rounds 5`，使用含原生文件的服务暂存目录}

| 并发 Shell 数量 | 实现 | 峰值 Pss（KiB） | 回放后 Pss（KiB） | 输入 P95（ms） | 关闭耗时（ms） |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | node-pty | 60595 | 54351 | 0.329 | 1.262 |
| 1 | Rust | 62604 | 55864 | 0.513 | 13.397 |
| 4 | node-pty | 91390 | 71833 | 0.399 | 1.447 |
| 4 | Rust | 90821 | 73322 | 0.528 | 13.803 |

[infer] 保留 `node-pty` 作为默认实现。Rust 在并发场景的峰值略低，但回放后的保留量与输入 P95 均更高。终端宿主异常退出后，应检查原命令的执行情况再决定是否重试。{依据：上述真实终端对照与 `scripts/rust-pty-adapter.test.mjs` 的传输中断测试。}

### 界面与远端连接

[Fact] 在 Chromium 158 的合成会话中，对话轮次总数为 `1000`。滚动到顶部、中部和末尾时，挂载的轮次分别为 `9`、`13` 和 `7`。全选时视图恢复已加载的消息，选区清除后恢复窗口化。修复布局高度估算问题后，全选时原轮次的偏移变化为 `0.188 px`。{来源：实际 `ConversationView` 的 Chromium 测试与 `scripts/conversation-window.test.mjs`}

[Fact] 隔离的 Electron 窗口使用 Windows OpenSSH 连接 WSL 的临时 sshd。测试服务提供 HTTPS 登录与 WSS。验证内容覆盖 IPC 来源校验、Cookie 隔离、登录与退出后的转发清理。{来源：`packages/app-bar/src/electron-main/light-remote-contribution.ts` 的 Electron 42.3.0 集成验证与 `scripts/light-remote.test.mjs`}

[infer] 下一轮验收应使用完整 IDE 对比轻量窗口与 Remote-SSH，计入额外的 SSH 连接和打开 Editor 的时间。还需要在 macOS 上验证原生组件，并核对长期使用下的插件、Language Server 与文件监听器。{依据：当前验证使用独立的 Electron 窗口与本机 WSL。}

## 测量与优先级

### 现场采样

在 Linux 的服务用户下执行以下命令。命令以源码仓库的顶层目录为起点，也可以将 `scripts/ark_memory.py` 独立复制到远端。

```sh
python3 scripts/ark_memory.py
python3 scripts/ark_memory.py --help
vmstat 1 10
```

[Fact] 工具按同一用户的入口进程与后代进程取样，按 PID 去重并读取 `/proc/<pid>/smaps_rollup`。Theia 的入口路径也可匹配其他 Theia 应用。指定 PID 可以限制采样范围，多个 PID 以空格分隔。`unknown` 表示读数不可用，`partial` 表示汇总范围有缺失。输出使用角色标签，避免暴露命令行参数。{来源：`scripts/ark_memory.py`}

每轮记录主机环境、版本、工作区规模、Session 数量、Terminal 输出量和 MCP 配置。使用相同的项目与任务，依次记录以下场景。

| 场景 | 采样时机 | 重点 |
| --- | --- | --- |
| 启动 | 服务就绪后、连接工作区后 | 区分服务的基础开销与插件启动开销 |
| 编程 | 打开长会话、并发执行 Subagent、完成工具调用后 | 记录加载的历史规模与子进程变化 |
| Terminal | 持续输出、断线重连、关闭终端后 | 区分历史、发送队列与外部命令 |
| 空闲 | 关闭会话与终端后，分别在第 12 分钟和第 30 分钟采样 | 记录 Session 回收与 MCP 连接的退出时间 |
| 重复使用 | 重复同样的工作流，观察每轮空闲值 | 区分持续增长与分配器保留的内存 |

对 Linux 分列 Pss 与 SwapPss，使用 `vmstat` 后续采样行的 `si` 与 `so` 判断当前换页活动。RSS 用于观察单个进程的趋势。Windows 分列 Working Set 与 Private Commit。比较前后数据时保持主机和指标一致。

[Fact] 服务端按需返回进程内存与活动量的汇总，使用方式见[排查内存占用](../guides/install.md#排查内存占用)。{来源：`packages/agent-service/src/memory-diagnostics.ts`}

### Linux 的现场基准

[Fact] 在 2026-12-24 采集的旧版服务样本中，Agent Service 的版本为 `0.8.1`。下表记录两次独立采样，内存单位为 MiB。MCP 是进程树的子集。{来源：远端进程的 `smaps_rollup`、安装目录的版本信息与 `scripts/ark_memory.py`}

| UTC | Ark Code Pss | Ark Code SwapPss | Playwright 进程数 | Exa 进程数 | 内置 MCP Pss | 内置 MCP SwapPss |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 13:57:45 | 883.68 | 1184.45 | 8 | 8 | 121.80 | 548.27 |
| 14:06:39 | 1001.25 | 1267.99 | 12 | 12 | 232.53 | 755.85 |

[Fact] 早期样本中，相同工作目录的 Playwright 与 Exa 进程配对数量为 7。后期样本中，主机已用 swap 为 8190 MiB，可用 RAM 为 2060 MiB。{来源：远端进程工作目录的匿名分组与 `free -m`}

[Fact] 当前源码的模拟传输测试使用相同的工作目录和配置。并发 Session 数为 7 时，每个 MCP 服务器分别建立一条连接，关闭工作区时各自释放。{来源：`scripts/workspace-mcp-detach.test.mjs`、`patches/@earendil-works+pi-coding-agent+1.8.0.patch`}

### Agent Service 升级复测

[Fact] 在 2026-12-24 的远端采样中，服务进程树包含 Node.js 主进程及其后代，MCP 属于该范围。内存单位为 MiB。最后一行记录了采样器能识别的进程，采样器提示覆盖范围有缺失。{来源：远端 `arkcode status --json`、`scripts/ark_memory.py` 与 `/proc`}

| UTC | 服务版本 | 服务 Pss | 服务 SwapPss | Playwright 进程数 | Exa 进程数 | Ark Code Pss | Ark Code SwapPss |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 14:39:58 | `0.8.1` | 383.45 | 923.50 | 9 | 9 | 691.75 | 1460.57 |
| 14:45:00 | `0.8.8` | 525.89 | 0.00 | 1 | 1 | 915.80 | 447.39 |
| 14:45:38 | `0.8.8` | 532.52 | 0.00 | 1 | 1 | 919.67 | 446.35 |
| 14:53:02 | `0.8.8` | 236.40 | 232.11 | 1 | 1 | 622.53 | 705.87 |

[Fact] 在 14:45:38 相对于 14:39:58 的样本中，服务的 Pss 增加了 149.07 MiB，SwapPss 减少了 923.50 MiB。两者合计减少了 774.43 MiB。{来源：上表}

[infer] 将这组数据用于描述部署后的状态。重启释放了旧进程，各次采样时的并发 Session 数量仍待核对。后续应在相同工作目录和配置下记录活动期与空闲期的指标，以便区分重启与共享 MCP 连接各自带来的变化。{依据：部署过程包含服务重启，现场采样记录了进程数量。}

根据采样结果安排后续实现：

- Agent Service 的保留量占主导时，优先检查 `packages/agent-service/src/agents.ts` 的会话回收条件与 `subagent-store.ts` 的历史加载。对已持久化的历史建立可重建的索引，保留原始 JSONL 与分支关系。针对快照请求试验轻量读取，保留活动 Session 的实时数据源。
- Theia Backend 或 Plugin Host 占主导时，优先核对远端工作区的进程复用与关闭行为，并提前试验 P4。
- MCP、浏览器或 Language Server 占主导时，优先处理进程的共享、空闲退出与任务结束后的清理。
- 本地 Renderer 占主导时，独立测量会话视图、xterm 回滚区和隐藏页面的生命周期。

### 远端连接的进程归属

[Fact] 2026-12-25 14:06:47 UTC 的远端采样覆盖脚本列出的全部进程。插件宿主与 MCP 分别属于上级进程树。下表的合计只统计去重后的 PID。{来源：部署版本的 `scripts/ark_memory.py` 与 PID 的父子关系}

| 进程范围 | 进程数量 | Pss（MiB） | SwapPss（MiB） |
|---|---:|---:|---:|
| Theia 进程树 | 5 | 168.69 | 215.21 |
| 其中的插件宿主及其子进程 | 2 | 53.43 | 96.80 |
| Agent Service 进程树 | 4 | 454.74 | 141.90 |
| 其中的 MCP | 2 | 3.68 | 77.97 |
| 合计 | 9 | 623.43 | 357.11 |

[Fact] 本轮源码提供[轻量远端连接](../guides/install.md#轻量远端连接)。CLI 通过本机 OpenSSH 将现有 Web UI 的 HTTPS 端口转发到回环地址。完整 Remote-SSH 窗口继续使用 Theia，同一进程的后端页面在认证信息匹配时共用状态 SSE。{来源：`bin/arkcode.mjs` 与 `packages/agents/src/backend/agent-service/shared-status-events.ts`}

[infer] 这些数据用于定位进程开销。衡量轻量入口的节省量需要在同一并发负载下分别运行浏览器直连与完整 IDE，并统计 SSH 转发、浏览器和现有后台进程。{依据：当前现场数据来自已部署版本的一次采样。}

## Renderer 的非活动会话

[Fact] `AgentsClientStore` 保存可重新获取的非活动快照时，数量上限为 16，估算的容量上限为 16 MiB。界面状态和正在处理的会话单独管理。IndexedDB 的显示缓存按序列化后的字节数检查容量，同一会话的排队更新复用完成通知。{来源：`packages/agents/src/ui/client/agents-client.ts` 与 `session-cache.ts`}

[Fact] Windows 上的对照通过 Node.js v24.19.0 运行实际的 Store。合成会话数量为 64，每份正文含 524288 个非 ASCII 的 UTF-16 单元。对照模式保留已移出的序列化字符串。实验关闭持久缓存，使用独立进程，每种模式的重复次数为 3。{来源：`scripts/renderer-retention-benchmark.mjs`}

| 指标 | 模拟长期保留 | 当前实现 |
|---|---:|---:|
| 保留的快照数量 | 64 | 15 |
| GC 后的 heapUsed 与 external 增量之和的中位数（MiB） | 64.08 | 15.07 |

[infer] Store 的保留增量下降了 76.49%。实验覆盖了内存命中、重新获取快照与释放 Store。Electron 的进程级收益还取决于界面渲染与工作区数量。{依据：合成实验的测量范围。}

## Terminal 的首轮结果

[Fact] Windows x64 的隔离实验使用 Node.js v24.19.0 和编译后的 `LocalTerminalHost`。模拟的 PTY 按 4096 字节分块发送共 32 MiB 的 ASCII 文本，分块采用各自的字符串。每个阶段采样前执行 GC。{来源：2026-12-24 的改造前后实验}

| 进程 RSS（MiB） | 原实现 | 有容量上限的 TypeScript 实现 |
| --- | ---: | ---: |
| 空终端 | 39.39 | 39.50 |
| 输出结束 | 95.91 | 46.80 |
| Shell 退出 | 95.91 | 46.52 |
| 持有从起始位置请求的回放快照 | 130.43 | 48.64 |
| 关闭终端 | 98.31 | 44.64 |

[Fact] 新版的 `arrayBuffers` 在输出结束时增加 2 MiB，关闭终端后恢复到实验的基准值。原实现回放全部历史，新版回放保留的末尾，并通知客户端历史已截断。{来源：同一实验的偏移、数据与内存断言}

[infer] 本轮收益来自缩短历史保留范围。评估 Rust 时应将有相同容量上限的 TypeScript 实现作为基准。{依据：本轮改动同时改变了存储结构与回放范围。}

## Theia 后端的快照保留量

[Fact] `AgentsBackendService` 将首次回放交给 RPC 调用方。订阅表只保存解除订阅的函数。成功切换到其他目录时，后端解除原目录的订阅。工作区的 `LocalTerminalHost` 继续管理 PTY 与历史缓冲区。会话的 WebSocket 关闭或会话删除时，`SessionStream` 释放最后的快照。{来源：`packages/agents/src/backend/agents-backend-service.ts` 与 `agent-service/session-stream.ts`}

[Fact] Windows x64 的实验通过模拟 PTY 驱动实际的后端订阅和历史实现。终端数量为 8，每个终端填满 1048576 个非 ASCII 的 UTF-16 单元。对照模式通过订阅保留返回对象，模拟原有的引用关系。每种模式使用独立进程，重复次数为 3。下表记录订阅完成并执行 GC 后相对订阅前的增量中位数。{来源：Node.js v24.19.0 的 `scripts/theia-retention-benchmark.mjs`}

| 指标 | 模拟保留回放对象 | 保留解除订阅的函数 |
|---|---:|---:|
| heapUsed（KiB） | 0.56 | -3.15 |
| external（MiB） | 16.000 | 0.000 |
| arrayBuffers（MiB） | 0.000 | 0.000 |

[infer] 此样本中，每个满载终端在订阅后少保留约 2 MiB 的回放正文。Node.js 将主要变化计入 `external`。`arrayBuffers` 已包含在 `external` 内。进程的 RSS 与远端总量需要独立采样。{依据：相同的历史容量、快照的 WeakRef 检查与继续接收增量的测试。}

## Subagent 历史的保留量

[Fact] 在缺少可复用的磁盘索引时，`SubagentStore` 读取委派文件以建立摘要，并将中断的任务写回磁盘。列表与空闲压缩扫描通过摘要识别子会话。服务在打开会话时加载所属父会话的委派详情，随后在关闭工作区时释放缓存。{来源：`packages/agent-service/src/subagent-store.ts` 与 `packages/agent-service/src/agents.ts`}

[Fact] Windows x64 上的合成实验使用 Node.js v24.19.0。委派记录总数为 512，平均大小为 20.12 KiB，父会话数量为 64。每种模式分别启动独立的 Node.js 进程，重复次数为 3。下表列出 GC 后相对于空存储的 `heapUsed` 增量中位数。各模式都核对列表的任务来源。{来源：`scripts/subagent-history-benchmark.mjs`}

| 操作 | `heapUsed` 增量（MiB） | 常驻的完整记录数 | 写入比较缓存的条目数 |
| --- | ---: | ---: | ---: |
| 完整加载并查询来源 | 11.409 | 512 | 64 |
| 使用摘要查询来源 | 0.382 | 0 | 0 |
| 使用摘要后打开子会话 | 0.673 | 8 | 8 |
| 按需加载后释放工作区 | 0.039 | 0 | 0 |

[infer] 摘要模式将本次存储实验中的堆增量降低了约 96.7%。实际收益取决于访问过的父会话所占比例。首次扫描仍需解析原始文件，后续还要测量首次打开详情的耗时与服务进程树的峰值。{依据：实验测量的是请求结束后的存储对象保留量。}

## 已关闭 Session 的链接分页

[Fact] `SessionReader` 优先使用打开的 Session 所持有的管理器。对于已关闭且大小达到 256 KiB 的 v3 文件，服务分块扫描 JSONL，记录条目的标识、分支关系、显示数量与字节位置，再按需读取目标消息。读取旧格式、遇到超过 8 MiB 的物理行或检测到读取期间文件变化时，服务改用 SDK 的完整读取路径。{来源：`packages/agent-service/src/session-reader.ts` 与 `packages/agent-service/src/session-file-index.ts`}

[Fact] 每个 `SessionReader` 可保留最近使用的文件索引，保留时长为 30 秒。缓存的记录数量上限为 8192，标识与名称合计占用的 UTF-16 单元数量上限为 524288。超出上限的索引供本次请求使用。每次请求重新打开文件并核对文件身份、大小及时间戳。活动 Session 的管理器接管查询时、关闭工作区时以及服务退出时，服务清理缓存。{来源：`session-file-index.ts`、`session-reader.ts` 与 `agents.ts`}

[Fact] 合成会话的大小为 31.86 MiB，消息数量为 4000。实验通过 `read_link` 的读取逻辑获取活动分支的末条消息并校验标识、正文与分页总量。下表记录各路径在独立进程中首次读取的中位数。{来源：`scripts/session-read-benchmark.mjs` 与本机 WSL 的 `/proc/<pid>/smaps_rollup` 采样}

| 环境与指标 | 整份读取 | 按索引读取 |
| --- | ---: | ---: |
| Windows x64 峰值 RSS（MiB） | 212.97 | 145.73 |
| Windows x64 峰值 RSS 的增量（MiB） | 90.21 | 22.64 |
| Windows x64 耗时（ms） | 48.55 | 49.85 |
| WSL2 Ubuntu x86_64 采样峰值 Pss（MiB） | 226.07 | 159.92 |
| WSL2 Ubuntu x86_64 峰值 RSS（MiB） | 228.84 | 162.65 |

[Fact] Windows 使用 Node.js v24.19.0，每种路径的独立进程数为 3。RSS 增量按各次实验相对于读取前的进程峰值分别计算，再取中位数。WSL2 使用 Ubuntu 26.04 与 Node.js v24.21.0，每种路径的独立进程数为 5，Pss 的实际采样间隔中位数为 5.10 ms。{来源：本机的基准输出与 WSL 采样报告}

[infer] 在上述合成负载中，TypeScript 的索引读取将 Windows 的进程峰值 RSS 降低了 31.6%，将 Linux 的采样峰值 Pss 降低了 29.3%。远端的整体变化仍取决于活动会话与并发读取的规模。{依据：实验覆盖独立 Node.js 进程的关闭状态会话读取，采样也可能遗漏短时峰值。}

## 已连接 Session 的显示缓存

[Fact] 最后的客户端断开时，服务会释放当前 Session 的显示消息与问题分组。已有的空闲扫描每隔 60 秒执行。若会话空闲达到 60 秒，且运行状态和待处理工作允许清理，服务可在连接仍有效时释放显示缓存。服务在客户端断开后检查会话的可恢复性。常规的空闲回收和超出容量时的回收分别采用对应的时长配置。{来源：`packages/agent-service/src/agents.ts`}

[Fact] Windows x64 上的 Node.js v24.19.0 实验保持 SDK 的历史数据和客户端的发送位置。已连接的空闲 Session 数量为 8，每个 Session 的消息数量为 2000。模拟空闲扫描后，缓存的显示消息数量从 16000 降至零。实验逐项核对 SDK 条目、客户端发送位置和按需重建结果。下表记录独立进程内执行 GC 后的 `heapUsed` 中位数，重复次数为 3。{来源：`scripts/session-display-benchmark.mjs`}

| 测量时机 | `heapUsed`（MiB） |
| --- | ---: |
| 已加载 SDK 历史 | 45.69 |
| 生成显示缓存后 | 47.98 |
| 空闲扫描后 | 45.34 |

[Fact] 在各次实验内分别计算显示缓存回收前后的堆占用下降量，下降量的中位数为 2.64 MiB。实验使用模拟的客户端与真实的 `SessionManager`。{来源：同一实验的输出}

## 慢连接的出站积压

[Fact] 服务检查每条连接的待发字节数和下一帧的编码大小。WebSocket 的常规积压上限为 16 MiB，SSE 为 1 MiB。空队列可接收超大帧。WebSocket 在发送该帧期间为常规增量保留原有的空间。超过上限时，服务结束对应连接，其他客户端继续接收消息。{来源：`packages/agent-service/src/outbound-flow.ts`}

[Fact] 本机测试覆盖了超大快照后的增量、慢连接与正常连接并存、心跳和 SSE 资源释放。Web Terminal 的模拟客户端在积压中断之后按累计偏移恢复了输出。{来源：`packages/agent-service/scripts/outbound-flow.test.mjs` 与 `scripts/terminal-reconnect.test.mjs`}

## Rust 的试验结果

[Fact] Windows x64 上的 Terminal 微基准采用 32 MiB 的 ASCII 输入，使用相同的 UTF-16 回放容量。预热轮数为 5，正式采样轮数为 21。下表列出耗时的中位数。{来源：`scripts/terminal-history-benchmark.mjs` 与 `rust/terminal-history/examples/benchmark.rs`，Node.js v24.19.0 与 Rust 1.100.1 release}

| 操作 | TypeScript / Node.js | Rust |
| --- | ---: | ---: |
| 累计写入（ms） | 1.859 | 1.203 |
| 回放窗口（ms） | 0.206 | 0.224 |

[infer] 继续使用现有的 TypeScript 回放实现。此处分别测试了 JavaScript 字符串与 Rust 的 UTF-16 数组；产品集成还需计入数据转换和通信成本。{依据：写入与回放的耗时变化方向不同，容量上限相同。}

[Fact] `rust/session-pages` 使用稀疏的字节偏移索引与固定大小的扫描缓冲区，从原始 JSONL 中按行数和字节数读取完整的物理行。调用方负责检测等长改写并使索引失效。{来源：`rust/session-pages/src/lib.rs`}

### 已保存的消息来源查询

[Fact] `rust/session-pages/examples/source_status.rs` 按行读取 pi v3 JSONL，保留分支关系和条目位置。原型用所有有效的非文件头条目计算消息标识，按指定的 `leafEntryId` 核对来源，再判断该分支是否仍在活动路径中。遇到旧格式、重复标识、循环引用、超过 8 MiB 的记录或检测到文件变化时，程序返回非零退出码。{来源：Rust 示例与 `packages/agent-service/src/session-reader.ts`}

[Fact] 合成的分支查询与 `SessionReader.memorySourceStatus()` 的对照次数为 32，结果全部一致，涵盖 `active`、`historical` 与 `missing`。测试同时覆盖 Unicode 会话标识、跨分支引用、空白行、损坏的 JSON 行与缺失的行末换行符。原型对 v2 样本返回非零退出码。{来源：`scripts/session-source-parity.mjs`}

[Fact] 2026-12-24 的 Windows x64 延迟实验使用 Node.js v24.19.0 和 Rust release 构建。合成的消息正文为 8192 字节，查询从活动分支的末尾指向中间的消息。各路径预热次数为 3，正式测量次数为 21，交替执行。SDK 路径包含关闭状态的 Session 文件定位；Rust 路径直接接收文件路径，耗时包含每次 `execFile` 的进程启动与退出。下表按最近秩报告耗时，单位为 ms。{来源：本机的合成会话实验与上述查询实现}

| JSONL 大小 | SDK P50 | SDK P95 | Rust P50 | Rust P95 |
| --- | ---: | ---: | ---: | ---: |
| 65.45 KiB | 0.741 | 1.098 | 18.641 | 26.961 |
| 16.00 MiB | 23.336 | 46.201 | 26.119 | 30.858 |

[infer] 逐次启动 Rust 程序的方案会增加小文件查询的耗时，因此下一轮实验复用查询进程。{依据：Rust 在大文件上的 P95 降低了约 33.2%，小文件的 P95 从 1.098 ms 增至 26.961 ms。}

### 常驻查询进程与索引复用

[Fact] Rust 示例的 `--worker` 模式通过标准输入和标准输出交换 JSONL，保留最近查询的文件索引。请求可通过 `{"clear":true}` 主动清理索引。示例在查询前后核对文件信息；如果改写保留了相同的文件信息，调用方需要主动清理索引。{来源：`rust/session-pages/examples/source_status.rs`}

[Fact] Windows x64 上的实验使用 Node.js v24.19.0 与 Rust release 构建。各路径预热次数为 3，正式测量次数为 21，交替执行。Node.js 的耗时包含文件定位；Rust 接收文件路径，耗时包含 IPC。计时从查询开始，到取得结果结束，进程启动和主动清理在计时前完成。小文件使用 SDK，较大文件使用 TypeScript 或 Rust 索引。{来源：`scripts/session-source-worker.mjs`}

| 会话大小 | 查询路径 | P50（ms） | P95（ms） |
| --- | --- | ---: | ---: |
| 65.33 KiB | Node.js SDK | 0.611 | 0.820 |
| 65.33 KiB | Rust 重建索引 | 0.212 | 0.282 |
| 65.33 KiB | Rust 复用索引 | 0.140 | 0.238 |
| 16.00 MiB | TypeScript 重建索引 | 14.638 | 18.342 |
| 16.00 MiB | TypeScript 复用索引 | 0.805 | 1.299 |
| 16.00 MiB | Rust 重建索引 | 8.618 | 10.094 |
| 16.00 MiB | Rust 复用索引 | 0.196 | 0.301 |

[infer] 此轮实验适合比较索引复用和逐次启动的开销。评估服务中的实际收益时，需要让两种实现使用同样的文件定位路径。{依据：上表的 Rust 查询直接接收文件路径。}

### 源码模式的端到端对照

[Fact] 源码版可选择 Rust 执行 `SessionReader.memorySourceStatus()` 的分支查询。启用步骤见[安装指南](../guides/install.md#源码版的-rust-查询实验)。该路径适用于已关闭的 Session，文件大小至少为 256 KiB，记忆来源包含有效的消息标识与分支锚点。打开的 Session 使用当前管理器，链接正文与图片仍通过 TypeScript 读取。{来源：`packages/agent-service/src/session-reader.ts`}

[Fact] 适配器按需启动 `source_status --worker`。进程正在处理查询时，额外的请求走 TypeScript 路径。查询超时为 5 秒，空闲退出时间为 30 秒。服务在查询前后核对文件信息，关闭工作区时结束查询进程。Rust 保留最近查询的索引，缓存的条目数量上限为 8192，标识的 UTF-16 单元数量上限为 524288。索引构建时还会检查元数据的估算大小，超过 16 MiB 时转交 TypeScript。该估算范围为条目和标识，实际的进程占用还包括缓冲区与分配器开销。{来源：`packages/agent-service/src/rust-session-source.ts` 与 `rust/session-pages/examples/source_status.rs`}

[Fact] Windows x64 上的 Node.js v24.19.0 使用同一份约 16 MiB 的 v3 会话。两种实现通过 `SessionReader` 定位文件。Rust 路径包括进程通信和文件信息检查。首个请求与重新启动进程的场景包含启动时间。对照脚本核对 Rust 的原始响应，验证了追加后分支变化、旧格式回退和查询进程退出。{来源：`scripts/session-source-integrated.mjs`}

| 场景 | 样本数量 | TypeScript（ms） | Rust 辅助查询（ms） |
| --- | ---: | ---: | ---: |
| 首个请求 | 1 | 25.439 | 29.667 |
| 重建索引及重新启动 Rust 进程，P50 | 5 | 13.409 | 20.867 |
| 复用索引，P50 | 21 | 0.554 | 0.442 |
| 复用索引，P95 | 21 | 0.873 | 0.692 |

[Fact] Windows 上的独立内存实验交替启动新的 Node 进程，每种实现重复次数为 5。每轮执行查询的次数为 25，随后执行 GC，并对本轮启动的进程进行采样。Rust 路径每轮均确认了查询进程的实际响应与缓存复用。下表对每轮的进程读数求和后取中位数，单位为 MiB。{来源：2026-12-24 UTC 的本机合成会话实验，Windows `Get-Process` 与 `process.memoryUsage()`}

| 指标 | TypeScript | Node 与 Rust 合计 | 其中 Rust 进程 |
| --- | ---: | ---: | ---: |
| Working Set | 138.65 | 125.25 | 5.04 |
| Private Bytes | 163.53 | 162.88 | 1.23 |

[infer] 保留 TypeScript 作为默认实现，并继续通过源码模式做 Rust 实验。复用索引的端到端 P95 降低了约 20.7%，低于采用目标的 30%。重新启动 Rust 进程时，查询的 P50 增加了 7.458 ms。Windows 的 Working Set 包含共享页。Linux 的对照使用下文的 Pss。{依据：上述端到端实验与下文的采用条件。}

### Linux 的查询进程树

[Fact] WSL Ubuntu x86_64 运行 Node.js v24.21.0 与 Rust 1.101.0 的 release 构建。相同的 v3 文件包含 16781254 字节。每种模式交替启动独立进程，重复次数为 5，每轮通过 `SessionReader.memorySourceStatus()` 查询 25 次。采样程序从 Rust 进程报告 PID 开始，将同一轮采样中的 Node 与 Rust 的 Pss 相加。每次查询都核对 Rust 的实际返回值。{来源：`scripts/session-source-memory.mjs`}

| Pss 的中位数（MiB） | TypeScript | Node 与 Rust 合计 |
|---|---:|---:|
| 查询前执行 GC 后 | 118.87 | 118.80 |
| 查询期间的采样峰值 | 129.31 | 120.21 |
| 查询完成且执行 GC 后，索引仍可复用 | 129.52 | 120.21 |

[Fact] 复用期间 Rust 进程自身的 Pss 中位数为 1.12 MiB。各次采样的 SwapPss 均为零。采样的目标间隔为 5 ms，观察到的最大间隔为 5.98 ms。查询期的采样在显式 GC 前结束。独立的延迟实验中，冷索引的 P50 从 15.552 ms 降至 6.984 ms，复用索引的 P95 从 1.002 ms 降至 0.918 ms。{来源：`scripts/session-source-memory.mjs` 与 `scripts/session-source-integrated.mjs`}

[infer] Rust 辅助路径将合计采样峰值 Pss 降低了 7.04%，将复用索引时的 P95 降低了 8.38%。短时峰值可能出现在采样间隔内。当前结果支持保留源码实验开关。{依据：同一负载的采样与下文的采用条件。}

### 分页与来源查询的共享索引

[Fact] `source_status --worker` 对普通的 v3 消息返回按文件顺序排列的元数据（条目标识、父条目标识、字节位置、长度与显示数量）。TypeScript 根据分支顺序读取目标正文，并核对文件与条目身份。适配器对索引响应设置 1 MiB 的上限。扩展后的索引还支持部分元数据与 Compaction 条目。遇到无法投影的记录、无效范围或旧格式时，服务使用兼容路径。{来源：`source_status/projection.rs`、`rust-session-source.ts` 与 `session-file-index.ts`}

[Fact] 下表列出分页操作的 P50，单位为 ms。对照程序核对了 Rust 响应、进程复用和 Node 实际读取的范围。首次读取测试页时，TypeScript 的 FileHandle 读取量为 16767411 字节，Rust 辅助路径上 Node 的 FileHandle 读取量为 29314 字节。Rust 进程自身也需要扫描源文件。{来源：`scripts/session-index-integrated.mjs`}

| 条件 | Windows TypeScript | Windows Rust 辅助 | WSL TypeScript | WSL Rust 辅助 |
|---|---:|---:|---:|---:|
| Node 已有元数据 | 0.797 | 0.812 | 1.123 | 1.134 |
| 重建 Node 元数据，Rust 索引命中 | 12.858 | 2.510 | 14.935 | 3.294 |
| 重建 Node 元数据并启动新进程 | 12.496 | 24.226 | 14.056 | 10.582 |

[Fact] WSL 的混合实验交替读取末页并查询来源。每轮读取末页的次数为 13，来源查询次数为 12。每种模式的重复次数为 5。Rust 辅助模式每轮只请求一次索引，其后复用同一进程。下表记录合计 Pss 的中位数，单位为 MiB。SwapPss 的中位数均为零。{来源：`scripts/session-source-memory.mjs --mixed` 与默认模式}

| 负载 | TypeScript 采样峰值 | Rust 辅助采样峰值 | TypeScript 在 GC 后 | Rust 辅助在 GC 后 |
|---|---:|---:|---:|---:|
| 混合 | 133.09 | 121.27 | 133.38 | 121.39 |
| 来源查询 | 129.75 | 120.33 | 129.79 | 120.58 |

[infer] 共享索引主要缩短了 Node 重建元数据时的等待时间。Windows 上的新进程启动成本抵消了冷查询的收益。混合负载的采样峰值 Pss 降低了 8.88%，保留源码模式的实验开关。{依据：上述分页延迟与混合负载的进程树测量。}

### Rust PTY Host 的生命周期

[Fact] `rust/pty-host` 使用 `portable-pty` 启动固定的测试程序。Windows 11 x64 上的测试通过 ConPTY 写入包含中文的输入，核对带有进程标识的转换结果，并将终端尺寸从 `80×24` 调整为 `100×32`。正常退出时的状态码为 `17`，主动停止时为 `1`。Windows 的尺寸查询读取后端在调整成功后记录的尺寸。{来源：`rust/pty-host/src/main.rs` 与 `rust/pty-host/tests/lifecycle.rs`}

[Fact] `--serve` 模式启动固定的 `--protocol-fixture`。宿主通过标准输入与标准输出交换 JSONL。输入帧上限为 64 KiB。客户端使用 `input` 和 `resize` 控制 PTY，使用 `read` 按累计的 UTF-16 偏移获取输出。等待时间的上限为 1000 ms。独立的读取线程持续接收 PTY 的输出。历史容量为 1048576 个 UTF-16 单元。客户端恢复读取时，过期偏移会得到 `historyStart`。宿主在收齐末尾输出后返回 `exitCode`。控制流收到 EOF 或 `stop` 时，宿主回收测试进程。{来源：`rust/pty-host/src/protocol.rs`、`rust/pty-host/src/terminal.rs` 与 `scripts/pty-host-protocol.mjs`}

[Fact] Linux 的对照使用同一个固定程序。基准路径运行 Node 与 `node-pty`，并使用 Agent Service 的 `TerminalHistory`。实验路径运行 Node 与独立的 Rust 宿主。采样范围包含各自的测试子进程。每种模式交替运行，重复次数为 5。终端尺寸为 `80×24`。客户端发出 `burst` 后暂停读取 600 ms，然后从偏移零读取完整窗口。每轮回放的内容一致，累计偏移为 1400034，保留窗口的起点为 351458。{来源：WSL Ubuntu x86_64 的 `scripts/pty-host-memory.mjs`}

| 进程树 Pss 的中位数（MiB） | node-pty | Rust 宿主 |
|---|---:|---:|
| PTY 启动并执行 GC 后 | 32.57 | 31.29 |
| 输出与回放期间的采样峰值 | 46.04 | 43.54 |
| 释放回放并执行 GC 后 | 44.63 | 41.12 |

[infer] 使用 Rust 宿主时，采样峰值 Pss 降低了 5.44%，回放后的保留量降低了 7.87%。采样间隔约为 5 ms。峰值包含回放校验的成本。该实验覆盖同一宿主内的断续读取。跨宿主的恢复和进程异常终止需要单独验证。产品继续使用 `node-pty`。{依据：上述固定程序的单终端实验与下文的采用条件。}

### 共享 PTY 宿主

[Fact] `--multi` 模式按工作区与终端标识选择独立的 PTY。宿主可同时维护的终端数量上限为 16。工作区关闭时，宿主回收所属的测试进程。控制管道关闭时，宿主回收所有测试进程。Windows 和 Linux 的测试均覆盖了跨工作区的同名终端与清理行为。{来源：`rust/pty-host/src/protocol.rs` 与 `scripts/pty-host-multi.mjs`}

[Fact] WSL 的并发实验使用相同的固定测试程序。工作区数量为 2，并发终端数量为 4。每种模式交替运行，重复次数为 5。所有回放内容与偏移一致。下表记录进程树 Pss 的中位数，单位为 MiB。{来源：`scripts/pty-host-memory.mjs --multi`}

| 测量时点 | node-pty | 共享 Rust 宿主 |
|---|---:|---:|
| 终端启动后 | 33.43 | 32.71 |
| 输出与等待期间的采样中位数 | 49.60 | 41.13 |
| 输出与回放期间的采样峰值 | 60.12 | 59.18 |
| 释放回放并执行 GC 后 | 54.23 | 55.13 |

[infer] 共享宿主降低了输出期间的采样中位数，峰值降低了 1.58%，GC 后的保留量增加了 0.90 MiB。默认终端继续使用 `node-pty`。{依据：上述并发负载的进程树成本。}

### 验证入口

在 `app/` 中执行以下命令。Rust 工具链用于对照实验与原生组件的可选构建。常规服务构建继续使用现有流程。

```sh
npm run build:agent-service
npm run build:app-bar
npm run build:editor-app
npm run build:agents
npm run build:agents-web
npx --no-install theia build --mode development
node --test packages/agents/test/*.test.mjs packages/agents-web/test/*.test.mjs scripts/renderer-*.test.mjs scripts/theia-*.test.mjs
node --test scripts/editor-resources.test.mjs scripts/workspace-dormancy.test.mjs scripts/light-remote.test.mjs scripts/conversation-window.test.mjs scripts/ui-retention.test.mjs
node scripts/renderer-retention-benchmark.mjs
node scripts/theia-retention-benchmark.mjs
python -B scripts/test_ark_memory.py
cargo test --offline --manifest-path rust/terminal-history/Cargo.toml
node scripts/terminal-history-parity.mjs
node scripts/terminal-history-benchmark.mjs
node scripts/subagent-history-benchmark.mjs
cargo fetch --locked --manifest-path rust/session-pages/Cargo.toml
cargo test --offline --locked --all-targets --manifest-path rust/session-pages/Cargo.toml
cargo build --offline --locked --release --manifest-path rust/session-pages/Cargo.toml --example source_status --example session_search
node scripts/session-source-parity.mjs
node scripts/session-source-worker.mjs
node scripts/session-search-parity.mjs --measure
node scripts/session-source-integrated.mjs
node scripts/session-index-integrated.mjs
node scripts/session-read-benchmark.mjs
node scripts/session-display-benchmark.mjs
cargo fetch --locked --manifest-path rust/pty-host/Cargo.toml
cargo test --offline --locked --manifest-path rust/pty-host/Cargo.toml
cargo build --offline --locked --release --manifest-path rust/pty-host/Cargo.toml
node scripts/pty-host-protocol.mjs
node scripts/pty-host-multi.mjs
node scripts/pty-host-shell.mjs
node --test scripts/mcp-idle.test.mjs scripts/service-lifecycle-memory.test.mjs scripts/rust-pty-adapter.test.mjs
node --test packages/agent-service/scripts/*.test.mjs scripts/remote-agents.test.mjs scripts/workspace-mcp-detach.test.mjs scripts/terminal-history.test.mjs scripts/terminal-reconnect.test.mjs scripts/service-command-wrappers.test.mjs
```

[Fact] Windows x64 的首轮验证中，Node.js 的终端测试通过数为 15，Python 的模拟采样测试通过数为 4，Rust 的单元测试通过数为 7。跨语言测试逐次比较了回放请求（总数为 1844），所有结果一致。{来源：上述测试命令；Node.js v24.19.0、Python 3.12.10、Rust 1.100.1}

[Fact] 在源码模式的 Rust 查询接入后，服务的类型检查和构建通过。Node.js 的回归测试通过数为 135，`rust/session-pages` 的测试通过数为 21，`rust/pty-host` 的测试通过数为 2。消息来源对照次数为 32，v2 样本按预期进入兼容处理流程。{来源：Windows x64 上的 Node.js 测试、Cargo 的 `--all-targets` 测试与上述对照脚本}

[Fact] 增加 Theia 的回归测试后，Windows 的 Node.js 回归测试通过数为 145，Python 的测试通过数为 5。Windows 与 Linux 各自通过了 Rust PTY 的测试（通过数为 7）和独立协议测试（通过数为 3）。{来源：上述命令与 Theia 的开发构建}

[Fact] 在接入真实 Shell 之前的回归中，Windows 的服务与 CLI 测试通过数为 168，IDE 测试通过数为 155，Python 测试通过数为 5，Rust 测试通过数为 44。Windows 与 Linux 均通过了独立的 PTY 协议测试和共享索引的端到端对照。CLI 使用模拟 SSH 进程验证，并通过本地 OpenSSH 的离线参数解析。{来源：上述命令与 `ssh -G -F none`}

在 Linux 上完成上述构建后，使用以下命令测量进程树。采样需要访问测试进程的 `/proc/<pid>/smaps_rollup`。PTY 的对照还需要 Linux 的 `node-pty` 原生模块。

```sh
node scripts/session-source-memory.mjs
node scripts/session-source-memory.mjs --mixed
node scripts/pty-host-memory.mjs
node scripts/pty-host-memory.mjs --multi
```

### Rust 的采用条件

以下是工程目标。采用决策以同负载的现场数据为依据。

- 兼容性：使用相同的输入序列核对累计偏移、截断位置、输出顺序、Unicode 边界和异常处理。Session 的试验还要核对历史分支、消息标识、取消与恢复。
- 收益：同机重复测量，记录中位数与峰值。候选方案应令目标进程树的峰值 Pss 至少降低 20%，或在内存持平时将目标操作的 P95 延迟至少降低 30%。其他关键操作的 P95 延迟增幅上限设为 10%。进程间通信、数据转换和新增进程的成本计入测量。
- 发布：接入产品之前完成 Windows、macOS 与实际 remote 平台的构建和冒烟验证，明确归档内容与依赖版本。采用可切换的入口，先在开发快照验证。
- 回退：原型保持独立。接入后的 Rust 模块遇到加载或兼容性问题时切回 TypeScript。PTY 宿主的切换对新建终端生效，已有终端由原宿主维持到退出。存储试验保留原始文件，并允许重建索引。回退版本按[开发与发布流程](../standard/README.md)执行，已经移出回放窗口的内容需要从用户保存的日志中读取。
