# 项目管理规范

## 目录

- [开发与发布流程](#开发与发布流程)
- [文档维护](#文档维护)
- [开发测试环境](#开发测试环境)
- [跨平台开发规则](#跨平台开发规则)
- [核心上游依赖管理](#核心上游依赖管理)

## 开发与发布流程

本节是开发与发布流程的权威来源。其他文档描述流程时引用本节，本地细节留在各自的文档中。

有两个可执行文件都叫 `arkcode`。桌面开发启动器是 `app/scripts/arkcode-dev/arkcode.mjs`，它在工作区的 `release/` 下构建快照并启动桌面实例，本节把启动器命令写成 `node scripts/arkcode-dev/arkcode.mjs <命令>`。agent 服务 CLI 是 `app/bin/arkcode.mjs`，在安装目录中由 `<prefix>/bin/arkcode` 提供，它负责服务的构建、启动、更新与回滚，本节把服务 CLI 命令写成 `arkcode <命令>`。

流程分为四个阶段。改动代码后流程自动执行到阶段 1 为止。阶段 2 到阶段 4 由操作者主动发起。

只改文档的改动不进入阶段 2 到阶段 4，直接提交并推送到 main，提交信息用 `docs: <说明>`。该类改动也可以留着与下一次 prerelease 的提交一起进入 main。

- 改动代码或执行发布工作的会话，在开始之前必须读本节。本节与其他说明冲突时以本节为准，两个 `AGENTS.md` 文件只承载入口说明与不可协商的规则。

### 工作区目录与清理

以下规则适用于源码检出的工作区。路径从工作区的顶层目录算起，命令在 `app/` 中执行。外部安装的目录结构保持不变。

- 工作区停用以下顶层目录（`data/`、`research/`、`tmp/`、`versions/`）。长期维护的脚本、资源和文档存入 `app/`。
- 临时工作使用 `.onetime/<YYYY-MM-DD>/<HHMMSS>-<说明>/`，包括临时日志、实验文件、截图、一次性脚本和测试工作区。用户在文件保留 7 天后自行清理，也可以随时清空 `.onetime/`。构建、运行、测试、发布和回退所需的文件必须独立于该目录。
- `devlog/` 只存放 Markdown 格式的开发记录。新增记录必须能独立阅读，正文直接写明工作结果、测试结论和关键数据。本地依赖仅限于 `app/` 内的文件。历史记录保持原样。

开发与发布流程管理 `release/` 下的产物。下表按目录分别列出最近保留的快照数或版本数。

| 用途 | 产物路径 | 保留数量 |
|---|---|---:|
| 开发构建 | `release/build/<label>/` | 2 |
| 预览 | `release/preview/<label>/` | 2 |
| IDE 开发版本 | `release/prerelease/ide/<label>/` | 3 |
| 服务开发版本 | `release/prerelease/service/` | 3 |
| IDE 正式版本 | `release/stable/ide/<version>/` | 2 |
| 服务正式版本 | `release/stable/service/` | 2 |

- IDE 的开发版本和正式版本的快照直接存放在对应的 `ide/` 下。正式版本使用 `node scripts/arkcode-dev/arkcode.mjs build --stable --label <version>` 构建。
- IDE 的开发版本打包产物写入 `release/prerelease/ide/feed/ide/<label>/`，索引为 `release/prerelease/ide/feed/index.json`。正式版本的打包产物通过 `node bin/arkcode.mjs release ide --from <快照目录> --feed <更新源>` 写入操作者指定的更新源。
- 服务的开发版本和正式版本各自在对应的 `service/` 下使用 `feed/index.json` 记录更新源的索引，使用 `stage/<version>/` 暂存产物。开发版本的本地更新源是 `release/prerelease/service/feed`。正式发布的作业目录是 `release/stable/service/process/<version>/`，其中的 `candidate/` 是候选版本的 Git worktree。
- `release/state/index.json` 记录快照和版本角色，`release/state/running.json` 记录运行中的实例，`release/state/plugin-set.json` 记录插件集合。执行 `node scripts/arkcode-dev/build-plugin-set.mjs` 生成插件集合文件。

每次会改动产物或状态的作业结束时，无论成功或失败，清理程序都将过期产物和可清理的作业残留移入工作区的 `.recycle_bin/`，并同步更新快照索引与更新源索引。
清理程序保留版本角色（`latest`、`backup`）对应的快照、运行中的实例及其依赖、进行中的作业和有未提交改动的 Git worktree。遇到目录结构或元数据异常时，清理程序跳过相关条目。保护规则优先于表中的保留数量。

在 `app/` 中执行 `node scripts/arkcode-dev/arkcode.mjs prune [--dry-run]` 可手动清理。`--dry-run` 只预览清理计划，`prune-archive` 是 `prune` 的别名。移入 `.recycle_bin/` 的文件仍占用磁盘空间，用户定期清空该目录以释放空间。

### 术语

- 源码方式：服务进程运行源码检出的构建产物，即 `app/packages/agent-service/dist/index.js` 与 `app/lib/agents-web`。在 `app/` 中使用 `node bin/arkcode.mjs source <命令>` 显式选择源码方式。源码版默认使用独立的配置目录和端口，About 对话框按实际运行路径显示 `Source build`，操作步骤见[安装指南](../guides/install.md#并行运行源码版与安装版)。
- 安装方式：组件进程运行安装目录下的发行内容，即 `<安装目录>/releases/agent-service/<版本>/` 与 `<安装目录>/releases/ide/<版本>/`，Web UI 位于服务发行目录的 `dist/agents-web/`，About 对话框按实际运行路径显示 `Installed release`。
- 安装目录：发行归档中的安装脚本写入的目录，`<安装目录>/components.json` 记录已安装组件。开发者也可以在 `app/` 中执行 `node bin/arkcode.mjs install --prefix <目录>` 创建安装目录。安装和更新流程都要求服务的发行目录包含独立的生产依赖。`<ARKCODE_HOME>/install.json` 记录安装目录的位置。环境变量 `ARKCODE_INSTALL_PREFIX` 与命令行选项 `--prefix` 保留原名。
- 更新源：提供组件归档的位置，例如 `release/prerelease/service/feed`、`release/prerelease/ide/feed`、安装目录下的 `feed/` 或 `yjr930/ark-code` 的 GitHub Releases。环境变量 `ARKCODE_RELEASE_FEED` 保留原名。
- 文档说明用户可见的概念时使用中文固定称法，英文只用于命令、环境变量、文件名与字段名。

### 版本号

IDE 与 agent service 各有一个版本号，两个版本号各自独立递增。版本号采用 `MAJOR.MINOR.PATCH` 三段形式。

- IDE 版本号写在 `app/package.json`，用于生成 IDE 快照的版本号和 `ide-<version>` 通道名。
- agent service 版本号写在 `app/packages/agent-service/package.json`。
- `app/packages/agents-web/package.json` 跟随 agent service 的版本号，Web UI 随 agent service 归档发布，文档与命令中不单独出现 agents-web 的版本号。
- 一次改动只涉及其中一个组件时，只递增该组件的版本号。
- prerelease 递增当前版本数字核心的 PATCH 位并写入不带后缀的 SemVer，例如 `0.8.0-dev.40` 的下一个 prerelease 版本是 `0.8.1`，`0.8.0` 的下一个 prerelease 版本是 `0.8.1`。
- release 递增当前版本数字核心的 MINOR 位并将 PATCH 位置为 0，例如服务版本 `0.8.2` 的下一个正式版本是 `0.9.0`。
- MAJOR 位只在操作者明确要求大版本发布时递增，例如从 `0.9.0` 发布 `1.0.0`。正式服务发布流程接受下一个 MINOR 版本或下一个 MAJOR 版本，拒绝任意 PATCH 版本与跨版本的 MAJOR 递增。
- `-dev.<n>` 后缀只用于 preview 与其他测试构建，由操作者通过 `--label <version>` 显式指定。正常 prerelease 版本采用不带后缀的 SemVer。
- prerelease 不要求 CI，release 要求 CI。

### 阶段 1 开发

- 发起方式：改动代码后自动执行到本阶段。
- 修改代码，然后按改动所属的包类型执行检查和构建。服务与 Node 侧包按包构建，例如 `npm run check --workspace @arkcode/agent-service` 与 `npm run build:agent-service`。Theia 扩展包（例如 `packages/markdown-editor`、`packages/editor-app`、`packages/app-bar`、`packages/ide-themes`）编译后还需要执行 `npx theia build --mode development` 才会打包进 `app/lib`，执行 `npm run build --workspace <包名>` 只更新 `packages/<包名>/lib`。
- 提交前按[文档维护](#文档维护)规则更新受影响的文档。
- 构建本地测试实例：先执行 `node scripts/arkcode-dev/arkcode.mjs build --label <label>` 生成 `release/build/<label>/` 快照，再执行 `node scripts/arkcode-dev/arkcode.mjs start <label>` 启动该快照。`build --label` 会先执行全部包的构建、`npx theia build --mode development` 与 Electron 入口复制，再快照 `app/lib`。
- 源码改动只能通过新快照进入正在运行的实例，`restart`、`switch` 与 `rollback` 只在已存在的快照之间切换。会话本身运行在这个 IDE 内部，停止或重启实例会结束会话，因此验证路径交给操作者，即先执行 `build --label <label>`，再执行 `start <label>`，或者先更新 `app/lib` 再执行 `preview` 命令。
- `release/build/<label>/lib` 是 `app/lib` 的副本，`release/build/<label>/node_modules` 链接到 `app/node_modules`。`create` 与 `preview` 只复制当前 `app/lib`，不执行编译。执行 `preview` 前必须确认 `app/lib` 已由本次构建更新。Theia 扩展包打包进 `app/lib/frontend` 与 `app/lib/backend` 的产物属于快照，改动后需要先执行 `npx theia build --mode development` 或 `build --label <label>`，再重建快照。直接位于 `packages/<包>/lib` 的构建产物由所有快照共享。
- 改动界面代码后，在把 `preview` 或 `start` 命令交给操作者之前，确认 `app/lib/frontend/bundle.js` 与 `app/lib/frontend/bundle.css` 的修改时间不早于源码改动，并确认它们包含本次改动。
- 本阶段不执行 `git commit`，也不执行 `git push`。

### 阶段 2 preview

- 发起方式：操作者主动发起。
- 执行 `node scripts/arkcode-dev/arkcode.mjs preview [workspace] [--label <name>]`。启动器在 `release/preview/<label>/` 下生成快照，默认标签为 `<version>-preview`。启动器启动预览实例，供操作者与当前实例并行验证。
- `preview` 只快照现有 `app/lib`，不执行编译。执行前确认阶段 1 的构建已更新 `app/lib`。
- 同一标签的预览实例正在运行时，`preview` 返回 already-running 并保留旧快照。需要刷新预览时先执行 `stop <label>`，再重新执行 `preview`。
- 执行 `node scripts/arkcode-dev/arkcode.mjs stop <label>` 结束该实例。
- 本阶段不提交代码。

### 阶段 3 prerelease

- 发起方式：操作者主动发起。
- 生成 prerelease 版本号之前，先读取本次要递增的组件的当前版本号。IDE 版本读 `app/package.json`，服务版本读 `app/packages/agent-service/package.json`。
- 版本号由脚本推导，会话不向操作者询问版本号的选取方式。不带 `--bump` 的 `prerelease` 递增当前版本数字核心的 PATCH 位并写入纯 SemVer，所以 `0.8.0-dev.40` 变成 `0.8.1`，`0.8.0` 变成 `0.8.1`。`--bump` 与 `--label` 只在操作者明确要求移动版本号或指定标签时使用，`--bump major` 由操作者明确要求时使用，`--label` 可以指定任意合法 SemVer 并用于 preview 与其他测试构建的 `-dev.<n>` 标签。
- 执行 `node scripts/arkcode-dev/arkcode.mjs prerelease --component <ide|service|both> [--bump <major|minor|patch>] [--label <version>] [--dry-run]`。
- 该命令只递增指定组件的版本号，新版本号采用脚本推导的纯 SemVer。该命令接着构建该组件的产物，然后提交并推送到 main。
- prerelease 不要求 CI。
- IDE 的产物是 `release/prerelease/ide/<label>/` 快照。构建快照时，启动器轮换 `latest` 与 `backup` 角色。
- 非旧版布局下，IDE 快照创建完成后，启动器执行 `node bin/arkcode.mjs release ide --from <快照目录> --feed release/prerelease/ide/feed`，将归档与 `SHA256SUMS` 写入 `release/prerelease/ide/feed/ide/<label>/` 并合并索引 `release/prerelease/ide/feed/index.json`。旧版布局跳过 IDE 打包，只保留快照。
- 服务的构建流程在 `release/prerelease/service/stage/<version>/` 暂存产物，将归档写入 `release/prerelease/service/feed`，并合并更新源的索引 `release/prerelease/service/feed/index.json`。
- 服务与 IDE 两个组件都通过 `arkcode release` 打包与注入。当已安装前缀的 `components.json` 列出该组件时，`arkcode release` 在写完本地更新源后自动把产物注入 `<prefix>/feed/<component>/<version>/` 并合并 `<prefix>/feed/index.json`，`--no-inject` 跳过注入。
- 提交信息按 `--component` 的取值取对应形式。
- `--component ide` 的提交信息是 `prerelease(ide): <IDE 版本>`。
- `--component service` 的提交信息是 `prerelease(service): <服务版本>`。
- `--component both` 的提交信息是 `prerelease(ide+service): <IDE 版本> / <服务版本>`。
- 命令结束前打印本次要执行的替换命令。
- 对于通过 `source start` 启动的源码版，先在 `app/` 中执行 `node bin/arkcode.mjs source build`，再执行 `node bin/arkcode.mjs source restart`。对使用原有默认配置目录的源码实例，沿用 `arkcode service restart`。
- 安装方式替换服务的命令是服务 CLI 的 `arkcode update service --to <version> --allow-prerelease`，执行前将环境变量 `ARKCODE_RELEASE_FEED` 设为本地更新源 `release/prerelease/service/feed` 的绝对路径。Ark 菜单 > About Ark Code 的 Updates 卡片只覆盖 IDE，服务更新使用这条命令。
- 安装方式替换 IDE 的主入口是 Ark 菜单 > About Ark Code 的 Updates 卡片。prerelease 已经把归档注入 `<prefix>/feed`，操作者在该卡片勾选 `Include pre-releases`，点击 `Check for updates`，完成更新暂存后点击 `Restart to Update`。
- IDE 替换的备选入口是 CLI，执行 `arkcode update ide --to <version> --allow-prerelease --no-restart --wait`。该命令在 `<prefix>/components.json` 写入等待重启的事务，随后在 Ark 菜单 > About Ark Code 点击 `Restart to Update`，或者执行 `arkcode __switch --job <jobId>`，完成切换。归档已经注入 `<prefix>/feed`，这条命令从 `<prefix>/feed` 读取该版本，脚本打印的这条命令不带 `ARKCODE_RELEASE_FEED`。会话运行在 IDE 内部时，这两个延迟重启选项让重启由操作者在卡片上触发。
- 源码检出的 IDE 使用开发启动器的 `build --label <label>`、`start <label>` 与 `preview` 命令。
- 只改文档的改动按本节开头的规则直接提交，不占用组件版本号。

### 阶段 4 release

- 发起方式：操作者主动发起。
- 发布范围：操作者说明本次发布的是 agent service 还是 IDE。
- 正式版本号递增当前版本数字核心的 MINOR 位并将 PATCH 位置为 0，例如 `0.8.2` 的下一个正式版本是 `0.9.0`。操作者明确要求大版本发布时，正式版本号递增 MAJOR 位，例如从 `0.9.0` 发布 `1.0.0`。
- 正式版本发布要求 CI 验证。`scripts/release-process.mjs` 校验请求的版本号属于下一个 MINOR 版本或下一个 MAJOR 版本，并校验 Release Agent 工作流上传的候选产物。
- agent service：正式发布流程在 `release/stable/service/process/<version>/` 下维护候选版本的 Git worktree 和发布状态。执行 `npm run release:prepare -- --version <正式版本>`，等待 CI 工作流完成。接着执行 `npm run release:status -- --version <version> --watch`，再执行 `npm run release:publish -- --version <version>`。最后一条命令创建 `service-<version>` tag 与附带 `SHA256SUMS` 的 GitHub Release。正式版本的服务更新源写入 `release/stable/service/feed`，已安装前缀存在该组件时通过同一个 `arkcode release` 命令注入 `<prefix>/feed`。
- IDE：在 `app/package.json` 递增正式版本号。IDE 正式发布同样要求 CI 验证。当前仓库还没有产出 IDE 归档的 CI 作业，`node scripts/arkcode-dev/arkcode.mjs build --stable --label <version>` 在 `release/stable/ide/<version>/` 下构建快照，`node bin/arkcode.mjs release ide --from release/stable/ide/<version> --feed <更新源>` 生成 `arkcode-ide-<version>-<platform>-<arch>.tar.gz` 或 `.zip` 与 `SHA256SUMS`，这些本地归档命令用于 prerelease 与本地验证，直到 IDE CI 作业建立并产出通过验证的正式 IDE 归档。
- 正式版本的版本号只在阶段 4 确定。

### 发版凭据

- 阶段 4 使用的 GitHub 令牌保存在 `<ARKCODE_HOME>/credentials/github-token`。`<ARKCODE_HOME>` 的默认值是 `~/.arkcode`。文件内容只包含令牌本身，文件权限为 `0600`，凭据目录的权限为 `0700`。
- 凭据文件位于工作区之外。Git 仓库与文档中不记录令牌内容。
- 发版脚本按以下顺序查找令牌（`GH_TOKEN` 环境变量、`GITHUB_TOKEN` 环境变量、凭据文件）。
- 令牌需要读取 GitHub Actions 运行记录与仓库内容的权限，创建 Release 与 Tag 时还需要写入权限。
- 更新令牌时先覆盖凭据文件并确认权限，再在 GitHub 上撤销旧令牌。

### 插件排除列表

- `app/package.json` 的 `theiaPluginsExcludeIds` 是排除插件的唯一来源。
- 全量构建在 `theia download:plugins` 之后执行 `scripts/prune-plugins.mjs`，该脚本把匹配排除列表的插件目录移动到 `.recycle_bin`，所以全量构建不会留下被排除的插件目录。
- 快照创建与实例启动读取对应版本的 `package.json` 排除列表，清理失效的插件链接，并把被排除的插件目录移动到 `.recycle_bin`，所以在其他机器上执行 prerelease 以及在用户安装新版本后执行更新时，排除列表都会生效。

## 文档维护

文档体系入口是 [docs/README.md](../README.md)。文档分为 spec、规范、指南、开发计划、调研与归档，spec 位于 `docs/spec/`，规范位于 `docs/standard/`，指南位于 `docs/guides/`，开发计划位于 `docs/plans/`，通用调研位于 `docs/research/`，历史文档位于 `docs/archive/`。

- 唯一权威原则：同一主题只在一处维护权威说明。规范记录流程与规则，spec 记录架构索引、设计理由与模块关联，指南记录操作步骤，其他文档引用对应条目。
- 代码是最终权威。spec 与代码冲突时，以代码行为为准，并在本次迭代中修正 spec。
- 每次迭代更新文档。阶段 1 开发完成前，检查受影响的 spec、规范与指南段落，把文档改动与代码改动放在同一次提交。阶段 3 prerelease 提交前，确认文档与新行为一致。
- 新增架构关系、设计理由或跨模块约束时写入 spec。修改开发、发布或跨平台规则时更新本节文档。修改用户可见的操作方式时更新指南。行为细节变化且不影响索引、理由与规则时，spec 保持不变。
- spec 不复制代码细节。字段清单、路由表、参数、常量与算法属于代码内容，spec 只记录代码位置与关联说明。
- 历史设计记录与旧调研移入 `docs/archive/`，保留原文，不作为当前行为的依据。
- 只改文档的改动按本节开头的规则直接提交并推送到 main，提交信息用 `docs: <说明>`。
- 文档更新与代码改动不一致时，按本规则在后续迭代中修正，不把不一致的说明留作现状描述。

## 开发测试环境

Web UI 由 `packages/agents-web` 提供，由 `packages/agent-service` 托管，IDE 连接该服务。

桌面端需要同时支持 Windows 和 macOS，两个平台都持续迭代。

共享代码的开发和检查可以在 WSL 或 macOS 中进行。

Windows 桌面端的构建和验证在 Windows 主机上进行。

macOS 桌面端的构建和验证在 macOS 主机上进行，环境见 `docs/spec/environment.md`。

## 跨平台开发规则

- 两个平台共用同一套代码与同一个 Git 分支，不维护平台分支。
- 业务代码不直接判断平台。平台差异集中在下列位置，新增差异也放在对应位置：
  - Electron 主进程窗口与菜单：`packages/*/src/electron-main`
  - Electron 前端外壳：`packages/*/src/electron-browser`
  - 主机侧系统调用（shell、路径、外部程序、进程表）：`packages/agent-service/src` 中的 `terminal-shells.ts`、`terminal.ts`、`node-pty-spawn-helper.ts`、`file-links.ts`、`windows-bash-job.ts`，`packages/agents/src/backend/terminal` 中的 `terminal-shells.ts`、`terminal-service.ts`、`node-pty-spawn-helper.ts`，`packages/agents/src/backend/agent-service/external-links.ts`，以及 `packages/app-bar/src/electron-main/process-metrics.ts`
  - 界面快捷键文字：`packages/agents/src/ui/keyboard.ts` 与 Web 辅助文件 `packages/agents-web/src/keyboard.ts` 都按客户端平台生成快捷键文字，Theia 包继续使用 `@theia/core/lib/common/os` 的 `isOSX`
  - 开发启动器：`scripts/arkcode-dev/arkcode.mjs` 顶部的平台常量与 `killProcessTree`、`activateWindow`
- 快捷键使用 Theia 的 `ctrlcmd` 写法；界面上显示的快捷键文字按平台显示。
- 主机平台与界面平台可能不同（Web 外壳可以连接另一台主机）：判断键盘习惯读取客户端平台，判断 shell 与路径读取主机平台。
- 修改了平台相关的位置时，提交说明写明在哪个平台验证过，另一个平台的验证列入待验证事项。
- 开发验证启动实例时使用启动器的 `--cdp 9233`，通过 CDP 完成截图、读取 DOM 与注入按键；已安装 IDE 的启动入口不携带该选项。
- 发布版本前，两个平台都按 [双平台冒烟清单](#双平台冒烟清单) 验证。

### 可选的 Rust 组件

开发快照和发布归档默认沿用 Node 的构建流程。需要验证原生组件时，在目标平台上准备 Rust stable 工具链，并在执行原有构建命令前设置环境变量 `ARKCODE_BUILD_RUST=1`。CI 通过同名的仓库变量选择此流程。运行时的开关独立设置，见[安装指南](../guides/install.md#源码版的-rust-查询实验)。

`scripts/native-components.mjs` 检查主机与目标的系统和架构，并通过 Cargo 按锁定的依赖构建。服务的归档在 `native/` 中包含查询程序（`source_status`、`session_search`）与终端程序（`arkcode-pty-host`、`rust-pty.cjs`）。IDE 的归档在 `packages/agents/native/` 中包含 `arkcode-pty-host`。Windows 的可执行程序带有 `.exe` 后缀。Node-API 的测量程序独立于归档。

对已准备的目录执行归档时，构建脚本会核对所选的原生文件。验证时应在启用构建开关的环境中运行 `node --test scripts/native-components.test.mjs scripts/service-payload.test.mjs`，再按下方清单验证目标平台的安装与启动。已安装的同版本目录可以复用，因此新增原生组件需要随新版本分发。

### 双平台冒烟清单

1. 全量构建 `npm run build` 成功，原生模块 rebuild 无错误。
2. 启动后主窗口进入 ready 状态，插件同步数量与上一版本一致。
3. 应用栏位于窗口左侧，菜单行位于窗口顶部，Agent、Editor、Terminal 三个应用都能切换。
4. 窗口控件与拖动区：三个窗口按钮（最小化、最大化、还原）在右上角可见可点；菜单行空白与全区域应用的标题条带可以拖动窗口，可点击元素（菜单项与应用栏按钮）保持响应。
5. Editor：打开文件、编辑保存、Markdown 编辑器打开与关闭源码编辑。
6. Agent：新建会话，输入框粘贴文字与图片。
7. Terminal：默认 shell 启动；粘贴；复制选区（macOS `Cmd+C`，Windows `Ctrl+Shift+C`）；`Ctrl+C` 中断正在运行的命令；右键打开终端上下文菜单并遵循右键行为设置；多行粘贴确认按粘贴确认设置出现。
8. 开发启动器：`build`、`start`、`restart`、`stop` 后没有残留进程。

## 核心上游依赖管理

### 管理原则

- 优先不改动上游项目的代码。
- 上游项目的版本先冻结（freeze），后续再单独设计依赖更新流程。
- 每个上游依赖都需要记录仓库地址、冻结版本、依赖形式和首次冻结时间。

### 上游补丁

对冻结版本的改动以 patch-package 补丁保存在 `app/patches/`，依赖安装后由 `postinstall` 重新应用。改动上游代码时在源码上完成修改并重新生成对应补丁，不保留直接编辑 `node_modules` 的结果。

| 补丁 | 改动内容 |
|---|---|
| `@theia+core+1.74.0.patch` | 窗口被遮挡时前端启动与布局等待仍能结束，允许重新加载当前页面。连接状态服务的 ping 请求在 offlineTimeout 之后超时，后端无响应时状态报告为 Offline。预加载阶段的 `OSPreloadContribution` 在 1.5 秒后使用本地平台兜底，不再等待不可达的远端 `getBackendOS` |
| `@theia+ai-core+1.74.0.patch` | 技能提示协调器不阻塞前端启动，技能扫描完成后异步注册技能命令 |
| `@theia+remote+1.74.0.patch` | remote 安装与连接流程的适配，包括安装进度上报、本地归档写入磁盘完成后再上传，以及上传后按文件大小校验并在不一致时回退到流式复制。SSH 连接支持保活和取消连接请求，连接结束时清理转发通道并通知本机的重连服务。取消信号传递到远程初始化的各个步骤，包括下载 Node.js、打包与上传、执行命令和解压，取消时结束 HTTP 请求、文件流和 SSH 通道，并删除未完成的临时文件 |
| `@earendil-works+pi-codemode+1.8.0.patch` | 当脚本尝试调用提问工具或委派工具时，QuickJS 向宿主报告调用失败，并提示模型直接调用对应的工具 |
| `@earendil-works+pi-coding-agent+1.8.0.patch` | Ark Code 的会话按目录归属，文件头省略工作区路径，分支来源使用文件名； `find` 与 `grep` 工具在 Windows 上隐藏子进程窗口，MCP 连接按 agent-service 进程复用，支持空闲退出及显式选择的匿名工具共享。工作区关闭时释放相应订阅 |

### 上游依赖清单

| 上游项目 | 仓库地址 | 冻结版本 | 依赖形式 |
|---|---|---|---|
| theia | https://github.com/eclipse-theia/theia | 1.74.0 | npm 包（`@theia/*`） |
| pi | https://github.com/earendil-works/pi | 1.8.0 | npm 包（`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 和 `@earendil-works/pi-schema`） |

### 版本冻结与更新规则

- 冻结版本写入 `package.json` 和 `package-lock.json`。
- `package-lock.json` 必须提交到 Git。
- 升级前先验证兼容性，再单独提交升级记录。
- 升级记录需要包含：上游项目、升级前版本、升级后版本、升级原因、验证结果。
