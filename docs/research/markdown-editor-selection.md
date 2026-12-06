# Editor App Markdown 编辑器选型

## 1. 结论

Editor App 的 Markdown 编辑器应采用自定义的“渲染视图 + 段落源码编辑器”结构。

推荐的核心组件如下：

| 职责 | 组件 | 用途 |
| --- | --- | --- |
| Markdown 解析 | `unified`、`remark-parse`、`remark-gfm` | 将完整文档解析为带有源码位置的 mdast |
| Markdown 扩展 | `remark-frontmatter` | 识别 YAML frontmatter，并将它作为独立的文档块处理 |
| 渲染转换 | `remark-rehype`、`rehype-react` | 将 mdast 转换为 HAST，再生成受 React 管理的渲染内容 |
| 渲染安全 | `rehype-sanitize` | 按项目配置过滤 Markdown 生成的 HTML |
| 段落源码编辑 | CodeMirror 6、`@codemirror/lang-markdown` | 为当前展开的段落提供 Markdown 高亮、撤销、快捷键与输入法支持 |
| Editor App 集成 | Theia `OpenHandler`、`ReactWidget`、`Navigatable`、`Saveable`、`Resource` | 接管 Markdown 文件的打开、读取、保存、dirty 状态与外部变化 |

该方案将完整的 Markdown 字符串作为文档的主数据。
渲染树、段落列表与当前编辑器都是从该字符串派生的界面状态。
用户没有修改的源码区间保持原样，编辑器不需要对完整文档执行 parse-serialize 往返转换。

Milkdown 与 Tiptap 可以提供成熟的可视化编辑体验，但是两者都需要在 Markdown 和 ProseMirror 文档之间转换。
当前需求要求用户直接编辑某一段的原始 Markdown，因此这两种方案与目标交互之间还需要增加一套段落源码编辑层。
Tiptap 的官方 Markdown package 当前也标记为 Beta。

## 2. 需求解释

本次选型将“段落维度”解释为 CommonMark 文档中的顶层 block。
第一阶段包含的 block 类型如下：

1. 普通段落。
2. 标题。
3. 列表。
4. 引用块。
5. 围栏代码块与缩进代码块。
6. 表格。
7. 分隔线。
8. HTML block。
9. YAML frontmatter。

列表、引用块和表格在第一阶段分别作为一个完整的顶层 block。
这种划分可以保留嵌套结构，也可以避免用户点击一个列表项后只看到不完整的 Markdown 语法。

编辑器的主要交互如下：

1. 文档默认显示完整的渲染结果。
2. 鼠标移动到一个 block 时，界面显示轻量的 hover 背景与编辑入口。
3. 用户点击 block 的正文区域或编辑入口后，界面在该 block 下方展开 Markdown 源码编辑器。
4. 原有的渲染内容继续显示，并随着源码输入即时更新。
5. 用户点击其他 block 后，当前源码编辑器收起，新的 block 源码编辑器展开。
6. 用户按 `Escape` 或再次点击编辑入口后，当前源码编辑器收起。
7. 用户按 `Ctrl+S` 后，Editor App 使用 Theia 的保存流程写回原文件。

链接、复选框、代码块复制按钮等可交互元素继续执行它们原有的动作。
这些元素旁边的留白区域和 block 编辑入口用于展开源码编辑器。

## 3. 选择标准

### 3.1 原始 Markdown 的保留能力

用户需要看到并编辑现有文件中的原始 Markdown 文本。
编辑一个 block 时，其他 block 的空行、缩进、转义、列表标记和引用写法需要保持原样。
因此文档更新应使用源码区间替换，而不应重新序列化完整的 AST。

### 3.2 段落与源码位置的双向定位

渲染后的 block 需要携带在编辑会话中持续有效的运行期标识符。
用户点击渲染 block 后，编辑器需要从完整源码中取得对应的区间。
用户修改源码后，界面需要重新解析文档，并且让编辑状态继续跟随原来的 block。

### 3.3 渲染质量与主题能力

渲染层需要支持清晰的排版、亮色主题、暗色主题、代码块、表格、任务列表和引用块。
所有颜色、边框、字体和间距应读取 Theia 的 CSS variables，Editor App 的整体视觉由同一套主题控制。

### 3.4 后续的批注与 AI 编辑能力

现有需求包含 Markdown 批注、选择性修改与变更引用。
段落模型需要保留 URI、源码区间、block 类型、运行期 block ID 与文档版本。
这些信息可以继续作为批注定位和 AI 修改范围的基础。

### 3.5 Theia 的文档生命周期

Markdown editor tab 需要参与 Editor App 的打开、保存、自动保存、关闭前保存提示、文件移动与外部内容变化流程。
Theia 已经提供相应的 contribution 与 resource 接口，新的编辑器应复用这些接口。

## 4. 推荐架构

### 4.1 文档状态

`MarkdownDocumentModel` 保存以下状态：

```ts
interface MarkdownDocumentState {
    uri: URI;
    source: string;
    savedSource: string;
    version?: ResourceVersion;
    blocks: MarkdownBlock[];
    activeBlockId?: string;
}

interface MarkdownBlock {
    id: string;
    type: string;
    from: number;
    to: number;
    source: string;
}
```

`source` 是内存中的当前文档内容。
`savedSource` 是最近一次成功保存的内容，用于计算 dirty 状态。
`from` 与 `to` 使用 UTF-16 offset；该表示方式与 unist 和 CodeMirror 6 的位置模型一致。

### 4.2 解析与渲染流程

完整文档的处理顺序如下：

```text
Markdown source
    -> remark-parse + remark-gfm + remark-frontmatter
    -> mdast root.children
    -> 分配 block ID，并写入 data.hProperties
    -> remark-rehype
    -> rehype-sanitize
    -> rehype-react
    -> React block wrappers
```

解析器每次处理完整文档，而渲染层根据 block ID 更新对应的 React 节点。
完整文档解析可以正确处理 reference definition、footnote、列表延续和跨 block 的 Markdown 语义。
逐个解析 block 会丢失这些文档级关系，因此不作为主流程。

`react-markdown` 适合直接将一段 Markdown 渲染为 React。
本项目需要在转换阶段写入 block ID、保留位置并控制顶层节点包装，因此直接组合 unified pipeline 会更清晰。

### 4.3 block 索引

解析完成后，`root.children` 形成第一层 block 列表。
每个 mdast 节点的 `position.start.offset` 与 `position.end.offset` 给出语义源码区间。
段落之间的空行保留在完整源码中，并且不需要交给任何 block 重新生成。

block ID 只存在于编辑会话中，不写入 Markdown 文件。
重新解析后，`BlockReconciler` 按以下信息恢复 block ID：

1. 当前编辑操作映射后的源码区间。
2. block 类型。
3. 前后相邻 block。
4. 原区间与新区间的重叠关系。

当前编辑器还应保存 CodeMirror 的光标 offset。
当一个 block 因为输入空行而拆分成多个 block 时，光标所在的新 block 继续保持激活状态。

### 4.4 段落编辑更新

CodeMirror 只挂载一个实例，并且只加载当前 block 的源码。
用户输入产生局部 change 后，文档模型执行以下更新：

```ts
nextSource = source.slice(0, block.from) + nextBlockSource + source.slice(block.to);
```

文档模型随后在下一个 animation frame 重新解析完整文档并更新渲染结果。
这条路径保留了活动区间之外的所有字符，也减少了多个编辑器实例的状态管理工作。

如果性能记录显示大型文档的完整解析影响输入体验，可以在后续阶段加入 worker 和分层缓存。
第一阶段应先记录解析耗时与 React commit 耗时，再根据实际记录选择优化位置。

### 4.5 保存与外部变化

`MarkdownEditorWidget` 通过 `ResourceProvider` 获取当前 URI 的 `Resource`。
首次打开时调用 `readContents()`，保存时调用 `Resource.save()` 或 `saveContents()`，并传入最近读取的 resource version。
widget 实现 `Saveable` 后，Theia 可以显示 dirty 标记，也可以执行自动保存与关闭前保存提示。

`Resource.onDidChangeContents` 用于接收文件系统中的外部变化。
文档处于已保存状态时，编辑器重新读取并渲染最新内容。
文档含有本地修改时，Editor App 显示文件变化提示，并提供比较、重新载入和保留当前内容的操作。

## 5. Theia 集成设计

建议新增 workspace package：

```text
packages/markdown-editor/
  src/browser/
    markdown-editor-frontend-module.ts
    markdown-editor-open-handler.ts
    markdown-editor-widget.tsx
    markdown-document-model.ts
    markdown-parser.ts
    markdown-renderer.tsx
    markdown-block-editor.tsx
    style/markdown-editor.css
```

主要的 Theia 组件如下：

| 组件 | 实现方式 |
| --- | --- |
| `MarkdownEditorOpenHandler` | 继承 `NavigatableWidgetOpenHandler<MarkdownEditorWidget>`，识别 `.md` 与 `.markdown` URI |
| `MarkdownEditorWidget` | 继承 `ReactWidget`，实现 `Navigatable` 与 `Saveable` |
| `WidgetFactory` | 使用与 open handler 相同的 ID，并根据 URI 创建或恢复 widget |
| `MarkdownDocumentModel` | 通过 `ResourceProvider` 读取、保存和监听文档 |
| frontend module | 注册 widget、factory、open handler、命令与样式 |

open handler 的 `canHandle()` 对 Markdown 文件返回高于通用文本编辑器的优先级。
用户仍然可以通过 “Open With” 或“打开 Markdown 源码”命令进入 Monaco 源码编辑器。
`workbench.editorAssociations` 可以保存用户为 Markdown 文件选择的默认打开方式。

## 6. 视觉与交互方向

视觉方向参考 Obsidian 的阅读体验，并且继续使用 Editor App 自己的视觉语言。

### 6.1 文档画布

- 内容区域在编辑器中水平居中，正文最大宽度建议从 800px 开始调试。
- 标题层级依靠字号、字重与上下间距区分。
- 正文使用适合长时间阅读的行高。
- 表格、引用块、代码块和任务列表具有清楚的层次与轻量边框。
- 亮色主题与暗色主题全部读取 Theia CSS variables。

### 6.2 block hover

- 鼠标进入 block 后显示轻微的背景色与左侧编辑入口。
- block wrapper 保留足够的点击区域，并且不改变正文的正常选择行为。
- 当前激活的 block 使用主题强调色显示左边框。

### 6.3 展开的源码编辑器

- CodeMirror 显示在渲染 block 下方，并且和该 block 共用一个视觉容器。
- 编辑器使用等宽字体、Markdown syntax highlighting、自动高度和最大高度。
- 内容较短时不显示行号，围栏代码块与较长 block 可以在设置中开启行号。
- 渲染内容在输入期间保持可见，并且即时反映当前源码。
- 源码区域顶部显示 block 类型与“收起”按钮，控件在鼠标和键盘操作中均可到达。

### 6.4 键盘行为

| 操作 | 行为 |
| --- | --- |
| `Enter` | 在当前 block 源码中换行 |
| `Ctrl+Enter` | 收起当前源码编辑器，并将焦点移回渲染 block |
| `Escape` | 收起当前源码编辑器 |
| `Ctrl+S` | 保存完整 Markdown 文档 |
| `Ctrl+Z`、`Ctrl+Shift+Z` | 在 Markdown 文档级 undo history 中撤销与重做 |
| `Alt+ArrowUp`、`Alt+ArrowDown` | 后续阶段可用于移动完整 block |

undo history 应归属于完整 Markdown 文档。
CodeMirror 的 transaction 可以转换为完整文档 change，并写入共享的 history state。
切换活动 block 后，用户仍然可以撤销前一个 block 中的修改。

## 7. 候选方案比较

| 方案 | 原始 Markdown 保留 | 段落源码交互 | 渲染能力 | Theia 集成工作量 | 结论 |
| --- | --- | --- | --- | --- | --- |
| unified/remark + CodeMirror 6 + React renderer | 直接使用源码区间替换 | 与目标交互一致 | 可按产品要求定制 | 中等 | 推荐 |
| Milkdown | 通过 ProseMirror 与 Markdown 双向转换 | 需要额外开发源码编辑层 | 完整，已有 Crepe UI | 中等 | 适合直接编辑渲染内容的产品方向 |
| Tiptap + Markdown package | 通过 Tiptap JSON 与 Markdown 双向转换 | 需要额外开发源码编辑层 | 完整，组件生态丰富 | 中等 | Markdown package 进入成熟阶段后可重新评估 |
| Monaco + 独立 preview | 源码保持完整 | 默认交互是完整文件源码编辑 | preview 容易实现 | 较低 | 适合作为“打开 Markdown 源码”的备用方式 |
| 自行维护 `contenteditable` | 需要自建 DOM 与源码映射 | 可以定制 | 可以定制 | 很高 | 不选用 |

### 7.1 Milkdown

Milkdown 的官方定位是 WYSIWYG Markdown editor。
它通过 remark AST 将 Markdown 转换为 ProseMirror document，编辑完成后再序列化为 Markdown。
它适合在渲染内容中直接输入和排版的交互。
当前产品要求展开原始 Markdown 段落后编辑，因此选用 Milkdown 仍然需要维护第二套源码编辑状态和映射逻辑。

### 7.2 Tiptap

Tiptap 具有成熟的 ProseMirror 扩展体系和 UI 生态。
它的 Markdown package 可以解析和序列化 Markdown，也允许自定义 block 的 Markdown 规则。
官方文档当前将该 package 标记为 Beta，其更新记录仍然包含空行、转义和混合标记往返处理的修正。
这些变化与本项目重视的源码保留行为直接相关。

### 7.3 Monaco

Monaco 已经存在于 Editor App 的 Theia 依赖中，并且适合完整文件的源码编辑。
在每个 block 内创建 Monaco instance 会增加布局、焦点与生命周期管理工作。
将 Monaco 保留为完整源码模式，可以复用现有能力，也可以给高级用户提供标准的文本编辑入口。

## 8. 第一阶段的功能范围

第一阶段实现以下内容：

1. `.md` 与 `.markdown` 文件默认进入新的 Markdown editor tab。
2. 支持 CommonMark、GFM 与 YAML frontmatter。
3. 默认显示完整渲染结果。
4. 支持点击顶层 block 后展开 CodeMirror 源码编辑器。
5. 支持输入期间的实时渲染。
6. 支持文档级 undo、redo、dirty 状态与保存。
7. 支持亮色主题、暗色主题与基础响应式布局。
8. 支持“打开 Markdown 源码”命令。
9. 支持键盘进入、离开和切换 block。

后续阶段可以继续加入以下能力：

1. block 级 AI 操作菜单。
2. block 级批注与变更引用。
3. Wiki link、callout、数学公式与 Mermaid。
4. 图片粘贴与 workspace 资源路径处理。
5. 文档大纲与 block 拖动排序。
6. 文档级搜索与替换。

## 9. 第一阶段的验收结果

1. 用户打开 Markdown 文件后，可以直接阅读排版后的文档。
2. 用户点击任意顶层 block 后，可以看到该 block 在原文件中的 Markdown 源码。
3. 用户修改源码时，对应的渲染内容在当前输入过程中更新。
4. 用户未编辑的文档区间保持原有字符内容。
5. 用户在 block 之间切换后，文档级撤销与重做仍然连续工作。
6. 用户保存、关闭、重新打开文件后，文档内容保持一致。
7. 用户可以通过命令进入完整 Markdown 源码模式。
8. 用户可以使用键盘完成 block 的进入、编辑、保存与退出。

## 10. 实施顺序

### 阶段一：Theia 文档容器

建立 `packages/markdown-editor`，完成 open handler、widget factory、resource model、saveable 与基础样式。
这一阶段的结果是 `.md` 文件进入独立的 editor tab，并且可以读取与保存原始文本。

### 阶段二：解析与渲染

接入 unified pipeline，建立 block index，并渲染 CommonMark、GFM 与 frontmatter。
这一阶段的结果是完整文档可以按顶层 block 呈现，并且每个 block 都能定位回源码区间。

### 阶段三：段落源码编辑

接入单个 CodeMirror instance，完成 block 展开、源码区间替换、实时渲染、焦点与文档级 history。
这一阶段的结果是需求中的主要编辑交互可以使用。

### 阶段四：视觉与可访问性

完成 Editor App 主题适配、阅读排版、block hover、键盘操作与焦点样式。
这一阶段的结果是编辑器具备接近 Obsidian 阅读体验的视觉质量，并且交互与 Editor App 保持一致。

### 阶段五：Markdown 边界行为

处理 reference definition、footnote、嵌套列表、HTML block、空行拆分、外部文件变化与完整源码模式切换。
这一阶段的结果是常见的 Markdown 文档结构在段落编辑中保持正确。

## 11. 官方资料

- [CodeMirror System Guide](https://codemirror.net/docs/guide/)
- [CodeMirror Core Extensions](https://codemirror.net/docs/extensions/)
- [unist specification](https://github.com/syntax-tree/unist)
- [remark](https://github.com/remarkjs/remark)
- [remark-rehype](https://github.com/remarkjs/remark-rehype)
- [react-markdown architecture and components](https://github.com/remarkjs/react-markdown)
- [Milkdown Architecture Overview](https://milkdown.dev/docs/guide/architecture-overview)
- [Milkdown Getting Started](https://milkdown.dev/docs/guide/getting-started)
- [Tiptap Markdown API](https://tiptap.dev/docs/editor/markdown/api/editor)
- [Tiptap Markdown changelog](https://tiptap.dev/docs/resources/changelog/markdown)
- [Theia Widgets](https://theia-ide.org/docs/widgets/)
- [Theia Services and Contributions](https://theia-ide.org/docs/services_and_contributions/)

