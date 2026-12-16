# Ark Code IDE 与 Web 的 Agent 界面对照

> **历史资料（2026-12-13）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../standard/README.md)为准。

## 1. 范围与方法

本文对照 Ark Code IDE 的 Agent 界面（`app/packages/agents/src`）与 Web Agent 界面（`app/packages/agents-web/src`），整理 IDE 相对 Web 落后的能力，并给出按用户价值排序的实施建议。

读取的输入如下。

- [`service-capabilities.md`](parity-2026-12-13/service-capabilities.md)：agent-service 能力清单，包含 SV-01 到 SV-55 共 55 条能力、121 条 HTTP 与 WebSocket 路由、快照字段与偏好键。
- [`web-features.md`](parity-2026-12-13/web-features.md)：Web UI 清单，包含 WEB-01 到 WEB-257 共 257 项能力，覆盖 12 个域。
- [`ide-features.md`](parity-2026-12-13/ide-features.md)：IDE 清单，包含 IDE-01 到 IDE-161 共 161 项能力、被丢弃的快照字段、转发帧与没有 IDE 客户端的服务路由。

代码基线取 Web 清单记录的 `app` 仓库提交 `35c22c7 0.5.0`，IDE 锚点取自同一工作区快照，本文写作日期为 2026-12-13。

为确认关键差异，本文复核了以下源码：`agents/src/backend/agent-service/session-stream.ts`、`agents/src/backend/agent-service/service-client.ts`、`agents/src/ui/client/agents-client.ts`、`agents/src/ui/conversation/question-card.tsx`、`agents/src/ui/conversation/conversation-view.tsx`、`agents/src/ui/conversation/composer.tsx`、`agents/src/ui/session-list.tsx`、`agents/src/ui/settings/sections.tsx`、`agents-web/src/components/Chat.tsx`、`agents-web/src/components/BackgroundQuestions.tsx`、`agents-web/src/components/ToolApprovalCard.tsx`、`agents-web/src/components/Memory.tsx`。

计数口径如下。

- Web 项数按 [`web-features.md`](parity-2026-12-13/web-features.md) 第 14 节的 ID 区间统计，12 个域依次对应清单第 1 节到第 12 节。
- IDE 项数按 [`ide-features.md`](parity-2026-12-13/ide-features.md) 末尾的领域统计表取值。
- 服务端能力数按 SV 的主消费界面归类，跨域能力只计一次；例如 SV-50 计入会话信息，SV-25 计入会话列表，SV-19 计入会话列表。
- Web 与 IDE 的能力粒度不同，Web 清单把同一交互拆成更多条目；项数用于观察覆盖范围，不能当作质量评分。

本次没有执行构建、测试、运行时界面操作与截图核对，也没有重新审计 agent-service 源码；服务端结论来自 [`service-capabilities.md`](parity-2026-12-13/service-capabilities.md)，IDE 与 Web 结论来自各自清单并抽样复核。

输入清单与源码有一处出入：[`service-capabilities.md`](parity-2026-12-13/service-capabilities.md) 的出站帧列表没有 `approvals` 与 `questions` 两条顶层帧。审批请求只随 `snapshot` 的 `approvals` 字段到达；IDE 的 Store 有 `questions` 帧处理器，服务端没有对应发送点。本文按源码记录，并在第 6 节展开。

## 2. 结论摘要

IDE 的会话消费能力接近 Web，在 Agent 配置、审批、记忆与维护这些工作面上明显落后。

按三份清单的统计，Web 有 257 项能力，IDE 有 161 项，IDE 比 Web 少 96 项；导航与状态域 IDE 比 Web 多 3 项，其余 11 个域的 IDE 项数都不高于 Web。

服务端有 55 条能力和 121 条路由，IDE 客户端调用 55 条路由（53 条 REST 与 2 条 WebSocket），其余 66 条路由没有 IDE 调用点。

本文整理出 37 条差异，其中 P0 级 9 条、P1 级 9 条、P2 级 19 条。

P0 差异里，会中断当前会话的是删除命令审批；Memory 与设置、维护、Notebook 这些整块工作面在 IDE 内没有入口，用户必须切换到 Web UI 或命令行。

- 删除命令审批：agent 在等待批准时暂停，IDE 只显示前往 Web UI 的提示文本；IDE 没有批准与拒绝命令，会话列表也没有审批等待徽标。
- Memory 工作面：IDE 没有 Memory 页面、条目管理、提议审阅、设置与导出；`memory_propose` 的结果只作为普通工具结果出现，用户无法在 IDE 内完成 agent 请求的复核动作。
- 其余 P0：项目规范、会话自动化、模型预设编辑、审批设置、Provider 插件与实例、组件维护与 Notebook 都没有 IDE 入口。

第二层差异是用户已经提到的后台问题与会话信息。后台问题没有独立的待办面板，会话信息面板缺少缓存保留、模型预设、模型速度与活动状态；这两组问题不影响会话继续，用户需要回到 Web 补充信息或操作。

设置域的差距最大，Web 有 42 项，IDE 有 16 项。

IDE 也有明确领先的能力：会话多选与批量操作、拖拽入组、行内 Pin 与归档快捷按钮、会话链接对话框、消息视图渲染缓存、会话通知列表、助手错误中的 Provider settings 入口、桌面端粘贴路由与激活聚焦。第 5 节逐项给出锚点。

12 个域里没有完全一致的域：7 个域判定为 IDE 落后，5 个域判定为双向差异。

## 3. 按域能力矩阵

| 域 | 服务端能力数 | Web 项数 | IDE 项数 | 结论 |
| --- | --- | --- | --- | --- |
| 会话列表与分组 | 6 | 24 | 19 | 双向差异 |
| 会话信息 | 11 | 19 | 13 | IDE 落后 |
| 消息渲染 | 3 | 34 | 23 | 双向差异 |
| 问题与审批 | 5 | 16 | 10 | IDE 落后 |
| 子代理 | 2 | 12 | 8 | IDE 落后 |
| Composer | 1 | 30 | 21 | IDE 落后 |
| 设置 | 13 | 42 | 16 | IDE 落后 |
| 记忆 | 1 | 16 | 2 | IDE 落后 |
| 导航与状态 | 1 | 21 | 24 | 双向差异 |
| 工作区与文件 | 7 | 15 | 8 | 双向差异 |
| 终端 | 1 | 16 | 13 | 双向差异 |
| 组件维护与版本 | 4 | 12 | 4 | IDE 落后 |
| 合计 | 55 | 257 | 161 | — |

结论的判定标准如下。

- 一致：两侧的能力集合与交互语义对齐。
- IDE 落后：Web 有 IDE 没有的用户可见能力，且没有等价替代。
- IDE 领先：IDE 有 Web 没有的用户可见能力。
- 双向差异：两侧各有对方没有的能力，或者同一能力在不同平台上承担方式不同。

服务端能力按主消费界面归类，因此单个域的 Web 与 IDE 项数不受服务端数量约束；服务端数量用于说明该域有多少能力需要协议或接口支撑。

## 4. 差异清单

优先级规则如下。

- P0：当前 agent 运行被阻塞，或者一项完整工作流在 IDE 内没有入口，用户必须转到 Web UI 或命令行完成。
- P1：一项用户可见能力在现有界面内缺失，当前会话仍可继续。
- P2：能力已经存在，细节、布局、反馈或交互方式与 Web 不同。

| 编号 | 级别 | 域 | 差异 | Web 锚点 | IDE 锚点 | 服务端锚点 | 差异后果 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| G-01 | P0 | 问题与审批 | 待审批的删除命令没有卡片，没有批准与拒绝命令，只生成前往 Web 的提示文本 | WEB-90、WEB-91、WEB-92、WEB-93、WEB-05（`ToolApprovalCard.tsx:6-24`、`Chat.tsx:902-912`、`Chat.tsx:1268`、`Chat.tsx:910`、`SessionList.tsx:33-39`） | IDE-64、IDE-65（`session-stream.ts:242`、`agents-api.ts:29`） | SV-16、SV-17（`agents.ts:1566`、`index.ts:537`） | bash 删除命令等待审批时 agent 暂停；用户只能在 Web UI 批准或拒绝，会话列表也不显示审批等待状态 |
| G-02 | P0 | 记忆 | 没有 Memory 页面、条目编辑、提议审阅、设置与导出 | WEB-71、WEB-178、WEB-179、WEB-183、WEB-186、WEB-189、WEB-190（`Chat.tsx:122-137`、`Memory.tsx:179-187`、`Memory.tsx:204-213`、`Memory.tsx:12-44`、`MemoryProposalReview.tsx:78-109`、`Memory.tsx:233-238`、`MemorySettings.tsx:8-13`） | IDE-111、IDE-112（`settings-types.ts:5`、`agents-client.ts:115`） | SV-40（`memory-routes.ts:27`、`workspace-memory.ts:409`） | `memory_propose` 结果只作为普通工具结果展示；用户无法复核或确认提议，无法维护条目与工作区覆盖，只能打开 Web |
| G-03 | P0 | 设置 | 设置页没有项目规范分区，缺少 system 与 message 模式、追加文本、文件摘要与注入预览 | WEB-153（`Settings.tsx:751`、`ProjectInstructionsSettings.tsx:35-55`） | IDE-98（`sections.tsx:244`） | SV-41（`index.ts:362`、`project-instructions.ts:44`） | 用户无法在 IDE 设置页切换注入方式或追加项目规范，也无法预览注入结果，只能打开 Web 设置 |
| G-04 | P0 | 设置 | 没有会话自动化设置，缺少 utility model、自动标题、自动分组、空闲压缩与时间阈值 | WEB-154、WEB-155（`Settings.tsx:752`、`SessionAutomationSettings.tsx:123-143`、`SessionAutomationSettings.tsx:68-102`） | IDE-95（`settings-dialog.tsx:35`） | SV-48（`session-automation-settings.ts:16`、`session-automation-settings.ts:26`） | 自动命名、自动分组与空闲压缩只能在 Web 配置，IDE 用户无法调整 |
| G-05 | P0 | 设置 | 没有模型预设编辑器，缺少预设、tier、描述、模型、thinking level 与默认预设 | WEB-148、WEB-149（`Settings.tsx:676-679`、`ModelPresetSettings.tsx:106-151`、`ModelPresetSettings.tsx:159-177`） | IDE-95（`settings-dialog.tsx:35`） | SV-46（`model-presets.ts:101`、`index.ts:371`） | 用户无法在 IDE 内创建或修改 preset，委派使用的 tier 配置只能回 Web 维护 |
| G-06 | P0 | 设置 | 设置页没有全局审批模式、工作区继承与覆盖、deny 文案编辑 | WEB-157、WEB-158（`Settings.tsx:765`、`ApprovalSettings.tsx:111-137`、`ApprovalSettings.tsx:33-39`） | IDE-95（`settings-dialog.tsx:35`） | SV-47（`approval-settings.ts:72`） | 删除命令审批策略只能在 Web 修改；IDE 即使补上审批卡，也没有策略配置入口 |
| G-07 | P0 | 设置 | 没有 Provider 插件列表、插件重载、自定义 Provider 实例的创建与删除 | WEB-142、WEB-143（`Settings.tsx:667`、`Settings.tsx:783`、`Settings.tsx:341-357`） | IDE-102（`sections.tsx:493`） | SV-45（`settings.ts:119`、`index.ts:333`） | 使用插件 Provider 的用户必须在 Web 创建实例，IDE 只能使用已经存在的实例 |
| G-08 | P0 | 组件维护与版本 | 没有组件版本、兼容性、任务、更新、回滚与 SSE 事件，只有版本不兼容面板 | WEB-171、WEB-173、WEB-174（`Settings.tsx:687-721`、`Settings.tsx:58-68`、`Settings.tsx:192-208`） | IDE-160、IDE-158（`agents-app-v2.tsx:409`、`agents-app-v2.tsx:405`） | SV-51、SV-54（`components.ts:70`、`index.ts:271`） | 服务与 Web 组件的更新只能在 Web 维护页或命令行完成，IDE 不能发起或观察任务 |
| G-09 | P0 | 工作区与文件 | 没有 Notebook 页面、自动保存与选区存入 Memory 的入口 | WEB-228、WEB-229（`Notebook.tsx:20-41`、`Notebook.tsx:62-74`） | IDE-144（`ui/index.ts:1`） | SV-36（`workspace-notebook.ts:12`、`index.ts:448`） | 工作区 notebook 只能在 Web 读写，IDE 无法把会话或终端里的片段保存到 notebook |
| G-10 | P1 | 问题与审批 | 后台问题没有 composer 上方的折叠面板、开放数量、首题预览与 Close all，卡片仍在工具调用位置 | WEB-85、WEB-86、WEB-87、WEB-88、WEB-89（`Chat.tsx:1267`、`BackgroundQuestions.tsx:8`、`BackgroundQuestions.tsx:22`、`BackgroundQuestions.tsx:24-26`、`conversation.ts:36-38`） | IDE-57、IDE-58（`question-card.tsx:52`、`question-card.tsx:47`） | SV-14（`agents.ts:1565`、`agents.ts:939`） | 后台问题散落在长会话里，用户需要回滚查找；关闭多个问题要逐张卡片操作；`question_background` 的卡片仍嵌在会话流里 |
| G-11 | P1 | 会话信息 | 会话信息面板没有 cache retention 的值、来源与 short 与 long 切换 | WEB-29、WEB-150（`Chat.tsx:875-876`、`Settings.tsx:680-684`） | IDE-23（`conversation-view.tsx:434`） | SV-50（`cache-retention.ts:26`、`agents.ts:1560`） | 用户无法在 IDE 内查看或改变会话缓存策略；Web 中设置的会话覆盖在 IDE 中不可见，用户无法判断会话使用覆盖还是全局默认 |
| G-12 | P1 | 会话信息 | 会话信息面板没有模型预设下拉框，`model-presets` 帧也被忽略 | WEB-30（`Chat.tsx:877-890`、`Chat.tsx:686`） | IDE-23（`conversation-view.tsx:434`、`session-stream.ts:233`） | SV-22、SV-46（`agents.ts:503`、`model-presets.ts:101`） | Web 中固定在某个 preset 的会话，IDE 只显示解析后的模型；用户无法在 IDE 内切换 preset |
| G-13 | P1 | 会话信息 | 没有 TTFT、输出 token 速度、请求次数与模型输入输出耗时 | WEB-31、WEB-32（`Chat.tsx:240-243`、`Chat.tsx:245-250`） | IDE-23（`conversation-view.tsx:434`） | SV-10（`agents.ts:1356`、`model-speed.ts:15`） | 用户无法区分模型等待与工具等待，长响应没有速度反馈 |
| G-14 | P1 | 会话信息 | 没有压缩与重载的活动行，缺少 running、done、error 状态、detail 与耗时 | WEB-40（`Chat.tsx:252-261`、`Chat.tsx:1263`） | IDE-21（`conversation-view.tsx:361`） | SV-12（`agents.ts:1563`、`session-activity.ts:5`） | 压缩上下文期间只有 Working 状态，用户看不到阶段、耗时与完成结果 |
| G-15 | P1 | 子代理 | 子代理工具行只显示标题、状态与跳转，不渲染任务结果、错误与截断提示 | WEB-98（`Chat.tsx:305-309`、`Chat.tsx:353`） | IDE-47（`tool-call.tsx:107`） | SV-21（`subagents.ts:422`、`agents.ts:1143`） | 父会话中的 `subagent` 工具结果仍是 `subagentResult` JSON 文本，用户需要展开原始 JSON 阅读结果 |
| G-16 | P1 | 消息渲染 | `instructions` 消息没有独立卡片、字符数与折叠，分段也不把项目指令当作独立段 | WEB-69（`Chat.tsx:362-366`、`Chat.tsx:376`） | IDE-33、IDE-42（`message.tsx:164`、`conversation-segments.ts:76`） | SV-41（`project-instructions.ts:44`） | 注入的项目规范以普通消息正文出现，长规范占用会话空间，用户无法区分它与真实内容 |
| G-17 | P1 | 消息渲染 | 只有内联代码中的保守路径可点击，缺少正文裸路径识别、批量解析、IndexedDB 缓存与可见性延迟扫描 | WEB-49、WEB-50、WEB-51、WEB-52、WEB-53、WEB-54（`Markdown.tsx:46-48`、`file-links.ts:23-50`、`file-links.ts:110-130`、`file-link-dom.ts:205-227`、`file-link-dom.ts:17-33`） | IDE-51（`markdown.tsx:152`） | SV-34（`file-links.ts:17`、`index.ts:410`） | 消息正文里的文件路径大多不可点击，用户需要复制后到 Theia 中打开 |
| G-18 | P1 | Composer | 没有 `/reload` 内置命令与会话资源重载入口，Skills 的 Refresh 只重新列出 | WEB-122（`Chat.tsx:1177-1199`） | IDE-83、IDE-108（`composer.tsx:201`、`sections.tsx:1000`） | `POST /api/workspaces/:id/sessions/:sessionId/reload`（`index.ts:496`），并涉及 SV-37、SV-38、SV-39 | 安装或启停 skill、extension、MCP 后，IDE 内已打开的会话无法重新加载资源，只能新开会话或重启客户端 |
| G-19 | P2 | 导航与状态 | 未读位置只保存在内存，没有按工作区持久化已读 revision | WEB-21（`session-status.ts:6-24`） | IDE-06（`session-list.tsx:63`、`agents-client.ts:448`） | SV-24（`agents.ts:380`） | 重启 IDE 后所有已读会话重新显示未读点，用户需要再次逐条查看 |
| G-20 | P2 | 导航与状态 | 没有运行会话预取与 IndexedDB 快照缓存，切换会话依赖现场快照 | WEB-201、WEB-202、WEB-203（`App.tsx:183-201`、`session-cache.ts:4-6`、`Chat.tsx:490-501`） | IDE-119、IDE-130（`agents-app-v2.tsx:78`、`agents-backend-service.ts:607`） | SV-01（`agents.ts:671`、`agents.ts:680`） | 重启或重新连接后没有缓存内容可读，切换会话要等待新快照 |
| G-21 | P2 | 会话列表与分组 | 分组分区没有上移与下移，分组顺序固定 | WEB-14（`SessionList.tsx:111`） | IDE-05（`session-list.tsx:41`） | SV-25（`session-metadata.ts:105`、`index.ts:465`） | 用户无法调整分组顺序，常用分组不能置顶 |
| G-22 | P2 | Composer | 没有 `/autoname` 内置命令，也没有手动触发自动命名的入口 | WEB-123（`Chat.tsx:1200-1216`） | IDE-09（`session-list.tsx:227`） | SV-28（`agents.ts:419`、`index.ts:470`） | 用户只能等待自动命名或手动输入标题 |
| G-23 | P2 | Composer | `/compact` 只匹配完整文本，不能携带追加说明 | WEB-121（`slash-commands.ts:13-25`、`Chat.tsx:1222-1230`） | IDE-27（`composer.tsx:374`） | `compact` 命令（`index.ts:534`） | 用户无法给压缩附加保留重点或摘要要求 |
| G-24 | P2 | Composer | 队列没有 Scheduling 与 Failed 乐观占位，只显示权威 `queue-state` | WEB-129、WEB-212（`Chat.tsx:915-919`、`Chat.tsx:1231-1249`） | IDE-89（`composer-queue.tsx:15`） | SV-11（`agents.ts:1562`、`index.ts:474`） | 运行中发送的消息在权威队列到达前没有反馈，用户可能重复发送 |
| G-25 | P2 | Composer | 附件预览只显示文件图标，图片附件没有缩略图 | WEB-110（`Chat.tsx:1272`、`Chat.tsx:997-1000`） | IDE-81（`composer.tsx:477`） | `prompt` 命令的 `attachments`（`index.ts:531`） | 用户无法在发送前确认图片内容 |
| G-26 | P2 | 子代理 | 一次 `subagent` 调用的多个任务没有拆成多张卡，只显示第一个任务标题 | WEB-95（`Chat.tsx:390-396`、`subagent-view.ts:45-50`） | IDE-47（`tool-call.tsx:107`） | SV-20（`agents.ts:1556`、`subagent-types.ts:44`） | 多任务委派时其余任务在父会话中不可见 |
| G-27 | P2 | 子代理 | 子任务列表没有每秒刷新的运行时钟与固定开始时刻 | WEB-97（`Chat.tsx:273-286`、`subagent-view.ts:74-80`） | IDE-67（`subagent-badge.tsx:80`） | SV-20（`subagent-types.ts:26`） | 用户只能看到最近更新时间，无法判断任务已经运行多久 |
| G-28 | P2 | 子代理 | 父代理条没有父会话状态点，也没有定位到父请求具体消息的链接 | WEB-41、WEB-104（`Chat.tsx:844-845`、`subagent-view.ts:7-11`） | IDE-32、IDE-70（`conversation-view.tsx:406`） | SV-20（`subagent-types.ts:43`） | 用户看不到父会话正在运行还是出错，只能跳到父会话开头 |
| G-29 | P2 | 消息渲染 | steering 用户消息没有 Steering 标记，分段不把它并入当前回复段 | WEB-65、WEB-55（`Chat.tsx:410`、`conversation.ts:83-129`） | IDE-33、IDE-42（`message.tsx:164`、`conversation-segments.ts:76`） | SV-01（`session-display.ts:41`） | steering 消息被当作新的用户轮次，回复分段与 Web 不同 |
| G-30 | P2 | 消息渲染 | 没有粘性用户消息条，上滚后看不到当前问题 | WEB-72（`Chat.tsx:930-960`） | IDE-53（`conversation-view.tsx:192`） | SV-01（`agents.ts:671`） | 长回复滚动后失去问题上下文，用户需要回滚确认 |
| G-31 | P2 | 消息渲染 | MCP 工具名与 codemode 嵌套调用没有归一标签，工具名直接显示 `mcp__server__tool` | WEB-61、WEB-62（`conversation.ts:21-34`、`conversation.ts:12-14`） | IDE-45（`tool-call.tsx:64`） | SV-08（`agents.ts:145`、`agents.ts:147`） | MCP 工具名与嵌套工具名直接暴露给用户，工具标签与 Web 不一致 |
| G-32 | P2 | 设置 | MCP 分区没有 playwright 高级能力开关、浏览器运行时状态与安装入口 | WEB-163、WEB-164、WEB-165（`McpSettings.tsx:179-233`、`McpSettings.tsx:235-250`、`McpSettings.tsx:252-266`） | IDE-109（`sections.tsx:1092`） | SV-39（`index.ts:397`、`index.ts:403`） | 用户无法在 IDE 内切换高级能力或安装 Chromium，只能打开 Web |
| G-33 | P2 | 设置 | 只有系统提示追加文本编辑，没有完整系统提示预览与替换文件路径 | WEB-152（`Settings.tsx:747-749`、`Settings.tsx:538-543`） | IDE-98（`sections.tsx:244`） | SV-41（`index.ts:355`） | 用户只能编辑追加文本，看不到最终注入内容 |
| G-34 | P2 | 会话信息 | 复制的会话链接不携带 leafEntryId 与 message，历史分支链接打开当前分支 | WEB-34（`Chat.tsx:1258`、`permalinks.ts:36-46`） | IDE-24（`conversation-view.tsx:445`、`markdown.tsx:63`） | SV-05（`index.ts:530`、`session-display.ts:36`） | 用户从历史分支复制的链接回到当前分支，分享的上下文丢失 |
| G-35 | P2 | 工作区与文件 | 界面没有工作区添加、重命名、排序与移除，IDE 依赖当前文件夹绑定 | WEB-215、WEB-216、WEB-217、WEB-218、WEB-219、WEB-220（`WorkspaceList.tsx:20-52`、`AddWorkspaceDialog.tsx:14-44`） | IDE-137、IDE-138（`agents-backend-service.ts:113`、`agents-app-v2.tsx:285`） | SV-29、SV-30（`workspaces.ts:63`、`workspaces.ts:125`） | 用户不能在 IDE 管理工作区列表；切换工作区需要打开另一个文件夹 |
| G-36 | P2 | 终端 | 终端标签只有连接状态，没有最近客户端消息、Retry 与操作通知条 | WEB-235、WEB-242（`Terminal.tsx:196-198`、`Terminal.tsx:74-79`） | IDE-149（`terminal-page.tsx:27`） | SV-35（`terminal.ts:44`、`terminal.ts:65`） | 连接失败时用户只能看到标签状态，排查信息不足 |
| G-37 | P2 | 终端 | 工具栏只有原生 title，没有可聚焦、可 Esc 关闭的提示气泡 | WEB-236（`TerminalTooltip.tsx:6-101`） | IDE-154（`terminal-page.tsx:510`） | SV-35（`terminal.ts:65`） | 按键与按钮说明难以发现，键盘用户缺少提示 |

### G-01 删除命令审批

当前状态：服务端把待审批请求放在快照的 `approvals` 字段，IDE 在 `toAgentSnapshot` 中把该字段解构为 `_approvals`，只为每个新的 `approvalId` 生成一条 `notice`，文本包含工具名、命令与 Web UI 地址，命令清单里没有 `approve-tool` 与 `deny-tool`。

后果是删除命令一旦命中审批规则，agent 运行暂停，用户在 IDE 内没有任何继续手段；会话列表的状态映射也丢掉了 `waitingForApproval`，用户只能从提示文本判断哪个会话被阻塞。

建议做法：在 `ToolCallRow` 的父级工具调用位置渲染审批卡，按 `anchorToolCallId` 归位，显示命令、命中的模式与子代理会话标题，卡片提供 Approve 与 Deny 两个动作，Deny 允许填写原因；同时在会话头显示审批等待状态，在会话列表增加审批等待徽标，并移除要求用户前往 Web 的提示文本。

### G-02 Memory 工作面

当前状态：IDE 的设置分区只有 Models & providers、Agent behavior、Skills、MCP 与 Extensions；Store 的全局状态没有 workspace memory 与项目记忆字段；`memory_propose` 的工具结果按普通结果渲染，没有 Review memory 动作。

后果是 agent 在会话中提出记忆建议后，用户无法在 IDE 内查看提议、比较重复条目、确认或放弃；Memory 条目、导出、工作区覆盖与主动提示设置都没有入口。

建议做法：新增 Memory 页面与设置分区，复用服务端的 `GET /api/workspaces/:id/memory`、提议确认与放弃、条目增删改查、导出与设置路由；在 `memory_propose` 成功结果上增加 Review memory 按钮，打开对应提议；处理 409 版本冲突与来源缺失提示。

### G-03 项目规范设置

当前状态：Web 设置页有项目规范分区，可选择把项目规范放入系统提示或作为隐藏消息，列出检测到的文件与字符数，并预览注入文本；IDE 的 Agent behavior 分区只有系统提示追加、消息投递模式、压缩与重试开关、会话显示设置。

后果是 IDE 用户无法在设置页切换注入方式或追加文本，也无法预览注入结果，只能在会话消息中看到注入文本。

建议做法：在 IDE 设置页新增项目规范分区，读取 `GET /api/settings/project-instructions` 的文件摘要与预览，保存 `PUT` 的模式与追加文本；保留现有系统提示编辑，两者分开展示。

### G-04 会话自动化设置

当前状态：服务端提供 `sessionAutomation` 的 utility model、自动标题、自动分组、空闲压缩与两个时间阈值；Web 有完整表单与时间校验；IDE 设置页没有对应分区。

后果是自动命名、自动分组与空闲压缩只能在 Web 配置，IDE 用户无法调整，也无法为命名与分组选择更便宜的 utility model。

建议做法：在 IDE 设置页新增会话自动化分区，复用 `GET` 与 `PUT /api/settings/session-automation`，保留 5 到 1440 分钟的校验与开始时间小于上限的约束，选择模型时复用现有模型目录。

### G-05 模型预设编辑器

当前状态：Web 的模型预设编辑器支持预设新增、改名、删除、默认预设，以及每个 tier 的名称、给 Agent 的描述、模型与 thinking level；IDE 的设置页没有预设分区，只支持会话模型与 thinking level 的直接选择。

后果是用户无法在 IDE 内创建或修改 preset，subagent 委派使用的 tier 配置只能在 Web 维护。

建议做法：在 IDE 设置页新增模型预设分区，复用 `PUT /api/settings/model-presets`，保存前校验预设名、至少一个 tier、tier 名唯一、描述非空、模型支持所选 thinking level；与会话信息面板的预设下拉共享同一份目录。

### G-06 删除命令审批设置

当前状态：服务端有全局审批模式 `on`、`off`、`deny`，工作区可以继承或覆盖，`deny` 模式有独立拒绝文案；Web 有全局与工作区两套表单；IDE 没有审批设置分区。

后果是用户无法在 IDE 中切换 Ask for approval、Allow 与 Auto-deny，也无法编辑模型收到的拒绝说明；工作区覆盖在 IDE 中不可见。

建议做法：在 IDE 设置页新增审批分区，先显示全局模式与 deny 文案，再按当前工作区显示继承或覆盖；保存 `PUT /api/settings/approvals` 与 `PUT /api/workspaces/:id/approvals`；审批卡与设置共享同一份模式说明。

### G-07 Provider 插件与实例

当前状态：IDE 的 Models & providers 分区可以选择内置 Provider、保存 API key、断开凭据、刷新模型目录与设置模型可见性；没有插件列表、插件重载、自定义 Provider 实例的创建与删除。

后果是使用 Provider 插件的用户必须在 Web 创建实例，IDE 只能使用已经存在的实例；插件升级后也无法在 IDE 内重载。

建议做法：在 IDE 设置页增加 Provider 插件区，列出插件与诊断，提供重载；增加实例创建与删除对话框，创建时选择插件、填写名称与 API key；创建后选中新 Provider 并刷新模型目录。

### G-08 组件维护与更新

当前状态：Web 维护页显示 agent-service 与 agents-web 的版本、接口版本、当前与上一版本目录、channel 与兼容徽标，提供更新、回滚、任务状态与 SSE 事件；IDE 只有版本不兼容面板与服务状态菜单，`/api/components/*` 在 IDE 客户端没有调用点。

后果是服务与 Web 组件的更新只能在 Web 维护页或命令行完成，IDE 用户无法发起、观察或回滚任务。

建议做法：在 IDE 设置页增加维护分区，读取 `GET /api/components` 与 `/api/settings/release`，订阅 `components-changed` 与 `job-changed`，提供更新、回滚与任务日志入口；IDE 自身更新仍由桌面启动器负责，两者在文案上分开。

### G-09 Notebook

当前状态：服务端提供工作区 notebook 的读写，Web 有 Notebook 页面、300 毫秒防抖自动保存、保存状态与选区存入 Memory；IDE 的界面层没有 notebook 组件或入口。

后果是工作区 notebook 只能在 Web 读写，IDE 无法把会话片段或终端输出保存到 notebook。

建议做法：在 IDE 增加 Notebook 页面或侧栏入口，复用 `GET` 与 `PUT /api/workspaces/:id/notebook`，保留 Loading、Saving、Saved、Save failed 状态；选区存入 Memory 与 G-02 一起实现。

### G-10 后台问题的待办呈现

当前状态：IDE 把快照的 `backgroundQuestions` 合并进 `questions`，按 `mode` 在工具调用位置渲染同一张问题卡，副标题为 Answer when you have time；`waitingForAnswer` 只统计阻塞式问题，后台问题不会把会话标为等待。

后果是后台问题不会浮到会话顶部，也不会出现在 composer 附近；长会话中用户需要回滚到工具调用位置才能发现；多个后台问题只能逐个卡片关闭。

建议做法：保留工具调用位置的卡片，同时在 composer 上方增加折叠面板，显示开放数量、首题 header 或问题文本与 token，提供 Close all；渲染、分段与工具折叠逻辑统一过滤 `question_background`；面板与卡片共用同一份 `answerQuestion` 与 `dismissQuestion` 处理。

### G-11 会话缓存保留

当前状态：服务端快照包含 `cacheRetention` 的 `value` 与 `source`，IDE 丢弃该字段；会话信息面板只列创建时间、更新时间、消息数、上下文、输入总量、输出总量与成本；命令清单没有 `set-cache-retention`。

后果是用户在 Web 设置的会话级缓存覆盖在 IDE 中不可见，也无法切换 short 与 long；IDE 没有位置显示该覆盖，用户无法判断会话使用覆盖还是全局默认。

建议做法：在会话信息面板增加 Cache retention 行，显示 Session override 与 Default 来源，提供 short 与 long 两个按钮；把 `set-cache-retention` 加入 IDE 命令清单，切换后等待新快照；在设置页补默认值的编辑入口。

### G-12 会话模型预设

当前状态：服务端快照包含 `modelPresetId`，保存预设后还会推送 `model-presets` 帧；IDE 丢弃 `modelPresetId`，并在 `session-stream.ts` 的帧分支中忽略 `model-presets`；会话信息面板没有预设下拉框。

后果是用户在 Web 中把会话固定在某个 preset 后，IDE 只显示解析后的 provider 与 model，用户无法知道当前会话使用了哪个 preset，也无法在 IDE 内切换。

建议做法：在会话信息面板增加 Model preset 下拉框，首项表示跟随全局默认，选项来自全局预设目录；监听 `model-presets` 帧更新目录；会话运行中禁用切换；把 `set-model-preset` 加入命令清单。

### G-13 模型速度与模型耗时

当前状态：服务端在快照中提供 `modelSpeed`，流式期间每 250 毫秒推送 `model-speed` 帧，字段包含 `ttftMs`、`tokensPerSecond`、`requests`、`live`、`inputMs`、`outputMs`；IDE 丢弃快照字段并忽略该帧。

后果是会话信息只显示输入与输出 token 总量，用户无法判断时间花在模型请求还是工具执行上，也看不到流式输出速度。

建议做法：把 `modelSpeed` 加入 `AgentSnapshot`，处理 `model-speed` 帧；在会话信息面板增加 Model speed 行与输入、输出耗时附注；流式期间显示近似值，结束后显示中位数。

### G-14 压缩与重载活动

当前状态：服务端 `activity` 字段给出 `kind`、`status`、`detail`、`startedAt`、`finishedAt` 与 `durationMs`，覆盖 compact 与 reload；IDE 丢弃该字段，只用 `isIdle` 与状态文本表示运行中。

后果是压缩上下文可能持续较长时间，IDE 只显示 Working；压缩完成或失败后也没有独立的活动行，用户无法确认耗时与结果。

建议做法：把 `activity` 加入快照类型，在会话末尾渲染活动行，按 running、done、error 显示文案、耗时与错误；压缩结束后保留完成状态一段时间，下一次运行开始时清除。

### G-15 子代理任务结果

当前状态：父会话中的 `subagent` 工具结果文本是 `subagentResult` 的 JSON，包含每个任务的 `sessionId`、`title`、`state`、`result`、`truncated`、`error`、`sessionLink` 与 `usage`；IDE 的 `ToolCallRow` 把 `subagent` 当作普通工具行，展开后显示原始参数与结果。

后果是用户需要阅读 JSON 才能看到子任务结果，截断提示与错误也不以可读形式出现。

建议做法：在 `ToolCallRow` 中为 `subagent` 结果增加专用渲染，优先显示任务标题、结果 Markdown、错误与 Result truncated 提示；保留原始 JSON 作为次要展开项；结果中的 session link 复用现有 `openSessionLink`。

### G-16 项目指令卡片

当前状态：服务端给项目规范注入消息附加 `instructions` 标记；Web 在 `Chat.tsx` 中把该标记渲染为 Project instructions added to this session 折叠卡，显示字符数；IDE 的消息渲染没有该分支，分段逻辑也没有对应处理。

后果是注入的项目规范以普通消息正文出现，长规范占用会话空间，用户无法把项目规范与真实内容区分开。

建议做法：在消息渲染入口识别 `instructions` 标记，渲染为可折叠卡片，标题固定并显示字符数，正文放在 `pre` 中；分段逻辑把该消息作为独立段，不并入用户轮次。

### G-17 文件路径识别

当前状态：Web 的 Markdown 渲染完成后启动文件链接增强，识别绝对路径、带分隔符的相对路径、常见扩展名与内联代码中的路径，批量解析并缓存 24 小时，按可见性延迟扫描；IDE 只把行内 `code` 中通过保守判断的路径变成链接，点击时才调用解析接口。

后果是消息正文里的裸路径、带空格的长路径与工具结果中的路径大多不可点击，用户需要复制后到 Theia 中打开。

建议做法：把 Web 的路径识别规则与批量解析迁到共享渲染层，保留 IDE 现有的点击后解析与 Theia opener；对文件预览与笔记正文复用同一套规则；缓存可以放在 IDE 的 Storage，避免引入 IndexedDB 依赖。

### G-18 会话资源重载

当前状态：Web 提供 `/reload` 命令，在会话与队列空闲时调用 `POST /api/workspaces/:id/sessions/:sessionId/reload`，成功后清空建议缓存并提示；IDE 的斜杠建议只有 `/compact`、skills 与 extension 命令，Skills 的 Refresh 只重新调用 `listSkills()`，没有调用 `reloadSkills()` 的入口。

后果是用户安装或启停 skill、extension、MCP 后，IDE 内已经打开的会话不会重新加载资源，只能新开会话或重启客户端。

建议做法：增加 `/reload` 内置命令与会话头操作，先检查 `snapshot.queue` 与运行状态，空闲时调用重载接口；在 Skills 与 Extensions 分区增加重载按钮，显示受影响的空闲会话数量；重载成功后清空建议缓存。

## 5. IDE 已经领先的项

以下能力在 IDE 中有更强的实现，或者 Web 缺少对应的交互形式；后续对齐应当保留 IDE 行为，避免为了统一而移除。

- 会话多选与批量操作：IDE-12、IDE-13、IDE-11（`session-list.tsx:216`、`session-list.tsx:524`、`session-list.tsx:229`）；Web 只有单行菜单 WEB-06（`SessionList.tsx:76-82`），清单里没有会话多选能力。对齐时保留批量 Pin、归档、复制链接与删除。
- 拖拽入组：IDE-14（`session-list.tsx:564`）；Web 通过 WEB-09（`SessionList.tsx:16-30`）的对话框勾选分组，没有拖拽。对齐时保留拖拽，并允许对话框继续存在。
- 行内 Pin 与归档快捷按钮：IDE-07、IDE-08（`session-list.tsx:169`、`session-list.tsx:181`）；Web 把这两个操作放在行菜单 WEB-10、WEB-11（`SessionList.tsx:80-81`）。对齐时保留行内按钮，减少一次菜单展开。
- 打开会话链接对话框：IDE-143（`agents-app-v2.tsx:428`）；Web 有内部链接跳转 WEB-196（`App.tsx:448-478`），但没有独立的粘贴链接对话框。对齐时保留该入口，并复用 Web 的链接校验规则。
- 消息视图渲染缓存：IDE-55（`message.tsx:120`）用 `sameMessageViewProps` 比较消息、展开状态与回调，IDE-50（`markdown.tsx:215`）按源码与换行模式缓存 Markdown，IDE-49（`lazy-details.ts:7`）在折叠节点首次展开前不挂载子树；Web 的 `FeedMessage` 是普通函数组件（`Chat.tsx:368`），清单只记录 WEB-210（`streaming.ts:20-53`）的 50 毫秒增量合并，没有同类消息级缓存。对齐时保留 IDE 的缓存与延迟挂载。
- 会话通知列表：IDE-134（`agents-client.ts:462`）最多保留 8 条通知，按当前会话过滤并可逐条关闭；Web 的 `commandNotice` 是单条状态文本（`Chat.tsx:514`），全局错误走 WEB-207 横幅。对齐时保留通知列表，并让审批与重载等长文本进入列表。
- 会话级错误条：IDE-135（`conversation-view.tsx:542`）在会话底部显示可关闭的错误条；Web 把运行错误写入状态行 WEB-206（`Chat.tsx:730-760`）。对齐时保留独立错误条，状态行继续显示摘要。
- 助手错误中的 Provider settings 入口：IDE-41（`message.tsx:161`）在错误文本匹配凭证关键字时追加 Provider settings 按钮；Web 的 WEB-66（`Chat.tsx:411-412`）只显示错误文本。对齐时保留该按钮，并让它打开同一个 Provider 设置分区。
- 桌面端粘贴路由与激活聚焦：IDE-93（`agents-paste-contribution.ts:23`）接管 Theia 的粘贴命令，IDE-94（`agents-app-v2.tsx:139`）在应用激活时聚焦 composer；Web 只有 WEB-133（`Chat.tsx:1273`）的键盘发送处理。对齐时保留桌面端行为。

以下能力在用户提问中被举例为 IDE 独有，Web 清单实际已有对应项，本文不把它们算作 IDE 领先。

- 归档区：IDE-15（`session-list.tsx:711`）对应 WEB-16（`SessionList.tsx:128`）。
- 历史分支横幅：IDE-31（`conversation-view.tsx:459`）对应 WEB-42（`Chat.tsx:1260`）。
- 父代理条：IDE-32（`conversation-view.tsx:406`）对应 WEB-41（`Chat.tsx:844-845`），Web 还多了父会话状态点与父请求定位。
- 图片灯箱：IDE-37（`conversation-view.tsx:563`）对应 WEB-64（`Chat.tsx:385`、`Chat.tsx:1280`）。
- 分组多选：IDE-10（`session-list.tsx:228`）对应 WEB-09（`SessionList.tsx:16-30`）。
- 回滚恢复条：IDE-29（`conversation-view.tsx:463`）对应 WEB-135（`Chat.tsx:1270`）。
- 中断警告段：IDE-48（`conversation-segments.ts:98`）对应 Web 的 `conversation.ts:121`。
- 运行折叠与工具序列折叠：IDE-43、IDE-44（`turn.tsx:66`、`turn.tsx:106`）对应 WEB-56、WEB-57（`Chat.tsx:418-446`）。
- 终端复制与中断按键：IDE-155（`agents-terminal-copy-contribution.ts:26`）与 WEB-238（`terminal-client.ts:71-116`）各自实现，语义接近，属于平台约定，不算单边能力。

这些共享能力需要在两侧保持一致的文案与行为，避免在一次对齐中把 IDE 已有的细节当作新增能力重新设计。

## 6. 数据层差异

快照转换集中在 `toAgentSnapshot`（`session-stream.ts:347`）。该函数用解构丢弃 5 个字段，把后台问题合并进 `questions`，其余字段随 `...rest` 进入运行时对象；`AgentSnapshot` 类型没有声明 `approvals`、`cacheRetention`、`modelPresetId`、`activity`、`modelSpeed`、`waitingForApproval` 与 `messageSliceOffset`。

| 数据 | 服务端发送 | IDE 处理 | Web 处理 | 阻断的界面能力 |
| --- | --- | --- | --- | --- |
| `approvals` | 快照字段，元素包含 `approvalId`、`anchorToolCallId`、`toolName`、`command`、`matched`、`sessionLink` 与 `sessionTitle`（SV-16，`agents.ts:1566`） | 解构为 `_approvals` 丢弃，只为新 id 生成 notice（IDE-64，`session-stream.ts:242-259`） | 按 `anchorToolCallId` 归位渲染审批卡（WEB-91，`Chat.tsx:902-912`） | 审批卡、批准与拒绝、审批等待徽标 |
| `cacheRetention` | `{ value, source }`（SV-50，`agents.ts:1560`） | 解构为 `_cacheRetention` 丢弃（`session-stream.ts:351`） | 会话信息面板显示来源并可切换（WEB-29） | 会话缓存策略的展示与切换 |
| `modelPresetId` | 当前预设 id（SV-46，`agents.ts:1561`），另有 `model-presets` 帧（SV-22，`agents.ts:503`） | 解构为 `_modelPresetId` 丢弃（`session-stream.ts:352`），`model-presets` 帧被忽略（`session-stream.ts:233`） | 信息面板下拉框与目录更新（WEB-30） | 预设的展示与切换 |
| `activity` | `kind`、`status`、`detail`、`startedAt`、`finishedAt`、`durationMs`（SV-12，`agents.ts:1563`） | 解构为 `_activity` 丢弃（`session-stream.ts:353`） | 会话活动行（WEB-40） | 压缩与重载的进度、耗时与错误 |
| `modelSpeed` | `ttftMs`、`tokensPerSecond`、`requests`、`live`、`inputMs`、`outputMs`（SV-10，`agents.ts:1572`），并有 `model-speed` 帧（`agents.ts:1356`） | 解构为 `_modelSpeed` 丢弃（`session-stream.ts:354`），帧被忽略（`session-stream.ts:234`） | 速度指标与模型耗时（WEB-31、WEB-32） | 速度、TTFT 与模型耗时 |
| `backgroundQuestions` | 独立数组（SV-14，`agents.ts:1565`） | 与 `questions` 拼成一个数组（`session-stream.ts:358`），按 `mode` 渲染 | 保留独立字段，渲染在 composer 上方（WEB-85 到 WEB-89） | 后台问题的独立面板、数量与 Close all |
| `waitingForApproval` | 快照布尔值与状态布尔值（`agents.ts:1568`、`agents.ts:386`） | `AgentSnapshot` 没有声明该字段（`agents-types.ts:95-127`），界面也不读取；状态映射也丢掉该字段（`service-client.ts:80-89`） | 状态行与会话列表使用该字段（WEB-26、WEB-05） | 审批等待文案与列表徽标 |
| `messageSliceOffset` | 追加补丁的切片起点（`agents.ts:1549`） | `ServiceSnapshotSession` 声明为可选，`AgentSnapshot` 没有声明；`...rest` 把它带进运行时对象，界面没有读取；IDE 连接不带 `stream=2`（`session-stream.ts:88`），服务端始终发送整窗快照 | 按偏移合并尾部切片（WEB-211，`streaming.ts:55-72`） | 当前没有界面阻塞；影响未来的带宽优化与增量合并 |
| `session-meta` 帧 | 自动分组结果（SV-19，`agents.ts:439`） | 帧分支直接返回（`session-stream.ts:235`） | 清单没有该帧处理器，靠 `agent_settled` 后刷新列表（WEB-214） | 两侧都没有即时更新；不属于 IDE 单边差异 |
| `questions` 帧 | 服务端没有发送点；阻塞式问题随快照 `questions` 到达 | Store 有处理器（`agents-client.ts:276`），没有发送方 | Web 没有该帧处理器 | 无界面阻塞；属于死代码，清理时不要误删快照路径 |
| `approvals` 帧 | 服务端没有该帧；审批只随快照到达 | 没有处理器 | 没有处理器 | 无独立帧能力；输入清单中的帧名需要按快照字段理解 |

`questions` 与 `approvals` 的处理说明需要与输入清单的表述分开：服务端出站帧只有 `snapshot`、`agent-event`、`model-speed`、`queue-state`、`subagent-state`、`session-meta`、`model-presets`、`notice`、`session-deleted`、`error` 与 `ping`。IDE 忽略的顶层帧是 `model-presets`、`model-speed`、`session-meta` 与未知类型；`questions` 是 IDE 单边定义的帧。

### 6.1 没有 IDE 客户端的路由组

服务端有 121 条路由，IDE 客户端调用 55 条；其余路由可以按以下组归并，并对应到缺失的界面能力。

- 认证与工作区：`POST /api/auth/logout`、`GET /api/directories`、`PATCH /api/workspaces/:workspaceId`、`POST /api/workspaces/:workspaceId/move`、`DELETE /api/workspaces/:workspaceId`；IDE 只做登录与当前文件夹的建立与绑定，阻断 Web 的工作区列表管理（WEB-215 到 WEB-220）与退出登录（WEB-170）。
- 自动化与旧版发布：`GET` 与 `PUT /api/settings/session-automation`、`GET /api/settings/release` 与已废弃的 release update、restart、rollback；IDE 没有会话自动化设置与安装信息页，阻断 G-04 与 Web 的安装信息展示（WEB-175）。
- 组件维护：`GET /api/components`、`GET /api/components/jobs/:jobId`、`GET /api/components/events`、组件 update、rollback、reload 与 shutdown；IDE 只显示版本不兼容面板，阻断 G-08 与 Web 的维护页（WEB-171 到 WEB-174）。
- Provider 插件与实例：`GET /api/settings/provider-plugins`、`POST /api/settings/provider-plugins/reload`、`POST /api/settings/provider-instances`、`DELETE /api/settings/provider-instances/:providerId`；IDE 没有对应调用，阻断 G-07 与 Web 的自定义 Provider（WEB-142、WEB-143）。
- 设置细项：`PUT /api/settings/agent-defaults`、`GET /api/settings/system-prompt`、`GET` 与 `PUT /api/settings/project-instructions`、`PUT /api/settings/cache-retention`、`PUT /api/settings/model-presets`、`PUT /api/settings/approvals`、`GET` 与 `PUT /api/workspaces/:workspaceId/approvals`；这些路由分别阻断 G-11 的默认值部分、G-03、G-05、G-06 与系统提示预览 G-33。
- MCP 与文件：`PUT /api/mcp/servers/:name/advanced`、`GET /api/mcp/configured`、`GET /api/mcp/browser`、`POST /api/mcp/install-browser`、`GET /api/workspaces/:id/files`、`GET .../file`、`GET .../image`、`GET .../download`；前四条阻断 G-32，后四条由 Theia 的文件树与编辑器承担，IDE 不构成阻塞。
- Notebook 与会话附属：`GET` 与 `PUT /api/workspaces/:id/notebook`、`POST .../session-groups/:groupId/move`、`POST .../sessions/:sessionId/autoname`、`GET .../sessions/:sessionId/subagents`、`POST .../sessions/:sessionId/reload`、`POST .../approvals/:approvalId/approve`、`POST .../approvals/:approvalId/deny`；这些路由分别阻断 G-09、G-21、G-22、G-18 与 G-01。
- 临时终端与静态页面：`/ws/terminal/:workspaceId`、`GET /`、`GET /*`；IDE 使用带 terminalId 的终端 WebSocket，并由 Theia 承担界面，静态页面只服务 Web 客户端，这些路由不构成 IDE 能力差异。

上述路由的返回数据包括工作区记录、发布与组件状态、Provider 插件与实例、设置值、MCP 状态、文件与 notebook 内容，这些数据在 IDE 中没有消费者：Store 只保存 sessions、groups、workspace、statuses、notices、authFlow 与 settings，组件、Memory、notebook、审批与文件预览都没有字段承接。

`GET .../sessions/:sessionId/subagents` 没有 IDE 调用点这一点值得单独说明：IDE 依赖 `subagent-state` 帧与快照的 `subagents` 字段，所以当前子代理列表可用；该路由缺失会在重连后首次快照到达前留下空列表，属于可选的恢复路径。

## 7. 建议实施批次

批次按用户价值排序，每个批次可以独立验收；批次内的差异共享同一处界面或同一组接口时放在一起实施。

### 批次 1 审批流程在 IDE 内完成

覆盖 G-01 与 G-06。

验收信号：在 IDE 中触发删除命令审批时，会话内出现审批卡，显示命令、命中模式与子代理会话标题，Approve 后 agent 继续运行，Deny 后模型收到拒绝原因；会话列表显示审批等待徽标；设置页可以切换全局模式、工作区继承与 deny 文案；提示文本不再要求用户前往 Web UI。

### 批次 2 Memory 工作面

覆盖 G-02。

验收信号：IDE 出现 Memory 页面，可以列出条目与待审提议，打开提议后比较重复条目、处理历史来源复核、确认或放弃，保存时处理 409 版本冲突；可以新建、编辑、删除与导出条目；可以设置全局默认与工作区继承、开启、关闭；`memory_propose` 成功结果出现 Review memory 按钮。

### 批次 3 会话信息与后台问题

覆盖 G-10、G-11、G-12、G-13、G-14。

验收信号：会话信息面板显示 cache retention 的值、来源与切换，显示 model preset 下拉框，显示 TTFT、输出速度、模型输入输出耗时与活动行；后台问题出现在 composer 上方的折叠面板，显示开放数量与首题预览，支持 Close all；`question_background` 工具行不再出现在会话流与工具折叠中。

### 批次 4 设置、维护与 Notebook

覆盖 G-03、G-04、G-05、G-07、G-08、G-09。

验收信号：设置页出现项目规范、会话自动化、模型预设、Provider 插件与维护分区；Notebook 有入口，可以自动保存并显示保存状态；维护分区可以查看组件版本、兼容性与任务，并发起更新与回滚。

### 批次 5 消息、子代理与 Composer 细节

覆盖 G-15 到 G-37。

验收信号：逐项在 IDE 内验证以下行为，子代理工具行按结果 Markdown、错误与截断提示渲染，`instructions` 消息渲染为折叠卡片并独立分段，消息正文中的裸路径可点击，`/reload` 与会话头重载可用；分组可以上移与下移，未读位置跨重启保留，切换会话先显示缓存快照，`/autoname` 与带说明的 `/compact` 可用，运行中发送的消息显示 Scheduling 与 Failed 占位，图片附件显示缩略图，一次委派的多个任务拆成多张卡，子任务显示运行时钟，父代理条显示父会话状态并可定位父请求，steering 消息带标记并并入当前回复段，上滚后显示粘性用户消息，MCP 与 codemode 标签归一，MCP 高级能力与浏览器安装可用，系统提示可预览，历史分支链接携带 leafEntryId，工作区管理可用，终端显示状态弹层与提示气泡。

## 8. 待用户确认事项

### 8.1 IDE 设置面的边界

选项 A：在 IDE 内实现完整设置分区，包括项目规范、会话自动化、模型预设、审批、Provider 插件、Memory 与维护。

选项 B：IDE 设置页只保留会话常用项与模型、Provider、Skills、MCP、Extensions，其余入口打开 Web 设置页或嵌入 Web 视图。

影响：选择 A 会把批次 4 的范围扩大到完整设置前端，并需要处理 IDE 与服务版本不匹配时的表单兼容；选择 B 会减少重复实现，但 IDE 用户仍然需要切换到浏览器完成配置。

### 8.2 后台问题的呈现位置

选项 A：采用 Web 的 composer 上方折叠面板，保留工具调用位置的卡片作为历史记录。

选项 B：继续把卡片放在工具调用位置，在会话头增加开放数量入口与跳转列表。

选项 C：两处都显示，面板只做摘要与关闭，详细作答仍在工具调用位置。

影响：这决定批次 3 的交互结构、是否重复渲染同一问题组，以及 `question_background` 工具行是否要像 Web 一样从会话流隐藏。

### 8.3 审批的桌面提醒

选项 A：只做会话内审批卡与会话列表徽标。

选项 B：增加系统通知、任务栏徽标与状态栏闪烁，在 IDE 失去焦点时提醒。

影响：这决定批次 1 的验收范围与桌面集成改动；选项 B 需要处理通知权限、去重与点击后定位会话。

### 8.4 组件更新的归属

选项 A：IDE 维护分区提供 agent-service 与 agents-web 的更新、回滚与任务观察，IDE 自身更新仍由桌面启动器负责。

选项 B：组件更新统一由启动器与 Web 维护页承担，IDE 只显示版本、兼容性与打开维护页的入口。

影响：选择 A 会实施 G-08 的维护分区，并需要处理服务重启期间 IDE 的连接恢复；选择 B 会把 G-08 降为文档说明与入口链接。

### 8.5 会话控制项的位置

选项 A：cache retention 与 model preset 放在会话信息面板，与 Web 保持一致。

选项 B：把这两个控制项放到 composer 工具栏的模型与 thinking level 旁边，信息面板只展示摘要。

影响：这决定批次 3 的布局与信息面板的定位；选择 B 会让高频切换更直接，但需要重新安排工具栏空间，并处理运行中禁用的状态。

### 8.6 历史分支链接的语义

选项 A：复制会话链接时携带当前 leafEntryId 与目标 message，与 Web 保持一致。

选项 B：复制会话链接只带会话 id，历史分支通过界面内的分支视图进入。

影响：这决定 G-34 是否实施，以及分享给他人时打开的是当前分支还是历史分支；选择 A 需要确认服务端对未知 leafEntryId 的 404 文案在 IDE 内的呈现。
