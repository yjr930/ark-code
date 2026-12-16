# Ark Code Web Agent UI 能力清单

> **历史资料（2026-12-13）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../../standard/README.md)为准。

审计对象：`app/packages/agents-web/src`。
审计方式：逐文件阅读源码，用文本搜索定位行号；行号取自当前工作区文件（`app` 仓库提交 `35c22c7 0.5.0`，文件时间戳集中在 2026-12-11 至 2026-12-12）。
本文覆盖用户可见能力；`styles.css`、`theme.ts`、`typography.ts` 只在能力直接依赖视觉参数时记录；构建配置与打包脚本不在范围内。

## 阅读约定

- 锚点写成 `文件:行`，路径相对 `app/packages/agents-web/src`；多段锚点用顿号分隔，表示同一能力的多个落点。
- 数据源分三类：`snapshot` 指 `/ws/agent/<workspace>/<session>` 的 `snapshot` 消息中的 `AgentSnapshot`；`event` 指同一 WebSocket 的其它消息；`route` 指 HTTP 接口，路径省略服务前缀。
- 能力 ID 在全文按顺序分配，末尾第 14 节给出适合做 parity matrix 的索引表。
- 会话行以单次点击切换当前会话，列表的多选语义集中在“分组归属”对话框；本文在该处单独记录多选能力。
- `question_background` 类型的工具消息会从会话流中整体隐藏，只在 composer 上方以问题面板呈现；该规则贯穿渲染、分段与折叠逻辑。

## 1. 会话列表与分组

- **WEB-01 侧栏会话区工具按钮**：会话区标题右侧依次提供显示归档、打开会话链接、新建分组、新建会话四个按钮。锚点 `App.tsx:541`；数据源 `App.tsx` 本地 UI 状态 `showArchivedSessions`、`sessionLinkOpen`、`createGroupOpen`。
- **WEB-02 Notebook 与 Memory 入口**：会话列表顶部固定两个入口按钮，当前页面与入口对应时标记 `aria-current="page"`。锚点 `SessionList.tsx:126`；数据源 `page` 状态 `notebookActive`、`memoryActive`。
- **WEB-03 会话集合划分**：列表把会话划分为活跃集合与归档集合，两者都排除带 `subagentOrigin` 的子代理会话；分组视图下再从活跃集合算出未分组集合。锚点 `SessionList.tsx:119-121`；数据源 `SessionInfo.archived`、`SessionInfo.subagentOrigin`、`SessionInfo.groups`。
- **WEB-04 会话行标题与最近更新时间**：会话行标题取名称、首条消息、兜底文案三级；鼠标悬停的 tooltip 显示 `modified` 的完整时间。锚点 `SessionList.tsx:10-14`、`SessionList.tsx:71`、`SessionList.tsx:74`；数据源 `SessionInfo.name`、`SessionInfo.firstMessage`、`SessionInfo.modified`。
- **WEB-05 会话行状态徽标**：行尾按优先级显示工具审批等待、回答等待、运行中、错误、未读五种徽标，每种带 `aria-label` 与 title。锚点 `SessionList.tsx:33-39`；数据源 `SessionStatusView.waitingForApproval`、`waitingForAnswer`、`state`、`unread`、`errorMessage`。
- **WEB-06 行操作菜单**：每行一个 More 菜单，包含重命名、复制会话链接、管理分组、Pin/Unpin、Archive/Restore、Delete。锚点 `SessionList.tsx:76-82`；数据源 `SessionInfo.pinned`、`SessionInfo.archived`、本地 `menuOpen`。
- **WEB-07 会话重命名**：菜单打开 NameDialog，提交后 `PATCH` 会话并刷新列表。锚点 `SessionList.tsx:86`；数据源 route `PATCH /api/workspaces/:workspaceId/sessions/:sessionId`，字段 `name`。
- **WEB-08 复制内部会话链接**：菜单项把 `agent://workspace/<id>/session/<id>` 写入剪贴板，按钮文字在 1.2 秒内变为 Link copied。锚点 `SessionList.tsx:78`；数据源 `internalSessionLink`（`permalinks.ts:2`）。
- **WEB-09 一个会话的多分组归属**：分组对话框以可多选的按钮列出全部分组，保存时提交完整分组 id 列表，文案明确一个会话可以出现在多个分组。锚点 `SessionList.tsx:16-30`、`SessionList.tsx:87`；数据源 `SessionInfo.groups`、`SessionGroup`、`PATCH .../sessions/:sessionId` 的 `groups`。
- **WEB-10 Pin 与 Unpin**：仅对未归档会话显示，提交 `pinned` 的新值后关闭菜单并刷新列表。锚点 `SessionList.tsx:80`、`SessionList.tsx:59-63`；数据源 `SessionInfo.pinned`。
- **WEB-11 Archive 与 Restore**：归档时同时把 `pinned` 置为 false；恢复归档时只提交 `archived` 的新值。锚点 `SessionList.tsx:81`；数据源 `SessionInfo.archived`、`SessionInfo.pinned`。
- **WEB-12 删除会话确认**：菜单打开确认对话框，显示会话标题并提示会删除工作区中的会话文件；确认后调用删除接口，并让被删会话退出当前会话状态。锚点 `SessionList.tsx:67-73`、`SessionList.tsx:65-69`；数据源 route `DELETE /api/workspaces/:workspaceId/sessions/:sessionId`。
- **WEB-13 分组区块折叠与计数**：每个分组标题显示折叠按钮、分组名与会话数量，默认展开。锚点 `SessionList.tsx:111-112`；数据源 `SessionGroup.name`、该分组内的 `SessionInfo[]` 长度。
- **WEB-14 分组操作菜单**：分组标题右侧提供重命名、上移、下移、删除；首组禁用上移，末组禁用下移。锚点 `SessionList.tsx:111`；数据源 route `POST .../session-groups/:groupId/move`、`PATCH`、`DELETE`。
- **WEB-15 新建分组**：会话区按钮打开 NameDialog，提交后重新拉取分组列表。锚点 `SessionList.tsx:129`、`SessionList.tsx:122-124`；数据源 route `POST /api/workspaces/:workspaceId/session-groups`。
- **WEB-16 归档区**：开关打开时，列表底部追加 Archived 区块并显示数量；空集合显示提示文案。锚点 `SessionList.tsx:128`；数据源 `SessionInfo.archived`、`showArchived`。
- **WEB-17 未分组区块**：存在分组时，列表追加固定名称 Ungrouped 的区块，容纳 `groups` 为空的活跃会话。锚点 `SessionList.tsx:127`；数据源 `SessionInfo.groups`。
- **WEB-18 当前会话保持与回退**：刷新会话列表时优先保留当前会话，条件包含未被删除、仍在列表中、是待创建会话、仍在运行集合四种；条件不满足时回退到第一个未归档且非子代理的会话。锚点 `session-selection.ts:11-15`、`App.tsx:289-320`；数据源 `SessionInfo.archived`、`SessionInfo.subagentOrigin`、`openSessionIds`、`pendingNewSessionByWorkspace`。
- **WEB-19 运行中会话计数**：工作区行可显示运行会话数量，数量不超过 20 时用圈码字符表示。锚点 `session-status.ts:44-51`、`WorkspaceList.tsx:43`、`App.tsx:79`；数据源 `SessionRuntimeStatus.state === "running"` 的计数。
- **WEB-20 未读判定**：状态的 `updateRevision` 大于已读 revision 且状态为 ready 时标记未读；查看中的会话把已读 revision 直接对齐到最新。锚点 `session-status.ts:26-42`、`App.tsx:273-279`；数据源 `SessionRuntimeStatus.updateRevision`、`SessionStatusView.viewedUpdateRevision`。
- **WEB-21 已读 revision 的浏览器持久化**：按登录 scope 与 workspace 写入 localStorage，跨刷新保留已读位置；runtimeId 变化时丢弃旧记录。锚点 `session-status.ts:6-24`；数据源 localStorage 键 `arkcode-viewed-sessions:<scope,workspace>`。
- **WEB-22 状态轮询**：对每个已打开工作区每秒拉取一次会话状态，合并时按 `statusRevision` 与 `updateRevision` 丢弃过期响应。锚点 `App.tsx:250-272`、`session-status.ts:26-42`；数据源 route `GET /api/workspaces/:workspaceId/session-statuses`。
- **WEB-23 新建会话**：重复点击复用尚在创建中的会话，避免连续创建；已有草稿会迁移到新会话缓存。锚点 `App.tsx:343-372`；数据源 route `POST /api/workspaces/:workspaceId/sessions`、`session-cache` 草稿。
- **WEB-24 归档导致的会话切换**：列表刷新收到 `removedFromActiveId` 时，从活动会话集合中剔除并清理其快照缓存。锚点 `App.tsx:289-320`、`App.tsx:317`；数据源 `SessionInfo.archived`、`deleteCachedSessionSnapshot`。

## 2. 会话信息

- **WEB-25 会话标题与重命名入口**：标题优先取 snapshot 名称、会话名称、首条消息；标题旁的铅笔按钮打开重命名对话框，通过 WebSocket 发送改名命令。锚点 `Chat.tsx:1257`、`Chat.tsx:1276`；数据源 `AgentSnapshot.name`、`SessionInfo.name`、`SessionInfo.firstMessage`，event 命令 `rename-session`。
- **WEB-26 状态行**：标题后显示状态点与状态文字，等待审批与等待回答会覆盖普通状态，错误状态使用红色点。锚点 `Chat.tsx:846-849`、`Chat.tsx:913`、`Chat.tsx:1257`；数据源 `AgentSnapshot.waitingForApproval`、`waitingForAnswer`、`SessionRuntimeStatus.state`、`errorMessage`。
- **WEB-27 上下文占用徽标**：标题栏右侧显示上下文占用百分比，缺失时显示破折号。锚点 `Chat.tsx:894`、`Chat.tsx:1258`；数据源 `AgentSnapshot.stats.contextUsage.percent`。
- **WEB-28 会话信息面板**：信息按钮打开浮层，列创建时间、更新时间、消息数、上下文 token 与窗口、缓存保留、模型预设、输入总量、输出总量、模型速度、成本。锚点 `Chat.tsx:1258`；数据源 `SessionInfo.created`、`modified`、`AgentSnapshot.totalDisplayMessages`、`SessionInfo.messageCount`、`stats.contextUsage`、`stats.tokens`、`stats.cost`、`modelSpeed`。
- **WEB-29 单会话缓存保留覆盖**：信息面板提供 short 与 long 两个按钮，显示当前值来自 Session 覆盖还是全局默认。锚点 `Chat.tsx:875-876`、`Chat.tsx:1258`；数据源 `AgentSnapshot.cacheRetention.value`、`cacheRetention.source`，event 命令 `set-cache-retention`。
- **WEB-30 单会话模型预设**：信息面板用下拉框选择预设，选项来自全局预设目录，首项表示跟随全局默认；会话运行中禁用。锚点 `Chat.tsx:877-890`、`Chat.tsx:1258`；数据源 `AgentSnapshot.modelPresetId`、route `GET /api/settings/preferences` 的 `modelPresets`，event 命令 `set-model-preset`、`model-presets`。
- **WEB-31 输入与输出总量附模型耗时**：输入总量与输出总量后分别追加模型请求耗时，用于区分模型耗时与工具等待。锚点 `Chat.tsx:240-243`、`Chat.tsx:1258`；数据源 `stats.tokens.input`、`stats.tokens.output`、`modelSpeed.inputMs`、`modelSpeed.outputMs`。
- **WEB-32 模型速度指标**：显示首 token 中位耗时与输出 token 速度；流式请求标记近似值，tooltip 说明测量窗口。锚点 `Chat.tsx:245-250`；数据源 `AgentSnapshot.modelSpeed.ttftMs`、`tokensPerSecond`、`requests`、`live`，event `model-speed`。
- **WEB-33 成本显示**：信息面板以美元符号加两位以内小数显示累计成本。锚点 `Chat.tsx:1258`；数据源 `AgentSnapshot.stats.cost`。
- **WEB-34 复制会话 URL**：信息面板底部按钮复制带当前 workspace、session、leafEntryId 的页面 URL，1.2 秒内显示已复制。锚点 `Chat.tsx:1258`、`permalinks.ts:36-46`；数据源 `sessionPermalink`、`leafEntryId`。
- **WEB-35 会话宽度三档**：信息面板提供 compact、wide、full 三档宽度，选择写入 localStorage，页面根节点按档位加类名。锚点 `Chat.tsx:922`、`Chat.tsx:1258`、`Chat.tsx:1255`；数据源 localStorage 键 `arkcode-chat-width`。
- **WEB-36 消息时间**：助手消息 footer 与工具卡片显示本地时间，`dateTime` 使用 ISO 字符串。锚点 `Chat.tsx:207-210`、`Chat.tsx:217`、`Chat.tsx:354`、`message-time.ts:1-7`；数据源 `AgentMessage.timestamp`。
- **WEB-37 单条消息的信息区**：助手消息 footer 的 Info 按钮展开模型名、该消息上下文占用百分比、输入与输出 token。锚点 `Chat.tsx:199-205`、`Chat.tsx:212-218`；数据源 `AgentMessage.responseModel`、`model`、`contextWindow`、`usage`。
- **WEB-38 压缩概览卡**：压缩摘要的工具卡标题区显示耗时、压缩前后 token、系统提示、摘要与保留部分的估算。锚点 `Chat.tsx:263-268`、`Chat.tsx:349`；数据源 `AgentMessage.tokensBefore`、`compaction.tokensAfter`、`systemPromptTokens`、`summaryTokens`、`retainedTokens`、`durationMs`。
- **WEB-39 压缩详情**：压缩摘要展开后列出触发原因、耗时、摘要器输入与输出 token。锚点 `Chat.tsx:353-356`；数据源 `compaction.reason`、`durationMs`、`summarizerInputTokens`、`summarizerOutputTokens`。
- **WEB-40 会话活动行**：压缩或资源重载期间在会话末尾显示活动行，结束后显示耗时或错误图标。锚点 `Chat.tsx:252-261`、`Chat.tsx:1263`；数据源 `AgentSnapshot.activity.kind`、`status`、`detail`、`durationMs`。
- **WEB-41 父代理状态栏**：子代理会话顶部显示 Parent Agent、父会话名称或删除状态、子代理徽标、父会话状态点，以及打开父请求的链接。锚点 `Chat.tsx:844-845`、`Chat.tsx:1256`；数据源 `SubagentOrigin.parentSessionId`、`parentDeleted`、`parentLink`、`parentLeafEntryId`、`sessionStatuses[parentSessionId]`。
- **WEB-42 历史分支横幅**：查看历史叶子时顶部显示横幅，并提供回到当前会话的链接。锚点 `Chat.tsx:1260`；数据源 `leafEntryId`、workspace 与会话 id。
- **WEB-43 自动重试横幅**：自动重试开始与结束时在会话流末尾显示尝试次数与错误信息。锚点 `Chat.tsx:1263`、`Chat.tsx:693-694`；数据源 event `agent-event` 的 `auto_retry_start.attempt`、`maxAttempts`、`errorMessage`、`auto_retry_end.finalError`。

## 3. 消息渲染

- **WEB-44 Markdown 渲染与 HTML 净化**：Marked 解析后先移除页面级标签，再用 DOMPurify 净化，最后写入 `dangerouslySetInnerHTML`。锚点 `Markdown.tsx:11-12`、`Markdown.tsx:20-44`；数据源 `AgentMessage.content` 的文本块、文件预览文本。
- **WEB-45 内部会话链接改写**：Markdown 中的 `agent://` 链接改写成当前页面 URL，并保留原始链接到 `data-arkcode-link`，供全局点击拦截接管。锚点 `Markdown.tsx:24-31`；数据源 agent-service 的 `parseInternalSessionLink`。
- **WEB-46 段落换行开关**：Markdown 解析的 `breaks` 选项来自 appearance 的 `markdownLineBreaks`，会话与文件预览共用。锚点 `Markdown.tsx:9`、`Markdown.tsx:22`、`App.tsx:520`；数据源 localStorage `arkcode-appearance` 的 `markdownLineBreaks`。
- **WEB-47 图片懒加载与工作区解析**：所有 `img` 加 `loading="lazy"`，源地址经工作区解析器换成 `/image` 路由；解析失败时保留原始地址。锚点 `Markdown.tsx:34-38`、`Markdown.tsx:21`、`markdown-images.ts:68-71`；数据源 `Workspace.path`、route `GET /api/workspaces/:id/image?path=`。
- **WEB-48 图片路径安全解析**：把绝对路径、相对路径与 `..` 归一到工作区相对路径；协议地址、控制字符、超长源与越出工作区根的路径放弃改写成工作区图片。锚点 `markdown-images.ts:3-65`；数据源 Markdown 图片 `src`。
- **WEB-49 文件链接增强挂载**：Markdown 渲染完成后对文章根节点启动文件链接增强，工作区与基准目录变化时重建。锚点 `Markdown.tsx:46-48`、`Markdown.tsx:55`；数据源 `FileLinksContext.workspaceId`、`workspacePath`、`fileBasePath`。
- **WEB-50 文件路径识别规则**：识别绝对路径、带分隔符的相对路径、常见扩展名与内联代码中的路径；排除 URL、邮箱、版本号与带空白的长串。锚点 `file-links.ts:23-50`；数据源文本节点内容。
- **WEB-51 文件路径扫描器**：按分隔符切分文本，单步最多扫描 2048 字符，逐段产出候选路径，内联代码整体判定。锚点 `file-links.ts:52-92`；数据源文本节点内容。
- **WEB-52 文件链接批量解析与缓存**：解析请求进入有界队列，按 workspace、基准目录与输入文本缓存；确认结果写入 IndexedDB，保留 24 小时。锚点 `file-links.ts:110-130`、`file-link-dom.ts:6`、`session-cache.ts:400-425`；数据源 route `POST /api/workspaces/:id/file-links/resolve`。
- **WEB-53 本地 href 点击拦截**：点击本地相对链接时先拦截，解析成功后再把锚点改写成 Files 页面地址并重新触发点击；Ctrl、Meta、Shift 与中键保留新标签行为。锚点 `file-link-dom.ts:205-227`；数据源 route 同上、`fileLocation`。
- **WEB-54 可见性延迟扫描**：文章进入视口后按剩余延迟启动扫描，避免长会话一次性解析全部文本。锚点 `file-link-dom.ts:17-33`、`file-link-dom.ts:229-238`；数据源 IntersectionObserver 可见性。
- **WEB-55 会话分段与 AI 回合头**：消息按用户轮次切段，每段首个助手内容前插入 AI 头像与标签；steering 用户消息并入当前回复段。锚点 `conversation.ts:83-129`、`Chat.tsx:478`；数据源 `AgentMessage.role`、`steering`、`instructions`。
- **WEB-56 运行折叠块**：当前轮次的工具阶段折叠为“Running”或耗时摘要，显示工具消息数量，结束后自动收起。锚点 `Chat.tsx:418-431`、`conversation.ts:106-122`；数据源 `buildConversationSegments` 的 `collapsed` 段、消息时间戳差值。
- **WEB-57 工具序列折叠**：一段内工具调用超过 3 个时，默认隐藏较早的调用，提供 show more 与 show fewer 按钮；问题、记忆建议与审批锚点调用不参与折叠。锚点 `Chat.tsx:433-446`；数据源 `buildToolCallGroups`、`ToolApprovalUi.byToolCall`。
- **WEB-58 工具卡片摘要**：每张工具卡显示图标、工具名、参数摘要、状态文字；subagent 卡显示任务标题与运行时钟。锚点 `Chat.tsx:311-360`、`Chat.tsx:290-303`；数据源 `ContentBlock.name`、`ContentBlock.arguments`、`AgentMessage.isError`、`stopReason`。
- **WEB-59 工具参数格式化**：参数按 key 分块，数组与对象递归缩进，空值显示 No values。锚点 `Chat.tsx:145-172`、`Chat.tsx:350-352`；数据源 `ContentBlock.arguments`。
- **WEB-60 工具结果与结果图片**：结果区渲染文本 Markdown 与结果图片按钮，图片点击进入灯箱；空结果显示占位文案。锚点 `Chat.tsx:154-159`、`Chat.tsx:353-361`；数据源 `toolResult` 的 `content` 块。
- **WEB-61 codemode 汇总标签**：codemode 调用把脚本记录或实时嵌套工具名拼成 `[codemode] tool | tool` 标签。锚点 `conversation.ts:21-34`、`Chat.tsx:319-323`；数据源 `toolResult.details.calls`、`nestedCalls`、event `tool_execution_start.parentToolCallId`。
- **WEB-62 MCP 工具标签**：`mcp__<server>__<tool>` 归一为 `mcp - tool`，并使用独立标签样式。锚点 `conversation.ts:12-14`、`Chat.tsx:321-323`；数据源 `ContentBlock.name`。
- **WEB-63 推理块折叠**：思考块渲染为 Reasoning 折叠区，内容走 Markdown；appearance 的 hide reasoning 打开时整块不渲染。锚点 `Chat.tsx:385`、`Chat.tsx:1263`；数据源 `ContentBlock.thinking`、`markdownLineBreaks` 同源 appearance。
- **WEB-64 消息内图片与灯箱**：用户附件与助手图片以内联按钮呈现，点击打开全屏灯箱，点击背景或关闭按钮退出。锚点 `Chat.tsx:385`、`Chat.tsx:1280`；数据源 `ContentBlock.data`、`mimeType`。
- **WEB-65 用户消息头部**：用户消息显示头像、角色标签与操作区，steering 消息额外显示 Steering 标记。锚点 `Chat.tsx:410`、`Chat.tsx:174-196`；数据源 `AgentMessage.role`、`steering`、`messageId`。
- **WEB-66 助手错误行**：`stopReason === "error"` 时在助手正文下方显示错误信息。锚点 `Chat.tsx:411-412`；数据源 `AgentMessage.errorMessage`。
- **WEB-67 复制 Markdown 与 Fork**：完成的助手消息提供复制 Markdown 与 Fork 按钮；Fork 以当前 `entryId` 打开命名对话框。锚点 `Chat.tsx:212-218`、`Chat.tsx:1263`、`Chat.tsx:998-1012`；数据源 `AgentMessage.entryId`、route `POST .../sessions/:id/fork`。
- **WEB-68 消息链接按钮**：每条用户与助手消息提供复制内部消息链接的图标按钮，带 portal tooltip 与已复制状态。锚点 `Chat.tsx:174-196`、`Chat.tsx:397`；数据源 `AgentMessage.messageId`、`internalMessageLink`、`pinnedPiArkLink`。
- **WEB-69 项目指令卡片**：`instructions` 合成消息渲染为可折叠卡片，显示字符数，正文放在 `pre` 中。锚点 `Chat.tsx:362-366`、`Chat.tsx:376`；数据源 `AgentMessage.instructions`、文本块长度。
- **WEB-70 压缩与分支摘要卡片**：`compactionSummary` 与 `branchSummary` 走工具卡样式，压缩摘要带 Overview 与详情。锚点 `Chat.tsx:377`、`Chat.tsx:316-318`；数据源 `AgentMessage.role`、`summary`、`compaction`。
- **WEB-71 记忆建议动作**：`memory_propose` 成功结果在工具卡下方追加 Review memory 按钮，点击打开 Memory 提案。锚点 `Chat.tsx:122-137`、`Chat.tsx:353`；数据源 `toolResult.details.status`、`proposalId`、`OpenMemoryContext`。
- **WEB-72 粘性用户消息条**：滚动离开当前用户消息后，会话顶部固定显示该消息首行，点击回到消息位置。锚点 `Chat.tsx:930-960`、`Chat.tsx:1263`；数据源 `.message-user[data-message-id]` 的几何位置、`messageMarkdown`。
- **WEB-73 跟随输出判定**：距底部 24 像素以内视为跟随最新输出，脚本滚动标记避免误关跟随。锚点 `conversation-scroll.ts:5-15`、`Chat.tsx:930-945`；数据源 会话容器 `scrollHeight`、`scrollTop`、`clientHeight`。
- **WEB-74 历史分页与位置补偿**：加载更早消息前记录高度与滚动位置，前插完成后按新增高度补偿，保持读者停留在原消息。锚点 `Chat.tsx:810-822`、`Chat.tsx:923-928`；数据源 `AgentSnapshot.messageNumberOffset`、`hasEarlierMessages`、event 命令 `load-earlier`。
- **WEB-75 Composer 区域滚轮转发**：指针位于 composer 且内部元素没有同向可滚动空间时，把滚轮位移转给消息列表。锚点 `Chat.tsx:947-968`、`Chat.tsx:1266`；数据源 DOM 几何。
- **WEB-76 permalink 定位滚动**：带 message 参数打开会话时，等目标消息挂载后用平滑滚动居中，并标记为 permalink 目标样式。锚点 `Chat.tsx:830-840`、`Chat.tsx:1263`；数据源 `AgentSnapshot.targetMessageId`、DOM id `message-<id>`。
- **WEB-77 加载与空会话状态**：会话加载时显示进度条与状态文字；没有消息时显示工作区名称与引导语，子代理会话使用另一套文案。锚点 `Chat.tsx:1263`；数据源 `snapshot === null`、`allMessages.length`、`isSubagent`。

## 4. 问题与审批

- **WEB-78 阻塞式问题卡片位置**：普通 `question` 调用不进入工具详情，改在工具调用槽位渲染 QuestionCard；卡片与相邻工具卡共享 permalink 锚点。锚点 `Chat.tsx:337-347`、`Chat.tsx:896`；数据源 `AgentSnapshot.questions`（按 `toolCallId` 建映射）。
- **WEB-79 问题卡片头部**：显示 Question 标题、模式说明（Answer to continue 或 Answer when you have time）、状态（Waiting、Answered、Unanswered）与关闭按钮。锚点 `QuestionCard.tsx:32-38`；数据源 `QuestionGroupState.mode`、`status`、`token`。
- **WEB-80 问题选项与自定义答案**：每个问题显示 header、序号、问题文本与选项按钮，选项可带描述；`allowCustom` 时提供自由输入，Enter 在可提交时直接提交。锚点 `QuestionCard.tsx:40-55`；数据源 `QuestionItem.header`、`question`、`options`、`allowCustom`、`multiSelect`。
- **WEB-81 单选与多选**：`multiSelect` 为真时点击切换单个选项的选中状态，否则只保留一个选项。锚点 `QuestionCard.tsx:24-28`；数据源 `QuestionItem.multiSelect`。
- **WEB-82 答案进度与提交**：卡片统计已答问题数量，至少一个答案才允许提交；提交按钮在 busy 时显示 Sending。锚点 `QuestionCard.tsx:29-31`、`QuestionCard.tsx:66-72`；数据源 本地 drafts、`QuestionGroupState.questions`。
- **WEB-83 已结束问题的展示**：已答与未答状态改为展示式摘要，逐题列出所选选项与自定义答案；未答时把内部原因映射成用户文案。锚点 `QuestionCard.tsx:5-12`、`QuestionCard.tsx:56-65`；数据源 `QuestionGroupState.status`、`answers`、`reason`。
- **WEB-84 回答与忽略命令**：提交发送 `answer-question`，忽略发送 `dismiss-question`；连接不可用时状态行显示提示。锚点 `Chat.tsx:895-900`；数据源 WebSocket 命令，busy 由 `questionBusyId` 记录。
- **WEB-85 后台问题位于 composer 上方**：后台问题不进入会话流，统一渲染在 composer 表单内部、附件与队列之前。锚点 `Chat.tsx:1267`、`Chat.tsx:1266`；数据源 `AgentSnapshot.backgroundQuestions`。
- **WEB-86 后台问题默认折叠与预览**：面板默认折叠，头部显示 Questions、开放数量与首题预览；预览由 token 与首题 header 或问题文本拼接。锚点 `BackgroundQuestions.tsx:8`、`BackgroundQuestions.tsx:12`、`BackgroundQuestions.tsx:19`；数据源 `QuestionGroupState.token`、`questions[0].header`、`question`。
- **WEB-87 关闭全部后台问题**：头部 Close all 逐个调用忽略，busy 时禁用。锚点 `BackgroundQuestions.tsx:22`；数据源 `QuestionGroupState.toolCallId` 列表。
- **WEB-88 展开后的后台问题卡片**：展开后逐组渲染 QuestionCard，提交按钮文案为 Send answer，忽略与关闭都发送忽略命令。锚点 `BackgroundQuestions.tsx:24-26`；数据源 同 WEB-85。
- **WEB-89 后台问题从会话流中隐藏**：`question_background` 的工具调用与结果在消息渲染、工具分组、分段统计三处都被过滤，避免在会话中出现空工具卡。锚点 `Chat.tsx:341`、`Chat.tsx:378`、`Chat.tsx:388`、`conversation.ts:36-38`、`conversation.ts:63`；数据源 `ContentBlock.name`、`AgentMessage.toolName`。
- **WEB-90 删除命令审批卡片**：卡片显示标题、命令原文、命中的模式与 Deny/Approve 按钮；子代理审批额外显示所属子会话链接。锚点 `ToolApprovalCard.tsx:6-24`；数据源 `ToolApprovalRequest.command`、`matched`、`sessionLink`、`sessionTitle`、`approvalId`。
- **WEB-91 审批按工具调用归位**：审批请求按 `anchorToolCallId` 分组，渲染在对应 bash 调用或父 subagent 调用下方；已处理的审批通过 `busyId` 显示忙碌。锚点 `Chat.tsx:902-912`、`Chat.tsx:357-358`；数据源 `AgentSnapshot.approvals`、`anchorToolCallId`。
- **WEB-92 审批提示条**：存在待审批时 composer 顶部显示数量提示与 Show request 按钮，按钮滚动到第一张审批卡。锚点 `Chat.tsx:1268`；数据源 `AgentSnapshot.approvals.length`、DOM id `approval-<approvalId>`。
- **WEB-93 审批决定命令**：Approve 与 Deny 分别发送 `approve-tool`、`deny-tool`，成功后记录 busy 审批 id。锚点 `Chat.tsx:910`；数据源 WebSocket 命令、`approvalId`。

## 5. 子代理

- **WEB-94 子代理工具卡片**：`subagent` 调用使用独立卡片样式，标题为任务标题，状态来自任务状态，卡片可展开参数与结果。锚点 `Chat.tsx:316`、`Chat.tsx:290-303`、`Chat.tsx:348`；数据源 `ContentBlock.arguments.tasks`、`SubagentRun.tasks`。
- **WEB-95 一次调用的多任务拆分**：一个 `subagent` 调用按任务列表拆成多张卡；运行记录到达前用调用参数里的任务标题占位，避免多任务塌缩成第一张卡。锚点 `Chat.tsx:390-396`、`subagent-view.ts:45-50`；数据源 `SubagentRun.tasks`、`arguments.tasks[].title`。
- **WEB-96 打开子会话**：卡片标题是内部会话链接，点击后由全局链接拦截切换到子代理会话，并带上结果叶子锚点。锚点 `Chat.tsx:301`、`SubagentRun.tsx:7-11`、`App.tsx:525`、`App.tsx:448-478`；数据源 `SubagentRun.tasks[].sessionLink`、`resultLeafEntryId`。
- **WEB-97 子任务运行时钟**：运行中的任务每秒刷新已运行时长，卡片同时显示固定的开始时刻；结束任务显示开始到结束的时长。锚点 `Chat.tsx:273-286`、`subagent-view.ts:74-80`；数据源 `task.startedAt`、`finishedAt`。
- **WEB-98 子任务结果渲染**：结果区优先渲染任务结果 Markdown，其次错误文案，最后状态文字；被截断时追加 Result truncated 提示。锚点 `Chat.tsx:305-309`、`Chat.tsx:353`；数据源 `SubagentRun.tasks[].result`、`error`、`truncated`、`state`。
- **WEB-99 子代理徽标**：标题栏徽标显示运行数、完成数、总数，点击展开或收起子代理列表。锚点 `SubagentRun.tsx:13-17`、`Chat.tsx:1257`；数据源 `subagentListItems` 的计数。
- **WEB-100 子代理列表**：列表按标题、状态、最近更新时间三列展示；运行中的任务直接列出，已完成任务收进 Completed 折叠区。锚点 `SubagentRun.tsx:25-31`；数据源 `SubagentListItem.runId`、`sessionLink`、`title`、`state`、`updatedAt`。
- **WEB-101 子代理列表项去重与排序**：同一 session 只保留最新任务记录，删除标记的任务被过滤，按更新时间倒序、sessionId 升序排序。锚点 `subagent-view.ts:13-19`；数据源 `SubagentRun.createdAt`、`tasks[]`。
- **WEB-102 子代理状态事件**：收到 `subagent-state` 时替换 `snapshot.subagents` 并刷新会话列表。锚点 `Chat.tsx:682-685`；数据源 event `subagent-state.subagents`。
- **WEB-103 子代理会话角色词**：子代理会话把角色标签替换为 Parent Agent 与 SubAgent，空状态文案也随角色变化。锚点 `Chat.tsx:839-841`、`Chat.tsx:1263`；数据源 `SubagentOrigin`、`SessionInfo.subagentOrigin`。
- **WEB-104 父级请求跳转**：父代理栏的 Open parent request 链接跳转到父会话的具体消息叶子。锚点 `Chat.tsx:1256`、`SubagentRun.tsx:7-11`；数据源 `SubagentOrigin.parentLink`、`parentLeafEntryId`。
- **WEB-105 父代理托管提示**：`subagents.managed` 为真时，在 composer 位置显示“The parent is managing this task.”与停止按钮；子代理会话按 `isSubagent` 条件隐藏 composer。锚点 `Chat.tsx:1265`、`Chat.tsx:1266`；数据源 `AgentSnapshot.subagents.managed`。

## 6. Composer

- **WEB-106 输入框自动高度**：文本域随内容增高，最多 10 行，超过后内部滚动。锚点 `Chat.tsx:596-600`、`Chat.tsx:1273`；数据源 本地 `draft`、计算后的 line-height。
- **WEB-107 草稿与展开态持久化**：草稿、附件与折叠状态写入会话缓存，切换会话后恢复。锚点 `Chat.tsx:507-510`、`Chat.tsx:586`、`session-cache.ts:334-358`；数据源 IndexedDB 缓存键 `sessionCacheKey(workspace, session[, leaf])`，IndexedDB 不可用时退回内存缓存。
- **WEB-108 附件数量与体积限制**：单条消息最多 8 个附件、单个 10 MB、合计 20 MB；图片只接受 PNG、JPEG、GIF、WebP。锚点 `Chat.tsx:74-77`、`Chat.tsx:979-987`；数据源 文件对象的 `size`、`type`。
- **WEB-109 粘贴图片**：从剪贴板读取图片文件，缺少文件名时按时间生成 `pasted-image-*.png`，然后走附件流程。锚点 `Chat.tsx:989-995`；数据源 ClipboardEvent 的 `items`。
- **WEB-110 附件预览条**：每个附件显示缩略图或文件图标、文件名与 KB 大小，并提供移除按钮，移除时释放 object URL。锚点 `Chat.tsx:1272`、`Chat.tsx:997-1000`；数据源 本地 `attachments`。
- **WEB-111 触发器检测**：从光标向前找到空白边界，识别 `/`、`$`、`@` 三种前缀，最长 120 字符。锚点 `composer-suggest.ts:25-40`；数据源 文本域 `value` 与 `selectionStart`。
- **WEB-112 建议评分与过滤**：前缀匹配优先，其次子串匹配，最后按字符间隙打分；标签得分高于详情得分，结果按分数与标签长度排序。锚点 `composer-suggest.ts:42-74`；数据源 `SuggestItem.label`、`detail`。
- **WEB-113 建议插入**：用插入文本替换触发片段，后续没有空白时补一个空格，光标落在插入文本之后。锚点 `composer-suggest.ts:76-82`、`Chat.tsx:1096-1106`；数据源 `Trigger.start`、`Trigger.end`、`SuggestItem.insert`。
- **WEB-114 MCP 服务器与工具二级查询**：`$server/tool` 形式先匹配服务器再匹配工具，插入 `$server/tool`；只输入服务器名时展示服务器条目。锚点 `composer-suggest.ts:84-88`、`Chat.tsx:1075-1083`；数据源 `McpConfiguredServer`、`McpServerView.tools`。
- **WEB-115 文件建议**：`@` 触发后经过 120 ms 防抖调用文件搜索，插入 `@path`，截断时显示提示。锚点 `Chat.tsx:1113-1121`、`ComposerSuggest.tsx:51`；数据源 route `GET /api/workspaces/:id/file-search?q=&limit=`。
- **WEB-116 技能与命令建议**：`/` 触发后合并已启用技能与扩展命令，内置命令置顶；同一缓存按工作区复用，过期后重新拉取。锚点 `Chat.tsx:1124-1142`、`slash-commands.ts:3-11`；数据源 route `GET /api/skills?workspaceId=`、`GET /api/extensions?workspaceId=`。
- **WEB-117 MCP 建议预取**：只配置了服务器时先显示服务器列表，同时后台预取工具列表，第二次输入可直接给出二级结果。锚点 `Chat.tsx:1144-1170`、`Chat.tsx:1084-1094`；数据源 route `GET /api/mcp/configured`、`GET /api/mcp?workspaceId=`。
- **WEB-118 建议面板**：面板按类型显示标题与提示，列出图标、标签、详情与状态；空结果、搜索中与截断各有文案，选中项自动滚入视口。锚点 `ComposerSuggest.tsx:26-53`；数据源 `SuggestItem`、`loading`、`truncated`。
- **WEB-119 建议键盘操作**：上下键移动选中项，Esc 关闭，Tab 或未按 Shift 的 Enter 接受当前项；输入法组合期间的按键忽略。锚点 `Chat.tsx:1273`、`Chat.tsx:1071-1081`；数据源 本地 `suggest.selected`。
- **WEB-120 内置 slash 命令**：面板固定提供 `/autoname`、`/compact`、`/reload` 三条内置命令，并去重扩展提供的同名项。锚点 `slash-commands.ts:3-11`；数据源 静态命令表。
- **WEB-121 /compact 指令**：命令可带追加说明，发送 `compact` 命令并进入 Compacting context 状态。锚点 `slash-commands.ts:13-25`、`Chat.tsx:1222-1230`；数据源 event 命令 `compact.instructions`。
- **WEB-122 /reload 指令**：命令在会话与队列空闲时调用重载接口，成功后清空建议缓存并提示，失败显示错误。锚点 `Chat.tsx:1177-1199`；数据源 route `POST .../sessions/:id/reload`、state `snapshot.queue`。
- **WEB-123 /autoname 指令**：命令在会话空闲且不处于历史分支时调用自动命名接口并提示结果。锚点 `Chat.tsx:1200-1216`、`slash-commands.ts:17-20`；数据源 route `POST .../sessions/:id/autoname`。
- **WEB-124 队列展示**：队列区显示标题、提示“Steering runs before follow-up”与 Merge follow-ups 按钮；每项显示模式、首行文本与操作按钮。锚点 `Chat.tsx:1271`、`Chat.tsx:891-892`；数据源 `AgentSnapshot.queue`、`QueuedMessage.mode`、`text`。
- **WEB-125 队列重排**：上移与下移只在同模式兄弟项之间交换，边界项禁用按钮，操作以乐观更新叠加到快照队列。锚点 `Chat.tsx:63-98`、`Chat.tsx:1036-1041`、`Chat.tsx:1271`；数据源 route `PATCH .../queue/:itemId` 的 `direction`、`operationId`。
- **WEB-126 队列模式切换**：Steering 与 Follow-up 可互相转换；转换后 steering 项排到 steering 组末尾，follow-up 项排到队列末尾。锚点 `Chat.tsx:84-96`、`Chat.tsx:1271`；数据源 route 同上，字段 `mode`。
- **WEB-127 队列编辑**：编辑队列项时先取回文本并从队列移除；composer 已有内容时先弹替换确认。锚点 `Chat.tsx:1042-1060`、`Chat.tsx:1279`；数据源 route `DELETE .../queue/:itemId?operationId=`、`QueueState`、`queueBusy`。
- **WEB-128 合并 follow-up**：至少两个 follow-up 才能合并，合并后文本以空行连接，并保留在第一个 follow-up 的位置。锚点 `Chat.tsx:1062-1069`、`Chat.tsx:80-92`、`Chat.tsx:1271`；数据源 route `POST .../queue/merge-follow-ups`。
- **WEB-129 排队中的乐观项**：会话运行中发送的普通消息先以 Scheduling 状态插入队列，收到权威 `queue-state` 或失败事件后转为失败或移除。锚点 `Chat.tsx:915-919`、`Chat.tsx:1231-1249`、`Chat.tsx:1271`；数据源 event `queue-state.queueRevision`、`confirmedOperationId`。
- **WEB-130 会话模型选择**：下拉框列出全局可用模型，选择后发送 `set-model`，状态行先显示 Changing model。锚点 `Chat.tsx:1274`、`Chat.tsx:585`、`Chat.tsx:875`；数据源 route `GET /api/settings/session-models`、`AgentSnapshot.model`。
- **WEB-131 thinking 等级选择**：选项来自快照的可用等级，缺失时回退到模型定义的等级；选择后发送 `set-thinking-level`。锚点 `Chat.tsx:876`、`Chat.tsx:1274`；数据源 `AgentSnapshot.availableThinkingLevels`、`thinkingLevel`、`SessionModelOption.thinkingLevels`。
- **WEB-132 发送与停止状态**：发送按钮在没有文本与附件、命令执行中、附件准备中时禁用；停止按钮只在会话运行中启用，发送 `abort`。锚点 `Chat.tsx:1274`、`Chat.tsx:847`、`Chat.tsx:1263`；数据源 `AgentSnapshot.isIdle`、`commandNotice`、`preparingAttachments`。
- **WEB-133 Enter 发送**：未按 Shift 的 Enter 触发表单提交，Shift+Enter 换行，输入法组合期间不发送。锚点 `Chat.tsx:1273`；数据源 键盘事件。
- **WEB-134 附件按钮与文件输入**：回形针按钮打开隐藏的多选文件输入，选择后进入附件流程并清空 input 值以便重复选择同一文件。锚点 `Chat.tsx:1274`、`Chat.tsx:987`；数据源 FileList。
- **WEB-135 回滚恢复条**：会话存在回滚标记时 composer 顶部提示 Latest message rolled back，并提供 Restore message 按钮；恢复后清空草稿并刷新。锚点 `Chat.tsx:1270`、`Chat.tsx:1020-1038`；数据源 `AgentSnapshot.rollback`、route `POST .../rollback/restore`。

## 7. 设置

设置页由左侧分类导航与右侧内容区组成，分类表固定在 `Settings.tsx:23-35`，当前分类与滚动位置由页面状态维护。
刷新按钮对多数分类重新拉取全局设置、模型偏好与项目指令；Memory、Terminal 分类改为调用子组件自己的刷新。锚点 `Settings.tsx:236-251`、`Settings.tsx:608`。

### 7.1 外观

- **WEB-136 主题选择**：五套主题（Ark Dark、Graphite、Midnight、Paper、Snow）以预览色块按钮呈现，选择后立即写入浏览器存储并应用。锚点 `Settings.tsx:637-640`、`theme.ts:1-17`、`appearance.ts:61-72`；数据源 localStorage `arkcode-appearance.theme`。
- **WEB-137 文本缩放**：滑杆按 5% 步进调整 90% 到 130% 的全局字号，并提供 Reset 按钮与各级字号像素预览。锚点 `Settings.tsx:641-647`、`typography.ts:20-38`；数据源 `appearance.fontScale`、CSS 变量 `--fs-*`。
- **WEB-138 工作区运行计数开关**：控制工作区行是否显示运行会话数量。锚点 `Settings.tsx:650-653`、`App.tsx:532`；数据源 `appearance.showWorkingCount`。
- **WEB-139 会话显示开关**：Hide reasoning 控制推理块渲染，Keep line breaks 控制 Markdown 单换行行为。锚点 `Settings.tsx:655-658`、`App.tsx:520`、`Chat.tsx:386`；数据源 `appearance.hideReasoning`、`markdownLineBreaks`。

### 7.2 模型与 Provider

- **WEB-140 Provider 选择与默认 thinking**：可搜索的 Provider 下拉框切换当前管理的 Provider；默认 thinking 下拉框按默认模型支持的等级列出选项。锚点 `Settings.tsx:664-665`；数据源 route `GET /api/settings/global` 的 `providers`、`GET /api/settings/model-preferences`。
- **WEB-141 Provider 认证状态行**：显示已认证方式或 Authentication required；自定义 Provider 显示插件名；可断开时显示 Disconnect，自定义 Provider 显示 Delete provider。锚点 `Settings.tsx:666`；数据源 `ProviderOption.configured`、`authLabel`、`authSource`、`canDisconnect`、`custom`、`pluginName`。
- **WEB-142 添加自定义 Provider**：对话框选择已安装的 Provider 插件、填写名称与 API key，创建后选中新 Provider 并提示刷新模型。锚点 `Settings.tsx:667`、`Settings.tsx:783`、`Settings.tsx:324-339`；数据源 route `GET /api/settings/provider-plugins`、`POST /api/settings/provider-instances`。
- **WEB-143 重载 Provider 插件**：重新扫描插件目录，返回设置、偏好与插件诊断，选择失效时回退到默认 Provider。锚点 `Settings.tsx:667`、`Settings.tsx:341-357`；数据源 route `POST /api/settings/provider-plugins/reload`。
- **WEB-144 订阅账号登录开关**：支持订阅的 Provider 显示开关，打开时启动订阅登录流程，关闭时取消进行中的流程。锚点 `Settings.tsx:668-669`、`Settings.tsx:434-445`；数据源 `ProviderOption.supportsSubscription`、`usingSubscription`、`subscriptionName`。
- **WEB-145 API key 保存与断开**：密码框只写不读，保存后刷新 Provider 与模型；断开确认对话框删除凭据。锚点 `Settings.tsx:670-671`、`Settings.tsx:785`；数据源 route `POST /api/settings/providers/:id/api-key`、`DELETE /api/settings/providers/:id/credential`。
- **WEB-146 模型可见性列表**：按 Provider 分组列出模型，复选框控制是否出现在模型菜单，星标设置新会话默认模型；至少保留一个可见模型，禁用默认模型时自动改选。锚点 `Settings.tsx:672-674`、`Settings.tsx:461-475`；数据源 `ModelPreferences.models[].enabled`、`defaultProvider`、`defaultModel`。
- **WEB-147 刷新模型目录**：调用刷新接口，报告新增模型数量或失败 Provider 列表。锚点 `Settings.tsx:672`、`Settings.tsx:371-385`；数据源 route `POST /api/settings/models/refresh`。
- **WEB-148 模型预设编辑器**：预设以 tab 列表呈现，可新增、改名、删除、设为默认；每个预设包含多个 tier，每个 tier 有名称、给 Agent 的描述、模型与 thinking 等级。锚点 `Settings.tsx:676-679`、`ModelPresetSettings.tsx:106-151`；数据源 `GlobalSettings.modelPresets`、route `PUT /api/settings/model-presets`。
- **WEB-149 预设 tier 校验**：保存前检查预设名、至少一个 tier、tier 名唯一、描述非空、模型有 thinking 等级且等级受模型支持。锚点 `ModelPresetSettings.tsx:159-177`、`ModelPresetSettings.tsx:51`、`ModelPresetSettings.tsx:147`；数据源 `ModelPresetSettings.presets[].tiers[]`、`ModelPreferenceOption.thinkingLevels`。
- **WEB-150 默认提示缓存保留**：下拉框选择 short 或 long，保存后提示使用默认值的会话在下一次请求生效；单会话可在会话信息面板覆盖。锚点 `Settings.tsx:680-684`；数据源 `GlobalSettings.cacheRetention`、route `PUT /api/settings/cache-retention`。

### 7.3 Agent 行为

- **WEB-151 全局系统提示追加**：多行文本编辑共享追加内容，保存后提示新开会话生效；Cancel 恢复已保存值。锚点 `Settings.tsx:743-750`、`Settings.tsx:545-565`；数据源 `GlobalPreferences.agent.systemPrompt.append`、route `PUT /api/settings/system-prompt`。
- **WEB-152 有效系统提示预览**：折叠区按需拉取完整系统提示，并显示可选的替换文件与追加文件路径。锚点 `Settings.tsx:747-749`、`Settings.tsx:538-543`；数据源 route `GET /api/settings/system-prompt`。
- **WEB-153 项目指令设置**：开关选择把项目指令放入系统提示或一条隐藏会话消息；列出检测到的文件与字符数，消息模式下可追加文本并预览注入文本。锚点 `Settings.tsx:751`、`ProjectInstructionsSettings.tsx:35-55`；数据源 route `GET/PUT /api/settings/project-instructions`。
- **WEB-154 会话自动化设置**：配置命名与分组使用的 utility model、自动标题、自动分组、空闲压缩开关、两个空闲时间阈值与命名提示词。锚点 `Settings.tsx:752`、`SessionAutomationSettings.tsx:123-143`；数据源 `GlobalSettings.sessionAutomation`、route `GET/PUT /api/settings/session-automation`。
- **WEB-155 空闲压缩时间校验**：两个字段接受 5 到 1440 的整数分钟，压缩开始时间必须小于上限，越界时回退并显示错误。锚点 `SessionAutomationSettings.tsx:7-10`、`SessionAutomationSettings.tsx:68-102`；数据源 `idleCompact.minutes`、`maxMinutes`。
- **WEB-156 Agent 默认行为**：Steering 与 Follow-up 分别选择 All queued 或 One at a time；Automatic compaction 与 Automatic retry 两个开关即时保存。锚点 `Settings.tsx:754-763`、`Settings.tsx:279-300`；数据源 `GlobalSettings.steeringMode`、`followUpMode`、`compactionEnabled`、`retryEnabled`、route `PUT /api/settings/agent-defaults`。
- **WEB-157 命令审批设置**：全局默认选择 Ask for approval、Allow、Auto-deny；工作区可继承全局或自定义模式与自动拒绝消息。锚点 `Settings.tsx:765`、`ApprovalSettings.tsx:111-137`；数据源 route `PUT /api/settings/approvals`、`GET/PUT /api/workspaces/:id/approvals`。
- **WEB-158 自动拒绝消息编辑**：仅在 Auto-deny 模式出现，最多 2000 字符，保存时提示模型会收到该消息随后跟被拦截命令。锚点 `ApprovalSettings.tsx:33-39`、`ApprovalSettings.tsx:118`、`ApprovalSettings.tsx:131`；数据源 `DeleteCommandApprovalSettings.deleteCommandsDenyMessage`。

### 7.4 Memory

Memory 分类包含全局四个开关、工作区三态覆盖与主动建议提示预览，保存状态机与字段明细在第 8 节记录（WEB-190 到 WEB-193）。

### 7.5 Skills

- **WEB-159 技能设置概览**：顶部统计启用技能数、模型可见描述字符数与估算 token；按 Built-in、Global、Workspace 三组列出，Workspace 组带工作区选择器。锚点 `Settings.tsx:624-626`、`SkillsSettings.tsx:223-256`；数据源 route `GET /api/skills?workspaceId=`。
- **WEB-160 技能启停与详情**：每行复选框即时保存选择，View 展开来源、范围、origin、调用模式与路径；内置 browser 技能由 playwright MCP 状态控制。锚点 `SkillsSettings.tsx:188-221`、`SkillsSettings.tsx:86-93`；数据源 `SkillView.enabled`、`source`、`scope`、`origin`、`explicitOnly`、route `PUT /api/skills/selection`。
- **WEB-161 技能诊断**：扫描目录出错时在底部列出文件路径与错误信息。锚点 `SkillsSettings.tsx:252-255`；数据源 `SkillsResponse.diagnostics`。

### 7.6 MCP

- **WEB-162 MCP 服务器行**：显示名称、playwright 的 Recommended 标记、连接状态、来源、transport、exposure、注册动作数量与诊断；需要登录时给出命令行。锚点 `McpSettings.tsx:268-292`；数据源 `McpServerView.name`、`source`、`enabled`、`state`、`transport`、`exposure`、`tools`、`diagnostics`。
- **WEB-163 MCP 启停与连接轮询**：启用后把状态置为 starting 并每 1.5 秒轮询，直到 connected、needs-sign-in、failed 或超时；playwright 启用前先安装浏览器运行时。锚点 `McpSettings.tsx:179-233`、`McpSettings.tsx:149-177`；数据源 route `PUT /api/mcp/servers/:name/state`、`GET /api/mcp?workspaceId=`、`GET /api/mcp/browser`、`POST /api/mcp/install-browser`。
- **WEB-164 MCP 高级能力开关**：playwright 行提供 Advanced capabilities 开关，切换后按服务器状态重新等待连接。锚点 `McpSettings.tsx:235-250`、`McpSettings.tsx:289`；数据源 `McpServerView.advanced`、route `PUT /api/mcp/servers/:name/advanced`。
- **WEB-165 浏览器运行时状态**：面板显示运行时状态、版本、目标目录；失败时显示截断到 1600 字符的日志。锚点 `McpSettings.tsx:252-266`、`McpSettings.tsx:52-56`；数据源 `McpBrowserStatus.state`、`version`、`directory`、`log`。

### 7.7 Extensions

- **WEB-166 扩展概览与列表**：统计已加载扩展与注册工具数量，列出每个扩展的状态、工具或按需工具、命令、路径、诊断；提供安装目录说明。锚点 `Settings.tsx:630-632`、`ExtensionsSettings.tsx:73-116`；数据源 route `GET /api/extensions?workspaceId=`。
- **WEB-167 扩展重载**：Refresh 重新拉取列表并调用重载接口，报告受影响的空闲会话数量。锚点 `ExtensionsSettings.tsx:51-67`；数据源 route `POST /api/extensions/reload`。

### 7.8 Files

- **WEB-168 文件浏览器设置**：Show hidden files 开关即时保存；Maximum preview size 输入 1 到 100 MB，失焦或回车保存。锚点 `Settings.tsx:773-778`、`Settings.tsx:531-547`；数据源 `GlobalPreferences.files.showHiddenFiles`、`maxPreviewSizeMb`、route `PUT /api/settings/preferences`。

### 7.9 Terminal

- **WEB-169 终端设置页结构**：包含服务器 shell、浏览器外观与键盘快捷键三块，前两块各自保存。锚点 `Settings.tsx:620-623`、`TerminalSettings.tsx:132-158`；数据源 route `GET/PUT /api/settings/terminal`。

### 7.10 Account

- **WEB-170 账号退出**：Sign out 调用登出接口并刷新页面。锚点 `Settings.tsx:767-772`；数据源 route `POST /api/auth/logout`。

### 7.11 Maintenance

- **WEB-171 组件版本区**：分别显示 agent service 与 agent web 的版本、接口版本、当前与上一版本目录、channel 与兼容徽标；已安装发行版时提供检查更新、更新、回滚按钮。锚点 `Settings.tsx:687-721`；数据源 route `GET /api/components`、`POST /api/components/:component/update|rollback`。
- **WEB-172 在线 IDE 客户端列表**：列出最近 60 秒内上报的 IDE 客户端 id、版本、requires serviceApi、兼容徽标与最后可见时间。锚点 `Settings.tsx:723-726`；数据源 `ComponentsResponse.clients[]`。
- **WEB-173 组件任务状态**：当前任务显示动作、组件、状态、阶段、目标版本、消息、错误、日志路径与起止时间。锚点 `Settings.tsx:58-68`、`Settings.tsx:700`、`Settings.tsx:713`；数据源 `ComponentJob`、route `GET /api/components/jobs/:jobId`。
- **WEB-174 组件事件流**：维护页打开时订阅 `components-changed` 与 `job-changed` 事件；EventSource 不可用时退回 5 秒轮询。锚点 `Settings.tsx:192-208`、`api.ts:143-145`；数据源 route `GET /api/components/events`。
- **WEB-175 Ark Code 安装信息**：显示版本、内置 pi core、安装模式、最新与上一版本、安装路径、数据路径、agent 数据路径、core 路径与服务管理命令。锚点 `Settings.tsx:731-735`、`Settings.tsx:177-190`、`Settings.tsx:506-514`；数据源 `ReleaseInfo`、route `GET /api/settings/release`。
- **WEB-176 浏览器缓存管理**：显示缓存条目数与占用体积、是否仅当前页面有效，确认后清空会话缓存。锚点 `Settings.tsx:737-741`、`Settings.tsx:589-601`；数据源 `getSessionCacheSummary()`、`clearSessionCache()`。
- **WEB-177 浏览器缓存统计**：维护页每 2 秒刷新一次缓存统计，进入维护页时先冲刷待写入记录。锚点 `Settings.tsx:177-190`、`Settings.tsx:234`；数据源 `session-cache.ts:427-486`。

## 8. 记忆

- **WEB-178 Memory 页头操作**：提供 Refresh、Export Markdown 与 Memory settings 三个动作；导出走下载链接。锚点 `Memory.tsx:179-187`、`Memory.tsx:183-185`；数据源 route `GET /api/workspaces/:id/memory`、`GET .../memory/export`。
- **WEB-179 待审建议区**：列出 pending 提案的标题与摘要，点击 Review memory 打开审阅面板；空集合显示提示。锚点 `Memory.tsx:204-213`、`Memory.tsx:170`；数据源 `MemorySnapshot.proposals[].status`、`draft.title`、`draft.summary`。
- **WEB-180 条目过滤与排序**：搜索词按空白分词，所有词都要在标题、摘要、正文或标签中出现；类型与状态各自过滤；结果先按 pinned、再按更新时间倒序。锚点 `Memory.tsx:171-176`、`Memory.tsx:217-221`；数据源 `MemoryEntry.type`、`status`、`pinned`、`updatedAt`、`tags`。
- **WEB-181 记忆条目卡**：显示标题、置顶标记、状态徽标、摘要、类型与标签；展开区显示正文、更新时间、验证时间与最近变更原因。锚点 `Memory.tsx:46-73`；数据源 `MemoryEntry.title`、`pinned`、`status`、`summary`、`type`、`tags`、`body`、`verifiedAt`、`changeReason`。
- **WEB-182 来源链接**：消息来源跳到内部消息链接，外部来源打开 HTTP 或 HTTPS 地址，Notebook 来源跳回 Notebook，手工来源显示文本；来源不可用时显示警示。锚点 `MemoryDraftFields.tsx:61-73`、`Memory.tsx:65`；数据源 `MemorySource.kind`、`link`、`url`、`sourceAvailable`。
- **WEB-183 记忆条目编辑**：新建与编辑共用表单，编辑时额外提供状态、变更原因与“Mark as verified today”；冲突 409 时提供丢弃修改并加载最新。锚点 `Memory.tsx:12-44`、`Memory.tsx:130-139`、`MemoryDraftFields.tsx:55-59`；数据源 `MemoryEntry.revision`、route `POST .../memory/entries`、`PATCH .../memory/entries/:id`。
- **WEB-184 草稿字段**：类型、复查日期、标题、摘要、Markdown 正文、标签、可选来源 URL 与 Pin 复选框；来源为消息或 Notebook 时 URL 字段改为替换来源。锚点 `MemoryDraftFields.tsx:75-91`、`MemoryDraftFields.tsx:7-8`；数据源 `MemoryDraft`。
- **WEB-185 草稿校验**：标题、摘要与正文要去空白后非空；标签去重去空；来源 URL 只接受无凭据的 HTTP 或 HTTPS；复查日期接受 `yyyy/mm/dd` 或 `yyyy-mm-dd` 并校验真实日期。锚点 `MemoryDraftFields.tsx:18-53`；数据源 `MemoryDraft` 字段。
- **WEB-186 提案审阅面板**：显示来源、历史分支警示、来源不可用警示、Memory 关闭提示，并复用草稿字段；底部提供 Dismiss suggestion 与保存按钮。锚点 `MemoryProposalReview.tsx:78-109`；数据源 route `GET .../memory/proposals/:id`、`POST .../confirm`、`POST .../dismiss`。
- **WEB-187 提案的保存目标**：下拉框选择新建条目、建议的重复或冲突条目、或其它已有条目；选中已有条目后展开其摘要与正文供比对。锚点 `MemoryProposalReview.tsx:71-77`、`MemoryProposalReview.tsx:91-98`；数据源 `MemoryProposalReview.matches`、`MemorySnapshot.entries`。
- **WEB-188 历史来源确认**：来源位于历史分支时必须勾选“已复核原始消息”才能确认，并把 `reviewHistorical` 传给接口。锚点 `MemoryProposalReview.tsx:86`、`MemoryProposalReview.tsx:100`、`MemoryProposalReview.tsx:59`；数据源 `MemoryProposalReview.historical`、`sourceAvailable`。
- **WEB-189 删除记忆条目**：确认对话框显示条目标题，冲突时禁用删除并提供取消后重新加载。锚点 `Memory.tsx:233-238`；数据源 `MemoryEntry.revision`、route `DELETE .../memory/entries/:id?revision=`。
- **WEB-190 Memory 全局默认**：四个开关（Enable Memory、Include short index、Use entries needing review、Proactive suggestions）即时保存，保存后刷新工作区覆盖以更新生效值。锚点 `MemorySettings.tsx:8-13`、`MemorySettings.tsx:138-154`；数据源 route `GET/PATCH /api/settings/memory`。
- **WEB-191 Memory 工作区覆盖**：每个字段可在 inherit、on、off 三态间切换，并显示全局默认与生效值。锚点 `MemorySettings.tsx:15-19`、`MemorySettings.tsx:156-181`；数据源 route `GET/PATCH /api/workspaces/:id/memory/settings` 的 `defaults`、`overrides`、`effective`。
- **WEB-192 主动建议提示预览**：折叠区显示内置提示全文，并按当前工作区状态说明下一次主会话是否包含该提示。锚点 `MemorySettings.tsx:183-189`、`MemorySettings.tsx:129-136`；数据源 `GlobalMemorySettingsResponse.prompt`、`WorkspaceMemorySettingsResponse.effective`。
- **WEB-193 设置读写状态机**：全局与工作区两份资源各自维护 loading、ready、saving、saved、load-error、save-error 六个阶段，保存期间阻止并发写，刷新会等待保存完成。锚点 `MemorySettings.tsx:21-92`；数据源 本地 `RequestState`。

## 9. 导航与状态

- **WEB-194 permalink 参数解析**：从查询串读取 page、workspace、session、message、leafEntryId、path、kind、proposal、category；page 白名单之外回退到 agent。锚点 `permalinks.ts:18-34`；数据源 `window.location.search`。
- **WEB-195 permalink 生成**：会话、应用页、文件页、记忆页、工作区首页、会话首页六个构造函数统一清空查询串再写参数；文件页带 path 与 kind。锚点 `permalinks.ts:36-80`；数据源 当前 URL 与目标 id。
- **WEB-196 内部链接跳转**：粘贴或点击 `agent://` 链接时先校验工作区已打开、会话存在，再切换工作区与会话，并带上 message 与 leafEntryId。锚点 `App.tsx:448-478`、`App.tsx:560`；数据源 route `GET /api/workspaces/:id/sessions`、`parseInternalSessionLink`。
- **WEB-197 浏览器历史恢复**：`popstate` 时重新读取 permalink，恢复页面、工作区、会话、文件目标、记忆目标与返回位置；工作区不存在时显示全局错误。锚点 `App.tsx:207-233`、`App.tsx:548`；数据源 `window.history.state`、`readPermalink()`。
- **WEB-198 返回位置记录**：离开 Agent 页去文件页或记忆页前，把会话、消息、leafEntryId、滚动位置与跟随标记写入 history state；返回时只有完全匹配才恢复。锚点 `navigation-history.ts:12-22`、`App.tsx:401-408`、`App.tsx:550`；数据源 `.conversation` 的 `scrollTop` 与 `conversationSticksToBottom`。
- **WEB-199 工作区切换与会话选择**：切换工作区清空目标消息与记忆目标；选择会话时确认状态并把 URL 改为会话首页。锚点 `App.tsx:374-394`、`App.tsx:395-400`；数据源 本地 `workspaceId`、`sessionId`、`targetMessageId`、`leafEntryId`。
- **WEB-200 路由式换页**：Agent、Files、Terminal、Settings 四个侧栏入口与 Notebook、Memory 页面通过 `selectPage` 切换，并同步 URL。锚点 `App.tsx:381-393`、`App.tsx:534-539`、`App.tsx:550-557`；数据源 本地 `page`、`fileTarget`、`settingsCategory`。
- **WEB-201 运行会话预取**：对每个运行中的会话建立只收 snapshot 的连接，最多 6 条，页面进入后台时暂停，失败 3 秒后重试。锚点 `App.tsx:183-201`、`session-prefetch.ts:23-100`；数据源 route WebSocket `/ws/agent/:workspace/:session?stream=2`。
- **WEB-202 IndexedDB 会话缓存**：按登录 scope 建立数据库，四个对象仓分别存快照、UI 状态、会话列表与文件链接；快照上限 50、会话列表上限 100、文件链接上限 2048。锚点 `session-cache.ts:4-6`、`session-cache.ts:18-24`、`session-cache.ts:95-199`、`session-cache.ts:271-307`；数据源 IndexedDB 数据库 `arkcode-session-cache:<scope>`。
- **WEB-203 快照与草稿缓存读写**：进入会话先读缓存快照与 UI 状态，快照更新后写回；缓存快照缺失目标消息时不用于 permalink 打开。锚点 `Chat.tsx:490-501`、`Chat.tsx:503-510`、`Chat.tsx:586-587`；数据源 `session-cache.ts:309-358`。
- **WEB-204 连接重连退避**：重连延迟按 500 ms 起步、指数增长、上限 10 秒；45 秒没有消息视为陈旧。锚点 `connection-retry.ts:1-12`、`Chat.tsx:745-760`；数据源 本地 `retries`、`lastMessageAt`。
- **WEB-205 心跳看门狗与恢复触发**：每 5 秒检查一次连接陈旧度并主动关闭旧连接；`online` 事件与页面重新可见时立即尝试重连。锚点 `Chat.tsx:761-800`、`connection-retry.ts:3-4`；数据源 `navigator.onLine` 等价事件、`document.visibilityState`。
- **WEB-206 WebSocket 错误与断开文案**：错误消息写入状态行；正常关闭进入 Reconnecting…，策略关闭显示 Disconnected；连接丢失时把排队中的消息标记失败。锚点 `Chat.tsx:730-760`、`Chat.tsx:1257`、`Chat.tsx:627`；数据源 event `error.message`、WebSocket `close.code`。
- **WEB-207 全局错误横幅**：会话列表拉取、内部链接跳转、工作区错误等写入页面顶部全局横幅。锚点 `App.tsx:548`、`App.tsx:525`、`App.tsx:316`；数据源 本地 `error`。
- **WEB-208 服务接口不兼容页**：健康检查返回的 serviceApi 不在 Web 支持集合内时，整页替换为不兼容说明与 Reload 按钮。锚点 `App.tsx:37-53`、`App.tsx:63-74`、`version.ts:10-16`；数据源 route `GET /api/health` 的 `serviceApi`、`WEB_SERVICE_API`。
- **WEB-209 登录门**：未登录时只渲染登录表单，登录成功后初始化缓存与文件链接、加载工作区。锚点 `App.tsx:508`、`App.tsx:104-110`、`Login.tsx:25-37`；数据源 route `GET /api/auth/session`、`POST /api/auth/login`。
- **WEB-210 流式增量应用**：`message_update` 的增量按内容索引写入文本、思考或工具调用块；50 ms 合并一次渲染。锚点 `streaming.ts:20-53`、`Chat.tsx:628-633`、`Chat.tsx:717-721`；数据源 event `agent-event.message_update`。
- **WEB-211 快照切片合并**：快照只带尾部切片时保留旧消息并按 `messageSliceOffset` 替换尾部；消息总数减少时按回滚处理丢弃尾部。锚点 `streaming.ts:55-72`、`Chat.tsx:721`；数据源 `AgentSnapshot.messageSliceOffset`、`totalDisplayMessages`、`messageNumberOffset`。
- **WEB-212 队列权威状态**：收到 `queue-state` 时按 revision 丢弃过期状态，并用 `confirmedOperationId` 移除已确认的乐观操作。锚点 `Chat.tsx:915-919`、`Chat.tsx:687`；数据源 event `queue-state`。
- **WEB-213 会话改名事件**：收到 `session_info_changed` 时更新快照名称并刷新会话列表。锚点 `Chat.tsx:696`；数据源 event `agent-event.session_info_changed.name`。
- **WEB-214 代理结算事件**：`agent_settled` 清空流式缓存、取消重试提示并刷新会话列表。锚点 `Chat.tsx:697`；数据源 event `agent-event.agent_settled`。

## 10. 工作区与文件

- **WEB-215 工作区列表**：每行显示文件夹图标、名称、路径与可选运行计数；当前工作区高亮。锚点 `WorkspaceList.tsx:43`、`WorkspaceList.tsx:50-52`；数据源 `Workspace.id`、`name`、`path`、`workingCounts`。
- **WEB-216 工作区内联重命名**：行内表单替换行内容，Escape 取消，提交后调用重命名接口并用返回值更新列表。锚点 `WorkspaceList.tsx:20-28`、`WorkspaceList.tsx:42`；数据源 route `PATCH /api/workspaces/:id`。
- **WEB-217 工作区排序**：Move up 与 Move down 在首尾行禁用，成功后用接口返回的完整列表替换。锚点 `WorkspaceList.tsx:29-34`、`WorkspaceList.tsx:44`；数据源 route `POST /api/workspaces/:id/move`。
- **WEB-218 关闭工作区**：确认对话框说明目录与会话保留在服务器，并提供“同时删除该工作区 Memory”复选框。锚点 `WorkspaceList.tsx:35-39`、`WorkspaceList.tsx:46`；数据源 route `DELETE /api/workspaces/:id?deleteMemory=true`。
- **WEB-219 添加工作区**：对话框填写服务器目录路径与可选显示名称，提交后成为当前工作区。锚点 `App.tsx:559`、`AddWorkspaceDialog.tsx:36-44`；数据源 route `POST /api/workspaces`。
- **WEB-220 服务器目录建议**：路径以 `/` 开头时延迟 180 ms 查询子目录，以下拉列表呈现，选中项标记 Selected；Windows 绝对路径不触发建议。锚点 `AddWorkspaceDialog.tsx:14-22`、`AddWorkspaceDialog.tsx:40`；数据源 route `GET /api/directories?path=`。
- **WEB-221 Files 布局与面包屑**：顶部面包屑从工作区名开始逐级展开，目录栏与预览区之间有可拖动的分隔条。锚点 `Files.tsx:135-141`；数据源 `Workspace.name`、当前目录路径。
- **WEB-222 文件列表与上层导航**：每个条目按类型显示文件夹、图片或普通文件图标，文件行显示大小；Up one level 回到父目录，根目录禁用。锚点 `Files.tsx:143-154`；数据源 route `GET /api/workspaces/:id/files?path=`。
- **WEB-223 文件预览分支**：图片走图片视图，Markdown 走 Markdown 渲染，其它文本走 `pre` 代码视图；预览失败时给出下载入口。锚点 `Files.tsx:157-160`、`Files.tsx:68-71`；数据源 route `GET /api/workspaces/:id/file?path=` 的 `kind`、`content`、`markdown`、`mimeType`。
- **WEB-224 Files 内 Markdown 图片解析**：Markdown 文件中的相对图片按文件所在目录解析，绝对地址、协议地址与片段保留原值。锚点 `Files.tsx:128-133`、`Files.tsx:159`；数据源 route `GET /api/workspaces/:id/image?path=`。
- **WEB-225 文件操作菜单**：每行 More 菜单提供复制绝对路径、复制相对路径与非目录文件的下载；菜单定位避开视口边缘。锚点 `Files.tsx:91-105`、`Files.tsx:162-166`；数据源 `FileEntry.path`、`Workspace.path`。
- **WEB-226 文件栏宽度调整**：拖动分隔条或按左右方向键调整宽度，范围 230 到容器宽度减 320，结果写入 localStorage。锚点 `Files.tsx:107-125`、`Files.tsx:156`、`Files.tsx:37`；数据源 localStorage `arkcode-files-browser-width`。
- **WEB-227 文件下载入口**：预览标题栏与失败页都提供下载链接。锚点 `Files.tsx:158-159`；数据源 route `GET /api/workspaces/:id/download?path=`。
- **WEB-228 Notebook 自动保存**：输入后 300 ms 防抖入队保存，保存链串行执行，失焦与卸载时冲刷；状态在 Loading、Saving、Saved、Save failed 间切换。锚点 `Notebook.tsx:20-41`、`Notebook.tsx:43-60`、`Notebook.tsx:69-75`；数据源 route `GET/PUT /api/workspaces/:id/notebook`。
- **WEB-229 Notebook 选择内容存记忆**：选中非空文本后页头出现 Save to Memory，点击后以选中文本新建记忆草稿并打开 Memory 页。锚点 `Notebook.tsx:62-74`、`App.tsx:442-446`；数据源 文本域 `selectionStart`、`selectionEnd`。

## 11. 终端

- **WEB-230 终端标签同步**：进入终端页先拉取会话的终端列表，首个加载且列表为空时自动新建一个；焦点、可见性与 10 秒定时器触发增量同步。锚点 `Terminal.tsx:124-156`；数据源 route `GET /api/workspaces/:id/terminals`。
- **WEB-231 新建终端标签**：使用现有终端尺寸创建新标签，成功后切换并追加到标签栏。锚点 `Terminal.tsx:103-122`；数据源 route `POST /api/workspaces/:id/terminals`、`TerminalInfo.cols`、`rows`。
- **WEB-232 关闭终端标签**：关闭前标记 closing 并让客户端停止重连，接口成功后移除标签与连接状态，失败时恢复。锚点 `Terminal.tsx:158-177`；数据源 route `DELETE /api/workspaces/:id/terminals/:terminalId`。
- **WEB-233 标签键盘导航**：左右方向键循环切换，Home 与 End 跳到首尾，焦点跟随选中标签。锚点 `Terminal.tsx:184-194`；数据源 本地 `tabs`、`activeId`。
- **WEB-234 终端工具栏**：Copy 在无选中内容时禁用，Paste 在未连接或关闭中禁用，Fit 在无选中终端时禁用。锚点 `Terminal.tsx:202-206`；数据源 `TerminalClientState.hasSelection`、`connection`、`TerminalInfo.status`。
- **WEB-235 连接状态弹层**：状态按钮显示连接文字，弹层内含终端标题、最近的客户端消息，断开或重连时提供 Retry。锚点 `Terminal.tsx:196-198`、`Terminal.tsx:218-222`；数据源 `TerminalClientState.connection`、`message`、`TerminalInfo.exitCode`。
- **WEB-236 终端提示气泡**：tooltip 支持悬停、聚焦、Esc 关闭与 portal 定位，交互式弹层可在内部点击并 pinned 打开；同一时刻只保留一个。锚点 `TerminalTooltip.tsx:6-101`；数据源 组件内部状态与 `resetKey`。
- **WEB-237 终端初始化与主题**：xterm 以服务器尺寸打开，加载 fit addon，监听主题属性与字体加载，主题色取自 CSS 变量。锚点 `terminal-client.ts:34-63`；数据源 `TerminalInfo.cols`、`rows`、CSS 变量 `--input`、`--text-soft`、`--accent`、`--hover`。
- **WEB-238 终端复制与按键拦截**：Ctrl+Shift+C 与 Cmd+C 触发复制，Ctrl+C 保留给中断程序；复制与粘贴结果通过通知条反馈。锚点 `terminal-client.ts:71-116`；数据源 xterm selection、`navigator.clipboard`。
- **WEB-239 终端适配与尺寸上报**：容器尺寸、字体与主题变化触发 fit，只在行列变化且可输入时发送 `resize`；适配后恢复底部或原视口位置。锚点 `terminal-client.ts:144-166`、`Terminal.tsx:41-45`；数据源 FitAddon 提议的 `cols`、`rows`。
- **WEB-240 终端输出续传与重连**：连接串携带 `offset`，服务端按偏移补发历史；收到过旧或断档偏移时主动重连；关闭原因 1008 显示断开，其余按 500 ms 起的指数退避重连。锚点 `terminal-client.ts:168-244`；数据源 WebSocket `/ws/terminal/:workspace/:terminal?offset=`、payload `type`、`offset`、`data`、`exitCode`。
- **WEB-241 终端外观偏好**：字体族与字号保存在浏览器，范围 10 到 30 像素，默认 13 像素；跨标签与跨窗口通过自定义事件与 storage 事件同步。锚点 `terminal-preferences.ts:1-59`、`Terminal.tsx:82`；数据源 localStorage `arkcode-terminal-appearance`。
- **WEB-242 终端通知条**：成功通知 2.8 秒后自动消失，错误通知保持并可手动关闭。锚点 `Terminal.tsx:74-79`、`Terminal.tsx:225`；数据源 `TerminalClient` 回调、标签操作结果。
- **WEB-243 服务器 shell 设置**：选择 shell profile 后立即保存；自定义模式填写可执行文件路径、JSON 数组形式的额外参数与多行 KEY=VALUE 环境变量。锚点 `TerminalSettings.tsx:132-146`、`TerminalSettings.tsx:13-37`；数据源 route `GET/PUT /api/settings/terminal`、`TerminalProfile`。
- **WEB-244 终端浏览器外观设置**：字体族输入即时保存，空白时回退并提示；字号 10 到 30 像素，非法值提示；Reset font defaults 恢复默认。锚点 `TerminalSettings.tsx:147-155`；数据源 `TerminalAppearance`、localStorage。
- **WEB-245 终端快捷键说明**：说明复制、粘贴与中断的按键约定，并指向工具栏按钮。锚点 `TerminalSettings.tsx:156-158`；数据源 静态文案。

## 12. 组件维护与版本

- **WEB-246 Web 版本常量**：构建时注入 Web 版本与支持的 serviceApi 数组。锚点 `version.ts:4-12`；数据源 `packages/agents-web/package.json`、`vite.config.ts` 注入的全局常量。
- **WEB-247 serviceApi 兼容判断**：数值存在于支持数组内才算兼容，范围用方括号列表展示。锚点 `version.ts:10-16`；数据源 `HealthInfo.serviceApi`、`ComponentsResponse.service.serviceApi`、`ComponentWebState.requiresServiceApi`。
- **WEB-248 维护页组件区入口**：进入维护分类时加载组件状态，未安装发行版时隐藏更新与回滚按钮，当前版本缺失时显示 Source checkout。锚点 `Settings.tsx:687-693`、`Settings.tsx:699-706`；数据源 `ComponentsResponse.installed`。
- **WEB-249 组件任务轮询**：存在活动任务时每 2 秒查询任务，任务结束后重新拉取组件状态；活动任务存在时每 5 秒刷新组件列表。锚点 `Settings.tsx:209-229`；数据源 route `GET /api/components/jobs/:jobId`、`GET /api/components`。
- **WEB-250 组件动作**：检查更新、更新、回滚三类动作共用忙碌标记，启动后立刻构造运行中的任务卡并提示日志路径；Web 组件额外提示任务完成后刷新页面。锚点 `Settings.tsx:524-540`、`Settings.tsx:702-718`；数据源 route `POST /api/components/:component/update|rollback`、`ComponentJobStart`。
- **WEB-251 安装信息读取**：加载发行信息失败时写入设置通知；维护页首次进入只请求一次，之后由刷新按钮重取。锚点 `Settings.tsx:177-190`、`Settings.tsx:511-517`；数据源 route `GET /api/settings/release`。
- **WEB-252 Release 更新对话框的确认阶段**：确认阶段说明会安装目标版本、原子切换并保留数据目录，服务只在确认后重启。锚点 `ReleaseUpdateDialog.tsx:136-142`、`ReleaseUpdateDialog.tsx:164-167`；数据源 `version`、`initialProgress`。
- **WEB-253 Release 更新步骤条**：五个阶段（检查、下载、校验、安装、重启）按进度显示 done、active、pending、failed 四种状态。锚点 `ReleaseUpdateDialog.tsx:7-15`、`ReleaseUpdateDialog.tsx:118-123`、`ReleaseUpdateDialog.tsx:153-162`；数据源 `ReleaseUpdateProgress.stage`。
- **WEB-254 Release 下载进度**：下载阶段显示已接收体积、总体积与百分比进度条，总体积未知时使用不确定进度。锚点 `ReleaseUpdateDialog.tsx:125-134`；数据源 `receivedBytes`、`totalBytes`。
- **WEB-255 Release 重启倒计时与健康等待**：Restart now 启动 5 秒倒计时，随后调用重启接口并每秒探测 `/api/health`，成功后刷新页面，150 次仍失败则显示错误。锚点 `ReleaseUpdateDialog.tsx:65-76`、`ReleaseUpdateDialog.tsx:97-111`；数据源 route `POST /api/settings/release/restart`、`GET /api/health`。
- **WEB-256 Release 更新错误与重试**：失败阶段显示进度里的错误文本，提供 Close 与 Try again。锚点 `ReleaseUpdateDialog.tsx:158`、`ReleaseUpdateDialog.tsx:181-184`；数据源 `ReleaseUpdateProgress.error`。
- **WEB-257 Release 更新组件的挂载位置**：对话框组件在 `src` 内没有引用点，当前 Web 维护页只提供组件更新与安装信息，发行版本更新入口未挂载。锚点 `ReleaseUpdateDialog.tsx:39`、`Settings.tsx:687-741`；数据源 源码引用搜索结果。

## 13. 最新与最具区分度的字段

判定依据是代码结构（字段是否独立成类型、是否有专属事件或专属 UI 分支）与文件时间戳；`app` 仓库只有 `d81f52d 0.4.0` 与 `35c22c7 0.5.0` 两个提交，git 历史无法提供提交级别的先后信息。`Chat.tsx` 与 `Settings.tsx` 是最近改动的文件，`types.ts`、`api.ts`、`App.tsx`、`version.ts` 同在 0.5.0 提交中更新。

- **后台问题字段分离**：`backgroundQuestions` 与阻塞式 `questions` 并列存在于快照，后台问题拥有独立渲染路径、独立折叠面板与独立关闭语义。锚点 `types.ts:237-238`、`Chat.tsx:893`、`BackgroundQuestions.tsx:7-27`。
- **队列 revision 与操作确认**：队列状态带 `queueRevision`，HTTP 队列操作带 `operationId`，WebSocket 回包用 `confirmedOperationId` 移除已经确认的乐观操作。锚点 `types.ts:193-196`、`Chat.tsx:915-919`、`api.ts:129-131`。
- **模型速度指标**：`modelSpeed` 提供 `ttftMs`、`tokensPerSecond`、`requests`、`live`、`inputMs`、`outputMs` 六个字段，并有专属 `model-speed` 事件与专属单元格。锚点 `types.ts:199-212`、`types.ts:245`、`Chat.tsx:245-250`、`Chat.tsx:687`。
- **会话级缓存保留来源**：`cacheRetention` 同时给出值与来源（session 或 default），信息面板可逐会话切换。锚点 `types.ts:231`、`Chat.tsx:875-876`、`Chat.tsx:1258`。
- **会话级模型预设**：`modelPresetId` 与 `model-presets` 事件、`set-model-preset` 命令组成一条独立能力，信息面板只对主会话显示。锚点 `types.ts:233`、`Chat.tsx:686`、`Chat.tsx:884-890`。
- **会话活动状态**：`activity` 区分 compact 与 reload 两种类型以及 running、done、error 三种状态，并带详情与耗时。锚点 `types.ts:236`、`Chat.tsx:252-261`。
- **部分快照切片**：`messageSliceOffset` 允许服务端只发送尾部消息，Web 端按偏移合并并保留已加载的更早消息。锚点 `types.ts:219`、`streaming.ts:62-72`。
- **回滚标记与恢复**：`rollbackEntryId` 与 `rollback` 两个字段支持回滚最新一轮并把原文放回 composer，恢复接口单独存在。锚点 `types.ts:242-243`、`Chat.tsx:1020-1038`、`Chat.tsx:1270`。
- **会话托管标记**：`subagents.managed` 让父代理接管的子会话不渲染 composer，改为显示托管说明与停止按钮。锚点 `types.ts:226`、`Chat.tsx:1265-1266`。
- **上下文占用百分比**：`stats.contextUsage.percent` 同时驱动标题栏徽标与信息面板，token 或窗口缺失时百分比为空。锚点 `types.ts:253`、`Chat.tsx:894`、`Chat.tsx:1258`。
- **指令合成消息标记**：`instructions` 让服务端注入的项目指令以独立卡片出现，并参与分段逻辑。锚点 `types.ts:182`、`Chat.tsx:362-366`、`conversation.ts:49-51`。
- **steering 用户消息标记**：`steering` 让用户消息并入当前回复段并显示 Steering 徽标。锚点 `types.ts:183`、`Chat.tsx:380`、`conversation.ts:45-47`。
- **压缩统计细节**：`compaction.summarizerInputTokens` 与 `summarizerOutputTokens` 只在存在时显示，用于区分摘要器成本与上下文大小。锚点 `types.ts:167-176`、`Chat.tsx:353-356`。
- **后台问题专用的工具名约定**：工具名 `question_background` 在渲染、分段、折叠与工具分组四处都被过滤，是跨文件的隐式协议。锚点 `Chat.tsx:341`、`Chat.tsx:378`、`Chat.tsx:388`、`conversation.ts:36-38`。
- **codemode 嵌套工具追踪**：`tool_execution_start.parentToolCallId` 让 Web 端在脚本执行期间实时拼接嵌套工具名。锚点 `Chat.tsx:698-703`、`conversation.ts:21-34`。

### 13.1 WebSocket 消息与事件

| 消息或事件 | 处理锚点 | UI 影响 |
| --- | --- | --- |
| `snapshot` | `Chat.tsx:663-680` | 重建消息列表、队列、审批与问题，并恢复阅读位置 |
| `subagent-state` | `Chat.tsx:682-685` | 替换子代理运行记录并刷新会话列表 |
| `model-presets` | `Chat.tsx:686` | 更新会话信息面板的预设目录 |
| `queue-state` | `Chat.tsx:687`、`Chat.tsx:915-919` | 用权威状态替换乐观队列 |
| `model-speed` | `Chat.tsx:688` | 更新速度指标与信息面板单元格 |
| `agent-event.compaction_start` | `Chat.tsx:691` | 状态行显示 Compacting context |
| `agent-event.agent_start` | `Chat.tsx:692` | 清空流式缓存、嵌套工具名与重试提示 |
| `agent-event.auto_retry_start`、`auto_retry_end` | `Chat.tsx:693-694` | 显示或清除重试提示 |
| `agent-event.message_start`、`message_end` | `Chat.tsx:705-716` | 插入完整消息并建立流式目标 |
| `agent-event.message_update` | `Chat.tsx:717-721` | 按增量合并消息内容 |
| `agent-event.tool_execution_start` | `Chat.tsx:698-703` | 记录 codemode 嵌套工具名 |
| `agent-event.session_info_changed` | `Chat.tsx:696` | 更新快照名称并刷新会话列表 |
| `agent-event.agent_settled` | `Chat.tsx:697` | 清空流式缓存并刷新会话列表 |
| `error` | `Chat.tsx:725` | 把错误文案写入状态行 |


## 14. 能力索引

下表按 ID 顺序列出能力、所属域与主锚点，供与其它 UI 做 parity 对照时直接建行。

| ID | 域 | 能力 | 主锚点 |
| --- | --- | --- | --- |
| WEB-01 | 会话列表与分组 | 侧栏会话区工具按钮 | App.tsx:541 |
| WEB-02 | 会话列表与分组 | Notebook 与 Memory 入口 | SessionList.tsx:126 |
| WEB-03 | 会话列表与分组 | 会话集合划分 | SessionList.tsx:119-121 |
| WEB-04 | 会话列表与分组 | 会话行标题与最近更新时间 | SessionList.tsx:10-14、SessionList.tsx:71 |
| WEB-05 | 会话列表与分组 | 会话行状态徽标 | SessionList.tsx:33-39 |
| WEB-06 | 会话列表与分组 | 行操作菜单 | SessionList.tsx:76-82 |
| WEB-07 | 会话列表与分组 | 会话重命名 | SessionList.tsx:86 |
| WEB-08 | 会话列表与分组 | 复制内部会话链接 | SessionList.tsx:78 |
| WEB-09 | 会话列表与分组 | 一个会话的多分组归属 | SessionList.tsx:16-30、SessionList.tsx:87 |
| WEB-10 | 会话列表与分组 | Pin 与 Unpin | SessionList.tsx:80、SessionList.tsx:59-63 |
| WEB-11 | 会话列表与分组 | Archive 与 Restore | SessionList.tsx:81 |
| WEB-12 | 会话列表与分组 | 删除会话确认 | SessionList.tsx:67-73、SessionList.tsx:65-69 |
| WEB-13 | 会话列表与分组 | 分组区块折叠与计数 | SessionList.tsx:111-112 |
| WEB-14 | 会话列表与分组 | 分组操作菜单 | SessionList.tsx:111 |
| WEB-15 | 会话列表与分组 | 新建分组 | SessionList.tsx:129、SessionList.tsx:122-124 |
| WEB-16 | 会话列表与分组 | 归档区 | SessionList.tsx:128 |
| WEB-17 | 会话列表与分组 | 未分组区块 | SessionList.tsx:127 |
| WEB-18 | 会话列表与分组 | 当前会话保持与回退 | session-selection.ts:11-15、App.tsx:289-320 |
| WEB-19 | 会话列表与分组 | 运行中会话计数 | session-status.ts:44-51、WorkspaceList.tsx:43 |
| WEB-20 | 会话列表与分组 | 未读判定 | session-status.ts:26-42、App.tsx:273-279 |
| WEB-21 | 会话列表与分组 | 已读 revision 的浏览器持久化 | session-status.ts:6-24 |
| WEB-22 | 会话列表与分组 | 状态轮询 | App.tsx:250-272、session-status.ts:26-42 |
| WEB-23 | 会话列表与分组 | 新建会话 | App.tsx:343-372 |
| WEB-24 | 会话列表与分组 | 归档导致的会话切换 | App.tsx:289-320、App.tsx:317 |
| WEB-25 | 会话信息 | 会话标题与重命名入口 | Chat.tsx:1257、Chat.tsx:1276 |
| WEB-26 | 会话信息 | 状态行 | Chat.tsx:846-849、Chat.tsx:913 |
| WEB-27 | 会话信息 | 上下文占用徽标 | Chat.tsx:894、Chat.tsx:1258 |
| WEB-28 | 会话信息 | 会话信息面板 | Chat.tsx:1258 |
| WEB-29 | 会话信息 | 单会话缓存保留覆盖 | Chat.tsx:875-876、Chat.tsx:1258 |
| WEB-30 | 会话信息 | 单会话模型预设 | Chat.tsx:877-890、Chat.tsx:1258 |
| WEB-31 | 会话信息 | 输入与输出总量附模型耗时 | Chat.tsx:240-243、Chat.tsx:1258 |
| WEB-32 | 会话信息 | 模型速度指标 | Chat.tsx:245-250 |
| WEB-33 | 会话信息 | 成本显示 | Chat.tsx:1258 |
| WEB-34 | 会话信息 | 复制会话 URL | Chat.tsx:1258、permalinks.ts:36-46 |
| WEB-35 | 会话信息 | 会话宽度三档 | Chat.tsx:922、Chat.tsx:1258 |
| WEB-36 | 会话信息 | 消息时间 | Chat.tsx:207-210、Chat.tsx:217 |
| WEB-37 | 会话信息 | 单条消息的信息区 | Chat.tsx:199-205、Chat.tsx:212-218 |
| WEB-38 | 会话信息 | 压缩概览卡 | Chat.tsx:263-268、Chat.tsx:349 |
| WEB-39 | 会话信息 | 压缩详情 | Chat.tsx:353-356 |
| WEB-40 | 会话信息 | 会话活动行 | Chat.tsx:252-261、Chat.tsx:1263 |
| WEB-41 | 会话信息 | 父代理状态栏 | Chat.tsx:844-845、Chat.tsx:1256 |
| WEB-42 | 会话信息 | 历史分支横幅 | Chat.tsx:1260 |
| WEB-43 | 会话信息 | 自动重试横幅 | Chat.tsx:1263、Chat.tsx:693-694 |
| WEB-44 | 消息渲染 | Markdown 渲染与 HTML 净化 | Markdown.tsx:11-12、Markdown.tsx:20-44 |
| WEB-45 | 消息渲染 | 内部会话链接改写 | Markdown.tsx:24-31 |
| WEB-46 | 消息渲染 | 段落换行开关 | Markdown.tsx:9、Markdown.tsx:22 |
| WEB-47 | 消息渲染 | 图片懒加载与工作区解析 | Markdown.tsx:34-38、Markdown.tsx:21 |
| WEB-48 | 消息渲染 | 图片路径安全解析 | markdown-images.ts:3-65 |
| WEB-49 | 消息渲染 | 文件链接增强挂载 | Markdown.tsx:46-48、Markdown.tsx:55 |
| WEB-50 | 消息渲染 | 文件路径识别规则 | file-links.ts:23-50 |
| WEB-51 | 消息渲染 | 文件路径扫描器 | file-links.ts:52-92 |
| WEB-52 | 消息渲染 | 文件链接批量解析与缓存 | file-links.ts:110-130、file-link-dom.ts:6 |
| WEB-53 | 消息渲染 | 本地 href 点击拦截 | file-link-dom.ts:205-227 |
| WEB-54 | 消息渲染 | 可见性延迟扫描 | file-link-dom.ts:17-33、file-link-dom.ts:229-238 |
| WEB-55 | 消息渲染 | 会话分段与 AI 回合头 | conversation.ts:83-129、Chat.tsx:478 |
| WEB-56 | 消息渲染 | 运行折叠块 | Chat.tsx:418-431、conversation.ts:106-122 |
| WEB-57 | 消息渲染 | 工具序列折叠 | Chat.tsx:433-446 |
| WEB-58 | 消息渲染 | 工具卡片摘要 | Chat.tsx:311-360、Chat.tsx:290-303 |
| WEB-59 | 消息渲染 | 工具参数格式化 | Chat.tsx:145-172、Chat.tsx:350-352 |
| WEB-60 | 消息渲染 | 工具结果与结果图片 | Chat.tsx:154-159、Chat.tsx:353-361 |
| WEB-61 | 消息渲染 | codemode 汇总标签 | conversation.ts:21-34、Chat.tsx:319-323 |
| WEB-62 | 消息渲染 | MCP 工具标签 | conversation.ts:12-14、Chat.tsx:321-323 |
| WEB-63 | 消息渲染 | 推理块折叠 | Chat.tsx:385、Chat.tsx:1263 |
| WEB-64 | 消息渲染 | 消息内图片与灯箱 | Chat.tsx:385、Chat.tsx:1280 |
| WEB-65 | 消息渲染 | 用户消息头部 | Chat.tsx:410、Chat.tsx:174-196 |
| WEB-66 | 消息渲染 | 助手错误行 | Chat.tsx:411-412 |
| WEB-67 | 消息渲染 | 复制 Markdown 与 Fork | Chat.tsx:212-218、Chat.tsx:1263 |
| WEB-68 | 消息渲染 | 消息链接按钮 | Chat.tsx:174-196、Chat.tsx:397 |
| WEB-69 | 消息渲染 | 项目指令卡片 | Chat.tsx:362-366、Chat.tsx:376 |
| WEB-70 | 消息渲染 | 压缩与分支摘要卡片 | Chat.tsx:377、Chat.tsx:316-318 |
| WEB-71 | 消息渲染 | 记忆建议动作 | Chat.tsx:122-137、Chat.tsx:353 |
| WEB-72 | 消息渲染 | 粘性用户消息条 | Chat.tsx:930-960、Chat.tsx:1263 |
| WEB-73 | 消息渲染 | 跟随输出判定 | conversation-scroll.ts:5-15、Chat.tsx:930-945 |
| WEB-74 | 消息渲染 | 历史分页与位置补偿 | Chat.tsx:810-822、Chat.tsx:923-928 |
| WEB-75 | 消息渲染 | Composer 区域滚轮转发 | Chat.tsx:947-968、Chat.tsx:1266 |
| WEB-76 | 消息渲染 | permalink 定位滚动 | Chat.tsx:830-840、Chat.tsx:1263 |
| WEB-77 | 消息渲染 | 加载与空会话状态 | Chat.tsx:1263 |
| WEB-78 | 问题与审批 | 阻塞式问题卡片位置 | Chat.tsx:337-347、Chat.tsx:896 |
| WEB-79 | 问题与审批 | 问题卡片头部 | QuestionCard.tsx:32-38 |
| WEB-80 | 问题与审批 | 问题选项与自定义答案 | QuestionCard.tsx:40-55 |
| WEB-81 | 问题与审批 | 单选与多选 | QuestionCard.tsx:24-28 |
| WEB-82 | 问题与审批 | 答案进度与提交 | QuestionCard.tsx:29-31、QuestionCard.tsx:66-72 |
| WEB-83 | 问题与审批 | 已结束问题的展示 | QuestionCard.tsx:5-12、QuestionCard.tsx:56-65 |
| WEB-84 | 问题与审批 | 回答与忽略命令 | Chat.tsx:895-900 |
| WEB-85 | 问题与审批 | 后台问题位于 composer 上方 | Chat.tsx:1267、Chat.tsx:1266 |
| WEB-86 | 问题与审批 | 后台问题默认折叠与预览 | BackgroundQuestions.tsx:8、BackgroundQuestions.tsx:12 |
| WEB-87 | 问题与审批 | 关闭全部后台问题 | BackgroundQuestions.tsx:22 |
| WEB-88 | 问题与审批 | 展开后的后台问题卡片 | BackgroundQuestions.tsx:24-26 |
| WEB-89 | 问题与审批 | 后台问题从会话流中隐藏 | Chat.tsx:341、Chat.tsx:378 |
| WEB-90 | 问题与审批 | 删除命令审批卡片 | ToolApprovalCard.tsx:6-24 |
| WEB-91 | 问题与审批 | 审批按工具调用归位 | Chat.tsx:902-912、Chat.tsx:357-358 |
| WEB-92 | 问题与审批 | 审批提示条 | Chat.tsx:1268 |
| WEB-93 | 问题与审批 | 审批决定命令 | Chat.tsx:910 |
| WEB-94 | 子代理 | 子代理工具卡片 | Chat.tsx:316、Chat.tsx:290-303 |
| WEB-95 | 子代理 | 一次调用的多任务拆分 | Chat.tsx:390-396、subagent-view.ts:45-50 |
| WEB-96 | 子代理 | 打开子会话 | Chat.tsx:301、SubagentRun.tsx:7-11 |
| WEB-97 | 子代理 | 子任务运行时钟 | Chat.tsx:273-286、subagent-view.ts:74-80 |
| WEB-98 | 子代理 | 子任务结果渲染 | Chat.tsx:305-309、Chat.tsx:353 |
| WEB-99 | 子代理 | 子代理徽标 | SubagentRun.tsx:13-17、Chat.tsx:1257 |
| WEB-100 | 子代理 | 子代理列表 | SubagentRun.tsx:25-31 |
| WEB-101 | 子代理 | 子代理列表项去重与排序 | subagent-view.ts:13-19 |
| WEB-102 | 子代理 | 子代理状态事件 | Chat.tsx:682-685 |
| WEB-103 | 子代理 | 子代理会话角色词 | Chat.tsx:839-841、Chat.tsx:1263 |
| WEB-104 | 子代理 | 父级请求跳转 | Chat.tsx:1256、SubagentRun.tsx:7-11 |
| WEB-105 | 子代理 | 父代理托管提示 | Chat.tsx:1265、Chat.tsx:1266 |
| WEB-106 | Composer | 输入框自动高度 | Chat.tsx:596-600、Chat.tsx:1273 |
| WEB-107 | Composer | 草稿与展开态持久化 | Chat.tsx:507-510、Chat.tsx:586 |
| WEB-108 | Composer | 附件数量与体积限制 | Chat.tsx:74-77、Chat.tsx:979-987 |
| WEB-109 | Composer | 粘贴图片 | Chat.tsx:989-995 |
| WEB-110 | Composer | 附件预览条 | Chat.tsx:1272、Chat.tsx:997-1000 |
| WEB-111 | Composer | 触发器检测 | composer-suggest.ts:25-40 |
| WEB-112 | Composer | 建议评分与过滤 | composer-suggest.ts:42-74 |
| WEB-113 | Composer | 建议插入 | composer-suggest.ts:76-82、Chat.tsx:1096-1106 |
| WEB-114 | Composer | MCP 服务器与工具二级查询 | composer-suggest.ts:84-88、Chat.tsx:1075-1083 |
| WEB-115 | Composer | 文件建议 | Chat.tsx:1113-1121、ComposerSuggest.tsx:51 |
| WEB-116 | Composer | 技能与命令建议 | Chat.tsx:1124-1142、slash-commands.ts:3-11 |
| WEB-117 | Composer | MCP 建议预取 | Chat.tsx:1144-1170、Chat.tsx:1084-1094 |
| WEB-118 | Composer | 建议面板 | ComposerSuggest.tsx:26-53 |
| WEB-119 | Composer | 建议键盘操作 | Chat.tsx:1273、Chat.tsx:1071-1081 |
| WEB-120 | Composer | 内置 slash 命令 | slash-commands.ts:3-11 |
| WEB-121 | Composer | /compact 指令 | slash-commands.ts:13-25、Chat.tsx:1222-1230 |
| WEB-122 | Composer | /reload 指令 | Chat.tsx:1177-1199 |
| WEB-123 | Composer | /autoname 指令 | Chat.tsx:1200-1216、slash-commands.ts:17-20 |
| WEB-124 | Composer | 队列展示 | Chat.tsx:1271、Chat.tsx:891-892 |
| WEB-125 | Composer | 队列重排 | Chat.tsx:63-98、Chat.tsx:1036-1041 |
| WEB-126 | Composer | 队列模式切换 | Chat.tsx:84-96、Chat.tsx:1271 |
| WEB-127 | Composer | 队列编辑 | Chat.tsx:1042-1060、Chat.tsx:1279 |
| WEB-128 | Composer | 合并 follow-up | Chat.tsx:1062-1069、Chat.tsx:80-92 |
| WEB-129 | Composer | 排队中的乐观项 | Chat.tsx:915-919、Chat.tsx:1231-1249 |
| WEB-130 | Composer | 会话模型选择 | Chat.tsx:1274、Chat.tsx:585 |
| WEB-131 | Composer | thinking 等级选择 | Chat.tsx:876、Chat.tsx:1274 |
| WEB-132 | Composer | 发送与停止状态 | Chat.tsx:1274、Chat.tsx:847 |
| WEB-133 | Composer | Enter 发送 | Chat.tsx:1273 |
| WEB-134 | Composer | 附件按钮与文件输入 | Chat.tsx:1274、Chat.tsx:987 |
| WEB-135 | Composer | 回滚恢复条 | Chat.tsx:1270、Chat.tsx:1020-1038 |
| WEB-136 | 设置 | 主题选择 | Settings.tsx:637-640、theme.ts:1-17 |
| WEB-137 | 设置 | 文本缩放 | Settings.tsx:641-647、typography.ts:20-38 |
| WEB-138 | 设置 | 工作区运行计数开关 | Settings.tsx:650-653、App.tsx:532 |
| WEB-139 | 设置 | 会话显示开关 | Settings.tsx:655-658、App.tsx:520 |
| WEB-140 | 设置 | Provider 选择与默认 thinking | Settings.tsx:664-665 |
| WEB-141 | 设置 | Provider 认证状态行 | Settings.tsx:666 |
| WEB-142 | 设置 | 添加自定义 Provider | Settings.tsx:667、Settings.tsx:783 |
| WEB-143 | 设置 | 重载 Provider 插件 | Settings.tsx:667、Settings.tsx:341-357 |
| WEB-144 | 设置 | 订阅账号登录开关 | Settings.tsx:668-669、Settings.tsx:434-445 |
| WEB-145 | 设置 | API key 保存与断开 | Settings.tsx:670-671、Settings.tsx:785 |
| WEB-146 | 设置 | 模型可见性列表 | Settings.tsx:672-674、Settings.tsx:461-475 |
| WEB-147 | 设置 | 刷新模型目录 | Settings.tsx:672、Settings.tsx:371-385 |
| WEB-148 | 设置 | 模型预设编辑器 | Settings.tsx:676-679、ModelPresetSettings.tsx:106-151 |
| WEB-149 | 设置 | 预设 tier 校验 | ModelPresetSettings.tsx:159-177、ModelPresetSettings.tsx:51 |
| WEB-150 | 设置 | 默认提示缓存保留 | Settings.tsx:680-684 |
| WEB-151 | 设置 | 全局系统提示追加 | Settings.tsx:743-750、Settings.tsx:545-565 |
| WEB-152 | 设置 | 有效系统提示预览 | Settings.tsx:747-749、Settings.tsx:538-543 |
| WEB-153 | 设置 | 项目指令设置 | Settings.tsx:751、ProjectInstructionsSettings.tsx:35-55 |
| WEB-154 | 设置 | 会话自动化设置 | Settings.tsx:752、SessionAutomationSettings.tsx:123-143 |
| WEB-155 | 设置 | 空闲压缩时间校验 | SessionAutomationSettings.tsx:7-10、SessionAutomationSettings.tsx:68-102 |
| WEB-156 | 设置 | Agent 默认行为 | Settings.tsx:754-763、Settings.tsx:279-300 |
| WEB-157 | 设置 | 命令审批设置 | Settings.tsx:765、ApprovalSettings.tsx:111-137 |
| WEB-158 | 设置 | 自动拒绝消息编辑 | ApprovalSettings.tsx:33-39、ApprovalSettings.tsx:118 |
| WEB-159 | 设置 | 技能设置概览 | Settings.tsx:624-626、SkillsSettings.tsx:223-256 |
| WEB-160 | 设置 | 技能启停与详情 | SkillsSettings.tsx:188-221、SkillsSettings.tsx:86-93 |
| WEB-161 | 设置 | 技能诊断 | SkillsSettings.tsx:252-255 |
| WEB-162 | 设置 | MCP 服务器行 | McpSettings.tsx:268-292 |
| WEB-163 | 设置 | MCP 启停与连接轮询 | McpSettings.tsx:179-233、McpSettings.tsx:149-177 |
| WEB-164 | 设置 | MCP 高级能力开关 | McpSettings.tsx:235-250、McpSettings.tsx:289 |
| WEB-165 | 设置 | 浏览器运行时状态 | McpSettings.tsx:252-266、McpSettings.tsx:52-56 |
| WEB-166 | 设置 | 扩展概览与列表 | Settings.tsx:630-632、ExtensionsSettings.tsx:73-116 |
| WEB-167 | 设置 | 扩展重载 | ExtensionsSettings.tsx:51-67 |
| WEB-168 | 设置 | 文件浏览器设置 | Settings.tsx:773-778、Settings.tsx:531-547 |
| WEB-169 | 设置 | 终端设置页结构 | Settings.tsx:620-623、TerminalSettings.tsx:132-158 |
| WEB-170 | 设置 | 账号退出 | Settings.tsx:767-772 |
| WEB-171 | 设置 | 组件版本区 | Settings.tsx:687-721 |
| WEB-172 | 设置 | 在线 IDE 客户端列表 | Settings.tsx:723-726 |
| WEB-173 | 设置 | 组件任务状态 | Settings.tsx:58-68、Settings.tsx:700 |
| WEB-174 | 设置 | 组件事件流 | Settings.tsx:192-208、api.ts:143-145 |
| WEB-175 | 设置 | Ark Code 安装信息 | Settings.tsx:731-735、Settings.tsx:177-190 |
| WEB-176 | 设置 | 浏览器缓存管理 | Settings.tsx:737-741、Settings.tsx:589-601 |
| WEB-177 | 设置 | 浏览器缓存统计 | Settings.tsx:177-190、Settings.tsx:234 |
| WEB-178 | 记忆 | Memory 页头操作 | Memory.tsx:179-187、Memory.tsx:183-185 |
| WEB-179 | 记忆 | 待审建议区 | Memory.tsx:204-213、Memory.tsx:170 |
| WEB-180 | 记忆 | 条目过滤与排序 | Memory.tsx:171-176、Memory.tsx:217-221 |
| WEB-181 | 记忆 | 记忆条目卡 | Memory.tsx:46-73 |
| WEB-182 | 记忆 | 来源链接 | MemoryDraftFields.tsx:61-73、Memory.tsx:65 |
| WEB-183 | 记忆 | 记忆条目编辑 | Memory.tsx:12-44、Memory.tsx:130-139 |
| WEB-184 | 记忆 | 草稿字段 | MemoryDraftFields.tsx:75-91、MemoryDraftFields.tsx:7-8 |
| WEB-185 | 记忆 | 草稿校验 | MemoryDraftFields.tsx:18-53 |
| WEB-186 | 记忆 | 提案审阅面板 | MemoryProposalReview.tsx:78-109 |
| WEB-187 | 记忆 | 提案的保存目标 | MemoryProposalReview.tsx:71-77、MemoryProposalReview.tsx:91-98 |
| WEB-188 | 记忆 | 历史来源确认 | MemoryProposalReview.tsx:86、MemoryProposalReview.tsx:100 |
| WEB-189 | 记忆 | 删除记忆条目 | Memory.tsx:233-238 |
| WEB-190 | 记忆 | Memory 全局默认 | MemorySettings.tsx:8-13、MemorySettings.tsx:138-154 |
| WEB-191 | 记忆 | Memory 工作区覆盖 | MemorySettings.tsx:15-19、MemorySettings.tsx:156-181 |
| WEB-192 | 记忆 | 主动建议提示预览 | MemorySettings.tsx:183-189、MemorySettings.tsx:129-136 |
| WEB-193 | 记忆 | 设置读写状态机 | MemorySettings.tsx:21-92 |
| WEB-194 | 导航与状态 | permalink 参数解析 | permalinks.ts:18-34 |
| WEB-195 | 导航与状态 | permalink 生成 | permalinks.ts:36-80 |
| WEB-196 | 导航与状态 | 内部链接跳转 | App.tsx:448-478、App.tsx:560 |
| WEB-197 | 导航与状态 | 浏览器历史恢复 | App.tsx:207-233、App.tsx:548 |
| WEB-198 | 导航与状态 | 返回位置记录 | navigation-history.ts:12-22、App.tsx:401-408 |
| WEB-199 | 导航与状态 | 工作区切换与会话选择 | App.tsx:374-394、App.tsx:395-400 |
| WEB-200 | 导航与状态 | 路由式换页 | App.tsx:381-393、App.tsx:534-539 |
| WEB-201 | 导航与状态 | 运行会话预取 | App.tsx:183-201、session-prefetch.ts:23-100 |
| WEB-202 | 导航与状态 | IndexedDB 会话缓存 | session-cache.ts:4-6、session-cache.ts:18-24 |
| WEB-203 | 导航与状态 | 快照与草稿缓存读写 | Chat.tsx:490-501、Chat.tsx:503-510 |
| WEB-204 | 导航与状态 | 连接重连退避 | connection-retry.ts:1-12、Chat.tsx:745-760 |
| WEB-205 | 导航与状态 | 心跳看门狗与恢复触发 | Chat.tsx:761-800、connection-retry.ts:3-4 |
| WEB-206 | 导航与状态 | WebSocket 错误与断开文案 | Chat.tsx:730-760、Chat.tsx:1257 |
| WEB-207 | 导航与状态 | 全局错误横幅 | App.tsx:548、App.tsx:525 |
| WEB-208 | 导航与状态 | 服务接口不兼容页 | App.tsx:37-53、App.tsx:63-74 |
| WEB-209 | 导航与状态 | 登录门 | App.tsx:508、App.tsx:104-110 |
| WEB-210 | 导航与状态 | 流式增量应用 | streaming.ts:20-53、Chat.tsx:628-633 |
| WEB-211 | 导航与状态 | 快照切片合并 | streaming.ts:55-72、Chat.tsx:721 |
| WEB-212 | 导航与状态 | 队列权威状态 | Chat.tsx:915-919、Chat.tsx:687 |
| WEB-213 | 导航与状态 | 会话改名事件 | Chat.tsx:696 |
| WEB-214 | 导航与状态 | 代理结算事件 | Chat.tsx:697 |
| WEB-215 | 工作区与文件 | 工作区列表 | WorkspaceList.tsx:43、WorkspaceList.tsx:50-52 |
| WEB-216 | 工作区与文件 | 工作区内联重命名 | WorkspaceList.tsx:20-28、WorkspaceList.tsx:42 |
| WEB-217 | 工作区与文件 | 工作区排序 | WorkspaceList.tsx:29-34、WorkspaceList.tsx:44 |
| WEB-218 | 工作区与文件 | 关闭工作区 | WorkspaceList.tsx:35-39、WorkspaceList.tsx:46 |
| WEB-219 | 工作区与文件 | 添加工作区 | App.tsx:559、AddWorkspaceDialog.tsx:36-44 |
| WEB-220 | 工作区与文件 | 服务器目录建议 | AddWorkspaceDialog.tsx:14-22、AddWorkspaceDialog.tsx:40 |
| WEB-221 | 工作区与文件 | Files 布局与面包屑 | Files.tsx:135-141 |
| WEB-222 | 工作区与文件 | 文件列表与上层导航 | Files.tsx:143-154 |
| WEB-223 | 工作区与文件 | 文件预览分支 | Files.tsx:157-160、Files.tsx:68-71 |
| WEB-224 | 工作区与文件 | Files 内 Markdown 图片解析 | Files.tsx:128-133、Files.tsx:159 |
| WEB-225 | 工作区与文件 | 文件操作菜单 | Files.tsx:91-105、Files.tsx:162-166 |
| WEB-226 | 工作区与文件 | 文件栏宽度调整 | Files.tsx:107-125、Files.tsx:156 |
| WEB-227 | 工作区与文件 | 文件下载入口 | Files.tsx:158-159 |
| WEB-228 | 工作区与文件 | Notebook 自动保存 | Notebook.tsx:20-41、Notebook.tsx:43-60 |
| WEB-229 | 工作区与文件 | Notebook 选择内容存记忆 | Notebook.tsx:62-74、App.tsx:442-446 |
| WEB-230 | 终端 | 终端标签同步 | Terminal.tsx:124-156 |
| WEB-231 | 终端 | 新建终端标签 | Terminal.tsx:103-122 |
| WEB-232 | 终端 | 关闭终端标签 | Terminal.tsx:158-177 |
| WEB-233 | 终端 | 标签键盘导航 | Terminal.tsx:184-194 |
| WEB-234 | 终端 | 终端工具栏 | Terminal.tsx:202-206 |
| WEB-235 | 终端 | 连接状态弹层 | Terminal.tsx:196-198、Terminal.tsx:218-222 |
| WEB-236 | 终端 | 终端提示气泡 | TerminalTooltip.tsx:6-101 |
| WEB-237 | 终端 | 终端初始化与主题 | terminal-client.ts:34-63 |
| WEB-238 | 终端 | 终端复制与按键拦截 | terminal-client.ts:71-116 |
| WEB-239 | 终端 | 终端适配与尺寸上报 | terminal-client.ts:144-166、Terminal.tsx:41-45 |
| WEB-240 | 终端 | 终端输出续传与重连 | terminal-client.ts:168-244 |
| WEB-241 | 终端 | 终端外观偏好 | terminal-preferences.ts:1-59、Terminal.tsx:82 |
| WEB-242 | 终端 | 终端通知条 | Terminal.tsx:74-79、Terminal.tsx:225 |
| WEB-243 | 终端 | 服务器 shell 设置 | TerminalSettings.tsx:132-146、TerminalSettings.tsx:13-37 |
| WEB-244 | 终端 | 终端浏览器外观设置 | TerminalSettings.tsx:147-155 |
| WEB-245 | 终端 | 终端快捷键说明 | TerminalSettings.tsx:156-158 |
| WEB-246 | 组件维护与版本 | Web 版本常量 | version.ts:4-12 |
| WEB-247 | 组件维护与版本 | serviceApi 兼容判断 | version.ts:10-16 |
| WEB-248 | 组件维护与版本 | 维护页组件区入口 | Settings.tsx:687-693、Settings.tsx:699-706 |
| WEB-249 | 组件维护与版本 | 组件任务轮询 | Settings.tsx:209-229 |
| WEB-250 | 组件维护与版本 | 组件动作 | Settings.tsx:524-540、Settings.tsx:702-718 |
| WEB-251 | 组件维护与版本 | 安装信息读取 | Settings.tsx:177-190、Settings.tsx:511-517 |
| WEB-252 | 组件维护与版本 | Release 更新对话框的确认阶段 | ReleaseUpdateDialog.tsx:136-142、ReleaseUpdateDialog.tsx:164-167 |
| WEB-253 | 组件维护与版本 | Release 更新步骤条 | ReleaseUpdateDialog.tsx:7-15、ReleaseUpdateDialog.tsx:118-123 |
| WEB-254 | 组件维护与版本 | Release 下载进度 | ReleaseUpdateDialog.tsx:125-134 |
| WEB-255 | 组件维护与版本 | Release 重启倒计时与健康等待 | ReleaseUpdateDialog.tsx:65-76、ReleaseUpdateDialog.tsx:97-111 |
| WEB-256 | 组件维护与版本 | Release 更新错误与重试 | ReleaseUpdateDialog.tsx:158、ReleaseUpdateDialog.tsx:181-184 |
| WEB-257 | 组件维护与版本 | Release 更新组件的挂载位置 | ReleaseUpdateDialog.tsx:39、Settings.tsx:687-741 |
