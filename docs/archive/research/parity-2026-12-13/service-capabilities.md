# Ark Code agent-service 对外能力清单

> **历史资料（2026-12-13）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../../standard/README.md)为准。

本文档依据对 `app/packages/agent-service/src` 全部源码的审计编写。
文档中的锚点格式为 `相对路径:行号`，路径以当时的工作区目录（`app/` 的上级目录）为基准。
文档把 SDK 类型也列为锚点，用于说明服务端转发的数据结构。

## 1. WebSocket 会话协议

### 1.1 路由与连接参数

会话通道由 `GET /ws/agent/:workspaceId/:sessionId` 提供（`app/packages/agent-service/src/index.ts:521`）。

查询参数在路由声明中定义（`app/packages/agent-service/src/index.ts:521`），含义如下。

| 参数 | 类型 | 含义 | 锚点 |
| --- | --- | --- | --- |
| `message` | string | 目标 display messageId，用于跳转到某条历史消息所在的页 | `app/packages/agent-service/src/index.ts:524`、`app/packages/agent-service/src/agents.ts:675` |
| `start` | string | 客户端要求的起始 display index，服务端裁剪到 `0..messages.length` | `app/packages/agent-service/src/index.ts:525`、`app/packages/agent-service/src/agents.ts:677` |
| `leafEntryId` | string | 历史分支的 leaf entry，连接变为只读历史视图 | `app/packages/agent-service/src/index.ts:527`、`app/packages/agent-service/src/agents.ts:672` |
| `snapshotsOnly` | `"1"` | 只接收 snapshot，用于轮询式或后台连接 | `app/packages/agent-service/src/index.ts:527`、`app/packages/agent-service/src/agents.ts:679` |
| `stream` | `"2"` | 启用精简的流式增量协议，默认走完整事件对象 | `app/packages/agent-service/src/agents.ts:679` |

连接建立时先启动心跳（`app/packages/agent-service/src/index.ts:522`、`app/packages/agent-service/src/websocket-heartbeat.ts:8`）。
心跳每 15 秒发送协议 ping，并额外发送 `{"type":"ping"}` 文本帧供浏览器检测静默断线（`app/packages/agent-service/src/websocket-heartbeat.ts:11`、`app/packages/agent-service/src/websocket-heartbeat.ts:19`）。
连续一个周期没有收到 pong 时服务端终止连接（`app/packages/agent-service/src/websocket-heartbeat.ts:13`）。

### 1.2 出站消息类型

所有出站帧都是 JSON 对象，顶层 `type` 字段区分消息种类。

| `type` | 触发条件 | 载荷字段 | 锚点 |
| --- | --- | --- | --- |
| `snapshot` | 连接建立、请求更早消息、SDK 事件后的定时快照、回滚 | `{ type, session }`，`session` 结构见第 2 节 | `app/packages/agent-service/src/agents.ts:1543` |
| `agent-event` | 转发 SDK 的 `AgentSessionEvent` | `{ type, event }` | `app/packages/agent-service/src/agents.ts:1331`、`app/packages/agent-service/src/agents.ts:1333` |
| `model-speed` | 流式输出期间按 250 毫秒节流 | `{ type, modelSpeed }` | `app/packages/agent-service/src/agents.ts:207`、`app/packages/agent-service/src/agents.ts:1356`、`app/packages/agent-service/src/agents.ts:1359` |
| `queue-state` | 排队消息增删、改序、改类型、合并 | `{ type, queue, queueRevision, confirmedOperationId? }` | `app/packages/agent-service/src/agents.ts:1439`、`app/packages/agent-service/src/agents.ts:1445` |
| `subagent-state` | 子任务记录保存后 | `{ type, subagents }` | `app/packages/agent-service/src/agents.ts:320` |
| `session-meta` | 自动分组写入后 | `{ type, groups }` | `app/packages/agent-service/src/agents.ts:439` |
| `model-presets` | 预设保存后 | `{ type, modelPresets }` | `app/packages/agent-service/src/agents.ts:503` |
| `notice` | 模型回退、资源重载失败、委派结果投递失败 | `{ type, message }` | `app/packages/agent-service/src/agents.ts:1073`、`app/packages/agent-service/src/agents.ts:1156`、`app/packages/agent-service/src/agents.ts:1894` |
| `session-deleted` | 会话删除，作为 teardown 的 notice 发出 | `{ type: "session-deleted" }` | `app/packages/agent-service/src/agents.ts:655` |
| `error` | 入站命令解析失败、命令执行异常、连接建立失败 | `{ type, message }` | `app/packages/agent-service/src/index.ts:544`、`app/packages/agent-service/src/index.ts:546`、`app/packages/agent-service/src/index.ts:551` |
| `ping` | 心跳周期 | `{ type: "ping" }` | `app/packages/agent-service/src/websocket-heartbeat.ts:19` |

会话删除后服务端广播 `session-deleted`，随后以 close code 1000 和原因关闭连接（`app/packages/agent-service/src/agents.ts:1936`、`app/packages/agent-service/src/agents.ts:655`）。

`agent-event` 的 `event` 直接来自 SDK 的事件联合类型（`app/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts:49`）。
该联合类型的成员名集合为（`message_start`、`message_update`、`message_end`、`agent_start`、`agent_end`、`agent_settled`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`compaction_start`、`compaction_end`、`auto_retry_start`、`auto_retry_end`、`queue_update`、`entry_appended`、`session_info_changed`、`thinking_level_changed`、`bash_execution_update`、`summarization_retry_scheduled`、`summarization_retry_attempt_start`、`summarization_retry_finished`），类型定义见 `app/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts:49`。
当客户端使用 `stream=2` 时，`message_update` 被替换为精简对象，`type` 固定为 `message_update`，`kind` 的取值集合为（`text_start`、`text_delta`、`text_end`、`thinking_start`、`thinking_delta`、`thinking_end`、`toolcall_start`、`toolcall_end`），并只携带增量文本或完整的工具调用，见 `app/packages/agent-service/src/agents.ts:125`、`app/packages/agent-service/src/agents.ts:130`、`app/packages/agent-service/src/agents.ts:1329`。
其他事件在该模式下保持原样转发（`app/packages/agent-service/src/agents.ts:1330`）。

`app/packages/agent-service/src/sse-event-names.ts` 处理的是服务端作为客户端访问上游模型时的 SSE 响应，与会话 WebSocket 协议无关。
该模块给缺少 `event:` 行的上游帧补写事件名（`app/packages/agent-service/src/sse-event-names.ts:1`、`app/packages/agent-service/src/sse-event-names.ts:115`），并在进程启动时安装到全局 fetch（`app/packages/agent-service/src/sse-event-names.ts:24`、`app/packages/agent-service/src/index.ts:38`）。

### 1.3 入站命令

客户端发送的 JSON 对象以 `type` 区分命令（`app/packages/agent-service/src/index.ts:528`）。

| `type` | 附加字段 | 行为 | 锚点 |
| --- | --- | --- | --- |
| `prompt` | `text`、`attachments[{name,mimeType,data}]` | 发送用户消息，含附件；流式中自动转 followUp 队列 | `app/packages/agent-service/src/index.ts:531` |
| `load-earlier` | 无 | 把窗口起点前移一页 | `app/packages/agent-service/src/index.ts:532` |
| `abort` | 无 | 中止运行、清空队列、结算问题与审批 | `app/packages/agent-service/src/index.ts:533` |
| `compact` | `instructions?` | 手动压缩上下文 | `app/packages/agent-service/src/index.ts:534` |
| `answer-question` | `toolCallId`、`answers` | 回答阻塞式问题组 | `app/packages/agent-service/src/index.ts:535` |
| `dismiss-question` | `toolCallId` | 放弃问题组 | `app/packages/agent-service/src/index.ts:536` |
| `approve-tool` | `approvalId` | 批准待审批命令 | `app/packages/agent-service/src/index.ts:537` |
| `deny-tool` | `approvalId` | 拒绝待审批命令 | `app/packages/agent-service/src/index.ts:538` |
| `rename-session` | `name` | 修改会话标题，标记为用户命名 | `app/packages/agent-service/src/index.ts:539` |
| `set-model` | `provider`、`model` | 切换会话模型 | `app/packages/agent-service/src/index.ts:540` |
| `set-thinking-level` | `level` | 切换思考等级 | `app/packages/agent-service/src/index.ts:541` |
| `set-cache-retention` | `value` | 设置会话级缓存保留策略 | `app/packages/agent-service/src/index.ts:542` |
| `set-model-preset` | `presetId` | 选择会话模型预设 | `app/packages/agent-service/src/index.ts:543` |

未知命令返回 `{"type":"error","message":"Unknown agent command"}`（`app/packages/agent-service/src/index.ts:544`）。
历史分支连接只允许 `load-earlier`，其他命令返回 409 语义的错误文本（`app/packages/agent-service/src/index.ts:530`）。

### 1.4 snapshot 与增量语义

新连接的窗口起点取默认页起点与目标消息页起点的较小值（`app/packages/agent-service/src/agents.ts:674`、`app/packages/agent-service/src/agents.ts:679`）。
默认页大小为 100 条，页边界对齐到以下角色的消息（`user`、`compactionSummary`、`branchSummary`），见 `app/packages/agent-service/src/agents.ts:205`、`app/packages/agent-service/src/agents.ts:226`、`app/packages/agent-service/src/agents.ts:229`。
`load-earlier` 把该客户端的 `start` 前移一页并重发快照（`app/packages/agent-service/src/agents.ts:685`、`app/packages/agent-service/src/agents.ts:690`）。

快照按客户端状态分为整窗快照、追加补丁与截断补丁（`app/packages/agent-service/src/agents.ts:1526`、`app/packages/agent-service/src/agents.ts:1529`、`app/packages/agent-service/src/agents.ts:1530`）。

| 形态 | 条件 | `messages` 内容 | `messageSliceOffset` |
| --- | --- | --- | --- |
| 整窗快照 | 连接建立、`full=true`、非 `stream=2` 客户端、历史分支客户端 | 从 `messageNumberOffset` 到末尾的窗口 | `null` |
| 追加补丁 | `stream=2` 且已投递位置不大于新长度 | 仅新增的消息 | 上次投递的绝对条数 |
| 截断补丁 | `stream=2` 且允许裁剪，且新长度小于已投递位置 | 空数组 | 新的总条数 |

截断补丁只用于回滚，普通投影缩短时必须发送整窗（`app/packages/agent-service/src/agents.ts:1531`、`app/packages/agent-service/src/agents.ts:1582`）。
`messageNumberOffset` 表示窗口起点的绝对 display index（`app/packages/agent-service/src/agents.ts:1548`）。
`messageSliceOffset` 表示本次 `messages` 在客户端序列中的起始位置，`null` 时客户端按整窗替换（`app/packages/agent-service/src/agents.ts:1549`）。
`hasEarlierMessages` 由窗口起点是否大于 0 得出（`app/packages/agent-service/src/agents.ts:1552`）。
`targetMessageId` 只在查询参数 `message` 命中时出现（`app/packages/agent-service/src/agents.ts:1551`、`app/packages/agent-service/src/agents.ts:679`）。

## 2. 会话快照载荷

快照外层只包含 `type` 与 `session` 字段（`app/packages/agent-service/src/agents.ts:1542`）。
`session` 的字段全部由 `snapshotPayload` 构造（`app/packages/agent-service/src/agents.ts:1521`），下表逐项列出。

| 字段 | 类型 | 含义 | 产生位置 |
| --- | --- | --- | --- |
| `id` | string | 会话标识 | `app/packages/agent-service/src/agents.ts:1545` |
| `name` | string 或 undefined | 会话标题 | `app/packages/agent-service/src/agents.ts:1546` |
| `messages` | DisplayMessage[] | 本次窗口或补丁的消息 | `app/packages/agent-service/src/agents.ts:1547` |
| `messageNumberOffset` | number | 窗口起点的绝对 display index | `app/packages/agent-service/src/agents.ts:1548` |
| `messageSliceOffset` | number 或 null | 补丁切片在客户端序列中的起点 | `app/packages/agent-service/src/agents.ts:1549` |
| `totalDisplayMessages` | number | 当前分支的 display 消息总数 | `app/packages/agent-service/src/agents.ts:1550` |
| `targetMessageId` | string 或 undefined | 连接时指定的目标消息 | `app/packages/agent-service/src/agents.ts:1551` |
| `hasEarlierMessages` | boolean | 窗口之前是否还有消息 | `app/packages/agent-service/src/agents.ts:1552` |
| `isStreaming` | boolean | SDK 是否正在运行；历史分支固定 false | `app/packages/agent-service/src/agents.ts:1553` |
| `isIdle` | boolean | SDK 是否空闲；历史分支固定 true | `app/packages/agent-service/src/agents.ts:1554` |
| `leafEntryId` | string 或 undefined | 历史分支 leaf，活动分支为 undefined | `app/packages/agent-service/src/agents.ts:1555` |
| `subagents` | SubagentSessionState | 子任务运行与父运行状态 | `app/packages/agent-service/src/agents.ts:1556` |
| `model` | `{provider,id}` 或 null | 当前会话模型 | `app/packages/agent-service/src/agents.ts:1557` |
| `thinkingLevel` | string | 当前思考等级 | `app/packages/agent-service/src/agents.ts:1558` |
| `availableThinkingLevels` | string[] | 当前模型支持的思考等级 | `app/packages/agent-service/src/agents.ts:1559` |
| `cacheRetention` | `{value,source}` | 生效的缓存保留值与来源 | `app/packages/agent-service/src/agents.ts:1560` |
| `modelPresetId` | string 或 null | 会话选中的模型预设 | `app/packages/agent-service/src/agents.ts:1561` |
| `queue` | `{id,mode,text}[]` | 排队中的 steering 与 followUp 消息 | `app/packages/agent-service/src/agents.ts:1562` |
| `activity` | SessionActivity 或 undefined | 压缩或重载的进行中提示 | `app/packages/agent-service/src/agents.ts:1563` |
| `questions` | QuestionGroupState[] | 待回答的阻塞式问题组 | `app/packages/agent-service/src/agents.ts:1564` |
| `backgroundQuestions` | QuestionGroupState[] | 待回答的后台问题组 | `app/packages/agent-service/src/agents.ts:1565` |
| `approvals` | ToolApprovalRequest[] | 待处理的删除命令审批 | `app/packages/agent-service/src/agents.ts:1566` |
| `waitingForAnswer` | boolean | 是否存在阻塞式问题 | `app/packages/agent-service/src/agents.ts:1567` |
| `waitingForApproval` | boolean | 是否存在待审批请求 | `app/packages/agent-service/src/agents.ts:1568` |
| `queueRevision` | number | 队列版本，用于合并乱序更新 | `app/packages/agent-service/src/agents.ts:1569` |
| `rollbackEntryId` | string 或 undefined | 可回滚到的 entry | `app/packages/agent-service/src/agents.ts:1570` |
| `rollback` | RollbackMarkerData 加 `id`，或 undefined | 当前已回滚状态 | `app/packages/agent-service/src/agents.ts:1571` |
| `modelSpeed` | ModelSpeed 或 undefined | 模型请求速度指标 | `app/packages/agent-service/src/agents.ts:1572` |
| `stats` | SessionStats | 会话消息数与 token 统计 | `app/packages/agent-service/src/agents.ts:1573` |

历史分支快照把以下字段置空或置为默认值（`activity`、`backgroundQuestions`、`approvals`、`waitingForAnswer`、`waitingForApproval`、`modelSpeed`），见 `app/packages/agent-service/src/agents.ts:1563`、`app/packages/agent-service/src/agents.ts:1565`、`app/packages/agent-service/src/agents.ts:1566`、`app/packages/agent-service/src/agents.ts:1567`、`app/packages/agent-service/src/agents.ts:1568`、`app/packages/agent-service/src/agents.ts:1572`。

嵌套结构定义如下。

`SubagentSessionState` 的字段集合为（`runs`、可选的 `parentRuns`、可选的 `origin`、`managed`），见 `app/packages/agent-service/src/subagent-types.ts:44`。
`SubagentRun` 的字段集合为（`version`、`id`、`parentSessionId`、`parentLink`、`parentLeafEntryId`、`parentDeleted`、`toolCallId`、`createdAt`、`revision`、`model`、`thinkingLevel`、`tools`、`systemPromptAppend`、`preset`、`tasks`），见 `app/packages/agent-service/src/subagent-types.ts:26`。
`SubagentTask` 包含以下字段（任务输入字段、`sessionId`、`sessionLink`、`state`、`references`、`updatedAt`、`configuration`、`startedAt`、`finishedAt`、`currentTool`、`result`、`resultLink`、`resultEntryId`、`resultLeafEntryId`、`truncated`、`error`、`usage`、`deleted`），见 `app/packages/agent-service/src/subagent-types.ts:7`。
`SubagentOrigin` 的字段集合为（`runId`、`parentSessionId`、`parentLink`、`parentLeafEntryId`、`parentDeleted`、`title`、`state`），见 `app/packages/agent-service/src/subagent-types.ts:43`。

`QuestionGroupState` 的字段集合为（`toolCallId`、`mode`、`token`、`questions`、`status`、`reason`、`answers`），见 `app/packages/agent-service/src/questions.ts:36`。

`ToolApprovalRequest` 的字段集合为（`approvalId`、`toolCallId`、`anchorToolCallId`、`toolName`、`command`、`matched`、`sessionId`、`sessionLink`、`sessionTitle`、`requestedAt`），见 `app/packages/agent-service/src/tool-approvals.ts:8`。

`ModelSpeed` 的字段集合为（`ttftMs`、`tokensPerSecond`、`requests`、`live`、`inputMs`、`outputMs`），见 `app/packages/agent-service/src/model-speed.ts:15`。
`ttftMs` 是最近 5 次模型请求中首 token 等待时间的中位数（`app/packages/agent-service/src/model-speed.ts:5`、`app/packages/agent-service/src/model-speed.ts:17`）。
`tokensPerSecond` 用窗口内输出 token 总和除以生成时间总和（`app/packages/agent-service/src/model-speed.ts:19`）。
`live` 表示最新请求仍在流式输出，此时 `tokensPerSecond` 使用估算 token（`app/packages/agent-service/src/model-speed.ts:23`、`app/packages/agent-service/src/model-speed.ts:99`）。

`SessionStats` 由 SDK 的 `getSessionStats()` 返回，包含以下字段（`sessionFile`、`sessionId`、`userMessages`、`assistantMessages`、`toolCalls`、`toolResults`、`totalMessages`、`tokens{input,output,cacheRead,cacheWrite,total}`、`cost`、可选的 `contextUsage`），见 `app/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts:204`。

`SessionActivity` 的字段集合为（`id`、`kind`、`status`、`detail`、`startedAt`、`finishedAt`、`durationMs`），`kind` 的取值为（`compact`、`reload`），`status` 的取值为（`running`、`done`、`error`），见 `app/packages/agent-service/src/session-activity.ts:1`、`app/packages/agent-service/src/session-activity.ts:5`。

`CacheRetentionStatus` 包含 `value`（`short` 或 `long`）与 `source`（`session` 或 `default`）（`app/packages/agent-service/src/cache-retention.ts:12`）。

`RollbackMarkerData` 的字段集合为（`targetId`、`restoreEntryId`、`draft`），会话快照附带标记 entry 的 `id`（`app/packages/agent-service/src/agents.ts:50`、`app/packages/agent-service/src/agents.ts:1481`）。

## 3. Display 消息投影

### 3.1 投影流程

投影入口是 `buildSessionDisplayMessages`（`app/packages/agent-service/src/session-display.ts:30`）。
函数读取当前会话的全部 entries 并建立 id 到 index 的索引（`app/packages/agent-service/src/session-display.ts:31`、`app/packages/agent-service/src/session-display.ts:33`）。
分支由 `manager.getBranch(leafEntryId)` 得到，未指定 leaf 时使用活动分支（`app/packages/agent-service/src/session-display.ts:36`）。
投影遍历完整分支路径，压缩之前的消息仍然出现在列表中，压缩 entry 只产生一条 `compactionSummary` 消息（`app/packages/agent-service/src/session-display.ts:44`）。
每个 entry 先经 `sessionEntryToContextMessages` 转成消息数组（`app/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:166`）。
随后过滤两类消息：`system` 角色全部丢弃；`custom` 角色只在 `display` 为真或类型为 project instructions 时保留（`app/packages/agent-service/src/session-display.ts:44`）。
每条消息追加 `entryId` 与 `messageId`（`app/packages/agent-service/src/session-display.ts:47`、`app/packages/agent-service/src/session-display.ts:48`）。

`messageId` 由会话 id 与 entry 在文件中的序号经乘法散列生成，格式为 `m` 加 6 位 36 进制数（`app/packages/agent-service/src/session-display.ts:22`、`app/packages/agent-service/src/session-display.ts:27`）。
同一会话内不同 entry 的 id 不同，不同会话使用不同的散列参数（`app/packages/agent-service/src/session-display.ts:22`、`app/packages/agent-service/src/session-display.ts:24`）。
会话 entry 数上限为 10000000，超出时投影报 409（`app/packages/agent-service/src/session-display.ts:5`、`app/packages/agent-service/src/session-display.ts:32`）。
未知的 `leafEntryId` 返回 404（`app/packages/agent-service/src/session-display.ts:35`）。

### 3.2 消息种类与数据

| 角色或类型 | 来源 entry | 关键字段 | 锚点 |
| --- | --- | --- | --- |
| `user` | `message` 且 message.role 为 user | `content`（字符串或 `text`、`image` 块数组）、`timestamp` | `app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:394` |
| `assistant` | `message` 且 message.role 为 assistant | `content`（`text`、`thinking`、`toolCall` 块）、`provider`、`model`、`usage`、`stopReason`、`timestamp`、`durationMs` | `app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:399` |
| `toolResult` | `message` 且 message.role 为 toolResult | `toolCallId`、`toolName`、`content`（`text`、`image` 块）、`details`、`isError`、`durationMs` | `app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:451` |
| `custom` | `custom_message` entry | `customType`、`content`、`display`、`details` | `app/node_modules/@earendil-works/pi-coding-agent/dist/core/messages.d.ts:34` |
| `compactionSummary` | `compaction` entry | `summary`、`tokensBefore`、`timestamp` | `app/node_modules/@earendil-works/pi-coding-agent/dist/core/messages.d.ts:48` |
| `branchSummary` | `branch_summary` entry | `summary`、`fromId`、`timestamp` | `app/node_modules/@earendil-works/pi-coding-agent/dist/core/messages.d.ts:42` |
| `bashExecution` | `message` 且 role 为 bashExecution | `command`、`output`、`exitCode`、`cancelled`、`truncated`、`fullOutputPath` | `app/node_modules/@earendil-works/pi-coding-agent/dist/core/messages.d.ts:16` |

投影在基础消息上追加以下字段（`app/packages/agent-service/src/session-display.ts:44`）。

| 字段 | 出现条件 | 含义 | 锚点 |
| --- | --- | --- | --- |
| `entryId` | 所有消息 | 会话 entry 标识，用于 fork、rollback、read_link | `app/packages/agent-service/src/session-display.ts:47` |
| `messageId` | 所有消息 | 前端引用与跳转使用的稳定消息 id | `app/packages/agent-service/src/session-display.ts:48` |
| `steering` | user 消息且对应 entry 被 `pi-ark.steering` 记录引用 | 标记该消息是运行中插入的 steering 消息 | `app/packages/agent-service/src/session-display.ts:41`、`app/packages/agent-service/src/session-display.ts:49` |
| `contextWindow` | assistant 消息 | 该消息所用模型的上下文窗口 | `app/packages/agent-service/src/session-display.ts:50` |
| `compaction` | `compactionSummary` 消息 | 压缩统计对象 | `app/packages/agent-service/src/session-display.ts:51` |
| `instructions` | project instructions 的自定义消息 | 标记该消息是注入的项目规范 | `app/packages/agent-service/src/session-display.ts:46` |

steering 标记的生成方式是先扫描分支中的 `pi-ark.steering` 自定义 entry，收集其 `data.entryId`（`app/packages/agent-service/src/session-display.ts:7`、`app/packages/agent-service/src/session-display.ts:38`、`app/packages/agent-service/src/session-display.ts:42`）。

`compaction` 对象的字段集合为（`tokensAfter`、`systemPromptTokens`、`summaryTokens`、`retainedTokens`、`durationMs`、`reason`、`summarizerInputTokens`、`summarizerOutputTokens`），见 `app/packages/agent-service/src/compaction-stats.ts:6`。
`durationMs` 与 `reason` 来自 `pi-ark.compaction-timing` 自定义 entry（`app/packages/agent-service/src/compaction-stats.ts:5`、`app/packages/agent-service/src/compaction-stats.ts:17`）。
`tokensAfter` 等于系统提示、摘要、保留消息三者估算值之和（`app/packages/agent-service/src/compaction-stats.ts:36`）。

### 3.3 图像、推理与工具调用

图像只以 content 块出现，块类型为 `image`，携带 `data`（base64）与 `mimeType`（`app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:284`）。
用户消息与工具结果消息都可能包含图像块（`app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:394`、`app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:451`）。
推理内容以 `thinking` 块出现在 assistant 的 content 中，字段为 `thinking`、`thinkingSignature`、`redacted`（`app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:275`）。
工具调用以 `toolCall` 块出现在 assistant 的 content 中，字段集合为（`id`、`name`、`arguments`、`namespace`、`argumentsError`），见 `app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:289`。
工具结果通过独立消息返回，`toolCallId` 把结果与调用关联（`app/node_modules/@earendil-works/pi-ai/dist/types.d.ts:451`）。

流式阶段 `toolcall_start` 只发送 `toolCall` 占位对象（`type`、`id`、`name`、空的 `arguments`），`toolcall_end` 才发送完整调用（`app/packages/agent-service/src/agents.ts:145`、`app/packages/agent-service/src/agents.ts:147`）。

### 3.4 子代理链接

display 消息没有独立的子代理字段。
父会话中的 `subagent` 工具结果是一条 `toolResult` 消息，其文本是 `subagentResult` 的 JSON（`app/packages/agent-service/src/agent-tools/subagent.ts:44`、`app/packages/agent-service/src/agent-tools/subagent.ts:46`）。
该 JSON 为每个任务给出以下字段（`sessionId`、`title`、`state`、`result`、`truncated`、`error`、`sessionLink`、`resultLink`、`leafEntryId`、`usage`），见 `app/packages/agent-service/src/subagents.ts:422`。
后台完成的委派以用户消息形式回到父会话，文本以 `[Delegation result]` 开头（`app/packages/agent-service/src/agents.ts:1143`）。
子代理的运行集合由快照的 `session.subagents` 提供，不依赖消息正文解析（`app/packages/agent-service/src/agents.ts:1556`）。

### 3.5 目标消息解析

`resolveDisplayMessageIndex` 先按 `messageId` 查找，未命中且参数为纯数字时按 1 基序号回退（`app/packages/agent-service/src/session-display.ts:55`）。
该回退用于兼容旧客户端传入数字位置的做法（`app/packages/agent-service/src/session-display.ts:59`）。

## 4. 问题与审批

### 4.1 问题数据结构

问题工具名为 `question` 与 `question_background`（`app/packages/agent-service/src/questions.ts:1`、`app/packages/agent-service/src/questions.ts:2`）。
`QuestionItem` 的字段集合为（`header`、`question`、`options[{label,description}]`、`multiSelect`、`allowCustom`），见 `app/packages/agent-service/src/questions.ts:16`。
`QuestionAnswer` 的字段集合为（`index`、`selected`、`custom`），见 `app/packages/agent-service/src/questions.ts:24`。
`QuestionOutcome` 的 `status` 为 `answered` 或 `unanswered`，`unanswered` 时带 `reason`（`app/packages/agent-service/src/questions.ts:30`）。
`QuestionGroupState` 的 `status` 取值集合为（`pending`、`answered`、`unanswered`），见 `app/packages/agent-service/src/questions.ts:8`、`app/packages/agent-service/src/questions.ts:36`。
`QuestionReason` 的取值集合为（`dismissed`、`user_prompt`、`aborted`、`superseded`、`deleted`、`rollback`），见 `app/packages/agent-service/src/questions.ts:9`。
单个问题组的题目上限为 8，每题选项上限为 12（`app/packages/agent-service/src/questions.ts:46`、`app/packages/agent-service/src/questions.ts:47`）。
选项标签去重，空题或没有选项的题目被丢弃（`app/packages/agent-service/src/questions.ts:79`、`app/packages/agent-service/src/questions.ts:83`）。
非多选题目只保留一个选中项（`app/packages/agent-service/src/questions.ts:98`）。

问题状态由会话消息推导，不需要独立存储（`app/packages/agent-service/src/questions.ts:178`、`app/packages/agent-service/src/questions.ts:179`）。
推导从以下来源读取（assistant 的 toolCall 块、toolResult 的文本 JSON、`pi-ark.question-answer` 自定义消息、用户回复文本），见 `app/packages/agent-service/src/questions.ts:179`、`app/packages/agent-service/src/questions.ts:193`、`app/packages/agent-service/src/questions.ts:203`。
后台问题被用户结算后记录为 `pi-ark.question-state` 自定义 entry（`app/packages/agent-service/src/questions.ts:5`、`app/packages/agent-service/src/agents.ts:814`）。

### 4.2 阻塞式与后台式

| 维度 | 阻塞式问题 | 后台问题 |
| --- | --- | --- |
| 工具 | `question` | `question_background` |
| 工具返回 | 等待用户回答后返回 `QuestionOutcome` | 立即返回 `{token}` |
| 快照字段 | `questions` 与 `waitingForAnswer` | `backgroundQuestions` |
| token | 无 | `Q` 加序号，取当前未占用的最小编号 |
| 结算原因 | 用户新指令、中止、删除、回滚 | 回答、放弃、中止、被新问题取代、删除、回滚 |
| 跨轮保留 | 否 | 是，重开会话时从消息重建 |
| 锚点 | `app/packages/agent-service/src/agents.ts:817`、`app/packages/agent-service/src/agents.ts:923` | `app/packages/agent-service/src/agents.ts:831`、`app/packages/agent-service/src/agents.ts:927` |

阻塞式问题在用户发送新指令时以 `user_prompt` 结算（`app/packages/agent-service/src/agents.ts:707`、`app/packages/agent-service/src/agents.ts:852`）。
中止时阻塞式问题以 `aborted` 结算，后台问题同时写入结算记录（`app/packages/agent-service/src/agents.ts:982`、`app/packages/agent-service/src/agents.ts:856`）。
后台问题的回答通过 `sendBackgroundAnswer` 以新的用户消息送回模型（`app/packages/agent-service/src/agents.ts:780`）。
重开会话时 `restoreBackgroundQuestions` 只恢复仍为 pending 且未结算的问题组（`app/packages/agent-service/src/agents.ts:939`、`app/packages/agent-service/src/agents.ts:944`）。
发现工具调用没有对应结果时，服务端补写 `unanswered` 且原因为 `aborted` 的 toolResult（`app/packages/agent-service/src/agents.ts:951`、`app/packages/agent-service/src/agents.ts:967`）。

### 4.3 审批数据结构

`ToolApprovalRequest` 的 `toolName` 固定为 `bash`，`anchorToolCallId` 指向显示审批卡的父级工具调用（`app/packages/agent-service/src/tool-approvals.ts:13`、`app/packages/agent-service/src/agents.ts:896`）。
子代理发出的删除命令把审批卡挂到父会话，`sessionTitle` 取子任务标题（`app/packages/agent-service/src/agents.ts:891`、`app/packages/agent-service/src/agents.ts:903`）。
`ToolApprovalDecision` 为 `{approved:true}` 或 `{approved:false, reason}`（`app/packages/agent-service/src/tool-approvals.ts:23`）。
关闭原因的取值集合为（`denied`、`aborted`、`deleted`、`rollback`、`unavailable`），见 `app/packages/agent-service/src/tool-approvals.ts:24`。
删除命令的审批模式取值集合为（`on`、`off`、`deny`），见 `app/packages/agent-service/src/tool-approvals.ts:25`。

`on` 模式请求界面审批，`off` 模式直接放行，`deny` 模式直接阻止并返回配置的拒绝文本（`app/packages/agent-service/src/agent-tools/tool-approval.ts:28`、`app/packages/agent-service/src/agent-tools/tool-approval.ts:29`）。
删除检测覆盖以下命令形式（`rm`、`rmdir`、`unlink`、`shred`、`find -delete`、`find -exec`、`git clean -f`、`git rm`、shell 的 `-c` 脚本、`eval`），见 `app/packages/agent-service/src/tool-approvals.ts:47`、`app/packages/agent-service/src/tool-approvals.ts:206`。
检测跳过带 `--dry-run` 的 `git clean` 和带 `--cached` 的 `git rm`（`app/packages/agent-service/src/tool-approvals.ts:168`、`app/packages/agent-service/src/tool-approvals.ts:172`）。

审批是阻塞式的：`requestDeleteApproval` 返回一个 Promise，直到出现以下结果之一（用户批准、用户拒绝、连接中止、会话关闭），见 `app/packages/agent-service/src/agents.ts:888`、`app/packages/agent-service/src/agents.ts:906`。
待审批请求存放在 `handle.pendingApprovals`，键为 `approvalId`（`app/packages/agent-service/src/agents.ts:85`、`app/packages/agent-service/src/agents.ts:908`）。
快照的 `approvals` 字段直接列出待审批请求，`waitingForApproval` 表示集合非空（`app/packages/agent-service/src/agents.ts:1566`、`app/packages/agent-service/src/agents.ts:1568`）。

## 5. 子代理

### 5.1 状态结构

任务状态的取值集合为（`queued`、`running`、`completed`、`failed`、`cancelled`、`interrupted`），见 `app/packages/agent-service/src/subagent-types.ts:1`。
`isSubagentActive` 把 `queued` 与 `running` 视为活动状态（`app/packages/agent-service/src/subagent-types.ts:45`）。
任务输入的字段集合为（`sessionId`、`title`、`task`、`expectedResult`、`tier`、`references`），见 `app/packages/agent-service/src/subagent-types.ts:4`。
任务记录额外包含以下内容（会话链接、状态、配置快照、时间戳、当前工具、结果、结果链接、截断标记、错误、用量），见 `app/packages/agent-service/src/subagent-types.ts:7`。
运行记录包含以下内容（父会话链接、`toolCallId`、模型、思考等级、工具列表、系统提示追加、预设、任务数组），见 `app/packages/agent-service/src/subagent-types.ts:26`。
`SubagentConfigurationSnapshot` 的字段集合为（`model`、`thinkingLevel`、`tools`、`systemPromptAppend`、`tier`），见 `app/packages/agent-service/src/subagent-types.ts:6`。
用量 `SubagentUsage` 的字段集合为（`input`、`output`、`cacheRead`、`cacheWrite`、`cost`），见 `app/packages/agent-service/src/subagent-types.ts:5`。

### 5.2 存储与查询

运行记录存放在工作区的 `.arkcode/agents/subagent-runs/<runId>.json`（`app/packages/agent-service/src/subagent-store.ts:22`、`app/packages/agent-service/src/subagent-store.ts:45`）。
加载时把仍为活动状态的任务改成 `interrupted` 并写入错误说明（`app/packages/agent-service/src/subagent-store.ts:31`、`app/packages/agent-service/src/subagent-store.ts:33`）。
`state(workspace, sessionId)` 返回以该会话为父的 `runs`；当该会话本身是子任务时，额外返回同一父会话的 `parentRuns` 与 `origin`（`app/packages/agent-service/src/subagent-store.ts:61`、`app/packages/agent-service/src/subagent-store.ts:68`、`app/packages/agent-service/src/subagent-store.ts:69`）。
`managed` 表示该会话当前是活动子任务，由父会话控制（`app/packages/agent-service/src/subagent-store.ts:70`）。
`findTask` 按创建时间倒序查找拥有该会话的任务（`app/packages/agent-service/src/subagent-store.ts:74`）。

`GET /api/workspaces/:workspaceId/sessions/:sessionId/subagents` 加载记录后返回 `SubagentSessionState`（`app/packages/agent-service/src/index.ts:491`）。
该路由不校验会话存在，仅校验工作区（`app/packages/agent-service/src/index.ts:492`、`app/packages/agent-service/src/workspaces.ts:67`）。

### 5.3 运行与事件

委派运行创建 `SubagentRun`，为每个任务生成 `sessionId`、`sessionLink`、`configuration` 与引用列表（`app/packages/agent-service/src/subagents.ts:173`）。
并发上限为全局 8、单父会话 4（`app/packages/agent-service/src/subagents.ts:92`）。
任务执行期间在工具调用上流式回报进度，进度对象由 `subagentResult` 生成（`app/packages/agent-service/src/subagents.ts:334`、`app/packages/agent-service/src/agent-tools/subagent.ts:44`）。
记录每次保存后通过 `onChange` 通知父会话与所有子会话的已连接客户端（`app/packages/agent-service/src/agents.ts:317`、`app/packages/agent-service/src/agents.ts:320`）。
任务结果截断为 4096 字节或 200 行，并记录 `truncated` 与 `resultLeafEntryId`（`app/packages/agent-service/src/subagents.ts:357`、`app/packages/agent-service/src/subagents.ts:359`、`app/packages/agent-service/src/subagents.ts:360`）。
子任务完成状态由最终 assistant 消息的 `stopReason` 决定，`stop` 且文本非空记为 `completed`，否则记为 `failed`（`app/packages/agent-service/src/subagents.ts:366`、`app/packages/agent-service/src/subagents.ts:369`）。
中止时任务状态记为 `cancelled`（`app/packages/agent-service/src/subagents.ts:365`、`app/packages/agent-service/src/subagents.ts:381`）。

## 6. HTTP 路由

### 6.1 健康检查与认证

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/health` | 返回状态、服务版本、home、`serviceApi`、web 版本 | `app/packages/agent-service/src/index.ts:135` |
| POST | `/api/auth/login` | 用户名与密码登录，写会话 cookie | `app/packages/agent-service/src/index.ts:136` |
| POST | `/api/auth/logout` | 注销会话 | `app/packages/agent-service/src/index.ts:141` |
| GET | `/api/auth/session` | 返回已认证状态与用户名 | `app/packages/agent-service/src/index.ts:145` |

除 `/api/health` 与 `/api/auth/login` 外，所有 `/api/` 与 `/ws/` 路径都要求认证（`app/packages/agent-service/src/index.ts:121`、`app/packages/agent-service/src/index.ts:122`）。

### 6.2 工作区

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/workspaces` | 列出已注册工作区 | `app/packages/agent-service/src/index.ts:147` |
| GET | `/api/directories` | 按路径前缀列出候选目录 | `app/packages/agent-service/src/index.ts:148` |
| POST | `/api/workspaces` | 添加工作区并初始化状态目录 | `app/packages/agent-service/src/index.ts:149` |
| PATCH | `/api/workspaces/:workspaceId` | 重命名工作区 | `app/packages/agent-service/src/index.ts:160` |
| POST | `/api/workspaces/:workspaceId/move` | 调整工作区顺序 | `app/packages/agent-service/src/index.ts:167` |
| DELETE | `/api/workspaces/:workspaceId` | 移除工作区，可选清空 Memory 存储 | `app/packages/agent-service/src/index.ts:176` |

### 6.3 会话

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/workspaces/:workspaceId/sessions` | 列出会话，含元数据与子代理来源 | `app/packages/agent-service/src/index.ts:451` |
| GET | `/api/workspaces/:workspaceId/session-statuses` | 列出已加载运行时的状态 | `app/packages/agent-service/src/index.ts:454` |
| POST | `/api/workspaces/:workspaceId/sessions` | 创建会话，返回 id | `app/packages/agent-service/src/index.ts:457` |
| GET | `/api/workspaces/:workspaceId/session-groups` | 列出会话分组 | `app/packages/agent-service/src/index.ts:461` |
| POST | `/api/workspaces/:workspaceId/session-groups` | 创建分组 | `app/packages/agent-service/src/index.ts:462` |
| PATCH | `/api/workspaces/:workspaceId/session-groups/:groupId` | 重命名分组 | `app/packages/agent-service/src/index.ts:463` |
| DELETE | `/api/workspaces/:workspaceId/session-groups/:groupId` | 删除分组并清理会话引用 | `app/packages/agent-service/src/index.ts:464` |
| POST | `/api/workspaces/:workspaceId/session-groups/:groupId/move` | 调整分组顺序 | `app/packages/agent-service/src/index.ts:465` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/autoname` | 手动触发自动命名 | `app/packages/agent-service/src/index.ts:470` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/fork` | 从指定 entry 复制出新会话 | `app/packages/agent-service/src/index.ts:471` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/rollback` | 回滚最近一轮并写入回滚标记 | `app/packages/agent-service/src/index.ts:472` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/rollback/restore` | 恢复回滚前的草稿与分支 | `app/packages/agent-service/src/index.ts:473` |
| PATCH | `/api/workspaces/:workspaceId/sessions/:sessionId/queue/:itemId` | 改序或改排队消息类型 | `app/packages/agent-service/src/index.ts:474` |
| DELETE | `/api/workspaces/:workspaceId/sessions/:sessionId/queue/:itemId` | 取出排队消息并返回文本 | `app/packages/agent-service/src/index.ts:475` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/queue/merge-follow-ups` | 合并所有 followUp 消息 | `app/packages/agent-service/src/index.ts:476` |
| PATCH | `/api/workspaces/:workspaceId/sessions/:sessionId` | 修改标题、置顶、归档、分组 | `app/packages/agent-service/src/index.ts:477` |
| DELETE | `/api/workspaces/:workspaceId/sessions/:sessionId` | 删除会话并清理子代理记录 | `app/packages/agent-service/src/index.ts:486` |
| GET | `/api/workspaces/:workspaceId/sessions/:sessionId/subagents` | 返回子代理运行状态 | `app/packages/agent-service/src/index.ts:491` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/reload` | 重载会话资源与扩展 | `app/packages/agent-service/src/index.ts:496` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/abort` | 中止当前运行 | `app/packages/agent-service/src/index.ts:500` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/questions/:toolCallId/answer` | 回答指定问题组 | `app/packages/agent-service/src/index.ts:504` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/questions/:toolCallId/dismiss` | 放弃指定问题组 | `app/packages/agent-service/src/index.ts:508` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/approvals/:approvalId/approve` | 批准删除命令 | `app/packages/agent-service/src/index.ts:512` |
| POST | `/api/workspaces/:workspaceId/sessions/:sessionId/approvals/:approvalId/deny` | 拒绝删除命令 | `app/packages/agent-service/src/index.ts:516` |

### 6.4 设置、模型与认证流程

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/settings/global` | 返回全局偏好、模型选择、队列模式、provider 列表 | `app/packages/agent-service/src/index.ts:200` |
| PUT | `/api/settings/global` | 保存默认模型、思考等级与队列模式 | `app/packages/agent-service/src/index.ts:353` |
| PUT | `/api/settings/agent-defaults` | 只保存队列模式、压缩开关、重试开关 | `app/packages/agent-service/src/index.ts:354` |
| GET | `/api/settings/preferences` | 返回原始 `GlobalPreferences` | `app/packages/agent-service/src/index.ts:369` |
| PUT | `/api/settings/preferences` | 保存文件浏览偏好 | `app/packages/agent-service/src/index.ts:377` |
| GET | `/api/settings/models` | 按 provider 列出可选模型 | `app/packages/agent-service/src/index.ts:326` |
| GET | `/api/settings/model-preferences` | 返回全部模型与启用状态、默认模型 | `app/packages/agent-service/src/index.ts:343` |
| PUT | `/api/settings/model-preferences` | 保存启用模型与默认模型 | `app/packages/agent-service/src/index.ts:344` |
| POST | `/api/settings/models/refresh` | 刷新 provider 模型目录 | `app/packages/agent-service/src/index.ts:345` |
| GET | `/api/settings/session-models` | 返回会话可用的启用模型 | `app/packages/agent-service/src/index.ts:346` |
| POST | `/api/settings/providers/:providerId/api-key` | 保存 provider 的 API key | `app/packages/agent-service/src/index.ts:347` |
| DELETE | `/api/settings/providers/:providerId/credential` | 断开 provider 凭据 | `app/packages/agent-service/src/index.ts:348` |
| POST | `/api/settings/subscription-logins` | 启动订阅登录流程 | `app/packages/agent-service/src/index.ts:349` |
| GET | `/api/settings/subscription-logins/:flowId` | 查询登录流程状态与提示 | `app/packages/agent-service/src/index.ts:350` |
| POST | `/api/settings/subscription-logins/:flowId/answer` | 提交登录提示的输入 | `app/packages/agent-service/src/index.ts:351` |
| DELETE | `/api/settings/subscription-logins/:flowId` | 取消登录流程 | `app/packages/agent-service/src/index.ts:352` |
| GET | `/api/settings/system-prompt` | 预览渲染后的系统提示 | `app/packages/agent-service/src/index.ts:355` |
| PUT | `/api/settings/system-prompt` | 保存系统提示追加文本 | `app/packages/agent-service/src/index.ts:356` |
| GET | `/api/settings/project-instructions` | 返回项目规范设置、文件摘要与预览 | `app/packages/agent-service/src/index.ts:362` |
| PUT | `/api/settings/project-instructions` | 保存项目规范模式与追加文本 | `app/packages/agent-service/src/index.ts:363` |
| GET | `/api/settings/terminal` | 返回终端设置、可用 shell 与平台 | `app/packages/agent-service/src/index.ts:367` |
| PUT | `/api/settings/terminal` | 校验并保存终端设置 | `app/packages/agent-service/src/index.ts:368` |
| PUT | `/api/settings/cache-retention` | 保存全局缓存保留策略 | `app/packages/agent-service/src/index.ts:370` |
| PUT | `/api/settings/model-presets` | 保存模型预设并广播 | `app/packages/agent-service/src/index.ts:371` |
| PUT | `/api/settings/approvals` | 保存全局删除命令审批设置 | `app/packages/agent-service/src/index.ts:378` |
| GET | `/api/workspaces/:workspaceId/approvals` | 返回全局、覆盖与生效审批设置 | `app/packages/agent-service/src/index.ts:379` |
| PUT | `/api/workspaces/:workspaceId/approvals` | 保存工作区审批覆盖或恢复继承 | `app/packages/agent-service/src/index.ts:380` |
| GET | `/api/settings/session-automation` | 返回自动命名、分组、空闲压缩设置 | `app/packages/agent-service/src/index.ts:201` |
| PUT | `/api/settings/session-automation` | 保存会话自动化设置 | `app/packages/agent-service/src/index.ts:202` |
| GET | `/api/settings/provider-plugins` | 列出已安装 provider 插件与诊断 | `app/packages/agent-service/src/index.ts:327` |
| POST | `/api/settings/provider-plugins/reload` | 重载插件并刷新模型 | `app/packages/agent-service/src/index.ts:328` |
| POST | `/api/settings/provider-instances` | 创建 provider 实例 | `app/packages/agent-service/src/index.ts:333` |
| DELETE | `/api/settings/provider-instances/:providerId` | 删除 provider 实例 | `app/packages/agent-service/src/index.ts:338` |

### 6.5 Skills、Extensions 与 MCP

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/skills` | 按 scope 分别列出技能（builtin、global、workspace） | `app/packages/agent-service/src/index.ts:381` |
| PUT | `/api/skills/selection` | 保存禁用技能选择并重建列表 | `app/packages/agent-service/src/index.ts:382` |
| POST | `/api/skills/reload` | 重载空闲会话的技能 | `app/packages/agent-service/src/index.ts:388` |
| GET | `/api/extensions` | 列出扩展、工具、命令与诊断 | `app/packages/agent-service/src/index.ts:389` |
| POST | `/api/extensions/reload` | 重载空闲会话的扩展 | `app/packages/agent-service/src/index.ts:390` |
| GET | `/api/mcp` | 列出全局与项目 MCP server 状态 | `app/packages/agent-service/src/index.ts:391` |
| PUT | `/api/mcp/servers/:name/state` | 启用或停用某个 MCP server | `app/packages/agent-service/src/index.ts:392` |
| PUT | `/api/mcp/servers/:name/advanced` | 设置 playwright 高级能力开关 | `app/packages/agent-service/src/index.ts:397` |
| GET | `/api/mcp/configured` | 返回 `mcp.json` 中已配置的 server | `app/packages/agent-service/src/index.ts:402` |
| GET | `/api/mcp/browser` | 返回浏览器安装状态与日志 | `app/packages/agent-service/src/index.ts:403` |
| POST | `/api/mcp/install-browser` | 启动 Chromium 安装 | `app/packages/agent-service/src/index.ts:404` |

### 6.6 Memory

Memory 路由由 `registerMemoryRoutes` 注册（`app/packages/agent-service/src/memory-routes.ts:20`）。

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/settings/memory` | 返回全局 Memory 默认值与主动提示文本 | `app/packages/agent-service/src/memory-routes.ts:22` |
| PATCH | `/api/settings/memory` | 修改全局 Memory 默认值 | `app/packages/agent-service/src/memory-routes.ts:23` |
| GET | `/api/workspaces/:workspaceId/memory` | 返回 Memory 快照，含条目与待确认提议 | `app/packages/agent-service/src/memory-routes.ts:27` |
| GET | `/api/workspaces/:workspaceId/memory/settings` | 返回工作区 Memory 设置与生效值 | `app/packages/agent-service/src/memory-routes.ts:28` |
| PATCH | `/api/workspaces/:workspaceId/memory/settings` | 修改工作区 Memory 覆盖值 | `app/packages/agent-service/src/memory-routes.ts:29` |
| PUT | `/api/workspaces/:workspaceId/memory/settings` | 兼容接口，按旧格式写入启用与索引开关 | `app/packages/agent-service/src/memory-routes.ts:35` |
| POST | `/api/workspaces/:workspaceId/memory/entries` | 新建 Memory 条目 | `app/packages/agent-service/src/memory-routes.ts:40` |
| PATCH | `/api/workspaces/:workspaceId/memory/entries/:entryId` | 修改条目，需带 revision | `app/packages/agent-service/src/memory-routes.ts:45` |
| DELETE | `/api/workspaces/:workspaceId/memory/entries/:entryId` | 删除条目，需带 revision | `app/packages/agent-service/src/memory-routes.ts:46` |
| POST | `/api/workspaces/:workspaceId/memory/entries/:entryId/check-source` | 检查来源消息是否仍在，必要时标记缺失 | `app/packages/agent-service/src/memory-routes.ts:52` |
| GET | `/api/workspaces/:workspaceId/memory/proposals/:proposalId` | 返回提议、来源可用性与匹配条目 | `app/packages/agent-service/src/memory-routes.ts:60` |
| POST | `/api/workspaces/:workspaceId/memory/proposals/:proposalId/confirm` | 确认提议，历史分支需显式复核 | `app/packages/agent-service/src/memory-routes.ts:67` |
| POST | `/api/workspaces/:workspaceId/memory/proposals/:proposalId/dismiss` | 放弃提议 | `app/packages/agent-service/src/memory-routes.ts:79` |
| GET | `/api/workspaces/:workspaceId/memory/export` | 导出 `MEMORY.md` | `app/packages/agent-service/src/memory-routes.ts:80` |

### 6.7 文件、终端与 Notebook

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/workspaces/:workspaceId/files` | 列出目录项，隐藏文件由偏好控制 | `app/packages/agent-service/src/index.ts:405` |
| POST | `/api/workspaces/:workspaceId/file-links/resolve` | 解析消息中的引用链接 | `app/packages/agent-service/src/index.ts:410` |
| GET | `/api/workspaces/:workspaceId/file-search` | 文件名与内容搜索 | `app/packages/agent-service/src/index.ts:411` |
| GET | `/api/workspaces/:workspaceId/file` | 文本或图片预览，受大小上限约束 | `app/packages/agent-service/src/index.ts:416` |
| GET | `/api/workspaces/:workspaceId/image` | 返回图片字节流 | `app/packages/agent-service/src/index.ts:422` |
| GET | `/api/workspaces/:workspaceId/download` | 以附件形式下载文件 | `app/packages/agent-service/src/index.ts:430` |
| GET | `/api/workspaces/:workspaceId/terminals` | 列出非临时终端 | `app/packages/agent-service/src/index.ts:437` |
| POST | `/api/workspaces/:workspaceId/terminals` | 新建终端 | `app/packages/agent-service/src/index.ts:438` |
| DELETE | `/api/workspaces/:workspaceId/terminals/:terminalId` | 关闭终端 | `app/packages/agent-service/src/index.ts:443` |
| GET | `/api/workspaces/:workspaceId/notebook` | 读取工作区 notebook | `app/packages/agent-service/src/index.ts:448` |
| PUT | `/api/workspaces/:workspaceId/notebook` | 保存工作区 notebook | `app/packages/agent-service/src/index.ts:449` |

终端输出通过 WebSocket 推送以下帧（`output`、`exit`、`ready`、`error`），客户端回送以下帧（`input`、`resize`），见 `app/packages/agent-service/src/terminal.ts:65`、`app/packages/agent-service/src/terminal.ts:88`、`app/packages/agent-service/src/terminal.ts:102`。
`GET /ws/terminal/:workspaceId` 用全局终端设置打开临时终端（`app/packages/agent-service/src/index.ts:560`、`app/packages/agent-service/src/terminal.ts:161`）。
`GET /ws/terminal/:workspaceId/:terminalId` 按 `offset` 回放历史输出（`app/packages/agent-service/src/index.ts:577`、`app/packages/agent-service/src/terminal.ts:86`）。

### 6.8 组件、维护与发布信息

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/api/components` | 返回组件版本、兼容性、客户端记录、任务与 feed | `app/packages/agent-service/src/index.ts:265`、`app/packages/agent-service/src/components.ts:70` |
| GET | `/api/components/jobs/:jobId` | 查询单个更新任务 | `app/packages/agent-service/src/index.ts:266` |
| GET | `/api/components/events` | SSE 推送 `components-changed` 与 `job-changed` | `app/packages/agent-service/src/index.ts:271`、`app/packages/agent-service/src/index.ts:620` |
| POST | `/api/components/agent-service/update` | 启动服务更新任务 | `app/packages/agent-service/src/index.ts:294` |
| POST | `/api/components/agent-service/rollback` | 启动服务回滚任务 | `app/packages/agent-service/src/index.ts:298` |
| POST | `/api/components/agents-web/update` | 启动 Web 更新任务 | `app/packages/agent-service/src/index.ts:302` |
| POST | `/api/components/agents-web/rollback` | 启动 Web 回滚任务 | `app/packages/agent-service/src/index.ts:306` |
| POST | `/api/components/agents-web/reload` | 切换已在磁盘上的 Web 版本 | `app/packages/agent-service/src/index.ts:310` |
| POST | `/api/components/agent-service/shutdown` | 触发服务退出，供安装器重启 | `app/packages/agent-service/src/index.ts:319` |
| GET | `/api/settings/release` | 返回服务版本、pi core 版本与路径 | `app/packages/agent-service/src/index.ts:203`、`app/packages/agent-service/src/pi-core.ts:62` |
| POST | `/api/settings/release/update` | 已废弃，返回 409 并指向组件接口 | `app/packages/agent-service/src/index.ts:204` |
| POST | `/api/settings/release/restart` | 已废弃，返回 409 并指向组件接口 | `app/packages/agent-service/src/index.ts:205` |
| POST | `/api/settings/release/rollback` | 已废弃，返回 409 并指向组件接口 | `app/packages/agent-service/src/index.ts:206` |

维护类接口要求安装版布局，未安装时返回 409（`app/packages/agent-service/src/index.ts:219`）。
`agents-web/reload` 与 `agent-service/shutdown` 额外要求 loopback 地址与 Bearer 管理令牌（`app/packages/agent-service/src/index.ts:311`、`app/packages/agent-service/src/index.ts:320`、`app/packages/agent-service/src/components.ts:516`）。

### 6.9 静态 Web 资源

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| GET | `/` | 返回 Web 入口页面 | `app/packages/agent-service/src/index.ts:613` |
| GET | `/*` | 返回静态资源，未知路径回退到 `index.html` | `app/packages/agent-service/src/index.ts:614`、`app/packages/agent-service/src/index.ts:606` |

### 6.10 WebSocket 路由汇总

| 方法 | 路径 | 用途 | 锚点 |
| --- | --- | --- | --- |
| WS | `/ws/agent/:workspaceId/:sessionId` | 会话快照、事件流与命令通道 | `app/packages/agent-service/src/index.ts:521` |
| WS | `/ws/terminal/:workspaceId` | 临时终端 | `app/packages/agent-service/src/index.ts:560` |
| WS | `/ws/terminal/:workspaceId/:terminalId` | 已有终端的输出流与控制 | `app/packages/agent-service/src/index.ts:577` |

## 7. 设置与持久化偏好

### 7.1 全局偏好文件

全局偏好在 `<ARKCODE_HOME>/config.json` 的 `preferences` 字段中（`app/packages/agent-service/src/config.ts:59`、`app/packages/agent-service/src/config.ts:61`、`app/packages/agent-service/src/config.ts:50`）。
`GlobalPreferences` 的字段集合为（agent、files、terminal、skills、memory、approvals、modelPresets、sessionAutomation、cacheRetention），见 `app/packages/agent-service/src/config.ts:44`。

| 设置键 | 类型 | 含义 | 锚点 |
| --- | --- | --- | --- |
| `agent.systemPrompt.append` | string | 追加到系统提示的全局文本 | `app/packages/agent-service/src/config.ts:46` |
| `agent.projectInstructions.mode` | `system` 或 `message` | 项目规范注入系统提示或以消息注入 | `app/packages/agent-service/src/project-instructions-settings.ts:5` |
| `agent.projectInstructions.append` | string | 追加到项目规范文本，上限 20000 字符 | `app/packages/agent-service/src/project-instructions-settings.ts:1`、`app/packages/agent-service/src/project-instructions-settings.ts:6` |
| `files.showHiddenFiles` | boolean | 文件树是否显示点开头文件 | `app/packages/agent-service/src/config.ts:48` |
| `files.maxPreviewSizeMb` | number | 预览大小上限，取值 1 到 100 | `app/packages/agent-service/src/config.ts:48`、`app/packages/agent-service/src/config.ts:524` |
| `terminal.shell` | 枚举 | 终端 shell 选择 | `app/packages/agent-service/src/terminal-shells.ts:5`、`app/packages/agent-service/src/terminal-shells.ts:7` |
| `terminal.executable` | string | 自定义 shell 路径 | `app/packages/agent-service/src/terminal-shells.ts:7` |
| `terminal.args` | string[] | 追加的 shell 参数 | `app/packages/agent-service/src/terminal-shells.ts:7` |
| `terminal.env` | Record<string,string> | 追加的环境变量 | `app/packages/agent-service/src/terminal-shells.ts:7` |
| `skills.disabledBuiltin` | string[] | 禁用的内置技能名 | `app/packages/agent-service/src/config.ts:37` |
| `skills.disabledGlobal` | string[] | 禁用的全局技能名 | `app/packages/agent-service/src/config.ts:38` |
| `skills.disabledWorkspace` | Record<string,string[]> | 按工作区 id 记录禁用技能名 | `app/packages/agent-service/src/config.ts:39` |
| `memory.enabled` | boolean | Memory 总开关，默认 false | `app/packages/agent-service/src/memory-settings.ts:1`、`app/packages/agent-service/src/memory-settings.ts:17` |
| `memory.autoIndex` | boolean | 自动建立索引，默认 false | `app/packages/agent-service/src/memory-settings.ts:3` |
| `memory.proactive` | boolean | 主动提示写入 Memory，默认 false | `app/packages/agent-service/src/memory-settings.ts:4` |
| `memory.reviewEntries` | boolean | 新条目进入待复核状态，默认 true | `app/packages/agent-service/src/memory-settings.ts:5`、`app/packages/agent-service/src/memory-settings.ts:17` |
| `approvals.deleteCommands` | `on`、`off`、`deny` | 删除命令审批模式 | `app/packages/agent-service/src/tool-approvals.ts:25`、`app/packages/agent-service/src/config.ts:42` |
| `approvals.deleteCommandsDenyMessage` | string | `deny` 模式回给模型的拒绝说明 | `app/packages/agent-service/src/tool-approvals.ts:26` |
| `modelPresets.defaultPresetId` | string | 默认模型预设 id | `app/packages/agent-service/src/model-presets.ts:27` |
| `modelPresets.presets` | ModelPreset[] | 预设列表，上限 20 个，每个预设上限 12 个 tier | `app/packages/agent-service/src/model-presets.ts:25`、`app/packages/agent-service/src/model-presets.ts:8` |
| `sessionAutomation.autoName.enabled` | boolean | 自动生成会话标题，默认开启 | `app/packages/agent-service/src/session-automation-settings.ts:26` |
| `sessionAutomation.autoName.prompt` | string | 命名提示词，上限 4000 字符 | `app/packages/agent-service/src/session-automation-settings.ts:4`、`app/packages/agent-service/src/session-automation-settings.ts:26` |
| `sessionAutomation.autoGroup.enabled` | boolean | 自动分组，默认关闭 | `app/packages/agent-service/src/session-automation-settings.ts:26` |
| `sessionAutomation.idleCompact.enabled` | boolean | 空闲会话自动压缩，默认关闭 | `app/packages/agent-service/src/session-automation-settings.ts:26` |
| `sessionAutomation.idleCompact.minutes` | number | 空闲压缩起始分钟，默认 50，范围 5 到 1440 | `app/packages/agent-service/src/session-automation-settings.ts:6`、`app/packages/agent-service/src/session-automation-settings.ts:8` |
| `sessionAutomation.idleCompact.maxMinutes` | number | 空闲压缩上限分钟，默认 59，需大于起始值 | `app/packages/agent-service/src/session-automation-settings.ts:7`、`app/packages/agent-service/src/session-automation-settings.ts:89` |
| `sessionAutomation.utilityModel` | `{provider,id}` 或 null | 命名与分组使用的模型，null 表示沿用会话模型 | `app/packages/agent-service/src/session-automation-settings.ts:22` |
| `cacheRetention` | `short` 或 `long` | 默认缓存保留策略 | `app/packages/agent-service/src/config.ts:56`、`app/packages/agent-service/src/cache-retention.ts:5` |

模型预设的 `ModelPreset` 字段集合为（`id`、`name`、`tiers`），每个 tier 的字段集合为（`id`、`name`、`description`、`model`、`thinkingLevel`），见 `app/packages/agent-service/src/model-presets.ts:13`、`app/packages/agent-service/src/model-presets.ts:25`。
`model` 为 null 表示沿用主会话模型与思考等级（`app/packages/agent-service/src/model-presets.ts:19`）。
思考等级的取值集合为（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`），见 `app/packages/agent-service/src/model-presets.ts:3`。

终端设置保存前会解析一次 shell，确认可执行文件存在（`app/packages/agent-service/src/config.ts:535`、`app/packages/agent-service/src/terminal-shells.ts:107`）。
可用 shell 的发现结果不写入偏好，每次按环境重新扫描（`app/packages/agent-service/src/terminal-shells.ts:36`、`app/packages/agent-service/src/index.ts:367`）。

### 7.2 pi 设置管理器中的键

以下设置由 pi 的 `SettingsManager` 持久化到 `<pi-agent>/settings.json`（默认模型、思考等级、队列模式、压缩开关、重试开关），见 `app/packages/agent-service/src/settings.ts:34`、`app/packages/agent-service/src/config.ts:64`。

| 设置键 | 类型 | 含义 | 锚点 |
| --- | --- | --- | --- |
| 默认 provider 与 model | string | 新会话使用的模型 | `app/packages/agent-service/src/settings.ts:437` |
| 默认思考等级 | string | 新会话使用的思考等级 | `app/packages/agent-service/src/settings.ts:438` |
| `steeringMode` | `all` 或 `one-at-a-time` | steering 消息的投递节奏 | `app/packages/agent-service/src/settings.ts:411` |
| `followUpMode` | `all` 或 `one-at-a-time` | followUp 消息的投递节奏 | `app/packages/agent-service/src/settings.ts:412` |
| 压缩开关 | boolean | 是否允许自动压缩 | `app/packages/agent-service/src/settings.ts:413` |
| 重试开关 | boolean | 是否允许自动重试 | `app/packages/agent-service/src/settings.ts:414` |
| 启用模型列表 | string[] | 模型选择器与预设校验使用的白名单 | `app/packages/agent-service/src/settings.ts:432`、`app/packages/agent-service/src/settings.ts:299` |

服务在缺少 cache warming 配置时写入 `streaming` 模式，避免采用 SDK 的 `idle` 默认值（`app/packages/agent-service/src/settings.ts:45`、`app/packages/agent-service/src/settings.ts:47`）。

### 7.3 工作区级持久化

| 文件或目录 | 内容 | 锚点 |
| --- | --- | --- |
| `.arkcode/agents/sessions-meta.json` | 会话元数据与会话分组 | `app/packages/agent-service/src/session-metadata.ts:25`、`app/packages/agent-service/src/session-metadata.ts:10` |
| `.arkcode/agents/settings.json` | 工作区审批覆盖 | `app/packages/agent-service/src/approval-settings.ts:20`、`app/packages/agent-service/src/approval-settings.ts:14` |
| `.arkcode/agents/notebook.md` | 工作区 notebook 文本 | `app/packages/agent-service/src/workspace-notebook.ts:8` |
| `.arkcode/agents/subagent-runs/` | 子代理运行记录，每个运行一个 JSON | `app/packages/agent-service/src/subagent-store.ts:22` |
| `.arkcode/agents/sessions/` | 会话 JSONL 文件 | `app/packages/agent-service/src/config.ts:512` |
| `<ARKCODE_HOME>/memory/<storeId>.json` | Memory 条目、提议与工作区覆盖值 | `app/packages/agent-service/src/workspace-memory.ts:330`、`app/packages/agent-service/src/workspace-memory.ts:336` |

会话元数据字段集合为（`pinned`、`archived`、`groups`、`cacheRetention`、`modelPreset`、`nameSource`、`autoNameTurns`、`autoGroupTurns`、`idleCompactActivityAt`、`updatedAt`），见 `app/packages/agent-service/src/session-metadata.ts:8`。
`nameSource` 标注标题由用户设置还是自动生成（`app/packages/agent-service/src/session-metadata.ts:7`）。
`autoNameTurns` 与 `autoGroupTurns` 记录自动化已处理过的完成轮次，取值 1 到 3（`app/packages/agent-service/src/session-metadata.ts:14`）。
`idleCompactActivityAt` 记录上次尝试空闲压缩时的最后消息时间（`app/packages/agent-service/src/session-metadata.ts:8`、`app/packages/agent-service/src/session-metadata.ts:20`）。
会话分组只包含 `id` 与 `name` 字段（`app/packages/agent-service/src/session-metadata.ts:6`）。

工作区审批文件只有存在且非 null 的 `approvals` 字段时构成覆盖，否则继承全局值（`app/packages/agent-service/src/approval-settings.ts:14`、`app/packages/agent-service/src/approval-settings.ts:63`）。
审批视图返回以下字段（`global`、`override`、`effective`），见 `app/packages/agent-service/src/approval-settings.ts:6`、`app/packages/agent-service/src/approval-settings.ts:72`。

工作区 Memory 设置返回 `defaults`、`overrides`、`effective`（`app/packages/agent-service/src/memory-settings.ts:8`）。
`effective` 由默认值与覆盖值合并，且 `autoIndex`、`proactive`、`reviewEntries` 在 `enabled` 为 false 时结果为 false，见 `app/packages/agent-service/src/memory-settings.ts:60`。

### 7.4 只存在于内存的会话状态

当前会话的 `modelPresetId` 与 `cacheRetention` 覆盖值保存在运行时内存中（`app/packages/agent-service/src/agents.ts:295`、`app/packages/agent-service/src/cache-retention.ts:24`）。
`set-model-preset` 同时写入会话元数据的 `modelPreset` 字段，重开会话时恢复（`app/packages/agent-service/src/agents.ts:494`、`app/packages/agent-service/src/session-metadata.ts:8`）。
`set-cache-retention` 写入会话元数据的 `cacheRetention` 字段（`app/packages/agent-service/src/agents.ts:482`、`app/packages/agent-service/src/session-metadata.ts:8`）。
会话元数据的 `modelPreset` 与 `cacheRetention` 在空值时删除对应键（`app/packages/agent-service/src/session-metadata.ts:79`、`app/packages/agent-service/src/session-metadata.ts:80`）。

## 能力 ID 清单（SV）

| ID | 能力 | 说明 | 锚点 |
| --- | --- | --- | --- |
| SV-01 | 会话连接与首屏快照 | 建立 WebSocket 后在一条 snapshot 中给出窗口消息与会话状态 | `app/packages/agent-service/src/agents.ts:671`、`app/packages/agent-service/src/agents.ts:680` |
| SV-02 | 追加式增量快照 | `stream=2` 客户端按 `messageSliceOffset` 追加新消息 | `app/packages/agent-service/src/agents.ts:1527`、`app/packages/agent-service/src/agents.ts:1549` |
| SV-03 | 回滚截断补丁 | 回滚后用空切片与新的总数通知客户端裁剪尾部 | `app/packages/agent-service/src/agents.ts:1531`、`app/packages/agent-service/src/agents.ts:1549` |
| SV-04 | 更早消息分页 | `load-earlier` 前移一页并重发快照 | `app/packages/agent-service/src/agents.ts:685`、`app/packages/agent-service/src/agents.ts:229` |
| SV-05 | 历史分支只读视图 | `leafEntryId` 连接展示任意历史分支，仅允许继续加载更早消息 | `app/packages/agent-service/src/index.ts:530`、`app/packages/agent-service/src/session-display.ts:36` |
| SV-06 | 完整流式事件 | 默认通道转发 SDK 事件对象给前端 | `app/packages/agent-service/src/agents.ts:1333` |
| SV-07 | 精简流式增量 | `stream=2` 只发送文本、推理与工具调用的增量 | `app/packages/agent-service/src/agents.ts:125`、`app/packages/agent-service/src/agents.ts:1329` |
| SV-08 | 工具调用流式占位 | `toolcall_start` 先给出 id 与名称，`toolcall_end` 给出完整参数 | `app/packages/agent-service/src/agents.ts:145`、`app/packages/agent-service/src/agents.ts:147` |
| SV-09 | 运行状态展示 | 快照给出 `isStreaming`、`isIdle` 与 `stats` | `app/packages/agent-service/src/agents.ts:1553`、`app/packages/agent-service/src/agents.ts:1573` |
| SV-10 | 实时模型速度 | 流式期间每 250 毫秒推送 TTFT 与输出速度 | `app/packages/agent-service/src/agents.ts:1356`、`app/packages/agent-service/src/model-speed.ts:15` |
| SV-11 | 排队消息管理 | 快照与 `queue-state` 提供队列，接口支持改序、改类型、取出与合并 | `app/packages/agent-service/src/agents.ts:1562`、`app/packages/agent-service/src/index.ts:474` |
| SV-12 | 压缩与重载进度 | `activity` 给出进行中与完成后的压缩或重载状态 | `app/packages/agent-service/src/agents.ts:1563`、`app/packages/agent-service/src/session-activity.ts:5` |
| SV-13 | 阻塞式问题卡片 | `questions` 与 `waitingForAnswer` 驱动必须回答的问题组 | `app/packages/agent-service/src/agents.ts:1564`、`app/packages/agent-service/src/agents.ts:817` |
| SV-14 | 后台问题列表 | `backgroundQuestions` 展示可稍后回答的问题，支持 token 与重开恢复 | `app/packages/agent-service/src/agents.ts:1565`、`app/packages/agent-service/src/agents.ts:939` |
| SV-15 | 问题结算原因 | 放弃或中止的问题带 `reason`，用于界面文案 | `app/packages/agent-service/src/questions.ts:9`、`app/packages/agent-service/src/questions.ts:121` |
| SV-16 | 删除命令审批卡 | `approvals` 给出命令、匹配规则与锚点工具调用 | `app/packages/agent-service/src/agents.ts:1566`、`app/packages/agent-service/src/tool-approvals.ts:8` |
| SV-17 | 审批决策接口 | 通过 HTTP 或 WebSocket 批准与拒绝 | `app/packages/agent-service/src/index.ts:537`、`app/packages/agent-service/src/index.ts:512` |
| SV-18 | 回滚入口 | 快照给出 `rollbackEntryId` 与当前回滚标记 | `app/packages/agent-service/src/agents.ts:1570`、`app/packages/agent-service/src/agents.ts:1571` |
| SV-19 | 会话元数据事件 | 自动分组结果通过 `session-meta` 推送 | `app/packages/agent-service/src/agents.ts:439` |
| SV-20 | 子代理运行面板 | `subagents` 给出运行、任务、状态与当前工具 | `app/packages/agent-service/src/agents.ts:1556`、`app/packages/agent-service/src/subagent-types.ts:44` |
| SV-21 | 子代理链接与结果 | 工具结果 JSON 与 `[Delegation result]` 消息携带会话链接与结果链接 | `app/packages/agent-service/src/subagents.ts:422`、`app/packages/agent-service/src/agents.ts:1143` |
| SV-22 | 模型预设广播 | 保存预设后向已连接会话推送新列表 | `app/packages/agent-service/src/agents.ts:503` |
| SV-23 | 会话列表 | 返回标题、首条消息、消息数、置顶、归档、分组与子代理来源 | `app/packages/agent-service/src/agents.ts:375`、`app/packages/agent-service/src/session-list.ts:6` |
| SV-24 | 会话运行时状态 | 返回状态、等待回答、等待审批与版本号，用于轮询合并 | `app/packages/agent-service/src/agents.ts:380` |
| SV-25 | 会话分组管理 | 分组的增删改与排序 | `app/packages/agent-service/src/session-metadata.ts:105`、`app/packages/agent-service/src/session-metadata.ts:136` |
| SV-26 | 会话 fork 与回滚 | 从 entry 复制会话，回滚最近一轮并可恢复 | `app/packages/agent-service/src/agents.ts:506`、`app/packages/agent-service/src/agents.ts:528`、`app/packages/agent-service/src/agents.ts:571` |
| SV-27 | 会话属性修改 | 标题、置顶、归档与分组 | `app/packages/agent-service/src/agents.ts:394` |
| SV-28 | 手动自动命名 | 忽略开关与重命名锁，立即生成标题 | `app/packages/agent-service/src/agents.ts:419` |
| SV-29 | 工作区注册表 | 列出、添加、重命名、排序与移除工作区 | `app/packages/agent-service/src/workspaces.ts:63`、`app/packages/agent-service/src/workspaces.ts:73` |
| SV-30 | 目录选择器 | 按前缀返回候选目录 | `app/packages/agent-service/src/workspaces.ts:125` |
| SV-31 | 文件树 | 返回名称、相对路径、类型与大小 | `app/packages/agent-service/src/workspaces.ts:156` |
| SV-32 | 文件预览与下载 | 文本、图片与附件下载，受大小与二进制检测约束 | `app/packages/agent-service/src/workspaces.ts:197`、`app/packages/agent-service/src/index.ts:416` |
| SV-33 | 文件搜索 | 文件名与内容搜索，可请求刷新索引 | `app/packages/agent-service/src/index.ts:411` |
| SV-34 | 引用链接解析 | 把消息中的文件或会话引用解析为可打开目标 | `app/packages/agent-service/src/file-links.ts:17`、`app/packages/agent-service/src/index.ts:410` |
| SV-35 | 集成终端 | 列出、创建、关闭终端并通过 WebSocket 收发与回放输出 | `app/packages/agent-service/src/terminal.ts:44`、`app/packages/agent-service/src/terminal.ts:83` |
| SV-36 | 工作区 notebook | 读取与保存单个 Markdown 文本 | `app/packages/agent-service/src/workspace-notebook.ts:12`、`app/packages/agent-service/src/workspace-notebook.ts:20` |
| SV-37 | 技能管理 | 分组列出技能、保存禁用选择与重载 | `app/packages/agent-service/src/skills.ts:13`、`app/packages/agent-service/src/index.ts:382` |
| SV-38 | 扩展管理 | 列出扩展工具、命令与诊断，并重载 | `app/packages/agent-service/src/extensions.ts:22`、`app/packages/agent-service/src/index.ts:389` |
| SV-39 | MCP 管理 | 列出 server、启停、高级能力、已配置列表与浏览器安装 | `app/packages/agent-service/src/mcp.ts:15`、`app/packages/agent-service/src/index.ts:391` |
| SV-40 | Memory 管理 | 条目增删改查、提议确认、来源检查与导出 | `app/packages/agent-service/src/memory-routes.ts:27`、`app/packages/agent-service/src/workspace-memory.ts:409`、`app/packages/agent-service/src/workspace-memory.ts:481` |
| SV-41 | 项目规范预览 | 返回设置、扫描到的文件摘要与注入文本 | `app/packages/agent-service/src/index.ts:362`、`app/packages/agent-service/src/project-instructions.ts:44` |
| SV-42 | 全局模型设置 | 读写默认 provider、model、思考等级与队列模式 | `app/packages/agent-service/src/settings.ts:207`、`app/packages/agent-service/src/settings.ts:421` |
| SV-43 | 模型目录与启用列表 | 返回模型能力、上下文窗口、思考等级与启用状态 | `app/packages/agent-service/src/settings.ts:291` |
| SV-44 | Provider 凭据与订阅登录 | 保存 API key、断开凭据、订阅登录流程与交互提示 | `app/packages/agent-service/src/auth-flows.ts:16`、`app/packages/agent-service/src/index.ts:347` |
| SV-45 | Provider 插件与实例 | 列出插件、重载插件、创建与删除实例 | `app/packages/agent-service/src/settings.ts:119`、`app/packages/agent-service/src/index.ts:333` |
| SV-46 | 模型预设编辑 | 校验并保存预设与 tier，供会话选择与委派使用 | `app/packages/agent-service/src/model-presets.ts:101`、`app/packages/agent-service/src/index.ts:371` |
| SV-47 | 审批设置 | 全局模式、工作区覆盖与生效值 | `app/packages/agent-service/src/approval-settings.ts:72` |
| SV-48 | 会话自动化设置 | 自动命名、自动分组、空闲压缩与实用模型 | `app/packages/agent-service/src/session-automation-settings.ts:16`、`app/packages/agent-service/src/session-automation-settings.ts:26` |
| SV-49 | 终端设置与 shell 发现 | 保存 shell、参数与环境，返回可用 profile | `app/packages/agent-service/src/terminal-shells.ts:36`、`app/packages/agent-service/src/index.ts:367` |
| SV-50 | 缓存保留设置 | 全局默认与会话覆盖，快照展示生效值与来源 | `app/packages/agent-service/src/cache-retention.ts:26`、`app/packages/agent-service/src/cache-retention.ts:41`、`app/packages/agent-service/src/agents.ts:1560` |
| SV-51 | 组件维护面板 | 组件版本、兼容性、任务历史与更新回滚操作 | `app/packages/agent-service/src/components.ts:70`、`app/packages/agent-service/src/index.ts:265` |
| SV-52 | 发布信息 | 服务版本、pi core 版本、安装路径与数据目录 | `app/packages/agent-service/src/pi-core.ts:62` |
| SV-53 | 健康检查与登录 | 版本与接口版本探测、登录、注销与会话查询 | `app/packages/agent-service/src/index.ts:135`、`app/packages/agent-service/src/index.ts:136` |
| SV-54 | 组件事件流 | SSE 推送组件注册变化与任务变化 | `app/packages/agent-service/src/index.ts:271`、`app/packages/agent-service/src/index.ts:620` |
| SV-55 | 内置 Web 托管 | 同源提供 Web 入口与静态资源，未知路径回退入口页 | `app/packages/agent-service/src/index.ts:613`、`app/packages/agent-service/src/index.ts:606` |
