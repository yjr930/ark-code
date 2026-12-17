# Web UI

本文记录 `packages/agents-web` 的入口、结构、数据访问方式与构建产物。代码位置以 `app/packages/agents-web/` 为基准。

## 定位与入口

Web UI 是随 `agent-service` 发布的浏览器界面，由服务进程以静态文件方式托管。入口文件是 `index.html` 与 `src/main.tsx`，框架为 React 19，构建工具为 Vite。

Web UI 与桌面 IDE 共用 `agent-service`，功能覆盖会话、终端、文件、Memory 与设置。桌面界面与 Web 界面的对应关系见 [agents-app.md](agents-app.md)。

## 与服务通信

Web UI 以同源方式访问服务，入口集中在 `src/api.ts`。

- 普通请求通过 `fetch` 发送，携带同源凭据，并统一加上部署路径前缀。
- 所有路由封装在 `api` 对象中，路径通过 `withBasePath` 生成，因此 Web UI 可以部署在子路径下。
- 事件流通过 `/api/events` 的 `EventSource` 接收会话状态变化，组件更新事件通过 `/api/components/events` 接收。
- 会话数据通过 `/ws/agent/{workspaceId}/{sessionId}` 传输，Web 连接携带 `stream=2`，断线重连时根据已缓存快照决定使用起始偏移或重新加载。
- 终端数据通过 `/ws/terminal/{workspaceId}/{terminalId}` 传输。
- 启动时读取 `/api/health` 的 `serviceApi`，与构建时注入的接口版本比较，不兼容时显示兼容性提示页面。

跨包复用包括 `packages/agents` 的文件链接规则与 `packages/agent-service` 的共享类型。版本接口常量在 `vite.config.ts` 与 `scripts/write-manifest.mjs` 中各有一份，构建时写入产物元数据。

## 页面与路由

页面类型包含 `agent`、`memory`、`files`、`terminal` 与 `settings`，定义在 `src/permalinks.ts`。路由使用查询参数，地址包含页面、工作区、会话、消息位置、文件路径、Memory 提案与设置分区。

`src/App.tsx` 承担外壳职责，包括登录、工作区选择、会话列表、页面切换、状态同步与历史记录。侧栏提供 Agent、Files、Terminal 与 Settings 四个入口。页面与地址参数之间通过 `permalinks.ts` 的构造函数与解析函数转换，浏览器前进后退时恢复对应页面与工作区。

内部会话链接与文件链接通过链接解析模块处理，点击后切换到目标会话或文件页面。

## 数据与状态

- 会话缓存保存在 IndexedDB，数据库名按部署路径与用户名区分，对象仓库包含快照、界面状态、会话列表与文件链接，实现在 `src/session-cache.ts`。
- 外观设置与侧栏状态保存在 `localStorage`，外观项定义在 `src/appearance.ts`。
- 服务状态同步在 `App.tsx` 中实现，收到会话状态变化事件后防抖拉取状态，页面不可见时跳过轮询。
- 会话数据流与快照合并在 `src/components/Chat.tsx` 与 `src/streaming.ts` 中实现，流式增量按固定间隔合并后写入界面状态。

## 主题与字体

Web UI 主题来自 `@arkcode/palette`，`src/theme.ts` 列出五套调色板并写入根元素的 `data-theme` 属性。`src/palette.generated.css` 由 `scripts/generate-palette-css.mjs` 生成，样式入口 `src/styles.css` 引入该文件。

`src/typography.ts` 定义字号层级与字体缩放，样式变量在 `src/styles.css` 中定义。Web UI 不提供 Theme Designer 与自定义调色盘，相关功能位于 IDE 的 `packages/ide-themes`。

## 构建产物与安装

`npm run build --workspace @arkcode/agents-web` 执行类型构建、Vite 构建与清单写入。Vite 将产物输出到 `app/lib/agents-web`，包含 `index.html`、`arkcode.svg` 与 `assets`。构建脚本仍会在 `app/lib/agents-web` 写入 `RELEASE.json`，但服务发行目录的 `dist/agents-web/` 不要求存在独立的 `RELEASE.json`，发布、安装与回滚校验检查页面、图标与资源目录。

服务发布时，`scripts/build-release.mjs` 与 `scripts/component-release.mjs` 把 `lib/agents-web` 放入服务发行目录的 `dist/agents-web/`，服务归档只包含 `agent-service` 与 `ide` 两个发布组件。Web UI 随 `agent-service` 的归档、更新源条目与更新任务一起发布和更新。`packages/agents-web/package.json` 的版本跟随 `packages/agent-service/package.json`，发布脚本检查两者相等。

服务静态托管时按以下顺序选择目录，`ARKCODE_WEB_DIR`、服务旁边的 `dist/agents-web/`、源码检出的 `app/lib/agents-web`，实现位于 `packages/agent-service/src/components.ts` 与 `packages/agent-service/src/index.ts`。服务不查询组件注册表中的 `agent-web` 条目。回滚到旧版分体发行时，如果服务发行目录缺少 `dist/agents-web/`，运行时会回退到 `<prefix>/releases/agents-web/<同一版本>/`，解析逻辑位于 `bin/platform.mjs`。

发布与更新规则见 [release-and-update.md](release-and-update.md)。
