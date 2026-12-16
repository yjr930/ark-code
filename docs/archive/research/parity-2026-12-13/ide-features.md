# Ark Code IDE（Theia 桌面端）Agent 能力清单

> **历史资料（2026-12-13）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../../standard/README.md)为准。

本文枚举 `app/packages/agents/src` 中用户可见的能力，用于比对 IDE 与 Web 端的覆盖差异。

## 读取范围与约定

- 代码范围：`app/packages/agents/src`，本次审计不修改代码、不执行构建、不运行测试。
- 锚点写法：`src/...:行号`，路径相对 `app/packages/agents/`，行号取自本次读取的源代码版本。
- 数据来源包括：服务 HTTP 路由（`src/backend/agent-service/service-client.ts`）、会话 WebSocket（`src/backend/agent-service/session-stream.ts`）、终端 WebSocket（`src/backend/agent-service/terminal-stream.ts`）、IDE 本地状态（Theia Storage、`<ARKCODE_HOME>/ide-preferences.json`、`<ARKCODE_HOME>/ide-service.json`）。
- 服务端路由清单取自 `app/packages/agent-service/src/index.ts`，用于判定 IDE 客户端未覆盖的服务能力。

## 1. 会话列表与分组

- 会话列表加载与草稿会话 · `src/ui/client/agents-client.ts:522` — 列表来自 `service.listSessions()`，新建后未发首条消息的会话只记录在 Storage 的 `drafts` 键，不进入列表。数据来源：`GET /api/workspaces/:id/sessions`，本地 Storage 记录。
- 草稿会话续用 · `src/ui/client/agents-client.ts:714` — 新建会话时优先复用当前工作区的草稿 id，避免留下空会话文件；首条消息后通过 `pruneDraftSessions` 清理记录。数据来源：本地 Storage。
- 会话标题回退 · `src/ui/session-list.tsx:21` — 标题取 `name`，为空时取 `firstMessage`，两者都为空时显示 `New session`。数据来源：`SessionInfo`。
- 行排序 · `src/ui/session-list.tsx:26` — 置顶会话排在前面，同一置顶状态内按 `modified` 倒序。数据来源：`SessionInfo.pinned`、`SessionInfo.modified`。
- 分组分区与未分组区 · `src/ui/session-list.tsx:41` — 工作区分组注册表的每个 group 生成一个可折叠分区，未加入任何分组的会话进入 `Ungrouped` 分区。数据来源：`GET /api/workspaces/:id/session-groups` 与 `SessionInfo.groups`。
- 行状态标记 · `src/ui/session-list.tsx:63` — 依次显示会话错误、等待作答、运行中、运行错误、未读输出这些状态标记。数据来源：`status` 帧（1 秒轮询 `session-statuses`）与 `AgentsSessionView.error`。
- 置顶快捷按钮 · `src/ui/session-list.tsx:169` — 行内按钮直接切换 pinned，归档会话不显示该按钮。数据来源：`PATCH /api/workspaces/:id/sessions/:sessionId`。
- 归档快捷按钮 · `src/ui/session-list.tsx:181` — 行内按钮切换 archived，图标随状态在 `archive` 与 `archive-restore` 之间变化。数据来源：同上的 PATCH 路由。
- 行菜单重命名 · `src/ui/session-list.tsx:227` — 打开单字段对话框，提交后调用 `renameSession` 并同步列表与快照标题。数据来源：PATCH 路由的 `name` 字段。
- 行菜单管理分组 · `src/ui/session-list.tsx:228` — 打开 `SessionGroupsDialog`，可勾选已有分组或直接新建分组，提交调用 `setSessionGroups`。数据来源：分组注册表路由。
- 复制会话链接 · `src/ui/session-list.tsx:229` — 生成 `agent://workspace/<ws>/session/<id>` 形式的链接并写入剪贴板，多选时逐行输出。数据来源：`sessionLinkFor`（`src/ui/conversation/markdown.tsx:63`）。
- 批量操作 · `src/ui/session-list.tsx:216` — 多选后菜单变为 Pin/Unpin selected、Archive/Restore selected、Copy session links、Delete selected。数据来源：逐个调用 PATCH 与 DELETE 路由。
- 多选交互 · `src/ui/session-list.tsx:524` — Shift 点击按显示顺序选择区间，Ctrl 或 Meta 点击切换单行，选中集合以行 id 保存在组件状态。数据来源：本地组件状态。
- 拖拽入组 · `src/ui/session-list.tsx:564` — 拖动行写入 `application/x-arkcode-sessions`，放到分组分区后把 group id 追加到会话的 groups，放到 `Ungrouped` 分区后清空 groups。数据来源：PATCH 路由的 `groups` 字段。
- 归档区折叠 · `src/ui/session-list.tsx:711` — 列表底部提供 Archived 折叠区，显示归档会话数量；`showArchived` 由外层 Shell 控制。数据来源：`SessionInfo.archived`。
- 新建会话按钮 · `src/ui/session-list.tsx:687` — 触发外层 Shell 的 `createSession`，成功后选中新会话。数据来源：`POST /api/workspaces/:id/sessions`。
- Shell 会话头操作 · `src/electron-browser/agents-app-v2.tsx:373` — 会话头提供这些按钮：切换归档区显示、打开会话链接对话框、新建分组对话框。数据来源：本地状态与分组注册表路由。
- 子代理会话从列表隐藏 · `src/ui/session-list.tsx:487` — 列表用 `!session.subagentOrigin` 过滤，子代理会话只能从父会话进入。数据来源：`SessionInfo.subagentOrigin`。
- 删除会话确认 · `src/ui/session-list.tsx:257` — 删除与批量删除都先弹出危险样式对话框，确认后调用 `deleteSession`，成功后重载列表。数据来源：`DELETE /api/workspaces/:id/sessions/:sessionId`。

## 2. 会话信息

- 会话标题与重命名入口 · `src/ui/conversation/conversation-view.tsx:418` — 标题优先取快照 `name`，其次列表标题；铅笔按钮打开重命名对话框。数据来源：`AgentSnapshot.name`、`SessionInfo`。
- 运行状态文本 · `src/ui/conversation/conversation-view.tsx:361` — 状态依次判定为 `Loading conversation`、`No snapshot`、`Error`、`Waiting for answer`、`Ready`、`Working`，并驱动状态点动画。数据来源：`AgentsSessionView` 与快照的 `isIdle`。
- 上下文占用百分比 · `src/ui/conversation/conversation-view.tsx:429` — 头部右侧显示 `stats.contextUsage.percent`，缺失时显示破折号。数据来源：`AgentSnapshot.stats.contextUsage`。
- 会话信息面板 · `src/ui/conversation/conversation-view.tsx:434` — 弹出面板列出创建时间、更新时间、消息数、上下文占用（百分比与 tokens/contextWindow）、累计输入与输出、成本。数据来源：`SessionInfo` 与 `AgentSnapshot.stats`。
- 会话链接展示与复制 · `src/ui/conversation/conversation-view.tsx:445` — 面板底部显示完整会话链接，复制按钮给出 1.2 秒的成功反馈。数据来源：`sessionLinkFor` 与 `platform.copyText`。
- 会话模型选择 · `src/ui/conversation/composer.tsx:599` — 工具栏的模型按钮按 Provider 分组列出会话可用模型，支持搜索，选择后发送 `set-model` 命令并等待新快照。数据来源：`listModels()` 聚合 `GET /api/settings/models` 与 `GET /api/settings/session-models`。
- thinking level 选择 · `src/ui/conversation/composer.tsx:658` — 下拉框列出快照的 `availableThinkingLevels`（缺失时回退到所选模型的 `thinkingLevels`），变更发送 `set-thinking-level` 命令。数据来源：快照字段与 `SessionModelOption.thinkingLevels`。
- 手动压缩入口 · `src/ui/conversation/composer.tsx:374` — 输入 `/compact` 并发送时调用 `client.compact`，成功后提示 `Compacted the conversation context.`。数据来源：WebSocket 命令 `compact`。
- compaction 结果展示 · `src/ui/conversation/tool-call.tsx:46` — `compactionSummary` 消息渲染为 Compact 卡片，显示压缩耗时、压缩前后 tokens、system prompt、summary 与 retained 分项，展开后显示触发原因与 summarizer tokens。数据来源：`AgentMessage.compaction` 与 `tokensBefore`。
- 回滚状态条 · `src/ui/conversation/conversation-view.tsx:463` — 快照带 `rollback` 时显示已回滚草稿，可把草稿放回 Composer 或调用 `restoreRollback` 恢复消息。数据来源：快照 `rollback` 字段与 `POST .../rollback/restore`。
- 早期消息分页提示 · `src/ui/conversation/conversation-view.tsx:506` — `hasEarlierMessages` 为真时显示 `Show earlier messages` 按钮与已折叠消息数量，点击调用 `loadEarlier`。数据来源：WebSocket 命令 `load-earlier` 返回的新快照。
- 历史分支只读提示 · `src/ui/conversation/conversation-view.tsx:459` — 快照带 `leafEntryId` 时显示 `Historical conversation branch` 横幅与返回当前会话的按钮，Composer 不渲染。数据来源：快照 `leafEntryId`。
- Parent Agent 条 · `src/ui/conversation/conversation-view.tsx:406` — 子代理会话顶部显示父会话标题，点击跳回父会话；父会话被删除时显示 `Session deleted`。数据来源：`subagents.origin` 或 `SessionInfo.subagentOrigin`。

## 3. 消息渲染

- 内容块分发 · `src/ui/conversation/message.tsx:164` — 按 `text`、`image`、`thinking`、`toolCall` 渲染内容块，未知类型跳过。数据来源：`AgentMessage.content`。
- reasoning 折叠块 · `src/ui/conversation/message.tsx:50` — thinking 块渲染为 `<details>`，摘要固定为 `Reasoning`，首次展开后才挂载 Markdown。数据来源：内容块 `thinking` 字段。
- 隐藏 reasoning · `src/ui/conversation/message.tsx:177` — `hideReasoning` 为真时 thinking 块直接不渲染，设置保存在 IDE 本地偏好。数据来源：`<ARKCODE_HOME>/ide-preferences.json`。
- 图片块 · `src/ui/conversation/message.tsx:172` — base64 图片渲染为可点击缩略图。数据来源：内容块 `data` 与 `mimeType`。
- 图片预览 · `src/ui/conversation/conversation-view.tsx:563` — 点击图片打开全屏 lightbox，支持 Escape 与点击背景关闭，打开后焦点移入 lightbox。数据来源：组件本地状态。
- 消息信息 · `src/ui/conversation/message.tsx:103` — 展开后显示响应模型、上下文百分比、输入与输出 token 数，并带复制消息链接按钮。数据来源：`AgentMessage.usage`、`contextWindow`、`responseModel`。
- 消息操作行 · `src/ui/conversation/message.tsx:262` — 文本消息底部显示时间、分支按钮、复制 Markdown、显示信息这几个操作。数据来源：`messageMarkdown` 与内容块。
- 分支按钮 · `src/ui/conversation/message.tsx:126` — 带 `entryId` 的助手消息提供 Fork from here 与 Roll back to here；回滚按钮只在服务给出的 `rollbackEntryId` 上可用。数据来源：快照 `rollbackEntryId` 与 `rollback`。
- 助手错误行 · `src/ui/conversation/message.tsx:161` — `stopReason` 为 `error` 时显示错误文本，错误文本匹配凭证关键字时追加 `Provider settings` 按钮，点击打开设置中的 providers 段。数据来源：`errorMessage` 与 `platform.openProviderSettings`。
- 轮次切分 · `src/ui/conversation/conversation-segments.ts:76` — 以 user 消息为界切分响应段，运行中的当前轮把工具活动折叠为 run 段，结束的轮把工具活动折叠到最终输出之前。数据来源：消息数组与 `active` 标记。
- 运行折叠 · `src/ui/conversation/turn.tsx:66` — 折叠标题显示 `Running` 或耗时与工具消息数量，运行结束后自动收起，目标消息所在折叠自动展开。数据来源：消息时间戳与 `isIdle`。
- 工具序列折叠 · `src/ui/conversation/turn.tsx:106` — 同一轮超过 3 个工具调用时只显示最后 3 个，其余通过 `Show more tool calls (n)` 展开；question 调用不参与折叠。数据来源：内容块中的工具调用数量。
- 工具调用行 · `src/ui/conversation/tool-call.tsx:64` — 每行显示工具名、参数预览与 `Running`/`Completed`/`Failed`/`Result` 状态，展开后显示完整参数与结果。数据来源：工具调用内容块与配对的 `toolResult` 消息。
- 工具结果配对 · `src/ui/conversation/turn.tsx:38` — 按 `toolCallId` 建立调用与结果的映射，缺少 id 时回退到紧邻的下一条结果消息，已配对的结果消息不再单独渲染。数据来源：消息数组。
- 子代理工具行 · `src/ui/conversation/tool-call.tsx:107` — `subagent` 调用显示分叉图标、任务标题与状态，点击标题打开子代理会话，无 `sessionLink` 时按钮禁用。数据来源：`subagents.runs` 中 `toolCallId` 匹配的任务。
- 中断警告段 · `src/ui/conversation/conversation-segments.ts:98` — 响应没有可见输出且最后一条助手消息以错误结束时，追加 `Response interrupted` 警告段并带上错误文本。数据来源：`stopReason` 与 `errorMessage`。
- 折叠内容延迟挂载 · `src/ui/conversation/lazy-details.ts:7` — 折叠节点首次展开前不挂载子树，之后保持挂载以保留内部展开状态。数据来源：组件本地状态。
- Markdown 渲染与缓存 · `src/ui/conversation/markdown.tsx:215` — 使用 react-markdown 加 remark-gfm 与可选 remark-breaks，渲染结果按源码与换行模式缓存，总字符数上限 250000。数据来源：消息文本与全局 `markdownLineBreaks` 偏好。
- 内联路径打开文件 · `src/ui/conversation/markdown.tsx:152` — 行内 `code` 命中保守的路径判断时变成链接，点击先经 `resolveFileLinks` 解析再交给 Theia opener。数据来源：`POST /api/workspaces/:id/file-links/resolve`。
- 会话链接渲染 · `src/ui/conversation/markdown.tsx:142` — `agent://`、`arkcode://`、`pi-ark://` 链接渲染为可点击元素，点击回调交给上层导航。数据来源：`parseSessionLink`。
- 滚动跟随与 Latest 按钮 · `src/ui/conversation/conversation-view.tsx:192` — 距底部 96 像素内视为跟随，内容增长时通过 ResizeObserver 保持贴底，用户上滚后显示 Latest 按钮。数据来源：滚动事件与 DOM 尺寸。
- 目标消息定位 · `src/ui/conversation/conversation-view.tsx:266` — 快照带 `targetMessageId` 时把对应消息滚动到视野中央并高亮，链接打开时不再自动贴底。数据来源：快照 `targetMessageId`。
- 消息渲染缓存 · `src/ui/conversation/message.tsx:120` — 自定义 `sameMessageViewProps` 比较消息、展开状态与回调，配对关系不变时跳过重渲染。数据来源：React memo。

## 4. 问题与审批

- 阻塞问题卡片 · `src/ui/conversation/question-card.tsx:26` — 阻塞问题渲染为卡片，标题右侧状态为 `Waiting`，副标题为 `Answer to continue`，选项按单选或多选切换，允许自定义输入。数据来源：快照 `questions` 中 `mode` 为 `blocking` 的组。
- 背景问题卡片 · `src/ui/conversation/question-card.tsx:52` — 背景问题复用同一个卡片组件，渲染位置仍是 question 工具调用的位置，副标题改为 `Answer when you have time`。数据来源：快照 `questions` 中 `mode` 为 `background` 的组。
- 背景问题与阻塞问题的差异 · `src/ui/conversation/question-card.tsx:47` — 背景问题与阻塞问题使用相同的卡片结构、按钮与提交路径，差异只有副标题文本与是否参与等待状态；界面没有独立的背景问题区、数量徽标或到达提示。数据来源：卡片组件与 `src/ui/client/agents-client.ts:419`。
- 提交答案 · `src/ui/conversation/question-card.tsx:112` — `Submit answers` 把每个问题的选中项与自定义文本组装为 `QuestionAnswer[]`，交给 `answerQuestion`。数据来源：`POST /api/workspaces/:id/sessions/:sessionId/questions/:toolCallId/answer`。
- 放弃作答 · `src/ui/conversation/question-card.tsx:111` — `Unanswered` 按钮调用 `dismissQuestion`，服务端记录 `dismissed` 原因。数据来源：`POST .../questions/:toolCallId/dismiss`。
- 已结算展示 · `src/ui/conversation/question-card.tsx:95` — 已结算卡片按 `answered` 或 `unanswered` 显示所选答案或原因文本，原因文案覆盖 dismissed、user_prompt、aborted、superseded、deleted、rollback 这些值。数据来源：`QuestionGroupState.answers` 与 `reason`。
- 等待作答状态 · `src/ui/client/agents-client.ts:419` — `waitingForAnswer` 只统计 `status` 为 `pending` 且 `mode` 非 `background` 的组，因此背景问题不会把会话状态置为等待。数据来源：`questions` 帧或快照问题列表。
- 问题状态来源 · `src/backend/agent-service/session-stream.ts:347` — 服务快照的阻塞问题与背景问题在 `toAgentSnapshot` 中合并为一个数组，IDE 侧按 `mode` 区分渲染。数据来源：`snapshot` 帧。
- 审批通知 · `src/backend/agent-service/session-stream.ts:242` — 快照中的 pending approval 不在界面渲染卡片，只为每个新 approval 追加一条 notice，文本提示到 Web UI 审批。数据来源：快照 `approvals` 字段（该字段随后被丢弃）。
- 审批决定 · `src/common/agents-api.ts:29` — IDE 的命令清单没有 approve 或 deny 条目，收到新 approval 时只产生通知文本，`approvalId` 不进入界面状态。数据来源：`approvals` 字段的派生通知。

## 5. 子代理

- 子代理徽标 · `src/ui/conversation/subagent-badge.tsx:51` — 标题栏显示 `running/complete/total` 计数徽标，计数为 0 时不渲染。数据来源：`subagents.runs` 或 `subagents.parentRuns`。
- 子代理列表 · `src/ui/conversation/subagent-badge.tsx:80` — 面板按最近更新时间列出子代理会话，活动任务直接列出，完成任务收进 `Completed` 折叠区，行内显示状态与时间。数据来源：`subagentListItems` 合并每个 run 的最新任务。
- 打开子代理会话 · `src/ui/conversation/conversation-view.tsx:481` — 点击列表行调用 `openSessionLink`，在 Shell 内切换会话，不离开 Agent 页面。数据来源：`platform.openSession` 与快照打开流程。
- 子代理工具入口 · `src/ui/conversation/tool-call.tsx:107` — 父会话中 `subagent` 工具行显示任务标题与状态，标题按钮按 `sessionLink` 跳转子会话。数据来源：`SubagentTask.sessionLink`。
- 父会话返回 · `src/ui/conversation/conversation-view.tsx:406` — 子代理会话顶部显示父会话标题按钮，父会话已删除时显示 `Session deleted` 且不提供跳转。数据来源：`SubagentOrigin.parentDeleted`。
- 托管会话的输入限制 · `src/ui/conversation/conversation-view.tsx:555` — 快照 `subagents.managed` 为真时隐藏 Composer，显示 `The parent agent manages this conversation.` 与停止按钮。数据来源：快照 `subagents.managed`。
- 子代理状态帧 · `src/ui/client/agents-client.ts:411` — `subagents` 帧按可见性签名比较，只有标题、状态、链接等可见字段变化时才替换快照中的子代理状态。数据来源：`subagent-state` 帧。
- 子代理配置与用量 · `src/common/subagent-types.ts:5` — 类型中保留了模型、thinking level、工具列表、usage 与 references，界面只显示标题、状态、时间与错误，这些字段在渲染中不使用。数据来源：`subagent-state` 帧。

## 6. Composer

- 草稿按会话保存 · `src/ui/conversation/composer.tsx:18` — 草稿键为 `arkcode.agents.draft.<sessionId>`，输入停止 250 毫秒后写入，切换会话时重新读取。数据来源：Theia Storage。
- 发送消息 · `src/ui/conversation/composer.tsx:352` — Enter 或发送按钮把文本与附件编码后交给 `client.prompt`，成功后清空输入，失败时把文本与附件放回输入框。数据来源：WebSocket 命令 `prompt`。
- 输入框自适应高度 · `src/ui/conversation/composer.tsx:117` — 每次草稿变化后按 `scrollHeight` 调整高度，上限 220 像素。数据来源：DOM 尺寸。
- 附件选择 · `src/ui/conversation/composer.tsx:592` — 回形针按钮打开文件选择器，支持多选，图片以外的文件按普通附件处理。数据来源：浏览器 File API。
- 粘贴附件 · `src/ui/conversation/composer.tsx:581` — 粘贴事件中的文件项被拦截并加入附件列表，文本粘贴继续走原生路径。数据来源：剪贴板事件。
- 附件限制 · `src/ui/conversation/attachments.ts:4` — 单次最多 8 个附件、单个 10 MB、合计 20 MB，图片只接受 PNG、JPEG、GIF、WebP，超限时给出错误提示并保留原列表。数据来源：File 元数据。
- 附件编码 · `src/ui/conversation/base64.ts:7` — 手写 base64 编码按 3 字节分组并分段拼接，避免大文件产生二次方字符串拼接。数据来源：`file.arrayBuffer()`。
- 附件列表 · `src/ui/conversation/composer.tsx:477` — 每个附件显示名称、大小与删除按钮，图片附件使用独立样式类。数据来源：组件本地状态。
- 文件提及搜索 · `src/ui/conversation/composer.tsx:164` — 输入 `@` 后 140 毫秒防抖调用 `searchWorkspaceFiles`，结果按序号丢弃过期响应，选中后插入 `@path`。数据来源：`GET /api/workspaces/:id/file-search`。
- 斜杠命令建议 · `src/ui/conversation/composer.tsx:201` — 输入 `/` 后列出 `/compact`、已启用的 skills（`/skill:<name>`）与 extension 命令，过滤词匹配标签与描述。数据来源：`listSkills()`、`listExtensions()`。
- MCP 工具建议 · `src/ui/conversation/composer.tsx:257` — 输入 `$` 后列出已启用 MCP server 的名称，输入 `$server/` 后列出该 server 的工具，插入 `$server/tool`。数据来源：`listMcpServers()`。
- 建议键盘操作 · `src/ui/conversation/composer.tsx:528` — 上下键移动高亮，Enter 或 Tab 采用当前项，Escape 关闭列表，输入法组合期间不处理按键。数据来源：键盘事件。
- 模型选择器 · `src/ui/conversation/composer.tsx:599` — 按钮显示当前会话模型，弹层按 Provider 分组并提供搜索，当前模型不在列表中时仍显示为 `Current session model`。数据来源：`listModels()`。
- thinking level 下拉 · `src/ui/conversation/composer.tsx:658` — 下拉框的选项来自快照，当前值不在选项中时插入一个显示当前值的选项。数据来源：`AgentSnapshot.availableThinkingLevels`。
- 发送与停止 · `src/ui/conversation/composer.tsx:673` — 发送按钮在运行中显示 `Send follow-up`，停止按钮在非运行状态禁用，点击调用 `client.abort`。数据来源：快照 `isIdle` 与 WebSocket 命令 `abort`。
- 队列面板 · `src/ui/conversation/composer-queue.tsx:15` — 列出 steering 与 followUp 两类排队消息，支持上移、下移、切换模式、取回编辑与合并 follow-up。数据来源：`queue` 帧或快照 `queue`。
- 取回确认 · `src/ui/conversation/composer.tsx:470` — 输入框非空时取回排队消息先弹出替换确认，确认后用消息文本替换草稿并清空该队列项。数据来源：`DELETE .../queue/:itemId` 返回的队列状态。
- 重试提示 · `src/ui/conversation/composer.tsx:453` — `auto_retry_start` 后显示 `Retrying (n/m)` 与错误文本，重试结束或会话 settle 后隐藏。数据来源：`event` 帧的 `auto_retry_start`、`auto_retry_end`。
- 禁用状态占位 · `src/ui/conversation/composer.tsx:337` — `disabled` 为真时只渲染提示条，不渲染输入框。数据来源：组件属性。
- 桌面端粘贴路由 · `src/electron-browser/agents-paste-contribution.ts:23` — Theia 的粘贴命令在 Composer 获得焦点时被接替，先尝试原生粘贴，失败后插入剪贴板文本。数据来源：`composer-editing` 注册表。
- 应用激活时聚焦输入框 · `src/electron-browser/agents-app-v2.tsx:139` — 切换到 Agent 应用时调用 `focusComposerEditingTarget`，Composer 尚未挂载时把请求留到挂载后执行。数据来源：`src/ui/conversation/composer-editing.ts:45`。

## 7. 设置

- 设置页面外壳 · `src/ui/settings/settings-dialog.tsx:35` — 桌面端以整页模式打开，左侧为设置分区，右侧渲染当前分区；头部提供刷新与关闭，刷新通过重挂载分区实现。数据来源：`AgentsService` 与 `agentsSettingsSections`。
- 分区定义 · `src/ui/settings/settings-types.ts:19` — 分区依次为 Models & providers、Agent behavior、Skills、MCP、Extensions。数据来源：静态定义。
- 分区访问缓存 · `src/ui/settings/settings-dialog.tsx:40` — 访问过的分区保持挂载以保留表单状态，切换分区时记录并恢复滚动位置。数据来源：组件本地状态。
- 系统提示词 · `src/ui/settings/sections.tsx:244` — 全局 append 内容可编辑，保存时连同当前全局设置一起提交。数据来源：`PUT /api/settings/system-prompt` 与 `PUT /api/settings/global`。
- 消息投递模式 · `src/ui/settings/sections.tsx:320` — steering 与 follow-up 各有一个 `All queued` 或 `One at a time` 下拉，变更立即保存。数据来源：`PUT /api/settings/global`。
- 压缩与重试开关 · `src/ui/settings/sections.tsx:342` — 自动压缩与自动重试的开关，变更立即保存并回填服务返回值。数据来源：`PUT /api/settings/global`。
- 会话显示设置 · `src/ui/settings/sections.tsx:357` — Hide reasoning 与 Keep line breaks 的开关，保存后同时更新客户端全局状态。数据来源：IDE 本地偏好文件，经 `saveSettings` 合并。
- Provider 选择与默认模型 · `src/ui/settings/sections.tsx:493` — 先选择要管理的 Provider，再选择默认模型与默认 thinking level，模型列表按 Provider 加载。数据来源：`GET /api/settings/global`、`GET /api/settings/models`、`GET /api/settings/model-preferences`。
- API key 与断开连接 · `src/ui/settings/sections.tsx:743` — API key 为只写输入，保存调用 loginProvider；已配置且允许断开时显示 Disconnect。数据来源：`POST /api/settings/providers/:id/api-key`、`DELETE /api/settings/providers/:id/credential`。
- 订阅登录流程 · `src/ui/settings/sections.tsx:400` — 订阅模式下显示登录事件（链接、设备码、进度）与提示输入，支持取消，成功后自动刷新设置。数据来源：`/api/settings/subscription-logins` 系列路由与 `auth` 帧。
- 模型可见性 · `src/ui/settings/sections.tsx:670` — 每个模型一个复选框，取消最后一个可见模型时拒绝保存，默认模型被隐藏时自动改选另一个模型并调整 thinking level。数据来源：`PUT /api/settings/model-preferences`。
- 模型目录刷新 · `src/ui/settings/sections.tsx:568` — 打开 providers 分区时自动刷新一次，手动刷新按钮带 force 参数刷新，失败时显示具体 Provider 的错误。数据来源：`POST /api/settings/models/refresh`。
- Skills 分区 · `src/ui/settings/sections.tsx:929` — 按 builtin、global、workspace 分组列出 skills，显示来源、状态、路径与详情，勾选变更立即保存；同步显示描述字符数与估算 token。数据来源：`GET /api/skills`、`PUT /api/skills/selection`。
- Skills 刷新语义 · `src/ui/settings/sections.tsx:1000` — Refresh 只重新调用 `listSkills()`，界面上没有触发 `reloadSkills()` 的入口，后端该方法在 UI 中没有调用点。数据来源：`GET /api/skills`。
- MCP 分区 · `src/ui/settings/sections.tsx:1092` — 列出 server 的来源、transport、exposure、连接状态、工具数与诊断，开关调用启用状态接口，配置错误单独成块显示。数据来源：`GET /api/mcp`、`PUT /api/mcp/servers/:name/state`。
- Extensions 分区 · `src/ui/settings/sections.tsx:1175` — 列出已安装扩展、注册的工具与命令、安装目录与诊断，Refresh 调用重载接口并提示重载的空闲会话数。数据来源：`GET /api/extensions`、`POST /api/extensions/reload`。

## 8. 记忆

- memory 界面 · `src/ui/settings/settings-types.ts:5` — 设置分区类型只有 general、providers、skills、mcp 与 extensions，设置页面与对话界面都没有 memory 分区。数据来源：静态定义与服务端 memory 模块。
- 界面状态与 memory 数据 · `src/ui/client/agents-client.ts:115` — Store 的全局状态只包含会话、分组、工作区、状态、活动会话、通知、认证流程与设置，工作区 memory 与项目记忆没有对应字段。数据来源：`AgentsClientState` 与服务端 memory 模块。

## 9. 导航与状态

- 共享界面导出 · `src/ui/index.ts:1` — `src/ui` 统一导出平台适配、会话状态 Store、对话组件、会话列表、对话框、图标、设置组件与设置分区定义。数据来源：模块导出。
- 平台能力接口 · `src/ui/platform.ts:20` — 共享组件只通过 `AgentsUiPlatform` 使用打开文件、打开会话、复制文本、Storage、解析文件链接与主题这些能力。数据来源：`AgentsUiProvider` 注入。
- 桌面平台实现 · `src/electron-browser/agents-platform.ts:63` — 打开文件走 Theia `OpenerService`，Storage 键统一加 `arkcode.agents.` 前缀，复制走 `ClipboardService`。数据来源：Theia 服务。
- 通用对话框 · `src/ui/dialog.tsx:18` — 提供标题、描述、图标、危险样式、焦点初始化与 Escape 关闭，遮罩点击关闭。数据来源：组件属性。
- 单字段对话框 · `src/ui/dialog.tsx:57` — 重命名与新建类操作复用该组件，提交期间禁用按钮，失败时就地显示错误。数据来源：`onSubmit` 回调。
- 终端复制快捷键常量 · `src/ui/keyboard.ts:6` — 按客户端系统给出 `⌘C` 或 `Ctrl+Shift+C`，用于终端工具栏提示。数据来源：`navigator`。
- Store 生命周期 · `src/electron-browser/agents-app-v2.tsx:78` — Store 与帧订阅挂在 React 树之外，切换应用卸载 React 树时保留会话与消息，`pagehide` 时释放。数据来源：`AgentsConnection.listen`。
- 帧缓冲 · `src/electron-browser/agents-connection.ts:30` — 首个订阅者出现前最多缓存 256 帧，订阅时按顺序补发；`warning` 帧直接转成 Theia 警告消息。数据来源：RPC 推送。
- 侧栏宽度 · `src/electron-browser/agents-app-v2.tsx:181` — 宽度限制在 220 到 460 像素之间，写入 `localStorage` 的 `arkcode.agents.sidebarWidth`。数据来源：浏览器本地存储。
- 工作区同步 · `src/electron-browser/agents-app-v2.tsx:285` — 连接可用时把 Theia 当前文件夹绑定为 agents 工作区，文件夹变化时重新绑定并重载状态，刷新串行执行。数据来源：`WorkspaceService` 与 `selectWorkspace`。
- 会话选择恢复 · `src/electron-browser/agents-app-v2.tsx:236` — 优先保留内存中的选中会话，其次草稿会话，再次上次运行记录的会话，都不存在时回到新会话页。数据来源：Store 状态与 Storage 记录。
- 连接阶段离线面板 · `src/electron-browser/agents-app-v2.tsx:375` — 未连接时用整页面板替换列表与对话布局，按阶段显示标题与说明，提供连接、启动服务与重试这些按钮。数据来源：`AgentServiceFrontendStatus`。
- 版本不兼容面板 · `src/electron-browser/agents-app-v2.tsx:496` — `serviceApi` 不在支持列表时显示不可关闭的说明面板，列出服务版本、服务 serviceApi、IDE 版本与支持的 serviceApi，只提供重试探测。数据来源：`/api/health`。
- 服务状态栏与菜单 · `src/electron-browser/agents-service-contribution.ts:42` — 状态栏显示阶段文本，菜单列出 Phase、URL、Version、Service API、IDE version、Home、Workspace 与服务启停操作。数据来源：前端每 2 秒轮询后端状态。
- 连接探测与请求头 · `src/backend/agent-service/connection.ts:401` — 每 5 秒探测 `/api/health` 与 `/api/auth/session`，请求带 client id、client version 与 requires service api 这些头，阶段在 unknown、connected、unauthorized、stopped、unreachable、incompatible 之间变化。数据来源：服务 HTTP 探测。
- 连接丢失处理 · `src/backend/agents-backend-service.ts:567` — 非用户发起的连接丢失时为每个打开的会话追加 notice 并关闭流，终端流关闭并推送 `closed` 帧。数据来源：连接状态变更事件。
- 会话重开 · `src/backend/agents-backend-service.ts:582` — 重新连接或服务 URL 变化后，按上次的打开参数逐个重开会话流，失败时为该会话追加 notice。数据来源：`SessionStream.open`。
- 会话状态轮询 · `src/backend/agents-backend-service.ts:607` — 绑定工作区后每 1 秒拉取一次会话状态并推送 `status` 帧，未连接或无工作区时跳过。数据来源：`GET /api/workspaces/:id/session-statuses`。
- 流式事件刷新节流 · `src/ui/client/agents-client.ts:35` — 增量事件按 60 毫秒合并，同一消息的连续 delta 只保留最新一条，立即事件先冲刷缓冲再应用。数据来源：`event` 帧。
- 流式状态字段 · `src/ui/client/agent-events.ts:110` — 消息事件替换或追加消息尾部并把快照标为 `isStreaming`，`agent_settled` 标为 `isIdle`，`session_info_changed` 更新标题。数据来源：`event` 帧的消息负载。
- 隐藏 reasoning 时的增量丢弃 · `src/ui/client/agents-client.ts:361` — 会话隐藏 reasoning 时，只改变 thinking 与用量的消息更新被跳过，界面不因不可见字段变化重渲染。数据来源：`sameVisibleMessage`。
- 通知列表 · `src/ui/client/agents-client.ts:462` — 通知去重后最多保留 8 条，对话视图只显示与当前会话相关或全局的通知，可逐条关闭。数据来源：`notice` 帧与 `client.notify`。
- 会话级错误 · `src/ui/conversation/conversation-view.tsx:542` — Store 记录的会话错误显示为对话底部错误条，关闭按钮调用 `clearError` 清除。数据来源：`AgentsSessionView.error`。
- 自动重试状态 · `src/ui/client/agents-client.ts:381` — `auto_retry_start` 写入重试进度，`auto_retry_end` 清除并在失败时写入错误，`agent_settled` 清空两者。数据来源：`event` 帧。

## 10. 工作区与文件

- 工作区列表与选择 · `src/backend/agents-backend-service.ts:113` — `getState` 拉取工作区列表、全局设置、当前工作区的会话与会话分组；`selectWorkspace` 按路径查找，缺失时创建。数据来源：`GET /api/workspaces`、`POST /api/workspaces`。
- IDE 文件夹绑定 · `src/electron-browser/agents-app-v2.tsx:285` — Shell 把 Theia 工作区路径传给后端绑定，绑定成功后重载会话列表并恢复选中会话。数据来源：`WorkspaceService.workspace`。
- 文件链接解析与打开 · `src/ui/conversation/conversation-view.tsx:277` — 点击内联路径时按会话 cwd 作为 basePath 解析，解析结果交给 `platform.openFile`，失败时显示行内错误。数据来源：`POST /api/workspaces/:id/file-links/resolve`。
- 文件提及 · `src/ui/conversation/composer.tsx:164` — `@` 触发工作区文件搜索并把相对路径插入草稿。数据来源：`GET /api/workspaces/:id/file-search`。
- 会话链接导航 · `src/electron-browser/agents-app-v2.tsx:210` — 链接带 `workspaceId` 时先切换工作区再打开会话，工作区未注册时给出错误；链接带 `message` 或 `leafEntryId` 时按消息定位打开。数据来源：`parseSessionLink` 与 `openSession`。
- 链接格式 · `src/ui/conversation/markdown.tsx:36` — 支持 `agent://session/<id>`、`agent://workspace/<ws>/session/<id>` 与 `pi-ark://` 写法，可携带 `message` 与 `leafEntryId` 查询参数。数据来源：URL 文本。
- 打开会话链接对话框 · `src/electron-browser/agents-app-v2.tsx:428` — 粘贴链接或会话 id 后解析并导航，无法解析时对话框内报错。数据来源：`parseSessionLink`。
- notebook 入口 · `src/ui/index.ts:1` — 界面层没有 notebook 组件或入口，服务端的 notebook 读写路由在 IDE 客户端没有调用点。数据来源：`app/packages/agent-service/src/index.ts:448`。

## 11. 终端

- 终端应用入口 · `src/electron-browser/terminal-app.tsx:20` — Terminal 应用以整页形式注册到应用栏，渲染 `TerminalPage` 并订阅后端帧。数据来源：`AgentsConnection.listen`。
- 终端工作区同步 · `src/electron-browser/terminal-app.tsx:82` — 打开文件夹变化时调用 `selectWorkspace` 绑定工作区，失败时清空记录以便下次重试。数据来源：`WorkspaceService`。
- 终端标签加载与自动创建 · `src/ui/terminal/terminal-page.tsx:255` — 进入页面时拉取终端列表，列表为空且该工作区本次会话未创建过终端时自动创建一个。数据来源：`GET /api/workspaces/:id/terminals`、`POST /api/workspaces/:id/terminals`。
- 新建与关闭标签 · `src/ui/terminal/terminal-page.tsx:234` — 新建时按现有终端尺寸创建；关闭按钮调用 `closeTerminal` 并从列表移除。数据来源：`POST/DELETE /api/workspaces/:id/terminals`。
- 标签状态 · `src/ui/terminal/terminal-page.tsx:27` — 每个标签显示 `connecting`、`connected`、`disconnected`、`exited`、`closed` 这些连接状态之一，退出时显示退出码。数据来源：终端 WebSocket 帧与 `TerminalInfo`。
- xterm 面板 · `src/ui/terminal/terminal-page.tsx:84` — 每个终端一个独立 xterm 实例，切换标签时保留挂载以维持缓冲区。数据来源：`TerminalClient`。
- 输出重放 · `src/ui/terminal/terminal-client.ts:343` — 按 offset 计算尚未收到的区间，重连时只写入缺失的尾部数据；`attach` 先取快照再继续接收帧。数据来源：`/ws/terminal/:workspaceId/:terminalId?offset=`。
- 输入写入 · `src/ui/terminal/terminal-client.ts:207` — xterm 的 `onData` 通过 `writeTerminal` 发给服务端，失败时显示错误提示并保持输入可用。数据来源：`writeTerminal` RPC 与终端 WebSocket。
- 尺寸同步 · `src/ui/terminal/terminal-client.ts:313` — 使用 fit addon 计算列行数，变化后节流调用 `resizeTerminal` 并回填服务返回的终端信息。数据来源：`resizeTerminal` RPC。
- 复制与粘贴 · `src/ui/terminal/terminal-page.tsx:510` — 工具栏提供复制选区、粘贴、适配窗口这些按钮，复制按钮在无选区时禁用，粘贴只在运行中的终端可用。数据来源：`TerminalClient.copy/paste/fit`。
- 终端复制快捷键 · `src/electron-browser/agents-terminal-copy-contribution.ts:26` — 终端获得焦点时接管 Theia 的复制命令：macOS 复制选区，Windows 与 Linux 发送中断，`Ctrl+Shift+C` 仍由面板按键处理复制。数据来源：`focusedTerminalClient`。
- 终端设置 · `src/ui/terminal/terminal-settings.tsx:77` — 对话框加载 shell 配置与可选 profile，可设置 shell、可执行文件、参数与环境变量，保存后对新终端生效。数据来源：`GET/PUT /api/settings/terminal`。
- 终端外观 · `src/ui/terminal/terminal-page.tsx:206` — 字体族与字号属于界面偏好，立即应用到已打开的面板并写入 Storage 的 `terminal.appearance`。数据来源：Theia Storage。

## 12. 组件维护与版本

- 版本不兼容提示 · `src/electron-browser/agents-app-v2.tsx:405` — Agent 页面在 `serviceApi` 不匹配时只显示版本对照与重试探测，页面内没有更新服务或更新 IDE 的按钮。数据来源：`/api/health` 返回的 `serviceApi` 与 `version`。
- 服务状态菜单版本信息 · `src/electron-browser/agents-service-contribution.ts:385` — 状态菜单显示服务版本、serviceApi、IDE 版本与 home 路径，操作只有启动、连接、停止、断开与刷新。数据来源：后端连接状态。
- 组件更新入口 · `src/electron-browser/agents-app-v2.tsx:409` — Agent Shell 与设置分区中没有组件更新、回滚、维护页或更新日志入口，服务端的 `/api/components/*` 路由在 IDE 客户端没有调用点。数据来源：`app/packages/agent-service/src/index.ts:265`。
- ReleaseInfo 类型 · `src/common/agents-types.ts:200` — `ReleaseInfo` 声明了版本、安装路径、更新与回滚状态，`src` 中没有引用该类型的代码。数据来源：类型声明。

## 13. 被丢弃的服务快照字段

`toAgentSnapshot`（`src/backend/agent-service/session-stream.ts:347`）用解构把服务快照转成界面快照，解构列表与后续处理如下。

| 字段 | 处理 | 服务端含义 | 丢弃后的界面影响 |
| --- | --- | --- | --- |
| `backgroundQuestions` | 取出并合并进 `questions` | 待作答的背景问题组 | 卡片仍可渲染，来源改为合并数组 |
| `approvals` | 丢弃（`_approvals`） | 待审批请求（approvalId、toolName、command、sessionLink 等） | 只派生通知文本，没有审批卡片与审批按钮 |
| `cacheRetention` | 丢弃（`_cacheRetention`） | 会话的缓存保留策略状态 | 会话信息面板不显示该状态 |
| `modelPresetId` | 丢弃（`_modelPresetId`） | 当前会话使用的模型预设 id | 界面不能显示或切换模型预设 |
| `activity` | 丢弃（`_activity`） | 当前运行活动的 id、kind、status、startedAt、detail、durationMs | 界面只能用 `isIdle` 与工具行表示运行状态 |
| `modelSpeed` | 丢弃（`_modelSpeed`） | 生成速度统计（token 速率窗口） | 界面不显示速度指标 |

- 合并规则 · `src/backend/agent-service/session-stream.ts:358` — `questions` 取 `rest.questions`（服务只放入 blocking 组）与 `backgroundQuestions` 的拼接，界面通过 `QuestionGroupState.mode` 区分两类问题。数据来源：`snapshot` 帧。
- 未解构但界面不用的字段 · `src/backend/agent-service/types.ts:84` — `waitingForApproval` 与 `messageSliceOffset` 不在解构列表中，随 `...rest` 进入运行时快照对象；`AgentSnapshot` 类型没有声明这两个字段，界面代码没有读取它们。数据来源：`snapshot` 帧。
- 审批通知的去重 · `src/backend/agent-service/session-stream.ts:242` — IDE 用 `emittedApprovals` 集合记录已通知的 approvalId，快照中消失的 id 从集合移除，同一个审批只产生一条 notice。数据来源：快照 `approvals`。
- 审批状态的可见性 · `src/backend/agent-service/session-stream.ts:259` — notice 文本包含工具名与命令，并提示到 Web UI 审批；命令被截断为空时只显示工具名。数据来源：`ServiceApprovalRequest`。

## 14. 转发到界面的事件与负载

服务端会话 WebSocket 的帧类型在 `src/backend/agent-service/session-stream.ts:178` 的 `switch` 中处理。

| 服务帧类型 | 处理位置 | 转发结果 |
| --- | --- | --- |
| `snapshot` | `session-stream.ts:191` | 转成 `AgentsFrame` 的 `snapshot`，并派生 approval 通知 |
| `agent-event` | `session-stream.ts:205` | 原样转成 `event` 帧，负载不做过滤 |
| `queue-state` | `session-stream.ts:208` | 转成 `queue` 帧，带 `queue` 与 `queueRevision` |
| `subagent-state` | `session-stream.ts:216` | 转成 `subagents` 帧 |
| `notice` | `session-stream.ts:219` | 转成 `notice` 帧 |
| `session-deleted` | `session-stream.ts:222` | 标记会话已删除并转成 `sessionDeleted` 帧 |
| `error` | `session-stream.ts:226` | 转成 `notice` 帧，同时拒绝等待中的快照请求 |
| `ping` | `session-stream.ts:232` | 忽略 |
| `model-presets` | `session-stream.ts:233` | 忽略 |
| `model-speed` | `session-stream.ts:234` | 忽略 |
| `session-meta` | `session-stream.ts:235` | 忽略 |
| 其他未知类型 | `session-stream.ts:236` | 忽略 |

- 连接状态事件 · `src/backend/agent-service/connection.ts:87` — `connection.ts` 负责服务健康探测、登录与阶段变化，通过 `onDidChange` 把 `AgentServiceConnectionChange` 交给后端门面，会话 WebSocket 负载全部由 `session-stream.ts` 处理。数据来源：`connection.ts` 与 `src/backend/agents-backend-service.ts:537`。
- 会话状态帧 · `src/backend/agents-backend-service.ts:639` — 后端 1 秒轮询后主动推送 `status` 帧，界面用 `statusRevision` 与 `updateRevision` 丢弃过期状态并计算未读。数据来源：会话状态轮询。
- 认证帧 · `src/backend/agents-backend-service.ts:717` — 订阅登录流程内容变化时推送 `auth` 帧，界面把最新流程放进 `authFlow`，providers 分区按当前 Provider 过滤后显示。数据来源：订阅登录轮询。
- 终端帧 · `src/backend/agent-service/terminal-stream.ts:143` — `ready` 只用于完成 attach 等待，`output` 转成 `terminal` 的 `data`，`exit` 与 `closed` 分别转成对应事件，`error` 转成 `notice` 加 `closed`。数据来源：终端 WebSocket。
- 界面帧分发 · `src/ui/client/agents-client.ts:248` — Store 处理 `snapshot`、`event`、`queue`、`subagents`、`status`、`notice`、`sessionDeleted`、`auth`、`questions` 这些帧，其余类型直接返回。数据来源：`AgentsFrame`。
- `questions` 帧 · `src/ui/client/agents-client.ts:276` — Store 支持 `questions` 帧并会重算等待状态，后端没有任何代码发出该帧，问题变化实际只通过 `snapshot` 到达界面。数据来源：后端帧发送点。
- 流式事件字段白名单 · `src/ui/client/agent-events.ts:38` — `readStreamEvent` 只读取 `type`、`message`、`toolName`、`name`、`attempt`、`maxAttempts`、`errorMessage`、`finalError`、`success`，负载中的其他字段（例如服务端用于速度统计的 `assistantMessageEvent`）在界面层丢弃。数据来源：`event` 帧。
- 立即冲刷的事件 · `src/ui/client/agents-client.ts:37` — `message_end`、`agent_start`、`agent_end`、`agent_settled`、`auto_retry_start`、`auto_retry_end`、`compaction_start`、`compaction_end`、`session_info_changed`、`thinking_level_changed` 跳过 60 毫秒缓冲立即应用。数据来源：`event` 帧。
- 改变快照的事件 · `src/ui/client/agent-events.ts:110` — `message_start`、`message_update`、`message_end` 更新消息尾部，`agent_start`、`tool_execution_start`、`auto_retry_start` 置为流式中，`agent_settled` 置为空闲，`session_info_changed` 更新标题。数据来源：`event` 帧。
- 不改变快照的事件 · `src/ui/client/agent-events.ts:124` — 上述集合之外的 `agent-event` 类型不修改快照；`auto_retry_start` 与 `auto_retry_end` 的重试横幅由 `agents-client.ts:381` 单独维护，`agent_end`、`compaction_start`、`compaction_end`、`thinking_level_changed` 只触发立即冲刷。数据来源：`event` 帧。
- 警告帧 · `src/electron-browser/agents-connection.ts:31` — `warning` 帧不进 Store，直接调用 Theia 的 `MessageService.warn`；本次读取的代码中没有发送该帧的位置。数据来源：RPC 推送。

## 15. IDE 调用的服务路由与没有客户端的服务能力

`service-client.ts` 共调用 53 条 REST 路由，并打开 2 条 WebSocket。

- 健康与认证 · `src/backend/agent-service/service-client.ts:54` — `GET /api/health`、`GET /api/auth/session`、`POST /api/auth/login`；`/api/health` 另在 `connection.ts:416` 的探测中直接调用。数据来源：`AgentServiceClient`。
- 工作区 · `src/backend/agent-service/service-client.ts:66` — `GET /api/workspaces`、`POST /api/workspaces`。数据来源：`AgentServiceClient`。
- 会话与状态 · `src/backend/agent-service/service-client.ts:75` — `GET /api/workspaces/:id/sessions`、`GET /api/workspaces/:id/session-statuses`、`POST /api/workspaces/:id/sessions`、`PATCH` 与 `DELETE /api/workspaces/:id/sessions/:sessionId`、`POST .../abort`。数据来源：`AgentServiceClient`。
- 会话分组 · `src/backend/agent-service/service-client.ts:92` — `GET` 与 `POST /api/workspaces/:id/session-groups`、`PATCH` 与 `DELETE /api/workspaces/:id/session-groups/:groupId`。数据来源：`AgentServiceClient`。
- 分支与回滚 · `src/backend/agent-service/service-client.ts:125` — `POST .../sessions/:sessionId/fork`、`POST .../rollback`、`POST .../rollback/restore`。数据来源：`AgentServiceClient`。
- 队列 · `src/backend/agent-service/service-client.ts:137` — `PATCH` 与 `DELETE /api/workspaces/:id/sessions/:sessionId/queue/:itemId`、`POST .../queue/merge-follow-ups`，请求都带 `operationId`。数据来源：`AgentServiceClient`。
- 问题 · `src/backend/agent-service/service-client.ts:152` — `POST .../questions/:toolCallId/answer`、`POST .../questions/:toolCallId/dismiss`。数据来源：`AgentServiceClient`。
- 全局设置 · `src/backend/agent-service/service-client.ts:160` — `GET` 与 `PUT /api/settings/global`、`PUT /api/settings/system-prompt`、`PUT /api/settings/preferences`（只提交 `files`）。数据来源：`AgentServiceClient`。
- 模型与凭证 · `src/backend/agent-service/service-client.ts:176` — `GET /api/settings/models?provider=`、`GET /api/settings/session-models`、`POST /api/settings/models/refresh`、`GET` 与 `PUT /api/settings/model-preferences`、`POST /api/settings/providers/:id/api-key`、`DELETE /api/settings/providers/:id/credential`。数据来源：`AgentServiceClient`。
- 订阅登录 · `src/backend/agent-service/service-client.ts:206` — `POST /api/settings/subscription-logins`、`GET .../:flowId`、`POST .../:flowId/answer`、`DELETE .../:flowId`。数据来源：`AgentServiceClient`。
- Skills · `src/backend/agent-service/service-client.ts:222` — `GET /api/skills?workspaceId=`、`GET /api/settings/preferences`（读取 skill selection）、`PUT /api/skills/selection`、`POST /api/skills/reload`。数据来源：`AgentServiceClient`。
- MCP 与扩展 · `src/backend/agent-service/service-client.ts:245` — `GET /api/mcp?workspaceId=`、`PUT /api/mcp/servers/:name/state`、`GET /api/extensions?workspaceId=`、`POST /api/extensions/reload`。数据来源：`AgentServiceClient`。
- 文件与终端 · `src/backend/agent-service/service-client.ts:261` — `POST /api/workspaces/:id/file-links/resolve`、`GET /api/workspaces/:id/file-search?q=`、`GET` 与 `POST /api/workspaces/:id/terminals`、`DELETE .../terminals/:terminalId`、`GET` 与 `PUT /api/settings/terminal`。数据来源：`AgentServiceClient`。
- 会话 WebSocket · `src/backend/agent-service/session-stream.ts:88` — `/ws/agent/:workspaceId/:sessionId`，可带 `start`、`message`、`leafEntryId` 查询参数，连接时不带 `stream=2`，因此只接收完整帧与完整快照。数据来源：会话流。
- 终端 WebSocket · `src/backend/agent-service/terminal-stream.ts:53` — `/ws/terminal/:workspaceId/:terminalId?offset=`。数据来源：终端流。
- 没有 IDE 客户端的路由：认证与工作区 · `app/packages/agent-service/src/index.ts:141` — `POST /api/auth/logout`、`GET /api/directories`、`PATCH /api/workspaces/:workspaceId`、`POST /api/workspaces/:workspaceId/move`、`DELETE /api/workspaces/:workspaceId`（含 `deleteMemory` 参数）。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：自动化与旧版发布接口 · `app/packages/agent-service/src/index.ts:201` — `GET` 与 `PUT /api/settings/session-automation`、`GET /api/settings/release`、`POST /api/settings/release/update`、`POST /api/settings/release/restart`、`POST /api/settings/release/rollback`（后三条固定返回 409）。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：组件维护 · `app/packages/agent-service/src/index.ts:265` — `GET /api/components`、`GET /api/components/jobs/:jobId`、`GET /api/components/events`（SSE）、`POST /api/components/agent-service/update`、`POST .../agent-service/rollback`、`POST .../agents-web/update`、`POST .../agents-web/rollback`、`POST .../agents-web/reload`、`POST .../agent-service/shutdown`。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：Provider 插件与实例 · `app/packages/agent-service/src/index.ts:327` — `GET /api/settings/provider-plugins`、`POST /api/settings/provider-plugins/reload`、`POST /api/settings/provider-instances`、`DELETE /api/settings/provider-instances/:providerId`。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：设置细项 · `app/packages/agent-service/src/index.ts:354` — `PUT /api/settings/agent-defaults`、`GET /api/settings/system-prompt`、`GET` 与 `PUT /api/settings/project-instructions`、`PUT /api/settings/cache-retention`、`PUT /api/settings/model-presets`、`PUT /api/settings/approvals`、`GET` 与 `PUT /api/workspaces/:workspaceId/approvals`。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：MCP 与文件 · `app/packages/agent-service/src/index.ts:397` — `PUT /api/mcp/servers/:name/advanced`、`GET /api/mcp/configured`、`GET /api/mcp/browser`、`POST /api/mcp/install-browser`、`GET /api/workspaces/:id/files`、`GET .../file`、`GET .../image`、`GET .../download`。数据来源：服务端路由注册。
- 没有 IDE 客户端的路由：notebook 与会话附属 · `app/packages/agent-service/src/index.ts:448` — `GET` 与 `PUT /api/workspaces/:id/notebook`、`POST .../session-groups/:groupId/move`、`POST .../sessions/:sessionId/autoname`、`GET .../sessions/:sessionId/subagents`、`POST .../sessions/:sessionId/reload`、`POST .../approvals/:approvalId/approve`、`POST .../approvals/:approvalId/deny`。数据来源：服务端路由注册。
- 没有 IDE 客户端的 WebSocket · `app/packages/agent-service/src/index.ts:560` — `/ws/terminal/:workspaceId` 用于临时终端，IDE 只使用带 terminalId 的终端 WebSocket。数据来源：服务端路由注册。
- 静态页面路由 · `app/packages/agent-service/src/index.ts:613` — `GET /` 与 `GET /*` 提供 Web 端静态资源，IDE 不调用。数据来源：服务端路由注册。
- 服务端没有清空与导出路由 · `src/backend/agents-backend-service.ts:253` — `clearSession` 与 `exportSession` 在 IDE 后端直接返回拒绝，错误文本说明服务没有 `POST .../clear` 与 `GET .../export` 路由。数据来源：后端实现与路由清单。

## 16. 能力 ID 清单

下表按文档顺序为每个能力分配 ID，可直接作为 parity matrix 的行。

| ID | 领域 | 能力 | 锚点 |
| --- | --- | --- | --- |
| IDE-01 | 1 | 会话列表加载与草稿会话 | `src/ui/client/agents-client.ts:522` |
| IDE-02 | 1 | 草稿会话续用 | `src/ui/client/agents-client.ts:714` |
| IDE-03 | 1 | 会话标题回退 | `src/ui/session-list.tsx:21` |
| IDE-04 | 1 | 行排序 | `src/ui/session-list.tsx:26` |
| IDE-05 | 1 | 分组分区与未分组区 | `src/ui/session-list.tsx:41` |
| IDE-06 | 1 | 行状态标记 | `src/ui/session-list.tsx:63` |
| IDE-07 | 1 | 置顶快捷按钮 | `src/ui/session-list.tsx:169` |
| IDE-08 | 1 | 归档快捷按钮 | `src/ui/session-list.tsx:181` |
| IDE-09 | 1 | 行菜单重命名 | `src/ui/session-list.tsx:227` |
| IDE-10 | 1 | 行菜单管理分组 | `src/ui/session-list.tsx:228` |
| IDE-11 | 1 | 复制会话链接 | `src/ui/session-list.tsx:229` |
| IDE-12 | 1 | 批量操作 | `src/ui/session-list.tsx:216` |
| IDE-13 | 1 | 多选交互 | `src/ui/session-list.tsx:524` |
| IDE-14 | 1 | 拖拽入组 | `src/ui/session-list.tsx:564` |
| IDE-15 | 1 | 归档区折叠 | `src/ui/session-list.tsx:711` |
| IDE-16 | 1 | 新建会话按钮 | `src/ui/session-list.tsx:687` |
| IDE-17 | 1 | Shell 会话头操作 | `src/electron-browser/agents-app-v2.tsx:373` |
| IDE-18 | 1 | 子代理会话从列表隐藏 | `src/ui/session-list.tsx:487` |
| IDE-19 | 1 | 删除会话确认 | `src/ui/session-list.tsx:257` |
| IDE-20 | 2 | 会话标题与重命名入口 | `src/ui/conversation/conversation-view.tsx:418` |
| IDE-21 | 2 | 运行状态文本 | `src/ui/conversation/conversation-view.tsx:361` |
| IDE-22 | 2 | 上下文占用百分比 | `src/ui/conversation/conversation-view.tsx:429` |
| IDE-23 | 2 | 会话信息面板 | `src/ui/conversation/conversation-view.tsx:434` |
| IDE-24 | 2 | 会话链接展示与复制 | `src/ui/conversation/conversation-view.tsx:445` |
| IDE-25 | 2 | 会话模型选择 | `src/ui/conversation/composer.tsx:599` |
| IDE-26 | 2 | thinking level 选择 | `src/ui/conversation/composer.tsx:658` |
| IDE-27 | 2 | 手动压缩入口 | `src/ui/conversation/composer.tsx:374` |
| IDE-28 | 2 | compaction 结果展示 | `src/ui/conversation/tool-call.tsx:46` |
| IDE-29 | 2 | 回滚状态条 | `src/ui/conversation/conversation-view.tsx:463` |
| IDE-30 | 2 | 早期消息分页提示 | `src/ui/conversation/conversation-view.tsx:506` |
| IDE-31 | 2 | 历史分支只读提示 | `src/ui/conversation/conversation-view.tsx:459` |
| IDE-32 | 2 | Parent Agent 条 | `src/ui/conversation/conversation-view.tsx:406` |
| IDE-33 | 3 | 内容块分发 | `src/ui/conversation/message.tsx:164` |
| IDE-34 | 3 | reasoning 折叠块 | `src/ui/conversation/message.tsx:50` |
| IDE-35 | 3 | 隐藏 reasoning | `src/ui/conversation/message.tsx:177` |
| IDE-36 | 3 | 图片块 | `src/ui/conversation/message.tsx:172` |
| IDE-37 | 3 | 图片预览 | `src/ui/conversation/conversation-view.tsx:563` |
| IDE-38 | 3 | 消息信息 | `src/ui/conversation/message.tsx:103` |
| IDE-39 | 3 | 消息操作行 | `src/ui/conversation/message.tsx:262` |
| IDE-40 | 3 | 分支按钮 | `src/ui/conversation/message.tsx:126` |
| IDE-41 | 3 | 助手错误行 | `src/ui/conversation/message.tsx:161` |
| IDE-42 | 3 | 轮次切分 | `src/ui/conversation/conversation-segments.ts:76` |
| IDE-43 | 3 | 运行折叠 | `src/ui/conversation/turn.tsx:66` |
| IDE-44 | 3 | 工具序列折叠 | `src/ui/conversation/turn.tsx:106` |
| IDE-45 | 3 | 工具调用行 | `src/ui/conversation/tool-call.tsx:64` |
| IDE-46 | 3 | 工具结果配对 | `src/ui/conversation/turn.tsx:38` |
| IDE-47 | 3 | 子代理工具行 | `src/ui/conversation/tool-call.tsx:107` |
| IDE-48 | 3 | 中断警告段 | `src/ui/conversation/conversation-segments.ts:98` |
| IDE-49 | 3 | 折叠内容延迟挂载 | `src/ui/conversation/lazy-details.ts:7` |
| IDE-50 | 3 | Markdown 渲染与缓存 | `src/ui/conversation/markdown.tsx:215` |
| IDE-51 | 3 | 内联路径打开文件 | `src/ui/conversation/markdown.tsx:152` |
| IDE-52 | 3 | 会话链接渲染 | `src/ui/conversation/markdown.tsx:142` |
| IDE-53 | 3 | 滚动跟随与 Latest 按钮 | `src/ui/conversation/conversation-view.tsx:192` |
| IDE-54 | 3 | 目标消息定位 | `src/ui/conversation/conversation-view.tsx:266` |
| IDE-55 | 3 | 消息渲染缓存 | `src/ui/conversation/message.tsx:120` |
| IDE-56 | 4 | 阻塞问题卡片 | `src/ui/conversation/question-card.tsx:26` |
| IDE-57 | 4 | 背景问题卡片 | `src/ui/conversation/question-card.tsx:52` |
| IDE-58 | 4 | 背景问题与阻塞问题的差异 | `src/ui/conversation/question-card.tsx:47` |
| IDE-59 | 4 | 提交答案 | `src/ui/conversation/question-card.tsx:112` |
| IDE-60 | 4 | 放弃作答 | `src/ui/conversation/question-card.tsx:111` |
| IDE-61 | 4 | 已结算展示 | `src/ui/conversation/question-card.tsx:95` |
| IDE-62 | 4 | 等待作答状态 | `src/ui/client/agents-client.ts:419` |
| IDE-63 | 4 | 问题状态来源 | `src/backend/agent-service/session-stream.ts:347` |
| IDE-64 | 4 | 审批通知 | `src/backend/agent-service/session-stream.ts:242` |
| IDE-65 | 4 | 审批决定 | `src/common/agents-api.ts:29` |
| IDE-66 | 5 | 子代理徽标 | `src/ui/conversation/subagent-badge.tsx:51` |
| IDE-67 | 5 | 子代理列表 | `src/ui/conversation/subagent-badge.tsx:80` |
| IDE-68 | 5 | 打开子代理会话 | `src/ui/conversation/conversation-view.tsx:481` |
| IDE-69 | 5 | 子代理工具入口 | `src/ui/conversation/tool-call.tsx:107` |
| IDE-70 | 5 | 父会话返回 | `src/ui/conversation/conversation-view.tsx:406` |
| IDE-71 | 5 | 托管会话的输入限制 | `src/ui/conversation/conversation-view.tsx:555` |
| IDE-72 | 5 | 子代理状态帧 | `src/ui/client/agents-client.ts:411` |
| IDE-73 | 5 | 子代理配置与用量 | `src/common/subagent-types.ts:5` |
| IDE-74 | 6 | 草稿按会话保存 | `src/ui/conversation/composer.tsx:18` |
| IDE-75 | 6 | 发送消息 | `src/ui/conversation/composer.tsx:352` |
| IDE-76 | 6 | 输入框自适应高度 | `src/ui/conversation/composer.tsx:117` |
| IDE-77 | 6 | 附件选择 | `src/ui/conversation/composer.tsx:592` |
| IDE-78 | 6 | 粘贴附件 | `src/ui/conversation/composer.tsx:581` |
| IDE-79 | 6 | 附件限制 | `src/ui/conversation/attachments.ts:4` |
| IDE-80 | 6 | 附件编码 | `src/ui/conversation/base64.ts:7` |
| IDE-81 | 6 | 附件列表 | `src/ui/conversation/composer.tsx:477` |
| IDE-82 | 6 | 文件提及搜索 | `src/ui/conversation/composer.tsx:164` |
| IDE-83 | 6 | 斜杠命令建议 | `src/ui/conversation/composer.tsx:201` |
| IDE-84 | 6 | MCP 工具建议 | `src/ui/conversation/composer.tsx:257` |
| IDE-85 | 6 | 建议键盘操作 | `src/ui/conversation/composer.tsx:528` |
| IDE-86 | 6 | 模型选择器 | `src/ui/conversation/composer.tsx:599` |
| IDE-87 | 6 | thinking level 下拉 | `src/ui/conversation/composer.tsx:658` |
| IDE-88 | 6 | 发送与停止 | `src/ui/conversation/composer.tsx:673` |
| IDE-89 | 6 | 队列面板 | `src/ui/conversation/composer-queue.tsx:15` |
| IDE-90 | 6 | 取回确认 | `src/ui/conversation/composer.tsx:470` |
| IDE-91 | 6 | 重试提示 | `src/ui/conversation/composer.tsx:453` |
| IDE-92 | 6 | 禁用状态占位 | `src/ui/conversation/composer.tsx:337` |
| IDE-93 | 6 | 桌面端粘贴路由 | `src/electron-browser/agents-paste-contribution.ts:23` |
| IDE-94 | 6 | 应用激活时聚焦输入框 | `src/electron-browser/agents-app-v2.tsx:139` |
| IDE-95 | 7 | 设置页面外壳 | `src/ui/settings/settings-dialog.tsx:35` |
| IDE-96 | 7 | 分区定义 | `src/ui/settings/settings-types.ts:19` |
| IDE-97 | 7 | 分区访问缓存 | `src/ui/settings/settings-dialog.tsx:40` |
| IDE-98 | 7 | 系统提示词 | `src/ui/settings/sections.tsx:244` |
| IDE-99 | 7 | 消息投递模式 | `src/ui/settings/sections.tsx:320` |
| IDE-100 | 7 | 压缩与重试开关 | `src/ui/settings/sections.tsx:342` |
| IDE-101 | 7 | 会话显示设置 | `src/ui/settings/sections.tsx:357` |
| IDE-102 | 7 | Provider 选择与默认模型 | `src/ui/settings/sections.tsx:493` |
| IDE-103 | 7 | API key 与断开连接 | `src/ui/settings/sections.tsx:743` |
| IDE-104 | 7 | 订阅登录流程 | `src/ui/settings/sections.tsx:400` |
| IDE-105 | 7 | 模型可见性 | `src/ui/settings/sections.tsx:670` |
| IDE-106 | 7 | 模型目录刷新 | `src/ui/settings/sections.tsx:568` |
| IDE-107 | 7 | Skills 分区 | `src/ui/settings/sections.tsx:929` |
| IDE-108 | 7 | Skills 刷新语义 | `src/ui/settings/sections.tsx:1000` |
| IDE-109 | 7 | MCP 分区 | `src/ui/settings/sections.tsx:1092` |
| IDE-110 | 7 | Extensions 分区 | `src/ui/settings/sections.tsx:1175` |
| IDE-111 | 8 | memory 界面 | `src/ui/settings/settings-types.ts:5` |
| IDE-112 | 8 | 界面状态与 memory 数据 | `src/ui/client/agents-client.ts:115` |
| IDE-113 | 9 | 共享界面导出 | `src/ui/index.ts:1` |
| IDE-114 | 9 | 平台能力接口 | `src/ui/platform.ts:20` |
| IDE-115 | 9 | 桌面平台实现 | `src/electron-browser/agents-platform.ts:63` |
| IDE-116 | 9 | 通用对话框 | `src/ui/dialog.tsx:18` |
| IDE-117 | 9 | 单字段对话框 | `src/ui/dialog.tsx:57` |
| IDE-118 | 9 | 终端复制快捷键常量 | `src/ui/keyboard.ts:6` |
| IDE-119 | 9 | Store 生命周期 | `src/electron-browser/agents-app-v2.tsx:78` |
| IDE-120 | 9 | 帧缓冲 | `src/electron-browser/agents-connection.ts:30` |
| IDE-121 | 9 | 侧栏宽度 | `src/electron-browser/agents-app-v2.tsx:181` |
| IDE-122 | 9 | 工作区同步 | `src/electron-browser/agents-app-v2.tsx:285` |
| IDE-123 | 9 | 会话选择恢复 | `src/electron-browser/agents-app-v2.tsx:236` |
| IDE-124 | 9 | 连接阶段离线面板 | `src/electron-browser/agents-app-v2.tsx:375` |
| IDE-125 | 9 | 版本不兼容面板 | `src/electron-browser/agents-app-v2.tsx:496` |
| IDE-126 | 9 | 服务状态栏与菜单 | `src/electron-browser/agents-service-contribution.ts:42` |
| IDE-127 | 9 | 连接探测与请求头 | `src/backend/agent-service/connection.ts:401` |
| IDE-128 | 9 | 连接丢失处理 | `src/backend/agents-backend-service.ts:567` |
| IDE-129 | 9 | 会话重开 | `src/backend/agents-backend-service.ts:582` |
| IDE-130 | 9 | 会话状态轮询 | `src/backend/agents-backend-service.ts:607` |
| IDE-131 | 9 | 流式事件刷新节流 | `src/ui/client/agents-client.ts:35` |
| IDE-132 | 9 | 流式状态字段 | `src/ui/client/agent-events.ts:110` |
| IDE-133 | 9 | 隐藏 reasoning 时的增量丢弃 | `src/ui/client/agents-client.ts:361` |
| IDE-134 | 9 | 通知列表 | `src/ui/client/agents-client.ts:462` |
| IDE-135 | 9 | 会话级错误 | `src/ui/conversation/conversation-view.tsx:542` |
| IDE-136 | 9 | 自动重试状态 | `src/ui/client/agents-client.ts:381` |
| IDE-137 | 10 | 工作区列表与选择 | `src/backend/agents-backend-service.ts:113` |
| IDE-138 | 10 | IDE 文件夹绑定 | `src/electron-browser/agents-app-v2.tsx:285` |
| IDE-139 | 10 | 文件链接解析与打开 | `src/ui/conversation/conversation-view.tsx:277` |
| IDE-140 | 10 | 文件提及 | `src/ui/conversation/composer.tsx:164` |
| IDE-141 | 10 | 会话链接导航 | `src/electron-browser/agents-app-v2.tsx:210` |
| IDE-142 | 10 | 链接格式 | `src/ui/conversation/markdown.tsx:36` |
| IDE-143 | 10 | 打开会话链接对话框 | `src/electron-browser/agents-app-v2.tsx:428` |
| IDE-144 | 10 | notebook 入口 | `src/ui/index.ts:1` |
| IDE-145 | 11 | 终端应用入口 | `src/electron-browser/terminal-app.tsx:20` |
| IDE-146 | 11 | 终端工作区同步 | `src/electron-browser/terminal-app.tsx:82` |
| IDE-147 | 11 | 终端标签加载与自动创建 | `src/ui/terminal/terminal-page.tsx:255` |
| IDE-148 | 11 | 新建与关闭标签 | `src/ui/terminal/terminal-page.tsx:234` |
| IDE-149 | 11 | 标签状态 | `src/ui/terminal/terminal-page.tsx:27` |
| IDE-150 | 11 | xterm 面板 | `src/ui/terminal/terminal-page.tsx:84` |
| IDE-151 | 11 | 输出重放 | `src/ui/terminal/terminal-client.ts:343` |
| IDE-152 | 11 | 输入写入 | `src/ui/terminal/terminal-client.ts:207` |
| IDE-153 | 11 | 尺寸同步 | `src/ui/terminal/terminal-client.ts:313` |
| IDE-154 | 11 | 复制与粘贴 | `src/ui/terminal/terminal-page.tsx:510` |
| IDE-155 | 11 | 终端复制快捷键 | `src/electron-browser/agents-terminal-copy-contribution.ts:26` |
| IDE-156 | 11 | 终端设置 | `src/ui/terminal/terminal-settings.tsx:77` |
| IDE-157 | 11 | 终端外观 | `src/ui/terminal/terminal-page.tsx:206` |
| IDE-158 | 12 | 版本不兼容提示 | `src/electron-browser/agents-app-v2.tsx:405` |
| IDE-159 | 12 | 服务状态菜单版本信息 | `src/electron-browser/agents-service-contribution.ts:385` |
| IDE-160 | 12 | 组件更新入口 | `src/electron-browser/agents-app-v2.tsx:409` |
| IDE-161 | 12 | ReleaseInfo 类型 | `src/common/agents-types.ts:200` |

各领域能力数量如下。

| 领域 | 名称 | 数量 | ID 区间 |
| --- | --- | --- | --- |
| 1 | 会话列表与分组 | 19 | IDE-01–IDE-19 |
| 2 | 会话信息 | 13 | IDE-20–IDE-32 |
| 3 | 消息渲染 | 23 | IDE-33–IDE-55 |
| 4 | 问题与审批 | 10 | IDE-56–IDE-65 |
| 5 | 子代理 | 8 | IDE-66–IDE-73 |
| 6 | Composer | 21 | IDE-74–IDE-94 |
| 7 | 设置 | 16 | IDE-95–IDE-110 |
| 8 | 记忆 | 2 | IDE-111–IDE-112 |
| 9 | 导航与状态 | 24 | IDE-113–IDE-136 |
| 10 | 工作区与文件 | 8 | IDE-137–IDE-144 |
| 11 | 终端 | 13 | IDE-145–IDE-157 |
| 12 | 组件维护与版本 | 4 | IDE-158–IDE-161 |

合计 161 项能力。
