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
| `agent-web` | `packages/agents-web/package.json` | 跟随服务版本，单独发行时使用同一版本号 |

IDE 与服务各自递增版本号。`packages/agents-web/package.json` 与服务版本保持一致，发布脚本会检查两者相等。

开发版本号采用 `<核心版本>-dev.<序号>` 形式，序号由启动器递增。正式版本在发布阶段确定。

## 工作区布局与快照

源码工作区使用工作区顶层的 `release/` 目录保存产物，路径规则与保留数量见 [项目管理规范](../standard/README.md#工作区目录与清理)。

- 开发快照保存在 `release/build/<标签>` 与 `release/preview/<标签>`。
- IDE 开发版本保存在 `release/prerelease/ide/<标签>`，正式版本保存在 `release/stable/ide/<版本>`。
- 更新源按通道与组件族存放在 `release/<通道>/<族>/feed`，暂存目录为 `stage/<版本>`。
- 状态文件保存在 `release/state`，记录快照索引、角色、运行实例与插件集合。

快照包含 `app/lib` 的副本、`package.json`、指向 `app/node_modules` 的链接与插件目录。`packages/*` 的构建产物由源码目录共享。快照的角色包含 `latest` 与 `backup`，发布与更新命令会轮换角色。

IDE 快照在创建后由 `bin/arkcode.mjs release ide` 打包并写入更新源，只有非旧版布局会执行打包。旧版布局保留快照与旧状态的兼容处理。

## 更新源

更新源是提供组件归档的目录或仓库，结构为 `<更新源>/<组件>/<版本>/` 下的归档与 `SHA256SUMS`，索引文件为 `<更新源>/index.json`。索引包含 `schemaVersion` 与三个组件的版本数组。

组件的安装目录名为 `agent-service`、`agents-web` 与 `ide`，组件名为 `agent-service`、`agent-web` 与 `ide`。归档名称、平台后缀与打包内容由 `scripts/component-release.mjs` 决定。

更新源按以下顺序获取：`ARKCODE_RELEASE_FEED`、安装目录下的 `<prefix>/feed`、GitHub Releases。GitHub Releases 的标签前缀为 `service-<版本>` 与 `ide-<版本>`。相关解析位于 `bin/platform.mjs` 与 `bin/arkcode.mjs`。

## 安装目录

安装目录保存组件的发行目录、组件注册表、本地更新源、运行目录与日志。`<ARKCODE_HOME>/install.json` 记录安装目录位置。

服务的源码安装与发行归档共用 `scripts/build-release.mjs` 的生产依赖复制逻辑。开发快照可以共享源码工作区的依赖，安装版的服务必须从自身的发行目录加载依赖。该约束避免工作区迁移或 Electron 的原生模块构建影响已安装的服务。
`bin/platform.mjs` 在暂存、复用和回滚时检查服务的依赖目录。`scripts/repair-service-dependencies.mjs` 负责迁移旧安装中的依赖链接，并与更新及重启流程共用安装目录的锁。

`components.json` 是安装状态的主要记录，包含当前版本、上一版本、服务接口版本、安装时间、失败状态与等待重启的事务。IDE 的版本状态同样记录在 `components.json`，IDE 启动与更新读取该记录。

安装器负责校验清单、暂存发行内容、写入注册表与创建用户级启动入口。安装器不会启动服务。系统安装入口的差异集中在 `install.mjs`，macOS 从发行版复制 Electron 应用 bundle 并改写应用信息，Windows 创建开始菜单快捷方式，Linux 不创建桌面入口。

默认安装目录存在两处实现，`install.mjs` 与 `bin/platform.mjs` 的默认值在 macOS 与 Linux 上不同。安装时以安装器打印的路径为准，或者通过 `--prefix` 显式指定目录，避免依赖默认值推断。

## 更新与回滚

服务更新采用安装与切换两个步骤。安装阶段下载、校验并暂存目标版本，在注册表写入等待重启的事务，任务状态结束于 `ready`。切换阶段停止旧进程、启动目标版本、检查健康状态并提交注册表，失败时恢复到上一版本。

切换阶段的接管逻辑位于 `bin/arkcode.mjs` 与 `packages/agent-service/src/components.ts`。服务收到切换请求后启动切换进程，等待切换进程记录接管信息。只有接管记录出现且切换进程存活时，服务才结束自身进程，代码注释说明了这一顺序的目的。

服务与 Web 在同一个事务中更新。服务更新会选择同版本的 Web 归档，缺少 Web 归档时检查已安装 Web 是否接受目标服务接口版本。

IDE 更新使用同一套安装与切换结构。切换阶段停止记录的旧 IDE 进程，启动目标版本并沿用记录的工作区，新进程存活后提交注册表。IDE 的界面更新入口位于 About 对话框，通过 `<prefix>/bin/arkcode.mjs` 调用更新命令。源码检出运行时不支持安装更新，对话框会显示对应提示。

服务与 Web 的界面更新入口位于同一对话框的 Agent Service 分区。该分区显示服务与 Web 的版本和发行路径，同时显示更新源以及任务的步骤与日志路径，并处理更新与回滚操作，以及取消与确认重启操作。

Web UI 的服务更新入口位于 Settings > Maintenance 页面。

开发启动器实现的 IDE 更新与回滚操作工作区内的快照与状态文件。快照的角色轮换、回滚交换与失败恢复位于 `scripts/arkcode-dev/arkcode.mjs`。

## 正式发布

服务正式发布使用候选工作区与 CI 工作流。`scripts/release-process.mjs` 负责准备候选版本、查询 CI 状态与发布标签，候选版本的构建与归档由 `scripts/build-release.mjs` 产生，产物校验由 `scripts/check-release.mjs` 执行。判定候选版本可用需要全部发布产物通过校验。

IDE 正式版本使用工作区快照构建，再由 `bin/arkcode.mjs release ide` 生成归档与 `SHA256SUMS`。IDE 归档当前在本地构建。

发版凭据的存放与权限规则见 [项目管理规范](../standard/README.md#发版凭据)。

## 清理与保留

清理程序在会改动产物或状态的命令结束时执行，把过期产物移入工作区的 `.recycle_bin`。清理依据通道与组件的保留数量执行，同时保护版本角色、运行实例、进行中的任务与有未提交改动的 Git 工作区。相关实现位于 `scripts/feed-retention.mjs`、`scripts/formal-retention.mjs` 与 `scripts/arkcode-dev/arkcode.mjs`。
