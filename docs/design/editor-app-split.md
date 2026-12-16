# Ark Code Editor 与 VSC 拆分设计（草案）

状态：历史草案。2026-11-16 起，最终版本改为移除 VSC；当前设计见 `editor-app-final.md`。本文件保留作为 VSC 长期保留前提下的备选方案。

日期：2026-11-16

范围：`app` 仓库，Eclipse Theia 1.74.0，Electron target

相关文档：`research/editor-only-feasibility-2026-11-15.md`（Editor-only 可行性验证）、`docs/design/agents-migration.md`（app-bar 与 app 集成的先例）

## 0. 摘要

- 当前 Editor app 改名为 VSC，保留完整 Theia 工作台、VS Code 插件宿主、扩展市场、Git、Debug、Task、Terminal 等能力。
- 新增 Editor app，作为独立 Theia 前端与后端，代码位于 `app/apps/editor`；app-bar 通过 iframe 承载该应用，全局 app-bar 保留。
- Editor 的功能范围包括以下内容：
  - Explorer 文件侧边栏。
  - 编辑器主区域与标签页。
  - 状态栏与命令面板。
  - 快速打开与跨文件搜索。
  - 偏好设置。
  - Markdown 编辑与预览。
  - 语言服务。
  - CSV 与 XSL 等显示扩展。
- Editor 不提供以下内容：
  - Git、SCM、Debug 与 Task。
  - Terminal、Output 与 Console。
  - Test 与 Notebook。
  - Problems 面板与 Outline 面板。
  - VS Code 扩展市场、扩展安装与扩展更新。
- 语言服务与显示扩展采用“内置扩展集”：Editor 后端保留 `@theia/plugin-ext` 与 `@theia/plugin-ext-vscode`，部署一组随应用发布的 VSIX；Editor 前端不包含 `@theia/vsx-registry`，用户不能在 Editor 内安装扩展。
- 关键取舍：`@theia/plugin-ext` 会传递引入以下前端模块（AI、bulk-edit、callhierarchy、debug、notebook、output、scm、task、terminal、test、timeline 与 typehierarchy）。Editor 的裁剪发生在界面与命令层。2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），其余模块仍随 plugin-ext 加载，见 8.1 节。
- 推荐路线：先实施方案 B，即独立 Editor 应用加内置扩展集，保留现有语言与显示扩展能力；方案 C 的自建语言与显示层作为后续独立项目。

## 1. 目标与边界

### 1.1 产品目标

- app-bar 的应用顺序为 Agent → VSC → Editor → Terminal → Browser。
- VSC 承接现有 Editor 的全部能力，定位完整 IDE。
- Editor 定位轻量文件编辑器，承担日常查看、编辑、搜索与语言服务。
- Editor 使用标准 Theia 工作台，工作台组件沿用 Theia 现有实现。
- Editor 保留 Markdown 编辑与预览。
- Editor 保留以下语言服务：
  - 补全。
  - 悬停。
  - 诊断。
  - 转到定义。
  - 查找引用。
  - 格式化。
  - 重命名。
  - 代码操作。
- Editor 保留 CSV 与 XSL 等显示扩展。
- Editor 保留 `Ctrl+P` 快速打开与 `Ctrl+Shift+F` 跨文件搜索。
- Problems 与 Outline 面板不显示；诊断在编辑器内显示，相关设置保留。

### 1.2 不包含的内容

- 源码与运行：Git、SCM、Debug 与 Task。
- 终端与输出：Terminal、Output 与 Console。
- 测试与笔记：Test 与 Notebook。
- 面板：Problems 面板与 Outline 面板。
- 扩展管理：VS Code 扩展市场、扩展安装、扩展卸载与扩展更新界面。
- 扩展来源：用户自行安装的任意 VS Code 扩展。
- 发布：独立的发布仓库、独立版本号与独立安装包。

### 1.3 关键约束

- Theia 1.74.0 的前端扩展集合由 `theiaExtensions` 递归收集。应用依赖 `@theia/plugin-ext` 后，无法只通过 `package.json` 排除它的传递依赖。2026-12-16 起本地 `packages/plugin-ext` 修改依赖声明，见 8.1 节。
- CSV 与 XSL 扩展如果是 VS Code 扩展，必须保留插件宿主；如果去掉插件宿主，需要移植为一等 Theia 扩展或自建显示层。
- Editor 的 iframe 前端运行在浏览器 target；原生 Electron 菜单与原生文件对话框不能直接使用。
- Editor 与 VSC 是两个独立前端与两个独立后端；未保存状态、布局与偏好需要分别管理。
- Editor 不作为独立 npm workspace，不单独发布；`app/apps/editor` 是 app 仓库内的第二个应用目录，构建由仓库根目录的脚本统一驱动。

## 2. 与已确认答复的对应关系

| 答复 | 设计对应 |
|---|---|
| 0：当前 Editor 改名 VSC，新建 Editor 承接预期功能 | 原 `EditorApp` 改为 `VscApp`；新增 `EditorApp`，代码位于 `app/apps/editor` 与 `app/packages/editor-app` |
| 1：语言服务、CSV、XSL 显示扩展希望保留 | Editor 采用内置扩展集，保留 `@theia/plugin-ext` 与 `@theia/plugin-ext-vscode`，随应用发布固定 VSIX |
| 2：需要语法高亮，且需要扩展提供的语言服务 | 语言扩展同时提供 TextMate grammar 与 LSP 客户端；Editor 内置扩展集负责语法高亮与语言服务 |
| 3：保留 app-bar 与 Markdown 渲染 | 全局 app-bar 保留；Editor 通过 iframe 承载；包含 `@arkcode/markdown-editor` 与 `@theia/editor-preview` |
| 4：需要 `Ctrl+P` 与 `Ctrl+Shift+F` | 包含 `@theia/file-search` 与 `@theia/search-in-workspace`，保留 Theia 默认快捷键 |
| 5：Problems 与 Outline 完全不需要，但诊断与设置要保留 | Editor 外壳不创建 bottom 与 right 区域；保留 `ProblemManager` 与 Monaco marker；隐藏 Problems 状态栏项、菜单项与快捷键 |
| 6：不做第二个 workspace，不做独立仓库 | Editor 作为 app 仓库内的第二个应用目录，不加入 npm workspaces，不单独发布 |

## 3. 核心取舍

语言服务与显示扩展是本次拆分的主要约束。

- 保留 `@theia/plugin-ext` 可以复用现有 VS Code 语言扩展与自定义编辑器扩展，语言服务、CSV 与 XSL 显示能力可以直接继承。
- 去掉 `@theia/plugin-ext` 可以得到更小的依赖集合，但现有 VS Code 扩展不能运行；需要自建 TextMate grammar 注册、LSP 客户端、语言服务器管理与显示查看器。
- Theia 1.74.0 没有独立的“只含语言服务”的插件宿主包。上游 `@theia/plugin-ext` 的前端模块依赖以下包（debug、terminal、task、scm、output、notebook 与 test）。2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），见 8.1 节。

因此本设计把拆分分为两个层次：

1. 功能裁剪：Editor 的界面、菜单、命令与状态栏只保留编辑器能力。
2. 依赖裁剪：Editor 的安装包与运行时依赖只保留编辑器模块。

方案 B 完成功能裁剪，并保留语言与显示扩展；依赖裁剪留给方案 C。

## 4. 方案比较

| 方案 | 做法 | 语言与显示扩展 | 依赖裁剪 | 工作量 | 结论 |
|---|---|---|---|---|---|
| A | 在现有前端增加 Editor 工作台模式，两个 app 共用一个前端与一个插件宿主 | 共享 VSC 的用户扩展 | 否 | 小 | 备选 |
| B | 独立 Editor 前端与后端，app-bar 通过 iframe 承载，保留 plugin-ext，使用内置扩展集 | 支持 VS Code 语言与显示扩展 | 界面裁剪，依赖不裁剪 | 中 | 推荐 |
| C | 独立 Editor 前端与后端，自建 TextMate、LSP 与显示层，不使用 plugin-ext | 只支持自建扩展清单 | 是 | 大 | 后续 |

### 4.1 方案 A 的适用条件

- 只需要界面上的轻量 Editor，不要求独立应用与独立插件集。
- 可以接受 Editor 模式看到 VSC 已安装的用户扩展。
- 可以接受隐藏 Git、Debug、Task、Terminal 等界面时使用较多过滤逻辑。
- 希望用 1 到 2 周完成第一版。

### 4.2 方案 B 的适用条件

- 需要独立 Editor 应用与独立插件集。
- 需要保留现有 VS Code 语言与显示扩展。
- 可以接受 Editor 依赖集合包含 plugin-ext 的其余传递依赖。
- 可以接受 iframe 与第二后端带来的集成工作。

### 4.3 方案 C 的适用条件

- 安装包体积与启动内存是硬指标。
- 不允许加载 VS Code 插件宿主。
- 可以接受现有 VS Code 语言与显示扩展需要移植或替换。
- 可以接受 3 到 6 周的开发周期。

## 5. 推荐架构（方案 B）

### 5.1 进程与窗口结构

```text
Electron main
├─ VSC backend（现有主后端）
│   └─ VSC frontend（现有 Theia 工作台，改名）
├─ Editor backend（新增，首次打开 Editor 时启动）
│   └─ Editor frontend（新 Theia 工作台，通过 localhost 提供）
└─ Renderer
    └─ App bar（现有）
        ├─ VSC：shell 区域，显示 VSC frontend
        └─ Editor：full 区域，显示 iframe，iframe 加载 Editor frontend
```

- VSC 后端保持现有主后端，继续承载 VSC 前端、插件市场与现有能力。
- Editor 后端是第二个 Node 后端，首次激活 Editor 时启动，监听 `127.0.0.1` 的空闲端口。
- Editor 后端提供 Editor 前端静态文件与 Theia RPC 服务。
- Editor 前端在 iframe 中运行，全局 app-bar 位于 iframe 外。
- Editor 后端在应用退出时停止；切换到 VSC 时保持运行，以保留未保存状态。

### 5.2 采用第二后端的理由

- 独立插件集：Editor 后端只部署内置扩展集；VSC 后端保留完整扩展市场与用户扩展。
- 独立布局与偏好：Editor 的布局恢复、快捷键与设置不受 VSC 影响。
- 独立故障域：Editor 后端崩溃不影响 VSC 主工作台。
- 独立工作区：Editor 可以使用与 VSC 相同的工作区，也可以打开其他文件夹。
- 代价：多一个 Node 进程、一个端口与一套后端依赖；打包需要包含 Editor 后端产物。

### 5.3 工作区、主题与状态同步

- 工作区同步：首次打开 Editor 时，使用 VSC 当前工作区路径启动 Editor 后端；VSC 切换工作区时，父窗口通过 `postMessage` 通知 iframe，Editor 前端调用 `WorkspaceService.open` 打开同一路径。
- 反向同步：首版不做 Editor 到 VSC 的工作区同步；在 Editor 中打开其他文件夹只影响 Editor。后续可增加“在 VSC 中打开当前工作区”命令。
- 主题同步：父窗口把当前主题 ID 通过 `postMessage` 发给 iframe；Editor 前端调用 `ThemeService.setCurrentTheme`。
- 未保存状态：iframe 保持挂载；切换 app 只改变可见性，不卸载 iframe；Editor 后端保持运行。
- 文件冲突：两个 app 同时编辑同一文件时，依赖文件系统 watcher 提示外部修改；保存冲突由用户处理。首版不合并两个 app 的撤销栈与脏状态。

### 5.4 app-bar 变更

- `VscApp`：`id` 为 `vsc`，`label` 为 `VSC`，`area` 为 `shell`，`order` 为 20；由原 `EditorApp` 改名。
- `EditorApp`：`id` 为 `editor`，`label` 为 `Editor`，`area` 为 `full`，`order` 为 25；`render()` 返回 `EditorFrame`。
- 建议顺序：Agent 为 10、VSC 为 20、Editor 为 25、Terminal 为 30、Browser 为 40。
- 启动应用：默认 VSC，保持现有启动行为；Editor 后端按需启动。若希望默认 Editor，改为偏好项，首版不实现。
- `AppHostWidget`：Editor iframe 常驻；其他 full app 维持现有挂载方式；Editor 隐藏时使用 `display: none`，不卸载 iframe。
- `EditorFrame`：调用 `EditorBackendService.ensureStarted(workspace)` 获取 URL；显示加载状态与错误状态；`onLoad` 后隐藏加载层；监听父窗口消息。

### 5.5 Electron 主进程

新增 `EditorBackendManager`，放在 `app/packages/editor-app/src/electron-main`。

- `ensureStarted(workspaceUri)`：选择空闲端口，启动 Editor 后端，传入工作区、端口与 token；轮询健康检查直到 ready；缓存 URL。
- `stop()`：应用退出时发送终止信号，等待进程退出；超时后结束进程并记录日志。
- 日志：写入 `<userData>/logs/editor-backend.log`。
- IPC：提供 `ensure-started`、`get-url`、`stop` 三个最小接口；renderer 通过 preload 暴露的 API 调用。
- 安全：后端绑定 `127.0.0.1`；使用随机 token；iframe URL 携带 token；token 只存在于当前会话。
- 运行时：使用 Electron 自带的 Node 运行时启动 Editor 后端，通过 `ELECTRON_RUN_AS_NODE=1` 执行后端入口，不额外安装 Node。
- 打包：Editor 后端入口、`lib`、`plugins` 与裁剪后的 `node_modules` 放入安装包；Electron builder 配置增加对应路径。

## 6. Editor 应用设计

### 6.1 目录结构

```text
app/apps/editor/
  package.json
  tsconfig.json
  src/browser/
    editor-frontend-module.ts
    editor-application-shell.ts
    editor-menu-contribution.ts
    editor-command-filter.ts
    editor-status-bar-filter.ts
    editor-workspace-bridge.ts
  src/node/
    editor-backend-module.ts
    editor-plugin-policy.ts
  plugins/
    manifest.json
    <随应用发布的扩展目录>
  scripts/
    fetch-plugins.js
  README.md

app/packages/editor-app/
  src/browser/
    editor-app-frontend-module.ts
    editor-app.tsx
    editor-frame.tsx
    editor-backend-service.ts
  src/common/
    editor-backend-protocol.ts
  src/electron-main/
    editor-app-electron-main-module.ts
    editor-backend-manager.ts
  src/electron-browser/
    editor-backend-client.ts
```

- `app/apps/editor` 是独立 Theia 应用，包含前端与后端。
- `app/packages/editor-app` 是主应用的扩展包，负责 app-bar 入口、iframe 与 Electron IPC。
- `app/packages/app-bar` 保持通用，只把原 `EditorApp` 改为 `VscApp`。
- `app/apps/editor` 的 `theia.target` 使用 `browser`；前端由 Editor 后端提供；不使用 Electron 前端模块。

### 6.2 Editor 依赖

直接依赖：

- 基础：`@theia/core`、`@theia/editor`、`@theia/filesystem`、`@theia/workspace`、`@theia/navigator`。
- 编辑：`@theia/monaco`、`@theia/markers`、`@theia/editor-preview`。
- 设置：`@theia/preferences`、`@theia/userstorage`、`@theia/variable-resolver`、`@theia/keymaps`、`@theia/messages`。
- 搜索：`@theia/file-search`、`@theia/search-in-workspace`。
- 自有：`@arkcode/markdown-editor`。
- 插件：`@theia/plugin-ext`、`@theia/plugin-ext-vscode`。

不直接依赖：

- `@theia/scm`、`@theia/scm-extra`、`@theia/debug`、`@theia/task`、`@theia/terminal`、`@theia/output`、`@theia/console`。
- `@theia/ai-core`、`@theia/ai-mcp`、`@theia/bulk-edit`、`@theia/timeline`、`@theia/test`、`@theia/notebook`、`@theia/vsx-registry`、`@theia/plugin-dev`。

传递依赖：`@theia/plugin-ext` 会带入上述包的前端模块，由 Editor 的布局、菜单、命令与状态栏过滤隐藏。2026-12-16 起本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），见 8.1 节。

开发阶段，`app/apps/editor/node_modules` 使用目录联接指向 `app/node_modules`，与现有 probe 的做法一致；CI 与发布阶段在 `app/apps/editor` 执行独立 `npm install`，生成裁剪后的依赖，并执行 `theia rebuild:electron` 重建原生模块。

### 6.3 工作台布局

`EditorApplicationShell` 继承 `ApplicationShell`，覆盖 `createLayout()`。

- 顶部：Theia 默认菜单栏；全局 app-bar 在 iframe 外，不重复添加；隐藏 Theia 默认 logo，避免出现第二套应用标识。
- 中部：左侧 Explorer 与 Search，右侧主编辑器区域。
- 底部：状态栏。
- 布局不包含 bottom panel 与 right panel。
- 覆盖 `collapsePanel` 与 `expandPanel`，对 bottom 与 right 的调用直接返回，避免插件贡献打开这些区域时报错。
- 启动默认打开 Explorer；通过 `FrontendApplicationContribution` 在应用启动后调用 `NavigatorContribution.openView({ activate: true })`，修正首次启动 Explorer 折叠。
- Search 视图位于左侧；`Ctrl+Shift+F` 打开。
- 主区域承载 Monaco 编辑器、标签页、Markdown 编辑器、Markdown 预览与 CSV、XSL 自定义编辑器。
- 状态栏采用允许列表，只保留语言模式、光标位置、编码、换行符、缩进与通知；其他状态栏项隐藏。

### 6.4 菜单与命令

保留菜单：File、Edit、Selection、View、Go、Help。

- 左侧活动栏只保留 Explorer 与 Search，其他视图容器隐藏。
- View 菜单只保留 Explorer、Search、Preferences 等编辑器相关项。
- 移除 Problems、Outline、Terminal、Output、Debug、SCM、Tasks 菜单项。
- 命令过滤阻断以下前缀：

```text
ai.
bulk-edit.
callhierarchy.
debug.
workbench.action.debug.
task.
workbench.action.tasks.
terminal.
workbench.action.terminal.
output.
scm.
git.
test.
notebook.
timeline.
typehierarchy.
vsx-registry.
plugin-dev.
```
- 命令过滤阻断以下具体命令：Problems 与 Outline 的 toggle、focus、clear；SCM、Debug、Task、Terminal 的视图命令。
- 保留文件、编辑、选择、查找替换、格式化、转到定义、查找引用、重命名、代码操作、语言服务、搜索、快速打开、偏好设置与 Markdown 预览。
- 实现方式：`EditorCommandRegistry` 继承 `CommandRegistry`，覆盖 `isVisible`、`isEnabled` 与 `executeCommand`；命令面板使用过滤后的结果。
- 菜单实现：`EditorMenuFactory` 继承 `BrowserMainMenuFactory`，在填充菜单栏前过滤命令 ID；或者包装 `MenuModelRegistry` 的 `getMenuNode`。
- 快捷键仍由 `KeybindingRegistry` 注册；执行时由 `EditorCommandRegistry` 阻断。
- 保留 `Ctrl+Shift+P` 命令面板、`Ctrl+P` 快速打开与 `Ctrl+Shift+F` 搜索。

### 6.5 Problems 与 Outline

- Editor 外壳没有 bottom 与 right 区域，Problems 与 Outline 视图不会显示。
- 保留 `ProblemManager` 与 Monaco marker：波浪线、悬停、快速修复与编辑器内语言状态继续工作。
- 隐藏 Problems 状态栏项与 `Ctrl+Shift+M`。
- 隐藏 Outline 视图命令与菜单项。
- 保留编辑器内的转到符号；如果现有命令依赖 Outline 视图，改用 Monaco 的快速大纲命令。
- 语言服务设置保留在 Preferences；扩展贡献的设置项正常显示。
- 语言服务器日志写入 `<userData>/logs/editor-language-servers.log`；提供“打开语言服务器日志”命令，在编辑器中打开日志文件，不增加 Output 面板。

### 6.6 快速打开与搜索

- `Ctrl+P` 使用 `@theia/file-search` 的快速打开。
- `Ctrl+Shift+F` 使用 `@theia/search-in-workspace`，结果显示在左侧 Search 视图。
- 搜索结果中的文件点击后在主编辑器区域打开。
- `@theia/file-search` 会带入 `@theia/process` 与 `node-pty`；首版接受该依赖。

### 6.7 Markdown

- 包含 `@arkcode/markdown-editor`，继续使用现有 Markdown 编辑器。
- 包含 `@theia/editor-preview`，提供 Markdown 预览。
- Markdown 语言扩展提供语法高亮与预览能力；如果扩展不兼容，保留现有编辑器与预览，语法高亮由内置 grammar 兜底。

## 7. 内置扩展集

### 7.1 扩展来源

- Editor 后端保留 `@theia/plugin-ext` 与 `@theia/plugin-ext-vscode`。
- Editor 前端不包含 `@theia/vsx-registry` 与 `@theia/plugin-dev`。
- 扩展以 VSIX 目录形式放在 `app/apps/editor/plugins`，随应用发布。
- `app/apps/editor/package.json` 的 `theiaPlugins` 列出固定版本与下载地址；构建时由 `scripts/fetch-plugins.js` 下载到 `plugins`。
- 运行时后端部署 `plugins` 目录内的扩展；用户不能在 Editor 内安装、卸载或更新扩展。

### 7.2 首批扩展

语言类：

- TypeScript 与 JavaScript 语言功能。
- JSON 语言功能。
- CSS、SCSS 与 LESS 语言功能。
- HTML 语言功能。
- Markdown 语言功能。
- XML 与 XSL 语言功能。
- CSV 语言功能或 CSV 显示扩展的语法支持。

显示类：

- CSV 表格查看与编辑。
- XSL 预览与转换结果查看。

具体 VSIX 的 ID、版本与来源由用户确认后写入清单；清单需要记录扩展 ID、版本、VSIX 路径、贡献类型与启用状态。

### 7.3 扩展兼容性

- Theia 的 VS Code API 覆盖范围有限；语言扩展与自定义编辑器扩展需要逐个验证。
- 验证项：语法高亮、补全、悬停、诊断、格式化、转到定义、查找引用、重命名、代码操作、自定义编辑器打开与保存。
- 如果扩展依赖 Theia 未实现的 API，处理顺序为：换用兼容版本、移植为一等 Theia 扩展、自建显示层、放弃该扩展。
- 扩展更新随应用版本发布；Editor 不提供在线更新。

### 7.4 与 VSC 扩展集的关系

- VSC 保留 `@theia/vsx-registry`、`@theia/plugin-dev` 与用户扩展安装能力。
- Editor 使用独立的 `plugins` 目录与独立的后端，不读取 VSC 的用户扩展目录。
- 如果某个已安装在 VSC 的扩展需要在 Editor 使用，把对应 VSIX 加入 Editor 的内置扩展集，并完成兼容性验证。
- 两个应用的扩展集独立版本化；Editor 的扩展集变更需要发版。

## 8. 依赖裁剪的边界

- Editor 的直接依赖已经排除 Git、Debug、Task、Terminal、Output、Test 与 Notebook。
- 上游 `@theia/plugin-ext` 的传递依赖包含这些包，以及以下模块（AI、bulk-edit、callhierarchy、timeline 与 typehierarchy）。
- Editor 前端会加载上述包的前端模块。
- 界面层通过无 bottom 与 right 的布局、菜单过滤、命令过滤与状态栏过滤隐藏这些能力。
- 2026-12-16 起，本地 `packages/plugin-ext` 移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），详见 8.1 节。
- 完全依赖层裁剪需要替换 `@theia/plugin-ext` 的其余部分，属于方案 C 的范围，首版不做。
- 2026-12-16 之前首版接受“功能裁剪、依赖不裁剪”。本地 plugin-ext 已经部分完成依赖裁剪，如果安装包体积或启动内存成为硬指标，再启动方案 C。

### 8.1 依赖裁剪更新（2026-12-16）

- 本地 workspace 包 `packages/plugin-ext` 维护 `@theia/plugin-ext` 1.74.0，并从依赖与代码中移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`）。
- 插件 API 命名空间 `vscode.debug` 与 `vscode.tasks` 已移除。
- 已安装 `@theia` 包的数量从 51 降到 48，`src-gen` 不再收集已移除的模块。
- `@theia/plugin-ext-headless` 与 `@theia/plugin-ext-vscode` 通过 workspace link 解析 `@theia/plugin-ext`。
- `app/package.json` 的 `theiaPluginsExcludeIds` 排除以下扩展（`ms-vscode.js-debug`、`ms-vscode.js-debug-companion`、`ms-vscode.vscode-js-profile-table`、`vscode.debug-auto-launch`、`vscode.debug-server-ready`、`vscode.npm`、`vscode.grunt`、`vscode.gulp` 与 `vscode.jake`）。
- `scripts/patch-plugins.mjs` 在构建期间于插件下载之后运行，移除 TypeScript 语言功能扩展的任务提供者注册以及剩余的调试与任务清单声明。
- 升级 Theia 需要重新复制 plugin-ext 并重新应用这些修改。
- `@theia/terminal` 继续保留，因为 `@theia/plugin-ext`、`@theia/plugin-ext-headless` 与 `@theia/plugin-ext-vscode` 依赖它。
- Editor 的过滤清单继续覆盖其余非编辑器功能。

## 9. 方案 C：自建语言与显示层

### 9.1 组成

- `LanguageGrammarRegistry`：语言 ID、文件扩展名、TextMate grammar、语言配置。
- `LanguageServiceRegistry`：LSP 服务器描述，包括命令、参数、文件类型与初始化选项。
- `LanguageServiceClient`：前端使用 `vscode-jsonrpc` 或 `vscode-languageserver-protocol` 连接后端语言服务器，注册 Monaco provider。
- `DisplayViewerRegistry`：CSV 表格、XSL 预览等自定义编辑器，通过 `OpenHandler` 与 `WidgetFactory` 注册。
- `EditorExtensionManifest`：声明式清单，支持新增 grammar、LSP 服务器与显示查看器；不兼容 VS Code 扩展 API。
- 后端语言服务器管理：使用 `child_process` 或 `@theia/process` 启动、停止与监控语言服务器。

### 9.2 首批能力

- TypeScript 与 JavaScript：使用 `typescript-language-server`。
- JSON：使用 `vscode-json-languageserver`。
- CSS 与 HTML：使用对应的语言服务器。
- Markdown、XML、XSL 与 CSV：使用 grammar 加自建显示查看器。
- 设置：语言服务器路径、启用状态、格式化、诊断、CSV 分隔符与引号、XSL 转换参数。

### 9.3 工作量

- 语言层 3 到 6 周，取决于语言数量与语言服务器集成复杂度。
- CSV 与 XSL 显示层 1 到 3 周，取决于编辑、保存与转换需求。
- 现有 VS Code 扩展的移植另计。
- 方案 C 不适合作为首版；只有在依赖裁剪成为硬指标时启动。

## 10. 实施计划

| 阶段 | 内容 | 产出 | 预计 |
|---|---|---|---|
| 0 | 技术验证：plugin-ext 加语言扩展、CSV 自定义编辑器、iframe 加载第二 Theia 后端、体积测量 | 验证记录与体积数据 | 2 到 3 天 |
| 1 | app-bar 改名与新增 Editor 入口、Electron `EditorBackendManager`、iframe 常驻、主题与工作区桥 | 可切换的 Editor 壳 | 4 到 6 天 |
| 2 | `EditorApplicationShell`、菜单与命令过滤、状态栏过滤、默认 Explorer、Preferences | Editor 工作台 | 4 到 6 天 |
| 3 | 内置扩展集、CSV 与 XSL 显示、语言服务、诊断、快速打开与搜索、Markdown | 功能完整 | 5 到 8 天 |
| 4 | 打包、后端依赖裁剪、日志、冒烟测试与文档 | 可发布版本 | 3 到 5 天 |
| 合计 | | | 3 到 4 周 |

### 10.1 阶段 0 的验证项

- 在现有 probe 基础上加入 `@theia/plugin-ext` 与 `@theia/plugin-ext-vscode`，构建并记录 `lib` 体积与前端模块数量。
- 验证一个语言扩展的语法高亮、补全与诊断。
- 验证一个自定义编辑器扩展（CSV）能打开、编辑与保存。
- 验证 iframe 加载第二 Theia 后端时的焦点、快捷键、主题与工作区同步。
- 验证 Editor 后端在 Electron 主进程管理下的启动、健康检查与退出。

### 10.2 阶段 1 的实现顺序

1. 改名 `VscApp`，更新 `AppBarWidget` 的默认启动应用。
2. 新增 `@arkcode/editor-app` 包与 `EditorApp` 入口。
3. 新增 `EditorBackendManager` 与 IPC。
4. 新增 `EditorFrame`，完成加载、错误与重试状态。
5. 修改 `AppHostWidget`，让 Editor iframe 常驻。
6. 增加主题与工作区 `postMessage` 桥。

### 10.3 阶段 2 的实现顺序

1. `EditorApplicationShell` 去掉 bottom 与 right。
2. 默认打开 Explorer。
3. 菜单过滤与命令过滤。
4. 状态栏过滤。
5. Problems 与 Outline 的命令、菜单与状态栏项清理。
6. 验证 `Ctrl+P`、`Ctrl+Shift+F`、命令面板与保存。

### 10.4 阶段 3 的实现顺序

1. 确定内置扩展清单与 VSIX 来源。
2. 构建时下载与部署扩展。
3. 验证语言服务的语法高亮、补全、诊断与格式化。
4. 验证 CSV 与 XSL 自定义编辑器。
5. 增加语言服务器日志命令。
6. 验证 Preferences 中的语言与显示设置。

## 11. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| plugin-ext 的其余传递依赖可能使 Editor 体积接近 VSC | 与轻量目标冲突 | 首版接受；阶段 0 测量；必要时启动方案 C |
| CSV 或 XSL 的 VS Code 扩展在 Theia 不兼容 | 显示功能缺失 | 逐个验证；换版本、移植或自建 |
| iframe 焦点、快捷键、主题与工作区同步 | 交互不一致 | 父窗口 `postMessage`；阶段 0 验证 |
| 两个后端的内存与启动时间 | 资源占用 | 懒启动；退出时停止；记录启动耗时 |
| 同一文件在两个 app 中编辑 | 保存冲突 | 文件 watcher 提示；文档说明；后续可增加锁或共享编辑状态 |
| 原生 Electron 对话框不可用 | 体验差异 | Editor 使用浏览器文件对话框；如必须原生，改用第二 BrowserWindow |
| 打包遗漏 Editor 后端依赖 | 运行时失败 | 独立 `node_modules` 与冒烟测试 |
| 扩展更新需要发版 | 维护成本 | 固定版本清单；随应用发布 |
| Editor 后端端口或 token 泄漏 | 本机安全风险 | 绑定 `127.0.0.1`；随机 token；退出时停止 |

## 12. 待确认问题

1. CSV 与 XSL 显示扩展具体是哪些 VS Code 扩展，VSIX ID 与版本是什么？还是已有 Theia 扩展或自研代码？
2. 首批语言服务需要覆盖哪些语言？TypeScript、JavaScript、JSON、CSS、HTML、Markdown、XML、XSL 是否足够？是否需要 Python、Java、Go 等？
3. “不支持 VS Code 扩展”是否允许随应用发布的内置扩展集？如果连 plugin-ext 也不能保留，是否接受方案 C 的开发量与现有扩展移植？
4. Editor 与 VSC 是否共享工作区？首版按 VSC 到 Editor 的单向同步是否够用？
5. Editor 默认启动还是 VSC 默认启动？
6. Editor 内是否需要原生 Electron 文件对话框与原生菜单？如果必须，需要改为第二 BrowserWindow，iframe 方案要调整。
7. app-bar 顺序与图标是否按 Agent、VSC、Editor、Terminal、Browser？
8. 安装包体积与启动内存是否有硬指标？

## 13. 结论

- 推荐方案 B：独立 Editor Theia 应用、内置扩展集、app-bar iframe 承载。
- 方案 B 保留语言服务与 CSV、XSL 显示扩展，界面上去掉 Git、Debug、Task、Terminal、Output、Problems 与 Outline，满足当前功能要求。
- 方案 B 不能完全实现依赖层的最小化，因为 `@theia/plugin-ext` 会带入非编辑器模块。2026-12-16 起本地 `packages/plugin-ext` 已移除以下模块（`@theia/debug`、`@theia/task` 与 `@theia/console`），其余非编辑器模块仍存在，见 8.1 节。如果依赖层最小化是硬指标，选择方案 C 并单独立项。
- 先完成阶段 0 的技术验证，再进入阶段 1 的实现。
