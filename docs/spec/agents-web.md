# Web UI

本文记录 `packages/agents-web` 的入口、结构、数据访问方式与构建产物。代码位置以 `app/packages/agents-web/` 为基准。

## 定位与入口

Web UI 是随 `agent-service` 发布的浏览器界面，由服务进程以静态文件方式托管。入口文件是 `index.html` 与 `src/main.tsx`，框架为 React 19，构建工具为 Vite。

Web UI 与桌面 IDE 共用 `agent-service`，功能覆盖会话、终端、文件、Memory 与设置。Web UI 的终端数据通过 agent-service 的终端接口与 WebSocket 端点传输。桌面界面与 Web 界面的对应关系见 [agents-app.md](agents-app.md)。

## 与服务通信

Web UI 以同源方式访问服务，入口集中在 `src/api.ts`。

- 普通请求通过 `fetch` 发送，携带同源凭据，并统一加上部署路径前缀。
- 所有路由封装在 `api` 对象中，路径通过 `withBasePath` 生成，因此 Web UI 可以部署在子路径下。
- 事件流通过 `/api/events` 的 `EventSource` 接收会话状态变化，组件更新事件通过 `/api/components/events` 接收。
- 会话数据通过 `/ws/agent/{workspaceId}/{sessionId}` 传输，Web 连接携带 `stream=2`，断线重连时根据已缓存快照决定使用起始偏移或重新加载。`prompt` 帧携带客户端生成的 `clientId`，服务用 `prompt-ack` 帧确认，队列项在快照与 `queue-state` 帧中携带 `clientId`。
- `src/session-prefetch.ts` 通过 `snapshotsOnly=1&stream=2` 持续订阅正在运行的会话。IDE 的单次预取另用 `oneShot=1`。
- 终端数据通过 agent-service 的终端接口与 `/ws/terminal/{workspaceId}/{terminalId}` 传输，终端输入、输出、调整大小与退出事件都由 agent-service 处理。`src/terminal-client.ts` 在连接时声明支持有容量上限的历史回放。客户端在历史过期时显示提示并继续接收输出，在实时输出中断时按原偏移重连。
- Web 和 IDE 共用 `packages/agents/src/ui/terminal/terminal-replay.ts`。xterm 的滚动历史行数上限为 `5000`。页面可以在非活动期间释放能够完整恢复的 xterm。传输层继续使用原有的累计偏移。
- 启动时读取 `/api/health` 的 `serviceApi`，与构建时注入的接口版本比较，不兼容时显示兼容性提示页面。

跨包复用包括 `packages/agents` 的文件链接规则与 `packages/agent-service` 的共享类型。版本接口常量在 `vite.config.ts` 与 `scripts/write-manifest.mjs` 中各有一份，构建时写入产物元数据。

## 页面与路由

页面类型包含 `agent`、`memory`、`files`、`terminal` 与 `settings`，定义在 `src/permalinks.ts`。路由使用查询参数，地址包含页面、工作区、会话、消息位置、文件路径、Memory 提案与设置分区。

`src/App.tsx` 承担外壳职责，包括登录、工作区选择、会话列表、页面切换、状态同步与历史记录。侧栏提供 Agent、Files、Terminal 与 Settings 四个入口。页面与地址参数之间通过 `permalinks.ts` 的构造函数与解析函数转换，浏览器前进后退时恢复对应页面与工作区。

内部会话链接与文件链接通过链接解析模块处理，点击后切换到目标会话或文件页面。

文件链接解析、添加工作区对话框与 Markdown 图片映射都接受 `~` 前缀的家目录路径。agent-service 在 `src/home-path.ts` 中展开工作区新增、目录建议、文件链接解析与自定义终端可执行文件路径中的 `~`，Web UI 在 `src/markdown-image-paths.ts` 中展开图片源中的 `~`。`/api/health` 返回服务主机的家目录 `osHome`，Web UI 用它完成图片源展开，映射结果限于工作区目录内。添加工作区对话框对包含 `~` 或盘符的输入获取服务端目录建议。

Web UI 提供与桌面 Agent 一致的会话内检索与跨会话检索。会话内查找栏位于 `src/components/SessionFindBar.tsx`，匹配与高亮逻辑位于 `src/session-find.ts`，标题栏搜索按钮与 `⌘F` 或 `Ctrl+F` 打开查找栏，过滤项包含 AI 消息、User 消息、Tool calls 与 Sub-agent，默认开启 AI 与 User，关闭 Tool calls 与 Sub-agent，新的查询或过滤条件默认选中最后一个匹配，从搜索结果定位目标消息时优先让消息开头显示在顶部边缘下方。Tool calls 覆盖非 Sub-agent 工具调用的参数、工具返回内容与 Compact 或 Branch summary 行，Sub-agent 调用继续归入 Sub-agent 类别，命中折叠的工具调用行时会自动展开对应工具序列与详情。Sessions 标题栏的搜索按钮在 `src/App.tsx` 中打开会话列表顶部的搜索输入行，查询非空时主区域显示 `src/components/SessionSearchResults.tsx` 中的分组结果，点击结果通过 `sessionPermalink` 定位到目标消息。检索请求通过 `api.searchSessions` 调用 agent-service 接口，组件内置输入防抖与请求取消。检索结果同时包含会话显式名称的命中项，类别标记为 `Session`，点击后通过不带消息参数的会话链接打开该会话的最新位置。点击结果后搜索视图切换为 `session`，搜索输入、过滤项与结果页继续保留，结果页隐藏挂载并保留滚动位置，同时组件维护最多 8 条按工作区、规范化查询与过滤条件索引的响应缓存。会话标题前的返回按钮在存在搜索结果时显示，点击后返回结果页。搜索结果页与结果会话都写入浏览器历史状态，`src/navigation-history.ts` 的会话搜索载荷保存工作区、查询、过滤条件与视图，浏览器前进后退在结果页与目标会话之间切换。

## 数据与状态

- 会话缓存保存在 IndexedDB，数据库名按部署路径与用户名区分，对象仓库包含快照、界面状态、会话列表与文件链接，实现在 `src/session-cache.ts`。
- 待发送消息以出站记录保存在会话的界面状态中，`src/outbox.ts` 负责记录裁剪、显示文本与附件转换。记录随会话缓存持久化，浏览器刷新后恢复，每个会话保留 20 条，超出时先移除最早创建且处于失败或拒绝状态的记录。Web UI 在 `src/components/Chat.tsx` 中处理 `prompt-ack` 帧，收到同一 `clientId` 的确认或权威队列中出现同一 `clientId` 时移除对应记录。等待确认超过 15 秒且自动发送次数少于 4 次时用同一 `clientId` 重发，连接断开时转为 `failed`，断线后收到新连接的首份快照时状态为 `scheduling` 或 `failed` 且未达到次数上限的记录自动重发。出站记录在输入区上方的队列面板与对话末尾各显示一份，失败与拒绝的记录提供复制、取回输入框、重发与删除操作。
- 恢复草稿时，缓存保留附件的文件对象。`src/components/Chat.tsx` 通过共用的 `PreviewImage` 按需生成图片预览，避免后台草稿占用图片解码资源。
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
