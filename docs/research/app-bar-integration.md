# AppBar 接入 Theia 的调研

日期：2026-08-16

## 目标

在 Theia 桌面端加入 `AppBar`，位置在标题栏下方、tab 栏上方。`AppBar` 用于承载 `App` 级入口，例如 Editor、AI chat、Git、Terminal、Browser。

## 关键结论

Theia 已经有两个相关机制：

1. `ApplicationShell` 负责整个窗口的布局，包含 `topPanel`、主内容区、底部区和状态栏。
2. `@theia/toolbar` 扩展已经提供一种全局工具栏，位置正好在 `topPanel` 与主内容区之间。

因此加入 `AppBar` 有两条路线：

### 路线 A：复用 `@theia/toolbar`

优点：

- 开发量小。
- 直接使用官方已有的布局覆盖和能力。

做法：

- 打开工具栏偏好 `toolbar.showToolbar`。
- 重新绑定 `ToolbarDefaultsFactory`，放入我们的 `AppBar` 入口。
- 注册 `ToolbarContribution`，用自定义 React 内容渲染 App 切换区。

缺点：

- `AppBar` 会被当作工具栏的子内容，而不是独立的 shell 区域。
- 工具栏本身有命令增删、拖动、持久化等语义，后续容易和 `App` 生命周期、切换逻辑耦合。

### 路线 B：新增独立的 AppBar 扩展

优点：

- 概念边界清晰，`AppBar` 是独立区域。
- 后续可以围绕 `App` 建立自己的注册、激活、切换模型。

做法：

- 新增一个前端扩展包，暂定名 `@arkcode/app-bar`。
- 创建 `AppBarWidget`，用 Theia 的 `ReactWidget` 或 `BaseWidget` 实现。
- 创建 `ApplicationShell` 的子类，重写 `createLayout`，在 `topPanel` 与主内容区之间插入 `AppBarWidget`。
- 在依赖注入模块中把 `ApplicationShell` 重新绑定到该子类。

缺点：

- 开发量大于路线 A。
- 需要维护对 `ApplicationShell` 的覆盖，后续升级 Theia 时需要检查相关 API。

## 推荐路线

推荐采用路线 B。

原因：

- `AppBar` 与 `App` 是本项目的一级概念，不应该依附在工具栏模型上。
- 第一阶段可以先只实现静态 `AppBar`，后续再逐步接入 `App` 注册和切换，不会受工具栏持久化逻辑影响。

## Theia 现有实现依据

- `ApplicationShell` 默认布局位于 `env/theia/packages/core/src/browser/shell/application-shell.ts`。
- 默认布局顺序是 `topPanel`、主内容区、状态栏。
- `topPanel` 用于标题栏和菜单，不是目标位置。
- `@theia/toolbar` 已经示范了如何在 `topPanel` 与主内容区之间插入一个横向栏，位于 `env/theia/packages/toolbar/src/browser/application-shell-with-toolbar-override.ts`。
- `@theia/toolbar` 的自定义内容示例位于 `env/theia/examples/api-samples/src/browser/toolbar/`。

## 下一步实现要点

1. 在 `app` 仓库中建立新扩展包的目录结构和 `package.json`。
2. 定义 `AppBarWidget` 的渲染方式和样式。
3. 定义 `App` 的注册接口，后续让 Editor、AI chat 等作为 `App` 注册。
4. 创建 `ApplicationShell` 子类并绑定。
5. 先在本机 Windows Electron 示例中验证 `AppBar` 出现在正确位置。

## 待确认

- 新扩展包的正式名称和 npm scope 需要按项目规范确认。
- 第一阶段 `AppBar` 是否只显示静态入口，还是需要立即实现 App 切换。
