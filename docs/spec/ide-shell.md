# IDE 外壳

本文记录桌面 IDE 外壳的结构、三个应用的组织方式以及编辑器、Markdown、主题与插件相关的关联。代码位置以 `app/packages/` 为基准。

## 应用切换模型

IDE 有三个应用，分别是 Editor、Agent 与 Terminal。应用通过 `packages/app-bar/src/browser/app-bar-contribution.ts` 定义的 `AppContribution` 接口接入，`AppBarWidget` 从 `ContributionProvider<AppContribution>` 渲染应用切换按钮。

| 应用 | 实现 | id | order | area |
| --- | --- | --- | --- | --- |
| Editor | `packages/editor-app/src/browser/editor-app.ts` | `editor` | 20 | `shell` |
| Agent | `packages/agents/src/electron-browser/agents-app-v2.tsx` | `agents` | 10 | `full` |
| Terminal | `packages/agents/src/electron-browser/terminal-app.tsx` | `terminal` | 30 | `full` |

`area` 区分应用占用整个工作区还是只占用工作台外壳区域。Agent 与 Terminal 覆盖工作区，Editor 保留工作台的外壳区域供资源管理器与搜索使用。

`ApplicationShellWithAppBar` 替换了 Theia 的 `ApplicationShell`，负责在切换应用时保留工作区栏与导航状态。`NavigationHistoryService` 记录各应用的导航状态，Agent 与 Editor 都向该服务写入状态，`NavigationHistoryContribution` 提供前进与后退入口。

Editor 的导航记录以主编辑区域的当前标签页为目标。文件标签页记录资源 URI 与文本编辑器的视图状态，视图状态包含光标、选区与滚动位置。图片预览与 Markdown 编辑器按资源 URI 记录，设置页等非文件控件按控件标识记录。切换标签页时追加一条记录。关闭当前标签页时把接管显示位置的标签页追加为一条记录，因此紧接着的后退会重新打开刚关闭的文件并恢复光标位置。关闭最后一个标签页时追加一条空编辑器记录。同一文件内的跨行光标移动按 1 秒窗口合并，同一行内的光标移动、输入引起的位移与滚动位置更新当前记录。布局初始化完成前跳过记录，初始化完成后把恢复的活动标签页写入当前记录。恢复记录时优先激活已存在的标签页，标签页已关闭时重新打开文件并应用视图状态，文件不存在时跳过该记录并提示一次。鼠标侧键与 Theia 的 Go Back 与 Go Forward 命令都调用这条统一历史。

设计理由。Agent 与 Terminal 需要独占整个工作区，同时保留工作区切换能力，因此外壳采用应用切换条加常驻工作区栏的结构。应用切换保留会话与页面状态，状态存储位于 React 组件树之外，见 `packages/agents/src/electron-browser/agents-app-v2.tsx` 中的 `AgentsShellSession`。

## 标题栏、菜单与窗口

`packages/app-bar/src/browser/title-bar-menu-registry.ts` 维护标题栏菜单，`ArkGlobalMenusContribution` 注册全局菜单项。`EditorModeCommandRegistry` 替换 Theia 的 `CommandRegistry`，让菜单、命令面板与快捷键读取后端命令可见性。

Electron 侧的模块分布如下。

- 主进程模块 `packages/app-bar/src/electron-main/app-bar-electron-main-module.ts` 按平台替换主应用与窗口实现。macOS 隐藏原生标题栏，让应用条占据标题栏位置。Windows 与 Linux 保留 Theia 的自定义标题栏。
- 电子前端模块 `packages/app-bar/src/electron-browser/app-bar-electron-frontend-module.ts` 替换原生上下文菜单渲染器，使所有菜单共用同一外观，并注册 macOS 应用菜单工厂。
- 预加载脚本 `packages/app-bar/src/electron-browser/workspace-preload.ts` 为本地页面暴露工作区页面接口与性能指标接口。

`WorkspaceElectronWindow` 与 `WorkspaceSessionStore` 管理工作区页面与窗口状态。IDE 更新入口的后端服务位于 `packages/app-bar/src/node/ide-update-backend-service.ts`，前端对话框位于 `packages/app-bar/src/browser/ark-about-dialog.ts`。

`ark-about-dialog.ts` 中的 About 对话框包含内置的 Ark Code 分区，其他包通过 `ark-about-tab.ts` 的 `ArkAboutTabContribution` 贡献分区，对话框按 `order` 排序并惰性挂载分区的 React 内容。`packages/agents` 通过 `agent-service-about-tab.tsx` 贡献 `Agent Service` 分区。

## 状态栏资源指标

状态栏最右侧的资源读数按固定间隔轮询，显示当前分组的 CPU 百分比与内存大小。条目可以点击，点击后在 IDE 进程树与 agent-service 进程树之间切换，所选分组保存在 `localStorage`。悬浮提示列出两个分组的 CPU、内存与进程数，并标出当前显示的分组。渲染侧实现在 `packages/app-bar/src/browser/ark-status-bar-contribution.ts`，协议定义位于 `packages/app-bar/src/common/ide-metrics.ts`。

读数由 Electron 主进程计算，渲染进程通过预加载脚本暴露的 `window.arkIdeMetrics` 取得结果。`packages/app-bar/src/electron-main/process-metrics.ts` 读取主机进程表，`packages/app-bar/src/electron-main/ide-metrics-contribution.ts` 按父子关系聚合进程树并计算 CPU 与内存。IDE 分组包含主进程及其全部后代，例如渲染进程、GPU 进程、network utility 进程、Theia 后端、插件宿主与语言服务。agent-service 分组取命令行匹配 `agent-service` 下 `dist/index.js` 的进程及其后代，包含 MCP 子进程。CPU 由相邻两次采样的累计 CPU 时间差计算，进程表不可用时回退到 Electron 自身报告的进程数据。

设计理由。Electron 的 `app.getAppMetrics()` 只报告 Electron 自己启动的进程，以 `ELECTRON_RUN_AS_NODE` 启动的 Theia 后端与插件宿主、语言服务，以及独立运行的 agent-service 都不在其中，只累加该接口会漏掉接近一半的占用。条目同时提供纯文本的 `accessibilityInformation`，因为 Theia 状态栏在缺少该字段时会把状态栏文字与 tooltip 对象拼接成 aria-label。

## Editor 应用

`packages/editor-app/src/browser/editor-app-frontend-module.ts` 绑定 Editor 应用及其配套服务。

- `EditorApp` 声明应用入口，工作台左侧只保留 Explorer 与 Search，不显示右侧与底部面板。
- Explorer 由 `explorer/` 下的组件定制，包含内联重命名、批量删除确认与移除 git 装饰。相关绑定在 `editor-app-frontend-module.ts` 中替换 Theia 的默认实现。
- 标签栏由 `ArkTabBarRenderer` 与 `ArkTabBarToolbarRegistry` 定制。`TabIconActionContribution` 与 `TabBarToolbarItemFilter` 是对外扩展点，`markdown-editor` 通过这些扩展点向 Markdown 标签加入切换与工具栏项。
- 图片预览由 `ImagePreviewOpenHandler`、预览组件与后端端点组成。后端 `packages/editor-app/src/node/image-preview-endpoint.ts` 提供 `/arkcode-image` 端点，Markdown 编辑器复用该端点的 URL 生成函数。
- `QuickInputPasteContribution` 处理快速输入框的粘贴。代码注释说明核心的捕获阶段快捷键会截获粘贴事件，因此这里注册透传的快捷键与粘贴处理器。

## Markdown 编辑器

`packages/markdown-editor` 打开 `.md` 与 `.markdown` 文件，OpenHandler 优先级为 500。

结构由三个部分组成。

1. `MarkdownDocumentModel` 保存源文本、解析后的块、当前编辑块与保存状态。
2. `MarkdownEditorWidget` 渲染文档，渲染块使用 `react-markdown` 与 remark 插件，单个块进入编辑状态时切换为 CodeMirror 编辑区。
3. `MarkdownViewSwitcher` 在渲染视图与 Theia 源码编辑器之间切换。

块解析使用 `unified` 与 `remark-parse`、`remark-gfm`、`remark-frontmatter`，Mermaid 图表由 `markdown-mermaid.tsx` 渲染，文档内查找与替换由 `markdown-find-contribution.ts` 与 `markdown-find.ts` 实现。偏好项在 `markdown-width.ts` 与 `markdown-line-breaks.ts` 中声明。

设计理由。这样可以在保留 Markdown 源文本的同时提供近似阅读器的排版，单块编辑让源码修改与渲染结果保持同步。选型依据见 [调研文档](../research/markdown-editor-selection.md)。

## 主题与调色板

颜色来源分为调色板与工作台主题两层。

- `packages/palette/src/index.ts` 定义颜色角色与五套调色板，并通过 `scripts/generate-palette-css.mjs` 生成 Agents 与 Web 使用的 CSS 变量。
- `packages/ide-themes` 读取调色板生成工作台主题与语法主题。主题注册、内置主题移除与 `data-arkcode-palette` 属性写入位于 `src/browser/ide-themes-frontend-module.ts`。
- 自定义调色盘保存在偏好 `arkcode.theme.customPalettes`，`custom-palette.ts` 为每套自定义调色盘注册独立主题，`palette-resolution.ts` 按主题 id、偏好映射与主题类型解析调色板。
- Theme Designer 位于 `theme-designer-window.ts`，界面分组的名称与角色说明在 `palette-role-info.ts`。

设计理由。VS Code 颜色键缺少 Agents 会话卡片、运行卡片与工具卡片所需的角色，因此由调色板补齐这些角色，并把调色板颜色映射为工作台颜色键，让工作台与 Agents 界面显示同一套颜色。见 `packages/ide-themes/src/browser/themes.ts` 与 `packages/ide-themes/src/browser/ide-themes-frontend-module.ts` 中的注释。

## 插件层

`packages/plugin-ext` 是本地维护的 `@theia/plugin-ext` 1.74.0 副本。该目录保存移除了 debug、task 与 console 模块后的预编译产物与资源，`node_modules/@theia/plugin-ext` 指向该工作区包。升级 Theia 时需要按原流程重新复制并再次移除这些模块。相关理由见归档设计文档 [editor-app-final.md](../archive/design/editor-app-final.md) 与 `packages/plugin-ext/README.md`。

根目录的 `theiaPluginsExcludeIds` 记录不随 IDE 分发的插件清单，`scripts/prune-plugins.mjs` 依据该清单清理插件目录。

## 构建与快照的关系

`lib/` 存放 Theia 构建产物与 Web UI 构建产物。开发启动器创建快照时复制 `app/lib` 与 `app/package.json`，并让快照的 `node_modules` 指向 `app/node_modules`。`packages/*` 的构建产物不进入快照，因此只改动 `app/lib` 产物的改动需要重建快照，只改动 `packages/*` 的改动只需构建对应包。详细流程见 [release-and-update.md](release-and-update.md) 与 [项目管理规范](../standard/README.md)。
