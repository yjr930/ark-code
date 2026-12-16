# Ark Code Editor 最终形态设计（VSC 移除前提）

状态：已实现。Editor 是唯一的 shell 应用，VSC 入口与模式已删除。D1 删除 18 个直接依赖。2026-12-16 起本地 plugin-ext 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），其余模块继续传递加载，见 6.4 节。

日期：2026-11-16

前提：VSC 只在过渡期存在，最终版本删除 VSC；最终产品保留 app-bar，Editor 成为仅有的编辑器工作台。

相关文档：`docs/design/editor-app-split.md`（VSC 长期保留前提下的备选方案）、`research/editor-only-feasibility-2026-11-15.md`（Editor-only 可行性验证）

## 0. 结论

- 推荐方案 D：在当前主应用内做原地改造，把新 Editor 做成主工作台模式，VSC 作为过渡期的完整功能模式保留，最终删除。
- 方案 D 不使用 iframe 与第二后端；当前主应用的前端与后端继续使用。
- 过渡期同时存在 VSC 与 Editor 两个 shell 应用入口；Editor 为默认入口，VSC 为临时入口。过渡期已结束，VSC 入口于 2026-11-15 删除。
- 最终版本只保留 Editor 一个 shell 应用；app-bar 保留 Agent、Editor、Terminal、Browser 四个应用（当前已按此结构运行）。
- Editor 保留语言服务与显示扩展，Markdown 编辑与预览继续可用，`Ctrl+P` 与 `Ctrl+Shift+F` 保留。
- Editor 不显示非编辑器界面。
- 语言与显示扩展采用内置扩展集；最终版本移除扩展市场与用户扩展安装入口。
- 依赖裁剪分两档：D1 保留 `@theia/plugin-ext`，接受它的传递依赖，完成功能裁剪。D2 改为自建语言与显示层，完成依赖裁剪。首版推荐 D1。2026-12-16 的本地 plugin-ext 更新见 6.4 节。

## 1. 为什么修改前一版方案

前一版方案 B 以 VSC 长期保留为前提，把新 Editor 做成独立的 Theia 前端与后端，再由 app-bar 通过 iframe 承载。

在最终版本删除 VSC 的前提下，方案 B 会带来三个问题：

- 最终要保留的 Editor 反而是 iframe 中的次要应用，VSC 占据主 shell；删除 VSC 后还要把 Editor 迁移成主 shell。
- 过渡期需要维护第二套前端、第二套后端、端口管理、token、主题同步与工作区同步，这些工作只服务于临时共存。
- VSC 删除后，方案 B 的 iframe、第二后端与 `EditorBackendManager` 不再需要，形成一次性工程。

方案 D 把改造放在当前主应用内，Editor 从第一天就是主 shell 的应用；VSC 删除是代码删除，不需要迁移 Editor。

## 2. 最终形态

### 2.1 产品结构

```text
Ark Code（Electron，单前端、单后端）
├─ app-bar（窗口左侧 48 像素应用栏）
│   ├─ Agent（full 区域）
│   ├─ Editor（shell 区域，仅有的编辑器工作台）
│   ├─ Terminal（full 区域，app-bar 的终端应用）
│   └─ Browser（full 区域）
└─ Editor 工作台
    ├─ 顶部菜单栏（32 像素标题条带，右上角为窗口控件）
    ├─ 左侧 Explorer、Search 与 Source Control
    ├─ 主编辑器区域
    └─ 状态栏
```

- 最终只有一个 Theia 前端与一个 Theia 后端。
- Editor 是仅有的 shell 应用；Agent、Terminal、Browser 继续作为 full 区域应用。
- app-bar 的 Terminal 应用是独立应用；Editor 不包含 Theia 的底部终端面板。
- Editor 的左侧视图为 Explorer、Search 与 Source Control；没有右侧面板；没有底部面板。
- Editor 的活动栏是左面板标题行中的横向图标条，左侧依次为 Explorer、Search 与 Source Control 三个视图图标，右侧为设置图标；标题行不显示账户菜单图标、视图操作工具栏与附加视图菜单。
- 布局恢复之后，shell 补齐左侧默认视图：恢复的布局缺少哪个视图容器，shell 就按图标顺序（Explorer、Source Control 与 Search）创建并停靠对应的视图容器。
- 补齐后的视图容器使用 Theia 贡献里的 `defaultWidgetOptions` 排位（Explorer 为 100、Search 为 200、Source Control 为 300），因此图标顺序与手动打开视图时的顺序一致。
- 补齐动作不改变当前选中的视图，当前视图保持原样；左面板处于收起状态时，收起宽度按新增图标后的图标条重新计算。
- 左列由侧边栏内容占满，活动栏不占用左列，左列留作后续使用。
- Editor 的左侧视图容器只接受上述三个视图自带的视图部分；插件注册的视图不显示在左侧。
- Editor 的顶部保留菜单栏，菜单行同时是窗口的标题条带，高度为 32 像素；app-bar 位于窗口左侧，宽 48 像素，纵向排列四个应用按钮（Agent、Editor、Terminal、Browser）。
- 全区域应用隐藏菜单行，窗口顶部改用 32 像素高的标题条带；窗口控件（最小化、最大化、关闭）位于窗口右上角的标题条带内，Editor 与全区域应用共用同一套控件。
- Editor 的状态栏保留核心编辑器状态与分支条目；其他非编辑器条目隐藏。

### 2.2 功能边界

保留：

- Explorer 文件侧边栏。
- Source Control 视图：仓库列表、已暂存与未暂存的变更，以及 Git 命令与状态栏的分支条目。
- 编辑器主区域与标签页。
- 命令面板、快速打开、跨文件搜索。
- 偏好设置。
- Markdown 编辑与预览。
- 语言服务：
  - 补全。
  - 悬停。
  - 诊断。
  - 转到定义。
  - 查找引用。
  - 格式化。
  - 重命名。
  - 代码操作。
- CSV 与 XSL 显示扩展。
- `Ctrl+P` 与 `Ctrl+Shift+F`。

移除：

- Debug 与 Task。
- Theia 的 Terminal、Output 与 Console 面板。
- Problems 面板与 Outline 面板。
- Test 与 Notebook。
- VS Code 扩展市场与用户扩展安装入口。
- 用户自行安装的任意 VS Code 扩展。

### 2.3 语言与显示扩展

最终版本保留一个内置扩展集，随应用发布，用户不能安装、卸载或更新扩展。

- 语言类：
  - TypeScript 与 JavaScript。
  - JSON。
  - CSS。
  - HTML。
  - Markdown。
  - XML 与 XSL。
  - CSV。
- 显示类：CSV 表格查看与编辑、XSL 预览与转换结果。
- 扩展以 VSIX 或一等 Theia 扩展的形式随应用发布。
- 扩展集由产品维护，新增或更新扩展需要发版。
- VSC 的扩展市场在最终版本删除。

## 3. 过渡形态

本节记录过渡期的设计。2026-11-15 已按第 6 节删除 `VscApp`、`workbenchMode` 字段与模式切换代码，当前代码只有 Editor 布局。

### 3.1 两个 shell 应用

过渡期在 app-bar 中保留两个 shell 应用：

- `EditorApp`：新 Editor，默认入口，工作台模式为 `editor`。
- `VscApp`：原 Editor 改名，完整功能入口，工作台模式为 `vsc`。

- 两个应用都使用 `area: 'shell'`。
- `AppContribution` 增加 `workbenchMode` 字段，取值为 `vsc` 或 `editor`。
- `AppBarWidget` 默认启动 `editor`；`vsc` 作为临时入口显示，或通过设置隐藏。
- 过渡期结束后删除 `VscApp` 与 `vsc` 模式，app-bar 只保留 Editor。

### 3.2 共享前端与后端

- 过渡期只有一个前端与一个后端。
- VSC 与 Editor 共享插件宿主、语言服务、文件系统、工作区与偏好设置。
- Editor 模式可以使用 VSC 已安装的语言与显示扩展；非编辑器扩展的界面由菜单、命令与视图过滤隐藏。
- 过渡期不要求隔离插件集；最终版本通过内置扩展集与移除扩展市场完成统一。

### 3.3 布局与状态

- 两个模式共享同一个 `ApplicationShellWithAppBar`。
- 切到 Editor 模式时，隐藏右侧面板与底部面板，关闭 VSC 专用视图，恢复 Explorer 与编辑器布局。
- 切到 VSC 模式时，恢复完整工作台；VSC 的布局在过渡期允许重置，首版不做双布局恢复。
- Editor 模式使用独立的状态栏过滤、菜单过滤与命令过滤。
- Editor 模式启动后默认打开 Explorer，修正首次启动 Explorer 折叠。
- 如果产品不需要 VSC 过渡，可以跳过双模式，直接把当前 Editor 改造成 Editor 工作台；第 6 节的删除步骤与第 8 节的阶段 3 合并。

## 4. 方案 D 的实现结构

### 4.1 新增与修改的包

```text
app/packages/editor-app/
  src/browser/
    editor-app-frontend-module.ts
    editor-app.ts
    editor-mode-contribution.ts
  src/common/
    editor-mode.ts
  package.json

app/packages/app-bar/
  src/browser/
    builtin-apps.ts            # 原 EditorApp 改为 VscApp
    app-bar-widget.tsx         # 默认启动 editor
    app-bar-contribution.ts    # 增加 workbenchMode
    application-shell-with-app-bar.ts  # 应用工作台模式
    workbench-mode-service.ts  # 模式状态
    editor-mode-command-registry.ts
    editor-mode-menu-filter.ts
    editor-mode-status-bar.ts
```

- `@arkcode/editor-app` 负责 Editor 入口；模式判定、过滤规则与 shell 调整放在 `@arkcode/app-bar`。
- `@arkcode/app-bar` 负责 app-bar 与 shell 的模式切换；不包含 Editor 业务。
- 首版实际文件：`app-bar/src/common/workbench-mode.ts`（过滤规则）、`app-bar/src/browser/workbench-mode-service.ts`（模式状态）、`app-bar/src/browser/editor-mode-command-registry.ts`（命令过滤）、`app-bar/src/browser/editor-mode-menu-bar-factory.ts`（菜单过滤）、`app-bar/src/browser/app-layout-contribution.ts`（菜单栏安装与重建）、`app-bar/src/browser/application-shell-with-app-bar.ts`（布局应用）、`editor-app/src/browser/editor-app.ts`（Editor 入口）。
- `WorkbenchModeService` 放在 `@arkcode/app-bar`，避免 `editor-app` 与 `app-bar` 形成循环依赖。
- 命令、菜单与状态栏过滤属于 shell 行为，放在 `@arkcode/app-bar` 或共享的 `@arkcode/workbench`；`@arkcode/editor-app` 只注册 Editor 入口与默认布局。
- `app/package.json` 增加 `@arkcode/editor-app` 依赖与 `build:editor-app` 脚本；根 `build` 脚本调用它。
- 过渡期不新增独立 Theia 应用，不新增第二后端。

### 4.2 工作台模式服务

`WorkbenchModeService` 提供：

- `mode`：`vsc` 或 `editor`。
- `onDidChangeMode`：模式切换事件。
- `isCommandBlocked(commandId)`：命令过滤判断。
- `isViewBlocked(viewId)`：视图过滤判断。
- `isViewPartBlocked(viewId)`：视图部分过滤判断；插件视图与屏蔽视图的视图部分都不加入左侧视图容器。

`ApplicationShellWithAppBar` 监听 app-bar 当前应用变化：

- 当前应用为 `EditorApp` 时，设置 `editor` 模式。
- 当前应用为 `VscApp` 时，设置 `vsc` 模式。
- 模式变化时刷新菜单、命令面板、状态栏与面板可见性。

### 4.3 Editor 模式布局

- 隐藏右侧面板容器与底部面板：`rightPanelHandler.container.setHidden(true)`、`bottomPanel.setHidden(true)`。
- 右侧面板内的视图组件从 DockPanel 移除并记入 `removedRightViews`；切到 VSC 模式时按原顺序放回。
- 左侧活动栏移入左面板标题行，成为横向图标条，只保留 Explorer、Search 与 Source Control 三个视图的图标：其余标签由 CSS 隐藏，账户菜单图标与视图操作工具栏在标题行隐藏，设置图标位于标题行右端。
- 保留主编辑器区域与状态栏。
- 顶部菜单栏保留；菜单项按模式过滤，空菜单整项移除。
- 布局恢复会重新展开面板，`refreshWorkbenchMode()` 在 `onDidInitializeLayout` 之后再次应用模式。
- `refreshEditorLayout()` 再次应用 Editor 布局之后调用 `ensureDefaultLeftViews()`：该方法按 `EDITOR_DEFAULT_LEFT_VIEWS` 的顺序遍历 Explorer、Search 与 Source Control，跳过左面板已持有的视图容器，其余容器通过 `WidgetManager.getOrCreateWidget` 创建，并按 `AbstractViewContribution.openView` 的同一路径停靠到左侧区域（`shell.addWidget(widget, { area: 'left', rank })`）。
- 补齐期间保持当前选中视图：停靠不传激活选项，也不调用 `activateWidget`；左面板的收起宽度在补齐结束后重新计算。
- 已存储的布局缺少 `scm-view-container` 时，`restoreLayout()` 返回真值且 `createDefaultLayout()` 不运行，活动栏不会因为该容器缺失而无法显示 Source Control 图标；该场景由 `ensureDefaultLeftViews()` 补齐。

### 4.4 菜单、命令与状态栏

- 命令过滤继承 `CommandRegistry`，覆盖 `isVisible`、`isEnabled` 与 `executeCommand`；命令面板、菜单项与快捷键都读取同一份可见性结果。
- 菜单过滤继承 `BrowserMainMenuFactory`：`fillMenuBar` 用 `CompoundMenuNode.isEmpty` 判断顶层菜单是否还有可见项，没有可见项的菜单整项不加入菜单栏（首版实现见 `editor-mode-menu-bar-factory.ts`）。
- Electron 原生菜单仍由 `ElectronMainMenuFactory` 生成，未套用过滤规则；窗口不显示原生菜单栏，可见菜单来自上面的 Lumino 菜单栏。
- 状态栏使用阻断列表，Editor 模式下用 CSS 隐藏非编辑器条目的 DOM；条目本身保留，切回 VSC 模式立即可见。
- 过滤规则集中维护在 `workbench-mode.ts`；命令 id 同时覆盖 Theia 的 `feature:action` 与插件的 `feature.action` 两种写法。
- 快捷键仍然注册；执行时由命令过滤阻断。

### 4.5 默认布局

- Editor 模式首次启动时打开 Explorer。
- 主区域为空时显示欢迎页或空编辑器提示。
- 不打开 Problems、Outline、Terminal、Output 等视图。
- 不恢复 VSC 的底部与右侧面板布局。

## 5. 语言与显示扩展

### 5.1 过渡期

- 继续使用现有 `@theia/plugin-ext`、`@theia/plugin-ext-vscode` 与 `@theia/vsx-registry`。
- VSC 模式保留扩展市场与用户扩展安装能力。
- Editor 模式隐藏扩展市场与扩展管理命令，但可以使用已安装的语言与显示扩展。
- 非编辑器扩展的界面由视图、菜单与命令过滤隐藏。

### 5.2 最终版本 D1：保留 plugin-ext，内置扩展集

- 保留 `@theia/plugin-ext` 与 `@theia/plugin-ext-vscode`。
- 移除 `@theia/vsx-registry` 与 `@theia/plugin-dev`。
- 使用固定 VSIX 集，随应用发布。
- 最终版本使用独立的 `plugins` 目录；后端只部署该目录内的扩展，不读取 VSC 的用户扩展目录。
- Editor 界面只保留编辑器能力，plugin-ext 的传递模块继续加载，界面由过滤规则隐藏。
- 这是功能裁剪方案，D1 最初的依赖层仍包含 Git、Debug、Task、Terminal 等模块。
- 2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），见 6.4 节。

### 5.3 最终版本 D2：自建语言与显示层

- 移除 `@theia/plugin-ext`。
- 自建 TextMate grammar 注册、LSP 客户端、语言服务器管理与显示查看器。
- 现有 VS Code 语言与显示扩展需要移植或替换。
- 这是依赖裁剪方案，语言层预计 3 到 6 周，显示层另计。
- 只有在安装包体积或启动内存成为硬指标时启动。

### 5.4 CSV 与 XSL

- 如果现有 CSV 与 XSL 显示能力来自 VS Code 扩展，D1 直接把扩展加入内置扩展集。
- 如果来自 Theia 扩展，D1 把扩展加入应用依赖。
- 如果现有扩展在 Theia 不兼容，按换版本、移植、自建显示查看器的顺序处理。
- D2 下 CSV 与 XSL 需要一等 Theia 显示查看器。

实测结论（2026-11-15）：

- CSV 使用 `janisdd.vscode-edit-csv` 0.11.10（MIT），语法高亮、webview 表格、编辑与保存通过。
- XSL 使用内置 `vscode.xml` 1.108.2，`xsl` 高亮、打开、编辑与保存通过。
- XSL 转换预览没有可用扩展：`vscode.xml` 不含 XSLT 处理器，`redhat.vscode-xml` 0.31 为 pre-release、体积约 56 MB，暂未采用。该能力仍缺失。

## 6. VSC 移除步骤

删除已于 2026-11-15 完成。实际执行与设计顺序有两处差异：

- 先删除 `app/package.json` 的直接依赖，再删除 `VscApp` 与模式代码；过滤规则在删除依赖前已经生效，顺序调整不影响结果。
- `@theia/plugin-ext` 的 `dependencies` 原包含以下模块（`@theia/scm`、`@theia/debug`、`@theia/task`、`@theia/terminal`、`@theia/output`、`@theia/console`、`@theia/callhierarchy`、`@theia/typehierarchy` 与 `@theia/timeline`）。`ExtensionPackageCollector` 会递归收集依赖包，这些模块原随 plugin-ext 加载并安装。2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），其余模块继续随 plugin-ext 加载，界面与命令由过滤规则处理，详见 6.4 节。

### 6.1 删除顺序

1. 确认 Editor 模式覆盖日常编辑器场景，语言与显示扩展完成兼容性验证。
2. 将 Editor 设为默认入口，VSC 作为临时入口保留一个过渡版本。
3. 移除 Editor 模式中的 VSC 专用菜单、命令、视图与状态栏项。
4. 删除 `VscApp`、`vsc` 模式与模式切换代码。
5. 从直接依赖中删除以下包：
   - `@theia/vsx-registry`。
   - `@theia/plugin-dev`。
   - `@theia/scm`。
   - `@theia/debug`。
   - `@theia/task`。
   - `@theia/terminal`。
   - `@theia/output`。
   - `@theia/console`。
   - `@theia/test`。
   - `@theia/notebook`。
   - D1 仍保留 `@theia/plugin-ext` 的其余传递依赖。
6. 保留 `@theia/plugin-ext` 与内置扩展集，或按 D2 替换。
7. 清理 VSC 的布局、偏好与扩展入口，更新用户文档。

### 6.2 删除后的代码状态

- app-bar 只保留 Agent、Editor、Terminal、Browser。
- `AppContribution` 可以移除 `workbenchMode` 字段，或保留为固定 `editor`。
- `ApplicationShellWithAppBar` 可以简化：固定隐藏右侧与底部面板，固定使用 Editor 菜单与状态栏过滤。
- `WorkbenchModeService` 如果不再需要，删除；过滤规则保留为 Editor 的固定规则。
- Editor 的包成为主工作台包，不再有 VSC 分支。

### 6.3 用户迁移

- 在删除 VSC 前，盘点用户依赖的语言与显示扩展，加入内置扩展集。
- 通知用户扩展市场与任意扩展安装能力将移除。
- 用户设置与快捷键可以迁移；扩展专属设置是否继续生效取决于内置扩展集。
- VSC 的布局不迁移；Editor 使用新的默认布局。

### 6.4 依赖裁剪更新（2026-12-16）

- 本地 workspace 包 `packages/plugin-ext` 维护 `@theia/plugin-ext` 1.74.0，并从依赖与代码中移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`）。
- 插件 API 命名空间 `vscode.debug` 与 `vscode.tasks` 已移除。
- 已安装 `@theia` 包的数量从 51 降到 48，`src-gen` 不再收集已移除的模块。
- `@theia/plugin-ext-headless` 与 `@theia/plugin-ext-vscode` 通过 workspace link 解析 `@theia/plugin-ext`。
- `app/package.json` 的 `theiaPluginsExcludeIds` 排除以下扩展（`ms-vscode.js-debug`、`ms-vscode.js-debug-companion`、`ms-vscode.vscode-js-profile-table`、`vscode.debug-auto-launch`、`vscode.debug-server-ready`、`vscode.npm`、`vscode.grunt`、`vscode.gulp` 与 `vscode.jake`）。
- `scripts/patch-plugins.mjs` 在构建期间于插件下载之后运行，移除 TypeScript 语言功能扩展的任务提供者注册以及剩余的调试与任务清单声明。
- 升级 Theia 需要重新复制 plugin-ext 并重新应用这些修改。
- `@theia/terminal` 继续保留，因为 `@theia/plugin-ext`、`@theia/plugin-ext-headless` 与 `@theia/plugin-ext-vscode` 依赖它。
- Editor 的过滤清单继续覆盖其余非编辑器功能。

## 7. 与前一版方案 B 的对比

| 维度 | 方案 B（VSC 长期保留） | 方案 D（VSC 最终移除） |
|---|---|---|
| 最终主工作台 | VSC 主 shell，Editor 在 iframe | Editor 主 shell |
| 过渡期进程 | 两个前端、两个后端 | 一个前端、一个后端 |
| Editor 实现 | 独立 Theia 应用 | 当前应用内的 Editor 模式 |
| VSC 删除 | 需要把 Editor 迁成主 shell | 删除 VSC 模式与代码 |
| 语言与显示扩展 | 独立内置扩展集 | 过渡期共享现有插件宿主，最终内置扩展集 |
| 插件隔离 | 两个后端各自隔离 | 过渡期共享，最终统一 |
| 工作量 | 中到大 | 中 |
| 适用前提 | VSC 长期保留 | VSC 最终移除 |

方案 B 仍然适用于 VSC 需要长期保留、或者过渡期必须完全隔离插件集的场景；在最终删除 VSC 的前提下，方案 D 的最终结构更直接。

## 8. 实施计划

| 阶段 | 内容 | 产出 | 预计 |
|---|---|---|---|
| 0 | 在当前应用内做 Editor 模式原型：模式服务、隐藏右侧与底部、菜单与命令过滤、Explorer 默认打开 | 可切换的 Editor 模式 | 3 到 5 天 |
| 1 | Editor 设为默认入口；VSC 临时入口；状态栏过滤；布局重置；快捷键验证 | 过渡版本 | 4 到 6 天 |
| 2 | 语言与显示扩展验证；CSV 与 XSL；菜单与命令过滤补全；Preferences | 功能完整的 Editor 模式 | 5 到 8 天 |
| 3 | 移除 VSC 模式、VSC 专用依赖与扩展市场；清理代码与文档 | 最终版本 D1 | 4 到 6 天 |
| 4 | 打包、体积测量、原生模块重建、冒烟测试 | 可发布版本 | 3 到 5 天 |
| 合计 | | | 4 到 6 周 |

阶段 0、1、2、3 已于 2026-11-15 完成；阶段 4 的打包与体积测量尚未进行。阶段 2 的实测结论见 `devlog/2026-11-15-editor-app-language-extensions.md`：语言高亮、语言服务、CSV 表格与 Preferences 通过，XSL 转换预览缺失。

### 8.1 阶段 0 的验证项

- Editor 模式隐藏右侧与底部面板后，主编辑器区域正确扩展。
- 右侧与底部面板的边缘拖拽不会在 Editor 模式展开面板。
- 菜单、命令面板、快捷键与状态栏的过滤结果一致。
- Explorer 首次启动展开。
- `Ctrl+P`、`Ctrl+Shift+F`、保存、格式化与语言服务可用。
- 切回 VSC 模式后完整工作台可用。

### 8.2 阶段 1 的验证项

- Editor 默认启动。
- VSC 入口可见或按设置隐藏。
- 模式切换不丢失未保存编辑器。
- 状态栏只保留允许的条目。
- 主题与布局在模式切换后保持可用。

### 8.3 阶段 2 的验证项

- TypeScript、JavaScript、JSON、CSS、HTML、Markdown、XML、XSL 与 CSV 的语法高亮。
- 语言服务的补全、悬停、诊断、格式化与转到定义。
- CSV 与 XSL 显示扩展打开、编辑与保存。
- 诊断在编辑器内显示，Problems 面板不出现。
- 语言与显示设置出现在 Preferences。

### 8.4 阶段 3 的验证项

- VSC 入口删除后 Editor 仍可启动。
- 扩展市场与扩展管理命令消失。
- 内置扩展集正常工作。
- VSC 专用依赖从直接依赖中移除后构建通过。
- 打包后的应用启动、打开文件、保存与退出正常。

## 9. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| 模式过滤不完整，VSC 命令或视图泄漏到 Editor | 功能边界不清晰 | 集中维护过滤清单；逐项验证菜单、命令面板、快捷键、状态栏与活动栏 |
| 隐藏右侧与底部面板后布局残留空白或拖拽区域 | 界面异常 | 阶段 0 验证；禁用边缘拖拽；必要时调整 `TheiaSplitPanel` 尺寸 |
| 过渡期共享插件宿主，Editor 看到用户扩展 | 行为不一致 | 过渡期接受；最终移除扩展市场并使用内置扩展集 |
| VSC 删除后用户依赖的扩展不可用 | 用户流失 | 提前盘点语言与显示扩展；加入内置扩展集；发布迁移说明 |
| plugin-ext 的其余传递依赖使最终包体偏大 | 与轻量目标冲突 | D1 接受；阶段 4 测量；必要时启动 D2 |
| CSV 或 XSL 扩展在 Theia 不兼容 | 显示功能缺失 | 逐项验证；换版本、移植或自建 |
| 模式切换重置 VSC 布局 | 过渡期体验下降 | 过渡期接受；VSC 最终删除；文档说明 |
| 删除 VSC 时遗漏依赖或代码 | 构建或运行失败 | 按阶段 3 清单删除；构建与冒烟测试 |

## 10. 待确认问题

1. CSV 与 XSL 显示能力具体来自哪些 VS Code 扩展或 Theia 扩展？VSIX ID 与版本是什么？
   - 已确定：CSV 用 `janisdd.vscode-edit-csv` 0.11.10；XSL 用内置 `vscode.xml` 1.108.2；XSL 转换预览仍待选型。
2. 首批语言服务需要覆盖哪些语言？TypeScript、JavaScript、JSON、CSS、HTML、Markdown、XML、XSL 是否足够？
   - 已确定：内置扩展集覆盖上述语言，另含 YAML、Shell、SQL 等 76 种语言。
3. 最终版本采用 D1 还是 D2？D1 接受 plugin-ext 的传递依赖；D2 需要 3 到 6 周以上的语言层工作。
4. VSC 过渡期保留多久？通过设置隐藏还是直接显示入口？
5. 过渡期是否需要完全隔离插件集？如果需要，方案 D 的共享插件宿主不满足，需要回到方案 B 或增加插件过滤。
6. 最终 app-bar 是否确定保留 Agent、Editor、Terminal、Browser 四个应用？
7. app-bar 的 Terminal 应用保留，Editor 内的 Theia 终端面板移除，这个边界是否确认？
8. 安装包体积与启动内存是否有硬指标？

## 11. 结论

- 在 VSC 最终移除的前提下，推荐方案 D：在当前主应用内原地改造，Editor 成为主工作台模式，VSC 作为过渡模式，最终删除。
- 方案 D 不需要 iframe、第二前端或第二后端；过渡期成本低，最终结构直接。
- 语言与显示扩展在过渡期共享现有插件宿主，最终统一为内置扩展集。
- 首版采用 D1，保留 `@theia/plugin-ext` 与内置扩展集。2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`）。如果包体或内存成为硬指标，再启动 D2。
- 先完成阶段 0 的原型验证，再进入过渡版本与 VSC 删除。
