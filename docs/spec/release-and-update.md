# 版本、发行与更新

本文记录版本轴、快照、更新源、安装目录与自举更新的结构以及各部分之间的关系。操作步骤与规则见 [项目管理规范](../standard/README.md) 与 [安装指南](../guides/install.md)，具体参数与字段以脚本代码为准。

## 两个同名命令

仓库中有两个名为 `arkcode` 的可执行文件，职责不同。

| 命令 | 位置 | 用途 |
| --- | --- | --- |
| 开发启动器 | `scripts/arkcode-dev/arkcode.mjs` | 在源码工作区创建快照、启动开发实例、生成开发版本、管理快照与清理产物 |
| 服务与安装 CLI | `bin/arkcode.mjs` | 安装目录与服务源码检出的服务管理、组件发布、更新、回滚与切换 |

共享的平台与组件逻辑位于 `bin/platform.mjs`，包括平台判定、默认安装目录、组件注册表、更新源索引与版本比较。安装脚本 `install.mjs` 由 `install.sh`、`install.cmd` 与 `install.ps1` 调用。`bin/arkcode-ide.mjs` 负责启动已安装 IDE 并把其他命令转发给 `arkcode`。

## 版本轴

| 组件 | 版本来源 | 版本轴用途 |
| --- | --- | --- |
| `ide` | `app/package.json` | IDE 快照、归档、通道与更新 |
| `agent-service` | `packages/agent-service/package.json` | 服务构建、归档、通道与更新 |

IDE 与服务各自递增版本号。`packages/agents-web/package.json` 跟随 `packages/agent-service/package.json` 的版本，发布脚本检查两者相等，Web UI 不单独占用版本号。

版本号采用 `MAJOR.MINOR.PATCH` 三段形式。prerelease 递增当前版本数字核心的 PATCH 位并写入纯 SemVer，例如 `0.8.0-dev.40` 的下一个 prerelease 版本是 `0.8.1`。正式发布递增 MINOR 位并将 PATCH 位置为 0，例如 `0.8.2` 的下一个正式版本是 `0.9.0`。MAJOR 位只在操作者明确要求大版本发布时递增，正式服务发布流程接受下一个 MINOR 版本或下一个 MAJOR 版本。`-dev.<序号>` 后缀用于 preview 与其他测试构建，由操作者通过 `--label` 显式指定。版本号推导与校验位于 `scripts/arkcode-dev/arkcode.mjs` 与 `scripts/release-process.mjs`。prerelease 不要求 CI，正式发布要求 CI。

## 工作区布局与快照

源码工作区使用工作区顶层的 `release/` 目录保存产物，路径规则与保留数量见 [项目管理规范](../standard/README.md#工作区目录与清理)。

- 开发快照保存在 `release/build/<标签>` 与 `release/preview/<标签>`。
- IDE 开发版本保存在 `release/prerelease/ide/<标签>`，正式版本保存在 `release/stable/ide/<版本>`。
- 更新源按通道与组件族存放在 `release/<通道>/<族>/feed`，暂存目录为 `stage/<版本>`。
- 状态文件保存在 `release/state`，记录快照索引、角色、运行实例与插件集合。

快照包含 `app/lib` 的副本、`package.json`、指向 `app/node_modules` 的链接与插件目录。Theia 扩展包经 `npx theia build --mode development` 打包进 `app/lib` 的产物随快照复制，直接位于 `packages/<包>/lib` 的构建产物由源码目录共享。快照的角色包含 `latest` 与 `backup`，发布与更新命令会轮换角色。

IDE 快照在创建后由 `bin/arkcode.mjs release ide` 打包并写入更新源，只有非旧版布局会执行打包。旧版布局保留快照与旧状态的兼容处理。

## 更新源

更新源是提供组件归档的目录或仓库，结构为 `<更新源>/<组件>/<版本>/` 下的归档与 `SHA256SUMS`，索引文件为 `<更新源>/index.json`。索引包含 `schemaVersion` 与 `agent-service`、`ide` 两个组件的版本数组。

组件的安装目录名为 `agent-service` 与 `ide`，组件名为 `agent-service` 与 `ide`。服务归档包含服务载荷与 Web UI 的 `dist/agents-web/`，归档名称、平台后缀与打包内容由 `scripts/component-release.mjs` 决定。旧版分体发行的 `agent-web` 更新源条目在读取索引时忽略，并在下一次写入索引时移除，`feed/agent-web` 目录保持原样。

macOS 的 bsdtar 默认在归档中为每个成员附带 `._*` AppleDouble 文件并记录 `com.apple.provenance` 扩展属性，IDE 归档中约 8 万个成员因此多出约 9 万个伴随条目，解压时逐项恢复这些元数据会让 staging 阶段多花一倍以上的时间。`scripts/component-release.mjs` 与 `scripts/build-release.mjs` 的归档函数在 macOS 上传入 `--no-mac-metadata` 跳过伴随文件，`bin/platform.mjs` 的 `extractArchive` 在 macOS 上传入同一参数，缩短已经发布的旧归档的解压时间。

Windows 的组件归档为 ZIP 格式。`bin/platform.mjs` 的 `extractArchive` 在系统自带 `tar.exe` 存在时使用 `tar.exe -xf` 解压，`tar.exe` 缺失或执行失败时清理目标目录并回退到 PowerShell 的 `Expand-Archive`。读取归档根目录的 `RELEASE.json` 使用 `System.IO.Compression.ZipFile` 的 `GetEntry` 方法。`Expand-Archive` 逐条目处理约 8 万个文件时需要数分钟，`tar.exe` 的 ZIP 解压由 libarchive 完成，耗时明显更短。

IDE 更新的重启由 `packages/app-bar/src/node/ide-update-backend-service.ts` 启动 `arkcode __switch --job <jobId>` 完成。旧 IDE 后端退出时会结束它的全部后代进程，所以该服务先启动一个立即退出的中间进程，由中间进程在独立进程组中启动重启助手。

更新源按以下顺序获取：`ARKCODE_RELEASE_FEED`、安装目录下的 `<prefix>/feed`、GitHub Releases。GitHub Releases 的标签前缀为 `service-<版本>` 与 `ide-<版本>`。相关解析位于 `bin/platform.mjs` 与 `bin/arkcode.mjs`。

## 安装目录

安装目录保存组件的发行目录、组件注册表、本地更新源、运行目录与日志。`<ARKCODE_HOME>/install.json` 记录安装目录位置。

服务发行目录为 `<prefix>/releases/agent-service/<版本>/`，其中 `dist/agents-web/` 保存随服务发布的 Web UI，包含 `index.html`、`arkcode.svg` 与 `assets`，发布与安装校验不要求该目录存在独立的 `RELEASE.json`。安装器与更新器不再创建或写入 `releases/agents-web`，旧版分体发行的 `releases/agents-web` 与 `feed/agent-web` 目录由清理程序保留，供旧版本回滚使用。

服务的源码安装与发行归档共用 `scripts/build-release.mjs` 的生产依赖复制逻辑。开发快照可以共享源码工作区的依赖，安装版的服务必须从自身的发行目录加载文件。该约束避免工作区迁移或 Electron 的原生模块构建影响已安装的服务，源码目录的删除、移动或故障不会影响安装版发行目录中的文件。
`bin/platform.mjs` 在暂存、复用和回滚时检查服务的依赖目录。`scripts/repair-service-dependencies.mjs` 负责迁移旧安装中的依赖链接，并与更新及重启流程共用安装目录的锁。

`components.json` 是安装状态的主要记录，包含当前版本、上一版本、服务接口版本、安装时间、失败状态与等待重启的事务。注册表只包含 `agent-service` 与 `ide` 两个组件条目，IDE 的版本状态同样记录在 `components.json`，IDE 启动与更新读取该记录。旧版分体发行的注册表中的 `agent-web` 条目与 `pending.webPayload` 字段仍然可以读取，并在下一次注册表写入时移除。

安装器负责校验清单、暂存发行内容、写入注册表与创建用户级启动入口。安装器不会启动服务。系统安装入口的差异集中在 `install.mjs`，macOS 从发行版复制 Electron 应用 bundle 并改写应用信息，Windows 的安装器与更新器共用 `bin/platform.mjs` 中的 `createWindowsShortcut`，让开始菜单的快捷方式使用 `arkcode-ide.exe` 及其内嵌的图标，Linux 不创建桌面入口。

Windows 的启动器和 Electron 窗口共用 `packaging/icons/arkcode-ide.ico`。该图标保留蓝色标志，背景与内部空隙透明。`scripts/component-release.mjs` 在归档前同步窗口图标，避免本机缓存的旧资源与启动器内嵌的图标不同。macOS 继续使用带白色底板的图标。

默认安装目录存在两处实现，`install.mjs` 与 `bin/platform.mjs` 的默认值在 macOS 与 Linux 上不同。安装时以安装器打印的路径为准，或者通过 `--prefix` 显式指定目录，避免依赖默认值推断。

## 更新与回滚

服务更新采用安装与切换两个步骤。安装阶段下载、校验并暂存目标版本，在注册表写入等待重启的事务，任务状态结束于 `ready`。切换阶段停止旧进程、启动目标版本、检查健康状态并提交注册表，失败时恢复到上一版本。

切换阶段的接管逻辑位于 `bin/arkcode.mjs` 与 `packages/agent-service/src/components.ts`。服务收到切换请求后启动切换进程，等待切换进程记录接管信息。只有接管记录出现且切换进程存活时，服务才结束自身进程，代码注释说明了这一顺序的目的。

服务更新只安装一个 `agent-service` 发行目录，Web UI 随该目录的 `dist/agents-web/` 在同一个事务中切换，没有单独的 Web 归档、组件条目或任务组件。回滚到旧版分体发行时，如果目标服务发行目录没有 `dist/agents-web/`，运行时使用 `<prefix>/releases/agents-web/<同一版本>/` 作为 Web UI 目录。Agent Service 的候选版本查询与更新请求接受 `allowPrerelease` 参数，省略时默认允许预发布版本，显式传入 false 时只检查稳定版本。
当 IDE 连接到远程 Agent Service 时，候选版本查询与更新通过已连接服务的 API 执行，并使用远程服务器的安装目录；IDE 本机的安装目录命令行只用于已连接服务是同一台主机上的安装版服务。

IDE 更新使用同一套安装与切换结构。切换阶段停止记录的旧 IDE 进程，启动目标版本并沿用记录的工作区，新进程存活后提交注册表。停止旧 IDE 的过程先读取进程表取得旧 IDE 进程树，再结束该进程的进程组与每个后代进程。IDE 后端由 Electron 以独立进程组派生，进程组信号覆盖不到它，所以后代进程逐个结束。切换 helper 通过 About 对话框或 IDE 终端启动时位于旧 IDE 的进程树内，停止过程保留切换 helper 及其子进程，其余旧 IDE 进程树成员逐个结束，helper 因此可以在旧 IDE 退出后继续启动目标版本并提交注册表。切换 helper 在旧 IDE 进程树之外时，旧 IDE 的全部后代进程一并结束。停止过程等待记录的所有目标进程退出，超时后对存活目标发送强制结束信号。IDE 的界面更新入口位于 About 对话框，通过 `<prefix>/bin/arkcode.mjs` 调用更新命令。源码检出运行时不支持安装更新，对话框会显示对应提示。加入 `prompt-ack` 帧后服务的 `serviceApi` 升为 2。新 IDE 的 `requires.serviceApi` 为 `[1, 2]`，先安装新 IDE 后，服务更新到提供 `serviceApi` 2 的版本时不会被在线 IDE 的兼容性检查拒绝。旧 IDE 的 `requires.serviceApi` 只包含 1，在线时服务更新会因兼容性检查被拒绝，因此升级顺序是先更新 IDE，再更新服务。新 IDE 连接提供 `serviceApi` 1 的旧服务时使用旧版出站发送语义，连接提供 `serviceApi` 2 的服务时使用 `prompt-ack` 确认与自动重发。服务清单继续记录 `provides.serviceApi` 2，Web UI 随服务发布并只支持 `serviceApi` 2。

Ark Code 与 Agent Service 的界面更新入口都位于 About Ark Code 对话框。`Ark Code` 标签页显示版本、来源标识、发行或源码路径、候选版本检查、更新进度与五个步骤，并处理更新、回滚、取消与确认重启操作。`Agent Service` 标签页显示单个服务组件、来源标识、服务发行路径、随服务捆绑的 Web UI、更新源与已连接 IDE 客户端，提供预发布版本开关、检查更新、更新、带内联确认的回滚、任务进度以及确认重启与取消操作。两个标签页的 Installation details 默认折叠。

About 对话框的 Ark Code 与 Agent Service 标签页都显示来源标识。IDE 后端根据实际运行的发行目录是否位于 `<prefix>/releases/ide/` 下，并结合注册表中的 `ide` 条目与安装启动标记判断来源，源码快照报告 `installed: false`、`origin: "source"` 与空安装前缀。Agent Service 根据模块目录的真实路径是否位于 `<prefix>/releases/agent-service/` 下、注册表是否存在与源码模式标记判断来源，源码服务报告 `installed: false` 与 `origin: "source"`。配置与环境变量可以在源码版与安装版之间共享，来源标识以实际运行的发行路径为准。

Web UI 的服务更新入口位于 Settings > Maintenance 页面，该页面继续显示 Web UI 随 Agent Service 一同发布。

开发启动器实现的 IDE 更新与回滚操作工作区内的快照与状态文件。快照的角色轮换、回滚交换与失败恢复位于 `scripts/arkcode-dev/arkcode.mjs`。

## 正式发布

正式发布要求 CI 验证，prerelease 由开发启动器在本地完成并且不要求 CI。正式服务版本的版本号递增 MINOR 位，MAJOR 位只在操作者明确要求大版本发布时递增，`scripts/release-process.mjs` 校验请求的版本号属于下一个 MINOR 版本或下一个 MAJOR 版本。

服务正式发布使用候选工作区与 CI 工作流。`scripts/release-process.mjs` 负责准备候选版本、查询 CI 状态与发布标签，候选版本的构建与归档由 `scripts/build-release.mjs` 产生，产物校验由 `scripts/check-release.mjs` 执行。判定候选版本可用需要全部发布产物通过校验。`.github/workflows/release-agent.yml` 的 `build-service` 作业先构建 `agents-web` 再构建 `agent-service`，上传五个平台的 `arkcode-service-*` 归档，发布作业校验这五个归档并写入 `SHA256SUMS`，工作流不构建或上传独立的 Web 归档。

IDE 正式发布同样要求 CI 验证。当前仓库还没有产出 IDE 归档的 CI 作业，`scripts/arkcode-dev/arkcode.mjs build --stable` 与 `bin/arkcode.mjs release ide` 生成的本地归档用于 prerelease 与本地验证，IDE CI 作业建立后，正式 IDE 归档由该作业产出并通过验证。

发版凭据的存放与权限规则见 [项目管理规范](../standard/README.md#发版凭据)。

## 清理与保留

清理程序在会改动产物或状态的命令结束时执行，把过期产物移入工作区的 `.recycle_bin`。清理依据通道与组件的保留数量执行，同时保护版本角色、运行实例、进行中的任务与有未提交改动的 Git 工作区。组件保留规则只覆盖 `agent-service` 与 `ide`，旧版 `releases/agents-web` 与 `feed/agent-web` 目录保持原样，更新源索引中的 `agent-web` 数组在下一次写入时移除。相关实现位于 `scripts/feed-retention.mjs`、`scripts/formal-retention.mjs` 与 `scripts/arkcode-dev/arkcode.mjs`。
