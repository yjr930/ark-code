# 片段引用功能设计

日期 2026-12-17。状态为待评审，尚未实现。

## 需求与范围

用户可以在会话消息列表中选中一段文本，或者在 Editor 中选中一段文本（包括 Markdown 渲染视图中选中的渲染文本）。右键菜单提供复制引用的入口，复制结果进入剪贴板。用户在输入框粘贴后得到一个引用对象，引用对象在视觉上是输入框内的 chip，保留来源定位与选中时的文本快照。消息发送后，用户消息把引用对象显示为可展开的引用卡片。点击 chip 或引用卡片都回到来源位置，并在来源处高亮引文。

范围包含桌面 IDE 的 Agents 应用、Editor 应用与 Markdown 编辑器的渲染视图。Web UI 没有 Editor，输入框为 textarea，粘贴引用标记时按纯文本降级 {app/packages/agents-web/src/components/Chat.tsx}。

非目标包含三项，图片与图表的像素级引用、工具调用参数的结构化引用，以及跨工作区的消息重新解析。

## 引用对象的模型

[Fact] 输入框草稿由文本段、文件段与附件段组成，段的规则集中在 `composer-segments.ts`，该模块不读取 DOM，Node 检查可以直接调用它 {app/packages/agents/src/ui/conversation/composer-segments.ts}。

[Fact] 输入框复制 chip 时把带标记属性的 HTML 与纯文本一起写入剪贴板，粘贴时从 HTML 读回标记并恢复为段 {app/packages/agents/src/ui/conversation/composer.tsx}。

[Fact] 用户消息渲染前由 `userMessageParts` 去掉内部注记并把附件标记还原为附件位置 {app/packages/agents/src/ui/conversation/user-message-text.ts}。

引用对象的类型与字符串规则放入新包 `packages/references`（包名 `@arkcode/references`）。该包只依赖 TypeScript 标准库，供 `@arkcode/agents`、`@arkcode/editor-app`、`@arkcode/markdown-editor` 与 Node 测试共同引用。

```ts
export interface ReferencePosition { line: number; column: number } // 行列都从 0 起算

export type ReferenceSource =
    | { kind: 'conversation'; workspaceId?: string; sessionId: string; leafEntryId?: string; messageIds: string[] }
    | { kind: 'file'; path: string; displayPath?: string; range: { start: ReferencePosition; end: ReferencePosition }; blockId?: string };

export interface Reference {
    id: string;
    source: ReferenceSource;
    label: string;      // chip 与卡片标题上显示的短标签
    quote: string;      // 复制时的文本快照
    truncated: boolean; // quote 超过长度上限时为 true
    dirty?: boolean;    // 文件引用来自未保存的编辑器缓冲
    createdAt: number;
}
```

`source` 保存定位信息。会话来源保存工作区标识、会话标识、分支的 `leafEntryId` 与命中的消息标识列表。文件来源保存主机上的绝对路径、工作区相对路径（用于标签显示）、行列范围，以及 Markdown 渲染视图中的块标识。

`quote` 保存复制瞬间的文本快照。定位与快照同时保存的理由有三个方面。消息可能被回滚，文件可能在复制后被修改、重命名或删除，编辑器缓冲区可能含有未保存的内容 {[infer] 依据 - 会话回滚会删除消息条目，文件工具按磁盘内容读取，保存动作晚于复制动作}。粘贴与发送都以快照为准，定位只用于回到来源，因此定位失败时引用内容仍然完整。

`label` 由采集侧生成，规则集中在 `@arkcode/references` 的 `referenceLabel(source, quote)`。会话来源的标签取首行文本的前 24 个字符，没有文本时取 `Message`。文件来源的标签取文件名与行范围，例如 `foo.ts:10-20`，单行选区只显示行号。

## 采集

### 会话选区

[Fact] 会话消息的根元素带 `data-message-id` 属性，用户消息还带 `arkcode-agents-user-message` 类名 {app/packages/agents/src/ui/conversation/message.tsx}。

[Fact] 会话视图通过 `targetMessageId` 滚动到目标消息，历史分支的名称保存在快照的 `leafEntryId` 中 {app/packages/agents/src/ui/conversation/conversation-view.tsx}。

[Fact] 渲染文本到文本节点的映射由 `collectRenderedText` 提供，它返回连续文本与每段文本对应的 DOM 文本节点 {app/packages/markdown-editor/src/browser/markdown-find.ts}。

会话视图的消息列表容器注册 `contextmenu` 处理函数。处理函数读取 `window.getSelection()`，选区为空或不在消息列表内时不做处理，保留浏览器默认行为。选区非空时打开会话右键菜单，菜单包含 `Copy` 与 `Copy Reference` 两个条目 {[infer] 会话列表与终端页面都使用本地 React 菜单，会话菜单沿用同一结构以保持外观一致，终端菜单实现在 app/packages/agents/src/ui/terminal/terminal-context-menu.tsx}。

采集步骤如下。

1. 遍历消息列表中带 `data-message-id` 的根元素，用 `range.intersectsNode(root)` 找出与选区相交的消息，按 DOM 顺序记录消息标识。
2. 在每个消息根元素内找到内容元素，用户文本、Markdown 正文、代码块、推理块与项目指令块属于内容元素。按钮、工具调用汇总行、复制与分支操作区、折叠控件属于界面元素。
3. 用 `collectRenderedText` 把内容元素转换为连续文本，块级元素之间补换行。代码块保留原始换行与缩进，行内空白合并为一个空格。
4. 把选区在连续文本中的位置换算为字符范围，取出引文并去除首尾空白。引文超过 8000 个字符时截断，并把 `truncated` 置为 `true`。
5. `source` 记录 `clientState.workspace?.id`、当前 `sessionId`、`snapshot?.leafEntryId` 与命中的消息标识列表。引文跨越多个消息时保持拼接顺序，定位打开跳到第一个消息。

选区包含界面元素时，界面元素的文本不进入引文。选区落在折叠控件内部时不打开菜单，因为折叠控件有自己的点击行为。

### Editor 文本选区

[Fact] 编辑器右键菜单由 `MonacoContextMenuService` 用 `EDITOR_CONTEXT_MENU` 菜单路径渲染，菜单项来自 `MenuContribution` 注册到 `EditorContextMenu.CUT_COPY_PASTE` 的动作 {app/node_modules/@theia/monaco/lib/browser/monaco-context-menu.js, app/node_modules/@theia/editor/lib/browser/editor-menu.js}。

[Fact] 当前编辑器可以从 `ApplicationShell.getCurrentWidget('main')` 取得 `EditorWidget`，选区与文档通过 `editor.selection`、`editor.document` 读取，保存状态通过 `widget.saveable.dirty` 读取 {app/packages/editor-app/src/browser/editor-navigation-history-contribution.ts, app/node_modules/@theia/editor/lib/browser/editor-widget.d.ts}。

新增 `packages/editor-app/src/browser/editor-reference-contribution.ts`，实现 `CommandContribution` 与 `MenuContribution`。

- 命令 `arkcode.editor.copyReference`，标签为 `Copy Reference`，注册在 `EditorContextMenu.CUT_COPY_PASTE` 组，排在 Copy 与 Paste 之后。
- 命令的启用条件为当前主区域控件是 `EditorWidget` 且选区非空。
- 执行时把 `editor.selection` 的起止行列写入 `source.range`，用 `editor.document.getText(range)` 取得引文，路径取自 `widget.getResourceUri()` 的文件系统路径，工作区相对路径取自 `WorkspaceService` 的根目录。
- `dirty` 取自 `widget.saveable.dirty`，引用卡片的悬浮提示据此说明内容来自未保存的缓冲。

剪贴板写入通过桌面外壳的 IPC 完成，具体见剪贴板表示一节。

### Markdown 渲染选区

[Fact] Markdown 渲染视图按解析块渲染，每个块带有源码起止偏移 `from` 与 `to` {app/packages/markdown-editor/src/browser/markdown-parser.ts}。

[Fact] 每个渲染块由 `renderBlock` 渲染为 `section.arkcode-markdown-block`，当前缺少标识块的数据属性 {app/packages/markdown-editor/src/browser/markdown-editor-widget.tsx}。

[Fact] `ContextMenuRenderer.render` 接受菜单路径、锚点与命令参数，渲染的菜单由浏览器实现绘制成工作台菜单 {app/node_modules/@theia/core/lib/browser/context-menu-renderer.d.ts, app/packages/app-bar/src/electron-browser/app-bar-electron-frontend-module.ts}。

改动包含四个部分。

1. `renderBlock` 与 `renderFrontmatter` 给 `section` 增加 `data-block-id` 属性，值取块标识。
2. 在文档容器上注册 `contextmenu` 处理函数。选区为空或不在渲染块内时不做处理。选区非空时注入 `ContextMenuRenderer`，用新菜单路径 `arkcode.markdown.contextmenu` 渲染菜单，菜单项为 `Copy` 与 `Copy Reference`，选区信息通过渲染参数传给命令处理器。
3. 从选区到源码范围的换算使用以下规则。选区锚点所在的块作为起始块，焦点所在的块作为结束块。把选中的渲染文本与块源码同时做规范化（去掉行内标记字符、合并空白），在起始块与结束块中查找选中文本，找到时把匹配位置换算回源码偏移。没有找到时退回块边界，引文仍然取渲染文本。跨块选区从起始块的偏移到结束块的偏移。
4. 用 `model.source` 与源码偏移换算出起止行列，写入 `source.range`，同时写入块的 `blockId`。路径与 `displayPath` 的取法与 Editor 选区相同。块处于源码编辑状态时，选区位于代码编辑器内部，复制引用由 `editor-app` 的命令处理。

## 剪贴板表示

[Fact] 输入框现有的 chip 复制用离屏节点配合 `document.execCommand('copy')` 写入 HTML 与纯文本两种格式 {app/packages/agents/src/ui/conversation/composer.tsx}。

[Fact] 桌面预加载脚本通过 `contextBridge` 向页面暴露主进程能力，主进程使用 `ipcMain.handle` 提供处理器 {app/packages/app-bar/src/electron-browser/workspace-preload.ts, app/packages/app-bar/src/electron-main/ide-metrics-contribution.ts}。

剪贴板内容包含两种格式。

- HTML 格式包含一个带 `data-arkcode-composer-clip="reference"` 标记的 `span`，`data-reference` 属性的值是 UTF-8 JSON 的 base64 编码，`span` 的文本是引用的纯文本形式。
- 纯文本格式为可读的引用文本。引文的每一行以 `> ` 开头，随后一行写定位字符串。定位字符串对会话来源是会话链接，对文件来源是 `路径:起始行-结束行`（行号从 1 起算）。

写入通道分两种。桌面端在 `packages/app-bar` 中增加一个剪贴板写入能力，预加载脚本暴露 `window.arkClipboard.write({ text, html })`，主进程用 `clipboard.write({ text, html })` 完成写入。该通道供 Editor 与 Markdown 编辑器使用，写入过程不改变页面选区，也不干扰 Monaco 的选区状态 {[infer] 依据 - 通过离屏节点改写 `window.getSelection()` 会影响 Monaco 自己的 DOM 选区同步}。Web 端没有 Editor，Agents 应用的会话复制复用输入框已有的离屏节点写法，该方法不需要平台能力。

载荷编解码与校验放在 `@arkcode/references` 的 `encodeReferenceClipboard` 与 `decodeReferenceClipboard` 中。解码按字段逐项校验，版本号不匹配、字段缺失、引文超过上限的载荷全部丢弃，粘贴时按纯文本处理。剪贴板载荷上限为 128 KB，写入前超过上限时只写纯文本。

## 输入框中的引用段

[Fact] 草稿的存储格式由 `DRAFT_FORMAT_VERSION` 与 `serializeDraft`、`parseDraft` 定义，版本号不匹配的存储值按纯文本解析 {app/packages/agents/src/ui/conversation/composer-segments.ts}。

[Fact] 输入框粘贴时用 `readChipClipboard` 解析 HTML 标记，附件标记指向的附件已不在待发列表时降级为文本 {app/packages/agents/src/ui/conversation/composer.tsx}。

段类型增加一种引用段。

```ts
export type ComposerSegment =
    | { kind: 'text'; text: string }
    | { kind: 'file'; path: string }
    | { kind: 'attachment'; id: string }
    | { kind: 'reference'; id: string };
```

草稿格式版本升到 3，信封增加 `references` 数组保存引用的完整对象。引用段只保存标识，完整对象放在信封的 `references` 中，与附件段的待发列表结构相同。引用对象是自包含的数据，不像附件那样随刷新丢失，解析草稿时引用对象一并恢复。版本 2 的草稿继续按原规则解析。

段规则的改动点如下。

- `segmentTextLength` 对引用段返回 0，引用段和附件段一样不占提示文本字符。
- `mergeTextSegments`、`segmentsEqual`、`readSegment` 与 `composer-history.ts` 的复制逻辑增加引用段分支。
- `splitSegmentsAt`、`removeTextRange` 沿用零长度段的规则，剪切范围覆盖引用段时整个引用段一起移除。
- 序列化草稿时清理没有被任何引用段指向的引用对象。

输入框中的表现与交互如下。

- 引用 chip 显示图标、短标签与引文首行的截断提示，悬浮提示显示完整定位与引文预览。
- chip 菜单包含 `Open Source`、`Copy Reference`、`Remove` 三个条目，菜单结构与现有 file chip 一致。
- 在输入框内复制包含引用 chip 的选区时，HTML 标记保留引用载荷，粘贴回输入框恢复为引用 chip，粘贴到其它编辑器得到纯文本引用。
- 粘贴时 `readChipClipboard` 识别 `reference` 标记，解码成功后创建新的引用对象与引用段，插入到光标位置，插入规则与附件段相同。解码失败时不插入任何内容，改为粘贴纯文本。

## 发送与消息回显

[Fact] 提示文本由 `promptText` 生成，附件在位点留下 `[Attachment 编号: 名称]` 标记，附件清单由服务追加在文本末尾 {app/packages/agents/src/ui/conversation/composer-segments.ts, app/packages/agent-service/src/agents.ts}。

引用沿用附件标记的做法。引用段在位点留下 `[Reference 编号: 标签]` 标记，文本末尾由前端追加引用清单。清单每一项由定位行与围栏代码块组成，围栏长度大于引文中反引号连续出现的最长长度，最小为三个反引号。

```
看看这个实现 [Reference 1: foo.ts:10-20] 为什么会失败

References:

[Reference 1] src/app/foo.ts:10-20
```
const a = ...
```
```

会话来源的定位行使用会话链接 `agent://workspace/<ws>/session/<sid>?message=<mid>&leafEntryId=<eid>`，链接的生成与解析复用 `sessionLinkFor` 与 `parseSessionLink` {app/packages/agents/src/ui/conversation/markdown.tsx}。消息回显时，会话链接与文件路径行都会被现有链接规则识别为可点击的定位 {app/packages/agents/src/common/file-link-rules.ts}。

服务端不做改动。模型收到的内容包含位点标记、定位行与引文，模型可以用文件工具按定位读取最新内容，也可以直接使用引文。

消息回显由 `user-message-text.ts` 负责。新增两步转换，第一步去掉末尾的引用清单并把清单项解析为结构化数据，第二步把位点标记替换为引用部分。引用部分携带编号、标签、定位字符串、引文与截断状态。位点标记没有对应清单项时保留为文本。消息渲染在用户消息里把引用部分渲染为引用卡片，卡片包含标题行与可展开的引文 {app/packages/agents/src/ui/conversation/message.tsx}。

引用卡片与输入框 chip 共用标签规则，点击标题行执行定位。卡片不显示附件那样的文件行，因为引文已经表达内容。

## 定位回到来源

[Fact] 平台接口 `AgentsUiPlatform.openFile` 只接受路径，`openFile` 会切换应用、写入导航历史并激活编辑器 {app/packages/agents/src/ui/platform.ts, app/packages/agents/src/electron-browser/agents-platform.ts}。

[Fact] 平台接口 `openSession` 已经支持 `message` 与 `leafEntryId` 选项，会话视图按 `targetMessageId` 滚动到目标消息 {app/packages/agents/src/ui/platform.ts, app/packages/agents/src/ui/conversation/conversation-view.tsx}。

平台接口增加一个定位参数。

```ts
export interface FileRevealTarget {
    range?: { start: ReferencePosition; end: ReferencePosition };
    blockId?: string;
    quote?: string;
}

export interface AgentsUiPlatform {
    openFile(path: string, target?: FileRevealTarget): Promise<void>;
}
```

`openSession` 的选项增加 `highlight?: string`，用于传入引文。

在 `packages/app-bar` 中新增 `FileRevealService`。服务保存一组处理器，处理器声明自己能处理的控件类型并执行定位。`AgentsPlatform.openFile` 在完成激活之后按顺序询问处理器，第一个返回成功的处理器结束流程。引入该服务的原因是 Agents 包与 Markdown 编辑器包之间没有依赖关系，定位能力由各控件通过 `@arkcode/app-bar` 注册 {[infer] 依据 - 现有依赖方向为 agents 依赖 app-bar，markdown-editor 依赖 editor-app 与 app-bar}。

编辑器处理器注册在 `editor-app`。它把 `editor.selection` 设置为引用的行列范围，并调用 `editor.revealRange(range, { at: 'center' })` {[Fact] 上述接口存在于 {app/node_modules/@theia/editor/lib/browser/editor.d.ts}}。

Markdown 处理器注册在 `markdown-editor`。它按 `blockId` 找到渲染块元素，滚动到视口内，再用 `collectRenderedText` 在块内查找引文对应的文本范围并高亮。`blockId` 缺失或块不存在时按源码偏移换算出的行列找到包含该偏移的块。文件当前处于源码编辑视图时，处理器通过 `MarkdownViewSwitcher` 切换到渲染视图后再定位 {app/packages/markdown-editor/src/browser/markdown-view-switcher.ts}。

会话定位沿用现有的 `openSession` 跳转流程，切换会话并滚动到目标消息。消息滚动完成后，在目标消息的渲染文本中查找引文，用 CSS Custom Highlight API 对匹配范围加高亮，高亮在三秒后清除。浏览器不支持该接口时只滚动到消息，不清除剪贴板内容。

高亮文本损坏或消息已被删除时，定位仍然打开会话并滚动到可用的最近消息，输入框的引用 chip 保留引文与标签。

## 代码改动清单

| 位置 | 改动 |
| --- | --- |
| `app/packages/references/` | 新包，包含类型、标签规则、定位字符串格式化与解析、剪贴板编解码、提示文本标记与清单的生成与解析 |
| `app/packages/agents/src/ui/conversation/composer-segments.ts` | 引用段、草稿版本 3、`promptText` 生成引用标记与清单 |
| `app/packages/agents/src/ui/conversation/composer.tsx` | 引用 chip 的渲染、菜单、复制与粘贴、引用对象表 |
| `app/packages/agents/src/ui/conversation/composer-history.ts` | 历史快照保留引用段，并携带引用对象表 |
| `app/packages/agents/src/ui/conversation/user-message-text.ts` | 去掉引用清单、还原位点标记为引用部分 |
| `app/packages/agents/src/ui/conversation/message.tsx` | 引用卡片渲染与点击定位 |
| `app/packages/agents/src/ui/conversation/conversation-context-menu.tsx` | 会话选区右键菜单，新文件 |
| `app/packages/agents/src/ui/conversation/conversation-reference.ts` | 选区到引用对象的采集，新文件 |
| `app/packages/agents/src/ui/platform.ts` 与 `agents-platform.ts` | `openFile` 定位参数、会话高亮选项 |
| `app/packages/app-bar/src/browser/file-reveal-service.ts` | 定位处理器注册表，新文件 |
| `app/packages/app-bar/src/electron-main/` 与 `electron-browser/workspace-preload.ts` | 剪贴板写入的 IPC 与预加载接口 |
| `app/packages/editor-app/src/browser/editor-reference-contribution.ts` | 编辑器命令、菜单项与编辑器定位处理器，新文件 |
| `app/packages/markdown-editor/src/browser/markdown-editor-widget.tsx` | 块标识属性、右键菜单、渲染视图定位与高亮 |
| `app/packages/markdown-editor/src/browser/markdown-reference-contribution.ts` | Markdown 右键菜单命令与定位处理器，新文件 |
| `app/packages/app-bar/src/electron-browser/app-bar-electron-frontend-module.ts` | 依赖注入绑定 |

构建脚本需要在根目录 `app/package.json` 中增加 `build:references`，并把它放在 `build:agents`、`build:editor-app` 与 `build:markdown-editor` 之前。包之间的引用通过 npm workspaces 链接。

## 边界情形与降级

| 情形 | 处理 |
| --- | --- |
| 引文超过 8000 字符 | 截断引文并置位 `truncated`，chip 悬浮提示与引用卡片显示截断说明 |
| 单条消息的引用数量超过 20 个 | 拒绝新增，提示已达到引用数量上限 |
| 剪贴板载荷超过 128 KB 或字段非法 | 粘贴按纯文本处理 |
| 文件已删除或重命名 | 定位失败时显示提示，引用卡片与 chip 保留引文 |
| 文件内容在复制后变化 | 发送内容使用快照，定位按行列与引文尝试匹配，匹配不到时只滚动到行范围 |
| 消息被回滚或分支切换 | 会话按 `leafEntryId` 打开历史分支，分支中缺少消息时停在会话顶部 |
| 源码视图中的 Markdown 文件 | 定位时切换到渲染视图后按块与引文匹配 |
| 未保存的编辑器缓冲 | 发送内容使用快照，引用卡片标注内容来自未保存的缓冲 |
| Web UI 粘贴引用 | 没有引用 chip，直接粘贴纯文本引用 |
| 剪贴板写入失败 | 复制命令返回后不清空选区，界面显示失败提示 |

## 实施阶段与验证

阶段一实现 `@arkcode/references` 包与单元测试。测试覆盖标签规则、定位字符串与源码偏移的互转、剪贴板编解码、提示文本清单的生成与解析回环、异常载荷的拒绝。测试文件放在 `app/packages/references/test/`，沿用现有纯模块测试的做法 {app/packages/agents/test/composer-history.test.mjs}。

阶段二实现输入框引用段、草稿版本 3 与消息回显。验证内容包括输入框粘贴引用 chip、输入框内复制与粘贴回环、刷新后草稿恢复、发送后的文本形态与引用卡片。

阶段三实现会话选区采集与右键菜单。验证内容包括段落、代码块与跨消息选区的引文提取，界面元素被排除，历史分支引用打开后落在对应分支。

阶段四实现 Editor 与 Markdown 渲染区的采集和剪贴板 IPC。验证内容包括选区为空时菜单项不可用，渲染视图选区换算的源码行列，跨块选区，以及纯文本降级到终端与外部应用。

阶段五实现定位打开与高亮。验证内容包括会话高亮与过期清除，编辑器范围选中，Markdown 块定位与视图切换，定位失败时的提示。

每次改动在提交前按文档维护规则更新受影响的 spec 段落，主要涉及 `docs/spec/agents-app.md` 与 `docs/spec/ide-shell.md`。

## 设计理由与备选方案

引用对象同时保存定位与快照，把定位失败与内容丢失分开处理。剪贴板使用 HTML 标记带结构化载荷，纯文本带可读引用，这个方式与输入框现有 chip 的复制机制一致，粘贴到外部应用也有可用文本。

引用标记与清单沿用附件标记的结构，输入框、消息回显与模型输入使用同一套解析规则，消息回显不需要服务端改动。

备选方案一是在服务端保存引用记录，消息只携带引用标识。该方案让引用可以在多个客户端之间共享，代价是消息存储格式、服务接口与清理流程都要改动，历史会话的引用也会引入额外的生命周期管理。本方案选择把引用放进消息文本，模型与用户都能直接看到定位与引文。

备选方案二是让编辑器右键菜单直接生成发送到会话的输入，跳过剪贴板。该方案少一次粘贴动作，但用户无法先调整引用的位置与措辞，也无法把引用带到别的会话或文档。剪贴板方式与用户提出的操作顺序一致。

备选方案三是引用只保存定位，发送时读取最新内容。该方案能避免引文过期，代价是文件被修改或删除后引用失去内容，编辑器的未保存修改也无法表达。本方案在提示文本中同时提供定位与快照，模型需要最新内容时可以按定位读取文件。
