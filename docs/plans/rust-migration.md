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

## 阶段与验收

下表记录执行顺序和交付条件。阶段编号表示工作范围，P0 的现场采样与 P1 的开发可以并行。各阶段都以源码验证、现场验证和发布分别记录进度。

| 阶段 | 交付内容 | 验收条件与后续决策 | 当前进度 |
| --- | --- | --- | --- |
| P0 资源归属 | 在 Linux 上分别测量 Theia 与 Agent Service 的进程树；在服务内部按类别记录资源量 | 能区分宿主、外部进程与 swap；能够解释空闲后的保留量 | 已测量旧版 remote 服务；服务内部的汇总接口已通过本机验证，待部署后复测 |
| P1 资源生命周期 | 限制 Terminal 的历史；让 Session 与 Subagent 的历史按需加载；限制慢连接的发送队列 | Terminal 的历史容量有上限，过期的偏移可以恢复；重复开关工作区后，活动对象与后台进程回到预期范围 | 已完成 Terminal 的历史限制、Subagent 调用回收、工作区历史缓存释放和会话列表优化。按需加载历史与发送队列仍待实施 |
| P2 Rust 数据处理 | 使用相同输入比较 Rust 与优化后的 TypeScript；对持久化的 Session 先实现按页读取和检索原型 | 回放与消息标识一致；记录内存、CPU 和延迟；达到下文的采用条件后接入可切换的实现 | 已完成 Terminal 的微基准测试与 `rust/session-pages` 的物理行分页原型，产品使用 TypeScript。Session 分支与检索的集成仍待实施 |
| P3 Rust PTY Host | 以独立进程托管 PTY，批量传输输出，管理慢连接与退出；保留 `node-pty` 路径 | 验证连续输出、缩放、输入、重连、退出、工作区关闭以及宿主异常后的处理；计算整个进程树的开销 | 待 P0 与 P2 的数据 |
| P4 轻量 remote 模式 | 先比较直接使用 Agent Service 和完整 Remote-SSH；需要时再实现按需启动的远端文件与终端服务 | Agent 工作流可以独立运行，打开完整编辑器时可恢复插件与 Language Server；比较空闲成本与首次启动延迟 | 已取得 Theia 的基准，先验证 MCP 共享后的占用 |
| P5 核心迁移决策 | 评估保留 pi SDK 与重写 Agent 核心的长期成本；单独评估 Electron Renderer 的内存 | 先验证模型、工具、扩展、分支、Compaction 和更新兼容性，再决定扩大范围 | 待前序阶段验收 |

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

[infer] 现场复测优先验证共享 MCP 连接的版本。应记录活跃的工作目录和配置种类，分别统计活动期与空闲期的进程数量，比较相同工作负载下的 Pss 与 SwapPss。{依据：同一工作目录出现多组同类进程，且服务版本早于仓库中引入共享机制的改动。}

根据采样结果安排后续实现：

- Agent Service 的保留量占主导时，优先检查 `packages/agent-service/src/agents.ts` 的会话回收条件与 `subagent-store.ts` 的历史加载。对已持久化的历史建立可重建的索引，保留原始 JSONL 与分支关系。针对快照请求试验轻量读取，保留活动 Session 的实时数据源。
- Theia Backend 或 Plugin Host 占主导时，优先核对远端工作区的进程复用与关闭行为，并提前试验 P4。
- MCP、浏览器或 Language Server 占主导时，优先处理进程的共享、空闲退出与任务结束后的清理。
- 本地 Renderer 占主导时，独立测量会话视图、xterm 回滚区和隐藏页面的生命周期。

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

## Rust 的试验结果

[Fact] Windows x64 上的 Terminal 微基准采用 32 MiB 的 ASCII 输入，使用相同的 UTF-16 回放容量。预热轮数为 5，正式采样轮数为 21。下表列出耗时的中位数。{来源：`scripts/terminal-history-benchmark.mjs` 与 `rust/terminal-history/examples/benchmark.rs`，Node.js v24.19.0 与 Rust 1.100.1 release}

| 操作 | TypeScript / Node.js | Rust |
| --- | ---: | ---: |
| 累计写入（ms） | 1.859 | 1.203 |
| 回放窗口（ms） | 0.206 | 0.224 |

[infer] 继续使用现有的 TypeScript 回放实现。此处分别测试了 JavaScript 字符串与 Rust 的 UTF-16 数组；产品集成还需计入数据转换和通信成本。{依据：写入与回放的耗时变化方向不同，容量上限相同。}

[Fact] `rust/session-pages` 使用稀疏的字节偏移索引与固定大小的扫描缓冲区，从原始 JSONL 中按行数和字节数读取完整的物理行。调用方负责检测等长改写并使索引失效。{来源：`rust/session-pages/src/lib.rs`}

下一步应在合成的分支会话上对照 pi SDK。先处理无效行、消息标识与分支选择，再验证并发追加和索引失效。物理行号与界面上的消息序号需要分别维护。

### 验证入口

在 `app/` 中执行以下命令。Rust 工具链用于独立原型，产品的构建继续使用现有流程。

```sh
npm run build:agent-service
npm run build:agents
node --test scripts/terminal-history.test.mjs scripts/terminal-reconnect.test.mjs
python -B scripts/test_ark_memory.py
cargo test --offline --manifest-path rust/terminal-history/Cargo.toml
node scripts/terminal-history-parity.mjs
node scripts/terminal-history-benchmark.mjs
cargo test --offline --manifest-path rust/session-pages/Cargo.toml
node --test scripts/workspace-mcp-detach.test.mjs packages/agent-service/scripts/agent-resources.test.mjs packages/agent-service/scripts/memory-diagnostics.test.mjs packages/agent-service/scripts/subagent-*.test.mjs
```

[Fact] Windows x64 的首轮验证中，Node.js 的终端测试通过数为 15，Python 的模拟采样测试通过数为 4，Rust 的单元测试通过数为 7。跨语言测试逐次比较了回放请求（总数为 1844），所有结果一致。{来源：上述测试命令；Node.js v24.19.0、Python 3.12.10、Rust 1.100.1}

### Rust 的采用条件

以下是计划采用的工程目标，阶段评审根据现场的基准重新确认。

- 兼容性：使用相同的输入序列核对累计偏移、截断位置、输出顺序、Unicode 边界和异常处理。Session 的试验还要核对历史分支、消息标识、取消与恢复。
- 收益：同机重复测量，记录中位数与峰值。候选方案应令目标进程树的峰值 Pss 至少降低 20%，或在内存持平时将目标操作的 P95 延迟至少降低 30%。其他关键操作的 P95 延迟增幅上限设为 10%。进程间通信、数据转换和新增进程的成本计入测量。
- 发布：接入产品之前完成 Windows、macOS 与实际 remote 平台的构建和冒烟验证，明确归档内容与依赖版本。采用可切换的入口，先在开发快照验证。
- 回退：原型保持独立。接入后的 Rust 模块遇到加载或兼容性问题时切回 TypeScript。PTY 宿主的切换对新建终端生效，已有终端由原宿主维持到退出。存储试验保留原始文件，并允许重建索引。回退版本按[开发与发布流程](../standard/README.md)执行，已经移出回放窗口的内容需要从用户保存的日志中读取。
