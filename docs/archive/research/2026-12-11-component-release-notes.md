# Ark Code 组件发布与自举更新：参考资料

> **历史资料（2026-12-11）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../standard/README.md)为准。

日期：2026-12-11
用途：为 agent service、agent web、IDE 各自独立版本与自举更新的设计文档提供事实材料。
参照实现：`yjr930/pi-ark` 的 0.1.22-dev.5（提交 `503cdef60354fcc275050dd41ca3cb6b7b6b8bfc`）。下文的 `pi-ark/` 表示该提交的源码目录。
研究方式：阅读源码与既有文档，未执行构建、启动或停止操作。
标记约定：`[推断]` 表示由代码结构推出的结论，`[待确认]` 表示需要实测或需要上游确认的条目。

## 1. 摘要

- pi-ark 以安装 prefix 为单位维护发布状态：发布目录为 `<prefix>/releases/<version>`，当前版本与上一版本分别记录在 `current` 与 `previous`。
- pi-ark 在 POSIX 上用符号链接表达 `current` 与 `previous`，在 Windows 上用 `<prefix>/release-state.json` 记录绝对路径（`pi-ark/scripts/platform.mjs:76`）。
- pi-ark 的更新顺序为：查询 GitHub latest release、选择平台资产、下载、`verifyRelease` 预检、`stageRelease` 落盘、`switchRelease` 切换、重启服务并做健康检查，启动失败时由 `restoreFailedRelease` 回到上一版本（`pi-ark/scripts/pi-ark.mjs:457`）。
- pi-ark 在下载环节没有 SHA256 校验，完整性依赖 HTTPS、GitHub 发布通道、资产大小与 `RELEASE.json` 自检（`pi-ark/scripts/pi-ark.mjs:142`、`pi-ark/scripts/pi-ark.mjs:431`）。
- Ark Code 当前的桌面版本快照只包含 `lib`、`package.json`、`node_modules` 联接与插件目录，服务代码与 `bin/arkcode.mjs` 不在快照内（`app/scripts/arkcode-dev/arkcode.mjs:673`）。
- Ark Code 的服务由 `app/packages/agent-service/dist/index.js` 启动，CLI 在 `app/bin/arkcode.mjs`，两者都以源码目录为基准解析路径，与 `versions/<version>` 快照没有绑定关系（`app/bin/arkcode.mjs:23`）。
- agent web 的产物目录在服务模块加载时确定，切换目录需要重启服务进程（`app/packages/agent-service/src/index.ts:443`）。
- agent service 的 `/api/health` 返回服务包版本与 home，没有 API 版本号字段，IDE 与 Web 都按路径与 JSON 形状直接调用（`app/packages/agent-service/src/index.ts:111`）。

## 2. pi-ark 发布机制

### 2.1 安装布局与状态文件

- 安装 prefix 的默认值按平台计算：Linux 系统安装为 `/opt/pi-ark` 与 `/var/lib/pi-ark`，macOS 为 `~/Library/Application Support/Pi-Ark/app`，Windows 为 `%LOCALAPPDATA%\Pi-Ark\app`，其他平台为 `~/.local/share/pi-ark`（`pi-ark/scripts/platform.mjs:8`）。
- 非默认实例在目录名后加 `-<instance>` 后缀（`pi-ark/scripts/platform.mjs:9`）。
- 安装布局包含 `current`、`previous`、`releases/<version>`、`install.json`、`bin/` 下的稳定入口（`pi-ark/docs/architecture.md:1066`）。
- 数据目录与发布目录分离，安装器拒绝把数据目录放进 `releases` 内（`pi-ark/scripts/install-release.mjs:57`）。
- 发布状态文件为 POSIX 的 `current` 与 `previous` 符号链接，Windows 的 `<prefix>/release-state.json`（`pi-ark/scripts/platform.mjs:76`）。
- 切换过程中的状态快照写入 `<prefix>/pending-release.json`，内容为 `{ current, previous }`，仅在存在 `previous` 时写入（`pi-ark/scripts/platform.mjs:102`）。
- 安装元数据写入 `<prefix>/install.json`，字段为 `mode`、`nodePath`、`instance`、`dataDir`、`cliName`、`serviceName`、`environment`，systemd 模式另有 `memoryHigh` 与 `memoryMax`（`pi-ark/scripts/install-release.mjs:113`）。
- 后台管理器的运行状态写入 `<prefix>/run/daemon.json`，字段包含 `pid`、`token`、`prefix`、`dataDir`、`controlPort`、`release`、`version`、`childPid`、`healthy`、`logPath`（`pi-ark/scripts/pi-ark.mjs:316`）。
- 日志写入 `<prefix>/logs/pi-ark.log`（`pi-ark/scripts/pi-ark.mjs:159`）。
- `releases/<version>` 是发布内容的完整副本，已存在的版本目录会直接复用，不会覆盖运行中的目录（`pi-ark/scripts/platform.mjs:120`）。

### 2.2 release state 的读写与平台分支

- `readReleaseState` 在 Windows 读取 `release-state.json`，校验 `current` 与 `previous` 必须是绝对路径，缺失文件时返回空对象（`pi-ark/scripts/platform.mjs:77`）。
- `readReleaseState` 在 POSIX 对 `current` 与 `previous` 执行 `realpath`，链接不存在时视为未安装（`pi-ark/scripts/platform.mjs:84`）。
- `writeReleaseState` 要求 `state.current` 为绝对路径，`state.previous` 存在时同样要求绝对路径（`pi-ark/scripts/platform.mjs:91`）。
- Windows 分支把状态写入 `release-state.json`，写入过程使用 `atomicJson`（`pi-ark/scripts/platform.mjs:94`）。
- POSIX 分支为每个指针创建临时符号链接，再 `rename` 到 `current` 或 `previous`，先写 `previous` 再写 `current`（`pi-ark/scripts/platform.mjs:95`）。
- `atomicJson` 以 `0600` 写入临时文件，再 `rename` 到目标；Windows 上遇到 `EPERM`、`EACCES`、`EBUSY` 时在 5 秒内重试（`pi-ark/scripts/platform.mjs:61`）。
- `switchRelease` 先对目标目录执行 `realpath`，目标与 `current` 相同时直接返回（`pi-ark/scripts/platform.mjs:104`）。
- `switchRelease` 生成 `{ current: destination, previous: state.current }`，存在 `previous` 时先写 `pending-release.json`，再写正式状态（`pi-ark/scripts/platform.mjs:106`）。
- `restoreFailedRelease` 要求当前状态仍等于 `pending.current`，否则报 “Release changed during startup health check”，随后把 `current` 与 `previous` 对调并删除 `pending-release.json`（`pi-ark/scripts/platform.mjs:112`）。
- `stageRelease` 校验版本字符串，在 `releases` 下创建 `.install-` 临时目录，复制时在 Windows 上解引用符号链接、在 POSIX 上保留链接，最后 `rename` 到 `releases/<version>`（`pi-ark/scripts/platform.mjs:120`）。
- `rename` 遇到 `EEXIST` 或 `ENOTEMPTY` 时视为其他进程已完成落盘，继续使用目标目录（`pi-ark/scripts/platform.mjs:129`）。
- 资产命名为 `pi-ark-<version>-<platform>-<architecture>.<zip|tar.gz>`，Windows 使用 `zip`，其他平台使用 `tar.gz`（`pi-ark/scripts/platform.mjs:22`）。
- 版本校验使用正则 `^[0-9A-Za-z][0-9A-Za-z.+_-]*$`，拒绝空字符串与带路径分隔符的值（`pi-ark/scripts/platform.mjs:28`）。
- 版本比较按三段数字与 prerelease 段比较，prerelease 段内数字按数值比较，其他按字符串比较（`pi-ark/scripts/platform.mjs:38`）。
- 解压时 Windows 调用 PowerShell 的 `Expand-Archive`，其他平台调用 `tar -xzf`（`pi-ark/scripts/platform.mjs:176`）。

### 2.3 更新流程

- 更新入口为 `updateRelease`，命令名为 `update`（`pi-ark/scripts/pi-ark.mjs:535`）。
- 发布源为 `https://api.github.com/repos/<owner>/<repo>/releases/latest`，仓库默认 `yjr930/pi-ark`，可用 `PI_ARK_RELEASE_REPOSITORY` 覆盖（`pi-ark/scripts/pi-ark.mjs:20`）。
- 版本号取自 `tag_name` 并去掉前缀 `v`，随后用 `validateVersion` 校验（`pi-ark/scripts/pi-ark.mjs:460`）。
- 资产按 `releaseAssetName` 精确匹配 `assets[].name`，找不到时报告 “Release asset ... is unavailable”（`pi-ark/scripts/pi-ark.mjs:462`）。
- 当前版本的 `RELEASE.json` 与目标版本相同时输出 “is already current” 并直接返回（`pi-ark/scripts/pi-ark.mjs:466`）。
- 下载使用临时目录 `pi-ark-update-`，下载请求超时 300 秒，按资产 `size` 与 `content-length` 计算进度，每 2 秒输出一次已下载大小（`pi-ark/scripts/pi-ark.mjs:431`）。
- 下载完成后解压到 `<temporary>/extracted`，发布根目录按 `pi-ark-<version>-<platform>-<arch>` 命名（`pi-ark/scripts/pi-ark.mjs:472`）。
- 预检调用 `verifyRelease`，校验 `RELEASE.json` 的 `version`、`platform`、`architecture`，读取必需文件，并以子进程导入 pi SDK 与 `node-pty` 验证依赖可加载（`pi-ark/scripts/pi-ark.mjs:142`）。
- 预检读取的必需文件为 `apps/server/dist/index.js`、`apps/web/dist/index.html`、`scripts/pi-ark.mjs`、`scripts/setup.mjs` 与 pi SDK 的 `package.json`（`pi-ark/scripts/pi-ark.mjs:148`）。
- 目标版本写入 `RELEASE.json` 的版本必须与资产版本一致，否则报 “Release version does not match the downloaded asset”（`pi-ark/scripts/pi-ark.mjs:479`）。
- 落盘后再次对目标目录执行 `verifyRelease`，然后 `switchRelease`，最后在未指定 `--no-restart` 时重启服务（`pi-ark/scripts/pi-ark.mjs:481`）。
- 服务重启在 systemd 模式执行 `systemctl restart` 并每 5 秒输出等待进度，在 portable 模式转交后台管理器的 `restart`（`pi-ark/scripts/pi-ark.mjs:122`）。
- 下载与切换阶段没有 SHA256、签名或校验和文件，资产完整性由 HTTPS 与 GitHub 发布通道提供，`asset.size` 只用于进度显示（`pi-ark/scripts/pi-ark.mjs:432`）。
- 启动时的预检失败会触发恢复：portable 的 `startPortable` 在 `verifyRelease` 失败且 `pending.current` 等于当前版本时调用 `restoreFailedRelease` 并改用 `pending.previous`（`pi-ark/scripts/pi-ark.mjs:233`）。
- supervisor 在子进程启动后执行最多 30 次健康检查，每次间隔 1 秒；失败时先停止子进程，存在匹配的 `pending` 时恢复上一版本并重新进入启动循环（`pi-ark/scripts/pi-ark.mjs:390`、`pi-ark/scripts/pi-ark.mjs:397`）。
- 健康检查通过后 supervisor 删除 `pending-release.json` 并把 `healthy` 写入运行状态（`pi-ark/scripts/pi-ark.mjs:404`）。
- supervisor 在子进程退出后按 1 秒间隔重新读取 `current` 并重启，日志输出 “Pi-Ark server exited; restarting from the selected release”（`pi-ark/scripts/pi-ark.mjs:411`）。
- 启动前 supervisor 会先请求一次 `/api/health`，成功时报告 “The configured listen address already serves another process”（`pi-ark/scripts/pi-ark.mjs:371`）。

### 2.4 回滚流程

- `rollbackRelease` 读取 `current` 与 `previous`，任一缺失或两者相同则报 “A previous Pi-Ark release is unavailable”（`pi-ark/scripts/pi-ark.mjs:489`）。
- 回滚前对 `previous` 执行 `verifyRelease`，随后 `switchRelease`，此时旧 `current` 成为新的 `previous`（`pi-ark/scripts/pi-ark.mjs:493`）。
- 回滚在未指定 `--no-restart` 时同样重启服务（`pi-ark/scripts/pi-ark.mjs:496`）。
- `rollback` 只接受 `--no-restart`，没有 `--to` 与 `--force` 选项（`pi-ark/scripts/pi-ark.mjs:42`）。
- 回滚依赖 `pending-release.json` 完成启动失败恢复，页面侧的回滚流程在响应后等待 5 秒再触发重启（`pi-ark/docs/architecture.md:754`）。

### 2.5 命令、选项、健康检查与退出码

- 命令表为 `setup`、`serve`、`start`、`stop`、`restart`、`status`、`logs`、`password`、`update`、`rollback`、`verify`、`mcp`、`help`（`pi-ark/scripts/pi-ark.mjs:32`）。
- `verify` 对 `--release <path>` 或当前源码目录执行 `verifyRelease`，成功输出版本与 “release check passed”（`pi-ark/scripts/pi-ark.mjs:537`）。
- `status` 在 portable 模式输出管理器状态 JSON，未处于健康状态时把退出码设为 1（`pi-ark/scripts/pi-ark.mjs:273`）。
- `status` 在没有运行状态时输出 `running: false`、`healthy: false`、`prefix`、`dataDir`、`current`、`logPath`（`pi-ark/scripts/pi-ark.mjs:277`）。
- `restart` 在 portable 模式先 `stopPortable` 再 `startPortable`，两者都在 `withManagerLock` 的命令锁内执行（`pi-ark/scripts/pi-ark.mjs:300`）。
- `logs` 只读取日志尾部 256 KB，`--follow` 每 500 毫秒追加新内容（`pi-ark/scripts/pi-ark.mjs:281`）。
- 健康检查目标为 `GET /api/health`，判定条件为 HTTP 200 且 JSON 的 `status` 等于 `ok`，单次超时 2 秒，监听地址为 `0.0.0.0` 或 `::` 时改用 `127.0.0.1`（`pi-ark/scripts/platform.mjs:184`）。
- portable 启动等待最多 240 次、每次 250 毫秒，即 60 秒（`pi-ark/scripts/pi-ark.mjs:254`）。
- portable 停止等待最多 240 次、每次 250 毫秒，超时后报 “Background manager is still stopping”（`pi-ark/scripts/pi-ark.mjs:216`）。
- 主入口捕获异常后输出 `Error: <message>` 并把 `process.exitCode` 设为 1，未知命令输出帮助并设退出码 1（`pi-ark/scripts/pi-ark.mjs:541`）。
- 安装器的 `--deferred-restart <seconds>` 使用 `systemd-run --on-active` 延迟重启，取值 1 到 300，portable 模式不接受该选项（`pi-ark/scripts/install-release.mjs:68`）。

### 2.6 安装入口与环境注入

- 稳定入口 `<prefix>/bin/<cliName>.mjs` 在安装时生成，内容为：合并安装环境、读取 `readReleaseState(prefix)`、导入 `<current>/scripts/pi-ark.mjs`（`pi-ark/scripts/install-release.mjs:116`）。
- 入口注入的环境变量为 `NODE_ENV=production`、`PI_ARK_NODE_PATH`、`PI_ARK_HOME`、`PI_ARK_AGENT_DIR`、`PI_ARK_INSTALL_PREFIX`、`PI_ARK_INSTANCE`、`PI_ARK_BASE_PATH`、`PI_ARK_SERVICE_NAME`、`PI_ARK_CLI_NAME`、`PI_ARK_PORTABLE`，可选的 `PI_ARK_PORT`（`pi-ark/scripts/install-release.mjs:103`）。
- POSIX 启动脚本为 `#!/bin/sh` 加 `exec <node> <cliPath> "$@"`，Windows 生成 `.cmd` 并对路径中的 `%` 加倍（`pi-ark/scripts/install-release.mjs:118`）。
- 安装器在切换版本之前生成并校验 systemd unit，执行 `daemon-reload` 后要求 `LoadState=loaded`（`pi-ark/scripts/install-release.mjs:130`）。
- 安装器的启动路径在 `--no-start` 之外会在重启后执行 30 次健康检查，失败时抛出 “Pi-Ark startup health check failed”（`pi-ark/scripts/install-release.mjs:144`）。
- `RELEASE.json` 的字段为 `version`、`piCoreVersion`、`platform`、`architecture`、`builtAt`、`repository`、`sourceCommit`、`sourceDirty`（`pi-ark/scripts/build-release.mjs:54`）。
- 构建只能在本机原生平台上执行，允许的平台架构组合为 `linux/x64`、`linux/arm64`、`darwin/x64`、`darwin/arm64`、`win32/x64`（`pi-ark/scripts/build-release.mjs:16`）。
- 发布构建拒绝未提交的源码，并要求 `sourceCommit` 在构建期间保持不变（`pi-ark/scripts/release-source.mjs:22`）。
- 正式发布由 tag workflow 完成：候选分支构建产物，`publish` 下载候选产物、核对文件名并创建 GitHub Release（`pi-ark/.github/workflows/release.yml:141`、`pi-ark/.github/workflows/release.yml:183`）。
- pi-ark 的开发版使用 `<next-version>-dev.<iteration>`，安装到独立的 dev 前缀，不创建 tag 与 GitHub Release（`pi-ark/docs/architecture.md:756`）。

### 2.7 platform-check 视为必须的行为

- 版本目录复用：同版本再次 `stageRelease` 返回同一目录，原目录内的文件保持不变（`pi-ark/scripts/platform-check.mjs:43`）。
- 切换语义：首次切换只有 `current`，再次切换得到 `{ current, previous }` 并写出 `pending-release.json`（`pi-ark/scripts/platform-check.mjs:53`）。
- 重复切换同一目标保持 `previous` 不变（`pi-ark/scripts/platform-check.mjs:58`）。
- 恢复语义：`restoreFailedRelease` 后 `{ current, previous }` 对调，`pending-release.json` 被删除（`pi-ark/scripts/platform-check.mjs:60`）。
- 目录别名：prefix 为 junction 或符号链接时，切换与恢复仍作用于真实目录（`pi-ark/scripts/platform-check.mjs:64`）。
- Windows 状态：`release-state.json` 的读写与恢复流程与 POSIX 语义一致，相对路径写入被拒绝（`pi-ark/scripts/platform-check.mjs:71`）。
- 原子写入：并发读者始终读到合法 JSON，20 次写入后读到最后一次的值（`pi-ark/scripts/platform-check.mjs:80`）。
- 安装器行为：`systemd-analyze verify` 失败时状态、unit 文件与 `install.json` 全部保持原值，`pending-release.json` 不残留（`pi-ark/scripts/platform-check.mjs:180`）。
- 安装器行为：`--no-start` 不执行 `enable` 与 `restart`，`--deferred-restart` 只安排定时器（`pi-ark/scripts/platform-check.mjs:194`）。
- 安装器行为：`LoadState` 不等于 `loaded` 时安装失败退出（`pi-ark/scripts/platform-check.mjs:169`）。

## 3. 当前 Ark Code 布局

### 3.1 服务 CLI：`app/bin/arkcode.mjs`

- `appRoot` 由脚本自身位置向上两级求出，服务目录、服务入口、setup 脚本、桌面启动器、包清单都从 `appRoot` 派生（`app/bin/arkcode.mjs:23`）。
- 服务入口固定为 `app/packages/agent-service/dist/index.js`，CLI 只检查该文件是否存在，不检查版本（`app/bin/arkcode.mjs:25`、`app/bin/arkcode.mjs:151`）。
- home 取 `ARKCODE_HOME`，默认 `~/.arkcode`；状态文件为 `<home>/run/arkcode.json`，日志为 `<home>/logs/arkcode.log`，默认端口为 8444，启动超时为 30 秒（`app/bin/arkcode.mjs:30`）。
- 命令表为 `start`、`stop`、`restart`、`status`、`logs`、`serve`、`setup`、`build`、`desktop`、`version`、`help`（`app/bin/arkcode.mjs:632`）。
- `start` 读取 `config.json` 的 `listen.host` 与 `listen.port`，若记录的进程存活且健康则报告 already running，若进程存活但不健康则以非零码退出并输出日志尾部（`app/bin/arkcode.mjs:273`）。
- `start` 以 `detached` 方式派生 `node <serviceEntry>`，工作目录为服务包目录，标准输出与标准错误写入日志文件，环境变量只覆盖 `ARKCODE_HOME`（`app/bin/arkcode.mjs:303`）。
- 状态文件字段为 `pid`、`home`、`host`、`port`、`url`、`log`、`config`、`command`、`startedAt`（`app/bin/arkcode.mjs:318`）。
- 健康检查为 HTTPS `GET /api/health`，跳过证书校验，单次超时 2 秒，轮询间隔 500 毫秒（`app/bin/arkcode.mjs:162`）。
- `stop` 在 Windows 执行 `taskkill /PID <pid> /T /F` 并等待 5 秒；在 POSIX 先对进程组发送 `SIGTERM`，等待 5 秒后再发 `SIGKILL`（`app/bin/arkcode.mjs:376`）。
- `restart` 依次执行 `stop` 与 `start`，没有等待间隔（`app/bin/arkcode.mjs:653`）。
- `status` 输出 JSON，字段为 `running`、`healthy`、`pid`、`url`、`home`、`log`、`configured`，不健康时退出码为 1（`app/bin/arkcode.mjs:516`）。
- `build` 先执行 `npm run build:agents-web` 并检查 `app/lib/agents-web/index.html`，再执行 `npm run build:agent-service` 并检查 `dist/index.js`（`app/bin/arkcode.mjs:421`）。
- `version` 读取 `app/package.json`、`packages/agent-service/package.json` 与 pi SDK 的 `package.json`（`app/bin/arkcode.mjs:506`）。
- `desktop` 只做转发，调用 `app/scripts/arkcode-dev/arkcode.mjs`，服务命令不经过桌面启动器（`app/bin/arkcode.mjs:475`）。
- `app/package.json` 的 `bin` 把 `arkcode` 与 `arkcode-agent` 都指向 `bin/arkcode.mjs`（`app/package.json:7`）。

### 3.2 服务进程：`app/packages/agent-service/src/index.ts`

- 服务包版本在模块加载时从 `package.json` 读取，读不到时用 `0.0.0`（`app/packages/agent-service/src/index.ts:37`）。
- 服务在监听前完成 agent 目录迁移、Provider 插件状态准备、配置加载与 TLS 证书读取（`app/packages/agent-service/src/index.ts:39`）。
- Fastify 使用 HTTPS、请求体上限 1 MB，并注册 cookie 与 websocket 插件，websocket 的 `maxPayload` 为 28 MB（`app/packages/agent-service/src/index.ts:46`、`app/packages/agent-service/src/index.ts:95`）。
- 认证钩子把 `/api/` 与 `/ws/` 视为受保护路径，`/api/health` 与 `/api/auth/login` 公开，其余请求要求已认证（`app/packages/agent-service/src/index.ts:98`）。
- 错误处理把带 `statusCode` 的错误按原状态码返回，其余按 500 返回 `Internal server error`，并记录完整错误（`app/packages/agent-service/src/index.ts:104`）。
- `/api/health` 返回 `{ status: "ok", version, home }`，`version` 取自服务包版本，`home` 取自 `ARKCODE_HOME`（`app/packages/agent-service/src/index.ts:111`）。
- 发布相关路由为 `GET /api/settings/release`、`POST /api/settings/release/update`、`POST /api/settings/release/restart`、`POST /api/settings/release/rollback`（`app/packages/agent-service/src/index.ts:179`）。
- 会话 WebSocket 为 `/ws/agent/:workspaceId/:sessionId`，支持 `message`、`leafEntryId`、`snapshotsOnly`、`stream`、`start` 查询参数（`app/packages/agent-service/src/index.ts:378`）。
- 终端 WebSocket 为 `/ws/terminal/:workspaceId` 与 `/ws/terminal/:workspaceId/:terminalId`，后者接受 `offset` 参数（`app/packages/agent-service/src/index.ts:417`、`app/packages/agent-service/src/index.ts:434`）。
- WebSocket 心跳间隔为 15 秒，未收到 pong 时直接 `terminate`（`app/packages/agent-service/src/websocket-heartbeat.ts:3`）。
- 路由注册语句共 98 条，全部挂在根路径，代码中没有 base path 前缀挂载（`app/packages/agent-service/src/index.ts`，按 `app.get`、`app.post`、`app.put`、`app.patch`、`app.delete` 统计）。
- 服务最终调用 `app.listen(config.listen)`，监听地址与端口直接来自配置文件（`app/packages/agent-service/src/index.ts:487`）。

### 3.3 Web 产物托管

- 产物目录在模块作用域计算：优先 `ARKCODE_WEB_DIR`，其次 `dist/agents-web`（存在 `index.html` 时），否则回退到 `app/lib/agents-web`（`app/packages/agent-service/src/index.ts:443`）。
- `dist/agents-web` 当前不存在，服务的构建脚本只执行 `tsc`，没有复制 Web 产物的步骤（`app/packages/agent-service/tsconfig.json`、`app/packages/agent-service/package.json:9`）。
- 每个请求都按已确定的 `webDist` 读取文件，路径逃逸被拒绝，未知扩展名返回 404，非扩展名路径回退到 `index.html`（`app/packages/agent-service/src/index.ts:458`）。
- 文件名含 8 位以上十六进制哈希的资源返回 `public, max-age=31536000, immutable`，其他资源返回 `no-cache`（`app/packages/agent-service/src/index.ts:469`）。
- 静态资源路由为 `/` 与 `/*`，不经过认证钩子，登录页因此可以直接加载（`app/packages/agent-service/src/index.ts:473`）。
- 切换 Web 产物目录需要重启服务进程，因为 `webDist` 只在模块加载时求值一次（`app/packages/agent-service/src/index.ts:446`）。
- 替换 `webDist` 目录内的文件内容即可生效，无需重启，但正在访问的客户端仍需刷新页面（`app/packages/agent-service/src/index.ts:458`）。

### 3.4 版本与发布信息：`app/packages/agent-service/src/pi-core.ts`

- `projectRoot` 由 `dist` 目录向上三级求出，指向 `app`；发布清单、平台模块、发布 CLI 与本地 CLI 路径都从 `projectRoot` 派生（`app/packages/agent-service/src/pi-core.ts:10`）。
- `releaseMachineAvailable()` 要求 `RELEASE.json`、`scripts/platform.mjs`、`scripts/arkcode-agent.mjs` 都存在（`app/packages/agent-service/src/pi-core.ts:17`）。
- 上述文件在当前仓库都不存在，因此 `installedRelease` 为 false，更新与回滚入口按开发检出分支处理（`app/packages/agent-service/src/pi-core.ts:123`）。
- 已安装发布分支的 prefix 取 `ARKCODE_INSTALL_PREFIX`，未设置时取 `resolve(installPath, "../..")`（`app/packages/agent-service/src/pi-core.ts:129`）。
- `info()` 返回 `version`、`coreVersion`、`corePath`、`agentDir`、`dataDir`、`installPath`、`installedRelease`、`channel`、`latestVersion`、`latestUrl`、`updateAvailable`、`updating`、`updateProgress`、`previousVersion`、`rollbackAvailable`、`commands`（`app/packages/agent-service/src/pi-core.ts:155`）。
- `channel` 由版本是否含 `-` 决定，含 `-` 为 `development`，否则为 `stable`（`app/packages/agent-service/src/pi-core.ts:124`）。
- 发布源仓库默认为 `yjr930/ark-code`，可用 `ARKCODE_RELEASE_REPOSITORY` 覆盖（`app/packages/agent-service/src/pi-core.ts:15`）。
- `update()` 以 `--no-restart` 运行 `scripts/arkcode-agent.mjs update`，逐行解析标准输出映射到 `updateProgress`，超时 600 秒（`app/packages/agent-service/src/pi-core.ts:202`）。
- 重启由 `restartAfterUpdate()` 触发，默认延迟 500 毫秒向自身发送 `SIGTERM`（`app/packages/agent-service/src/pi-core.ts:194`、`app/packages/agent-service/src/pi-core.ts:247`）。
- `rollback()` 以 `--no-restart` 运行发布 CLI，随后安排 5 秒后的重启（`app/packages/agent-service/src/pi-core.ts:232`）。
- 更新与回滚在未安装发布时以 409 拒绝，消息分别为 “require an installed release”（`app/packages/agent-service/src/pi-core.ts:176`）。

### 3.5 IDE 侧连接：`app/packages/agents/src/backend/agent-service/connection.ts`

- IDE 后端每个 Theia backend 持有一个连接对象，负责 URL、Cookie、登录提示、生命周期命令与 5 秒健康探测（`app/packages/agents/src/backend/agent-service/connection.ts:56`）。
- 登录提示保存在 `<ARKCODE_HOME>/ide-service.json`，字段为 `url`、`username`、`remember`，勾选记住时另存 `cookie`，文件权限为 `0600`（`app/packages/agents/src/backend/agent-service/connection.ts:492`）。
- 服务 URL 从 `config.json` 的 `listen` 字段推导，默认 `https://127.0.0.1:8444`（`app/packages/agents/src/backend/agent-service/connection.ts:621`）。
- 探测先调用 `/api/health`，连接被拒绝时判定为 `stopped`，其他失败判定为 `unreachable`；随后调用 `/api/auth/session`，401 判定为 `unauthorized`（`app/packages/agents/src/backend/agent-service/connection.ts:377`）。
- CLI 解析顺序为：`ARKCODE_AGENT_CLI`（`.mjs`、`.js`、`.cjs` 用 `process.execPath` 执行）、`<appRoot>/bin/arkcode.mjs`、PATH 上的 `arkcode`（`app/packages/agents/src/backend/agent-service/connection.ts:569`）。
- `appRoot` 的候选为编译产物的多级上级目录与 `process.cwd()`，取第一个包含 `bin/arkcode.mjs` 的候选（`app/packages/agents/src/backend/agent-service/connection.ts:596`）。
- CLI 解析顺序中没有 `agent-versions/current` 的读取逻辑，既有设计文档中的该约定尚未在代码中实现（`app/packages/agents/src/backend/agent-service/connection.ts:569`、`app/docs/design/agent-service-split.md:419`）。
- `start` 与 `stop` 通过子进程执行 `arkcode start` 与 `arkcode stop`，超时分别为 180 秒与 30 秒，输出保留末尾 4000 字符（`app/packages/agents/src/backend/agent-service/connection.ts:21`）。
- 启动服务前要求 `<home>/config.json` 存在，缺失时把状态置为 `stopped` 并提示运行 `arkcode setup`（`app/packages/agents/src/backend/agent-service/connection.ts:272`）。
- 生命周期命令与周期探测通过 `exclusive` 串行化，前端每 2 秒轮询一次状态（`app/packages/agents/src/backend/agent-service/connection.ts:343`）。
- 状态变更只在 phase、url 或 version 变化时广播，`version` 来自 `/api/health`（`app/packages/agents/src/backend/agent-service/connection.ts:437`）。
- IDE 前端把 `phase === 'connected'` 作为可用条件，其余状态显示离线与连接入口（`app/packages/agents/src/electron-browser/agents-app-v2.tsx:188`）。

### 3.6 桌面启动器与版本快照：`app/scripts/arkcode-dev/arkcode.mjs`

- 版本目录、索引、运行记录、Electron CLI 都从工作区目录派生：`versions`、`versions/index.json`、`versions/running.json`、`app/node_modules/electron/cli.js`（`app/scripts/arkcode-dev/arkcode.mjs:94`）。
- 命令表为 `create`、`build`、`finish`、`restart`、`switch`、`rollback`、`mark-good`、`mark-stable`、`focus`、`list`、`start`、`stop`、`plugins`（`app/scripts/arkcode-dev/arkcode.mjs:1573`）。
- `snapshotVersion` 遇到同名版本仍在运行时直接失败，避免覆盖运行中的目录（`app/scripts/arkcode-dev/arkcode.mjs:678`）。
- 快照内容为复制 `app/lib` 到 `versions/<name>/lib`、复制 `app/package.json`、把 `app/node_modules` 建成目录联接、把 `plugins-enabled` 建成目录并让 `plugins` 指向它（`app/scripts/arkcode-dev/arkcode.mjs:693`）。
- `version.json` 字段为 `name`、`version`、`path`、`createdAt`、`source`、`status`、`buildLog`、`buildMode`、`git`（`app/scripts/arkcode-dev/arkcode.mjs:699`）。
- 快照复制完成后把条目写入 `versions/index.json` 的 `versions` 数组（`app/scripts/arkcode-dev/arkcode.mjs:711`）。
- `build` 的快速路径依次执行 `build:app-bar`、`build:editor-app`、`build:browser`、`build:markdown-editor`、`build:agents` 与 `npx theia build --mode development`，跳过 `theia rebuild:electron` 与插件下载（`app/scripts/arkcode-dev/arkcode.mjs:724`）。
- 完整路径执行 `npm run build`，其中包含 `theia rebuild:electron`、`theia download:plugins` 与 Electron 入口复制（`app/package.json:15`）。
- 构建日志写入 `data/version-cycle/build-<name>.log`，构建成功要求 `app/lib/backend/start.js` 存在（`app/scripts/arkcode-dev/arkcode.mjs:804`、`app/scripts/arkcode-dev/arkcode.mjs:849`）。
- `finish` 读取 `app/package.json` 的版本，按 `--bump` 计算新版本，改写 `app/package.json` 与 `app/package-lock.json` 的版本字段（`app/scripts/arkcode-dev/arkcode.mjs:861`、`app/scripts/arkcode-dev/arkcode.mjs:511`）。
- `finish` 在构建前记录旧的 `latest` 与 `backup`，构建后把旧 `backup` 移入 `versions/archive`；旧 `backup` 正在运行时只记录 `archiveSkipped`（`app/scripts/arkcode-dev/arkcode.mjs:874`、`app/scripts/arkcode-dev/arkcode.mjs:883`）。
- `finish` 把新版本状态置为 `good`，把索引裁剪为 `latest` 与 `backup` 对应的记录，并把 `roles` 重写为 `{ latest, backup, archived: [] }`（`app/scripts/arkcode-dev/arkcode.mjs:915`）。
- `finish` 最后调用 `submitVersion`，执行 `git add -A`、`git commit -m <version>`、`git push origin <branch>`，推送失败时以非零码退出（`app/scripts/arkcode-dev/arkcode.mjs:552`、`app/scripts/arkcode-dev/arkcode.mjs:916`）。
- `submitVersion` 的提交范围是 `app` repo 的全部改动，包括未跟踪文件（`app/scripts/arkcode-dev/arkcode.mjs:560`）。
- `restart` 停止全部存活实例，只有确实停止过实例时才等待 `--wait` 秒，默认 5 秒（`app/scripts/arkcode-dev/arkcode.mjs:1434`）。
- `archiveOrphanVersions` 把既不是 `latest`、也不是 `backup`、也不是本次启动目标的版本目录移入 `versions/archive`（`app/scripts/arkcode-dev/arkcode.mjs:1399`）。
- `startUserVersion` 检查目标版本存在 `lib/backend/electron-main.js`，存在存活实例时输出 `already-running` 或 `blocked`（`app/scripts/arkcode-dev/arkcode.mjs:1253`）。
- Electron 的参数固定为版本目录与工作区目录，只有开发验证传入 `--cdp` 时才追加 `--remote-debugging-port=<port>`（`app/scripts/arkcode-dev/arkcode.mjs:1303`）。
- 运行记录写入 `versions/running.json`，字段包含 `pid`、`name`、`versionPath`、`workspace`、`agentsHome`、`log`、`command`、`plugins`、`pluginsLayout`，可选 `cdpPort`（`app/scripts/arkcode-dev/arkcode.mjs:1324`）。
- 启动后等待 `run.log` 中出现 `Changed application state from 'initialized_layout' to 'ready'`，超时 180 秒，未就绪时结束进程树并从运行记录移除（`app/scripts/arkcode-dev/arkcode.mjs:1242`）。
- 当前启动器没有 `--user-data-dir` 或 profile 参数，`versions/profiles/<port>` 目录是早期流程留下的产物（`app/scripts/arkcode-dev/arkcode.mjs`，全文检索 `profile` 只命中 PowerShell 的 `-NoProfile`）。
- 工作区根目录的用户脚本为 `start-arkcode.cmd`、`start-arkcode-backup.cmd`、`start-arkcode-update.cmd`，分别执行 `start latest`、`start backup`、`restart latest`，工作区用 `%~dp0.` 传入（`start-arkcode.cmd:4`、`start-arkcode-backup.cmd:4`、`start-arkcode-update.cmd:4`）。

### 3.7 包版本与索引现状

- `app/package.json` 的版本为 `0.4.1`（`app/package.json:3`）。
- `packages/agent-service/package.json` 与 `packages/agents-web/package.json` 的版本都是 `0.1.22-dev.5`，与上游 pi-ark 版本相同（`app/packages/agent-service/package.json:3`、`app/packages/agents-web/package.json:3`）。
- `packages/agents/package.json` 的版本为 `0.0.0`，不参与发布编号（`app/packages/agents/package.json`）。
- `versions/index.json` 的 `roles` 为 `latest = 0.4.1`、`backup = 0.4.0`，`archived` 为空（`versions/index.json:34`）。
- `versions/index.json` 的 `versions` 数组保留 `latest` 与 `backup` 对应的记录，与 `finish` 的裁剪逻辑一致（`versions/index.json:2`、`versions/index.json:19`）。
- 上述状态在研究期间发生过变化：开始时 `latest = 0.3.1`、`backup = 0.3.0`，期间的 `finish` 运行把旧版本移入 `versions/archive`，这与 `finish` 的角色轮换行为一致（`app/scripts/arkcode-dev/arkcode.mjs:915`、`versions/archive` 目录列表）。
- `versions/<version>/version.json` 的样例为 `0.4.1`，字段为 `name`、`version`、`path`、`createdAt`、`source`、`status`（`good`）、`buildLog`、`buildMode`（`fast`）、`git`（`versions/0.4.1/version.json`）。
- `versions/running.json` 当前为 `{ "instances": [] }`（`versions/running.json`）。
- `versions/<version>` 目录里没有 `bin`，也没有 `packages`，服务代码与 CLI 不在快照内（`versions/0.4.1` 目录列表）。
- `versions/0.4.1/lib/agents-web` 包含 `index.html`、`assets` 与 `arkcode.svg`，说明 Web 产物会随 `app/lib` 进入快照（`app/packages/agents-web/vite.config.ts:14`、`app/scripts/arkcode-dev/arkcode.mjs:693`）。

## 4. 组件之间的依赖面

### 4.1 agent web 对 agent service 的依赖

- Web 使用 `fetch` 调用 REST，凭证模式为 `credentials: "same-origin"`，错误响应按 JSON 的 `error` 字段抛出 `ApiError`（`app/packages/agents-web/src/api.ts:16`）。
- 认证接口为 `/api/auth/login`、`/api/auth/logout`、`/api/auth/session`，会话 Cookie 名为 `arkcode_session`（`app/packages/agents-web/src/api.ts:37`、`app/packages/agent-service/src/auth.ts:26`）。
- Cookie 的 `path` 由 `ARKCODE_BASE_PATH` 决定，未设置时为 `/`；服务端路由仍然挂在根路径（`app/packages/agent-service/src/auth.ts:22`）。
- Web 的 base path 由文档 URL 推导，REST 与 WebSocket 地址都经过 `withBasePath` 拼接（`app/packages/agents-web/src/base-path.ts:1`、`app/packages/agents-web/src/api.ts:140`）。
- 会话流使用 `/ws/agent/:workspaceId/:sessionId`，预取使用 `snapshotsOnly=1&stream=2`，终端使用 `/ws/terminal/...`（`app/packages/agents-web/src/components/Chat.tsx:616`、`app/packages/agents-web/src/session-prefetch.ts:129`）。
- Web 不调用 `/api/health`，登录页通过 `/api/auth/session` 判断会话状态（`app/packages/agents-web/src/api.ts:37`）。
- Web 的 Maintenance 面板读取 `/api/settings/release`，更新按钮只在 `release.installedRelease` 为真时显示（`app/packages/agents-web/src/components/Settings.tsx:610`）。
- 服务的静态资源不经过认证钩子，Web 页面可以在登录前加载（`app/packages/agent-service/src/index.ts:98`、`app/packages/agent-service/src/index.ts:473`）。

### 4.2 IDE 对 agent service 的依赖

- IDE 需要的启动前提为：`<home>/config.json` 存在、服务监听地址可达、`/api/health` 返回 200（`app/packages/agents/src/backend/agent-service/connection.ts:272`、`app/packages/agents/src/backend/agent-service/connection.ts:377`）。
- IDE 需要的运行期接口为 `/api/health`、`/api/auth/session`、`/api/auth/login` 与会话、工作区、设置、终端相关路由（`app/packages/agents/src/backend/agent-service/service-client.ts:54`）。
- IDE 的 WebSocket 路径与 Web 相同，会话流为 `/ws/agent/...`，终端流为 `/ws/terminal/...`（`app/packages/agents/src/backend/agent-service/session-stream.ts:88`、`app/packages/agents/src/backend/agent-service/terminal-stream.ts:53`）。
- IDE 通过 `/api/health` 的 `version` 字段显示服务版本，通过 `home` 字段显示数据目录（`app/packages/agents/src/backend/agent-service/types.ts:32`）。
- IDE 不自行拼接服务二进制版本，也不检查 API 版本，兼容性只由请求路径与 JSON 形状隐式决定（`app/packages/agents/src/backend/agent-service/service-client.ts`）。
- IDE 的启动与停止都执行 CLI，CLI 的输出只用于错误提示，不解析版本信息（`app/packages/agents/src/backend/agent-service/connection.ts:514`）。
- IDE 的 `stop` 会清除内存 Cookie 与 `ide-service.json` 中的 Cookie，保留 URL 与用户名（`app/packages/agents/src/backend/agent-service/connection.ts:492`）。

### 4.3 服务托管 Web 的方式

- 托管目录在服务启动时确定，来源优先级为环境变量、bundled 目录、源码目录（`app/packages/agent-service/src/index.ts:446`）。
- 服务读取文件内容后直接返回，不使用内存缓存，替换文件内容在下一个请求生效（`app/packages/agent-service/src/index.ts:470`）。
- 资源哈希文件名决定缓存策略，`index.html` 使用 `no-cache`，因此 Web 版本切换后浏览器会重新获取入口文件（`app/packages/agent-service/src/index.ts:469`）。
- 服务没有向 Web 暴露自身版本与产物版本，Web 只能通过 `/api/settings/release` 间接读取服务版本（`app/packages/agent-service/src/index.ts:111`）。

### 4.4 兼容性判据的现状

- 服务没有 API 版本常量，`/api/health` 也没有协议版本字段（`app/packages/agent-service/src/index.ts:111`）。
- Web 与 IDE 都按固定路径调用，路径或字段变化会直接表现为 404 或解析失败（`app/packages/agents-web/src/api.ts:16`、`app/packages/agents/src/backend/agent-service/http.ts:105`）。
- IDE 把 `version` 只用于显示与状态变更判断，不参与能力选择（`app/packages/agents/src/backend/agent-service/connection.ts:437`）。
- `[推断]` 若要为 agent web 与 IDE 增加最低服务版本检查，可在 `/api/health` 或独立端点增加 `apiVersion` 与组件版本字段，现有调用方会忽略新增字段。

## 5. pi-ark 可复用机制

- 版本目录与指针分离：发布内容放在 `releases/<version>`，用 `current` 与 `previous` 表达角色，回滚只需切换指针（`pi-ark/scripts/platform.mjs:102`）。
- Windows 指针降级：Windows 上用 `release-state.json` 记录绝对路径，避开创建符号链接所需的权限（`pi-ark/scripts/platform.mjs:77`）。
- 切换事务标记：`pending-release.json` 把切换动作变成一个可恢复的事务，启动失败时可以判断是否要回到上一版本（`pi-ark/scripts/platform.mjs:106`）。
- 启动预检：`verifyRelease` 在切换前与落盘后各执行一次，检查清单字段、必需文件与原生依赖可加载（`pi-ark/scripts/pi-ark.mjs:142`）。
- 健康检查驱动的提交：健康检查通过后才删除 `pending`，把版本切换视为完成（`pi-ark/scripts/pi-ark.mjs:404`）。
- supervisor 模式：常驻进程按 `current` 启动子进程，子进程退出后重新读取指针，版本切换与进程重启解耦（`pi-ark/scripts/pi-ark.mjs:411`）。
- 稳定入口：`<prefix>/bin/<cli>.mjs` 注入安装环境并从 `current` 加载命令实现，CLI 路径不随版本变化（`pi-ark/scripts/install-release.mjs:116`）。
- 原子写入：状态文件使用临时文件加 `rename`，Windows 上对占用错误做有限重试（`pi-ark/scripts/platform.mjs:61`）。
- 平台分支集中在平台模块：路径、资产命名、解压、状态读写、健康检查都在同一文件内按平台分支（`pi-ark/scripts/platform.mjs`）。
- 发布自检数据：`RELEASE.json` 记录 `version`、`platform`、`architecture`、`sourceCommit`、`sourceDirty`，安装前即可判断产物是否匹配主机（`pi-ark/scripts/build-release.mjs:54`）。
- 开发版本号规则：`<next-version>-dev.<iteration>` 与稳定版共用同一套安装与启动流程（`pi-ark/docs/architecture.md:756`）。
- CLI 选项约定：`--no-restart` 让更新与回滚停在“已安装、待重启”状态，重启由上层界面或运维动作触发（`pi-ark/scripts/pi-ark.mjs:484`）。
- 进程内更新界面：Web 的 `updateProgress` 由 CLI 的状态行映射得到，界面不需要额外下载与解压逻辑（`pi-ark/docs/architecture.md:748`）。

## 6. 当前 Ark Code 约束与差异

- 版本单位不同：pi-ark 以整个安装 prefix 为单位切换，Ark Code 的 `versions/<version>` 覆盖 IDE 的 `lib`、`package.json` 与插件目录，agent service 从源码目录的 `dist` 启动（`app/scripts/arkcode-dev/arkcode.mjs:693`、`app/bin/arkcode.mjs:25`）。
- 快照缺少服务入口：`versions/<version>` 没有 `bin` 与 `packages`，IDE 从快照启动时 `resolveAppRoot` 找不到 `bin/arkcode.mjs`，于是回退到 PATH 上的 `arkcode`（`app/packages/agents/src/backend/agent-service/connection.ts:596`）。
- 本机的全局 `arkcode` 是 `npm link` 指向 `<工作区>/app` 的命令，快照实例执行 `arkcode start` 时启动的是源码目录里的服务（`%APPDATA%/npm/node_modules/ark-code` 指向 `app`）。
- `[推断]` 上述回退路径使快照实例与源码目录强耦合，快照回滚不会回滚服务代码。
- Windows 目录联接：Ark Code 启动器用 `symlinkSync(..., 'junction')` 建立 `node_modules` 与 `plugins`，不依赖符号链接权限（`app/scripts/arkcode-dev/arkcode.mjs:693`）。
- 快照覆盖受限：同名版本正在运行时 `snapshotVersion` 直接失败，`finish` 也因此拒绝替换运行中的版本（`app/scripts/arkcode-dev/arkcode.mjs:678`）。
- 单实例约束：启动器在同一时间只允许一个实例，`start`、`switch`、`rollback` 遇到存活实例时输出 `blocked`，只有 `restart` 会先停止实例（`app/scripts/arkcode-dev/arkcode.mjs:1279`）。
- 服务单实例约束：服务的 home 由 `ARKCODE_HOME` 决定，状态文件与日志都在 home 内，不同 home 使用各自的 `config.json` 与端口，同一端口上只能有一个服务（`app/bin/arkcode.mjs:30`、`app/bin/arkcode.mjs:273`）。
- 启动脚本假设固定：用户脚本只传版本角色与工作区，参数个数被启动器写死为两个，脚本本身不携带 CDP、profile 或 user-data 参数（`start-arkcode.cmd:4`、`app/scripts/arkcode-dev/arkcode.mjs:1303`）。
- `finish` 的构建范围不含服务与 Web：快速路径只构建 Theia 工作区，`build:agents-web` 与 `build:agent-service` 需要单独执行（`app/scripts/arkcode-dev/arkcode.mjs:724`、`app/package.json:25`）。
- Web 产物进入快照：`build:agents-web` 的输出目录为 `app/lib/agents-web`，因此会被 `finish` 复制进 `versions/<version>/lib/agents-web`（`app/packages/agents-web/vite.config.ts:14`、`app/scripts/arkcode-dev/arkcode.mjs:693`）。
- 服务产物不进入快照：`build:agent-service` 的输出在 `app/packages/agent-service/dist`，不在 `app/lib` 下（`app/packages/agent-service/package.json:9`）。
- GitHub 策略冲突：项目规范要求不创建 tag、不创建 GitHub Release，而 `pi-core.ts` 的更新检查读取 `/releases/latest`，在没有 Release 的仓库上会得到 404 并返回无最新版本（`AGENTS.md` 版本号与 GitHub 提交规范、`app/packages/agent-service/src/pi-core.ts:48`）。
- `[待确认]` `https://api.github.com/repos/yjr930/ark-code/releases/latest` 当前的实际响应；按项目规范应当不存在 Release。
- 发布源可配置：服务端发布源默认 `yjr930/ark-code`，可用 `ARKCODE_RELEASE_REPOSITORY` 覆盖（`app/packages/agent-service/src/pi-core.ts:15`）。
- prefix 推导疑点：`pi-core.ts` 以 `resolve(installPath, "../..")` 推导 prefix，若发布根目录为 `<prefix>/releases/<version>`，该表达式得到 `<prefix>/releases`，与 `readReleaseState(prefix)` 期望的上级目录不一致（`app/packages/agent-service/src/pi-core.ts:129`）。
- `[推断]` 已安装发布分支当前依赖安装器注入 `ARKCODE_INSTALL_PREFIX`，未注入时 prefix 会指到错误的层级。
- 原生模块约束：仓库同时存在 `node_modules/node-pty` 的 `1.2.0-beta.12` 与 `packages/agent-service/node_modules/node-pty` 的 `1.1.0`，前者随 Electron 42.3.0 重建，后者随服务使用的 Node 构建（`app/package.json:21`、`app/packages/agent-service/package.json:22`）。
- `[推断]` 把服务与 IDE 打进同一份 `node_modules` 需要处理 Node 与 Electron 的 ABI 差异，按组件分开发布可以避开该耦合。
- 插件与原生依赖：`app/plugins` 安装 93 个插件，启动时按 `data/plugin-set.json` 生成 `plugins-enabled` 联接；`lib/prebuilds` 只有 `win32-x64`（`app/scripts/arkcode-dev/arkcode.mjs:1291`、`app/lib/prebuilds` 目录列表）。
- `[推断]` 现有产物目录包含 `win32-x64` 专用内容，跨平台发布需要按平台分别构建。
- Web 版本与快照版本可能不一致：Web 产物随 IDE 快照发布，而服务从源码目录启动并托管 `app/lib/agents-web`，两者的版本没有绑定字段（`app/packages/agent-service/src/index.ts:446`）。
- `[推断]` 若要让 Web 独立更新，需要让 `webDist` 指向可切换目录，并让服务在切换后重新加载目录或重启。
- 服务重启会中断所有 IDE 会话流：`arkcode restart` 直接停止进程树，WebSocket 连接随进程结束而断开（`app/bin/arkcode.mjs:352`）。
- 更新路径当前不可达：`RELEASE.json`、`scripts/platform.mjs`、`scripts/arkcode-agent.mjs` 都不存在，`update` 与 `rollback` 接口固定返回 409（`app/packages/agent-service/src/pi-core.ts:17`、`app/packages/agent-service/src/pi-core.ts:177`、`app/packages/agent-service/src/pi-core.ts:233`）。
- 版本号与产物不同步：服务与 Web 的包版本停留在 `0.1.22-dev.5`，`finish` 只改写 `app/package.json` 与 `package-lock.json`（`app/packages/agent-service/package.json:3`、`app/scripts/arkcode-dev/arkcode.mjs:511`）。
- 设计文档与实现不一致：`agent-service-split.md` 描述 `agent-versions/current` 与 `ARKCODE_BASE_PATH` 子路径托管，代码只实现 Cookie 的 `path` 取值（`app/docs/design/agent-service-split.md:201`、`app/packages/agent-service/src/auth.ts:22`）。
- 端口与证书：服务默认监听 `127.0.0.1:8444` 并使用 home 内的自签证书，IDE 对回环地址跳过证书校验（`app/packages/agent-service/src/config.ts:122`、`app/packages/agent-service/scripts/setup.mjs:43`、`app/packages/agents/src/backend/agent-service/http.ts:79`）。
- 数据目录与发布目录分离是 pi-ark 的既有优点，Ark Code 的 home 默认 `~/.arkcode`，与 `versions` 目录无包含关系（`app/packages/agent-service/src/config.ts:59`）。

## 7. 设计待决问题

1. 各组件的版本号来源与递增规则如何确定：服务与 Web 当前共用 `0.1.22-dev.5`，IDE 使用 `app/package.json` 的 `0.4.1`，需要明确哪个字段是权威版本。
2. 发布单元如何划分：agent service 与 agent web 是否合并为一个产物（Web 作为服务的 bundled 资源），还是各自独立产物与独立 `releases/<component>/<version>`。
3. 安装 prefix 与状态文件如何组织：是每个组件一个 prefix 与一套 `current`/`previous`，还是一个 prefix 下按组件分目录记录状态。
4. 组件依赖如何记录与校验：是否需要 `COMPONENTS.json` 之类的清单，声明 `agent web -> agent service` 与 `IDE -> agent service` 的最低版本，以及由谁执行校验。
5. 服务 API 兼容性如何表达：是否在 `/api/health` 增加 `apiVersion` 与组件版本，Web 与 IDE 在连接时检查并在不兼容时给出提示。
6. Web 资产切换方式：采用 `ARKCODE_WEB_DIR` 指向可切换目录、切换后重启服务，还是让服务按请求读取指针文件。
7. 更新触发与重启责任：沿用 pi-ark 的 `--no-restart` 加界面确认重启，还是由外部启动脚本负责重启，IDE 与 Web 分别如何感知。
8. Windows 指针实现：沿用 `release-state.json`，还是使用 junction 加 JSON 的混合方案；需要确认 junction 覆盖运行中目录的行为。
9. 回滚粒度：按组件回滚，还是提供“整机一致版本组合”的回滚；组合回滚需要记录组件版本集合。
10. 发布通道：在“不创建 tag 与 GitHub Release”的现行规范下，更新源改为自建清单、GitHub 分支产物，还是修订该规范。
11. 产物校验强度：是否引入 SHA256 清单与签名；若引入，清单文件与签名密钥由谁维护。
12. 开发期与正式期版本共存：`versions/<version>` 与 `releases/<version>` 是否合并为同一套目录与角色，还是保留两套。
13. 单实例边界：服务按机器单实例与 IDE 按工作区多实例的组合下，组件更新时如何避免在运行任务期间中断服务。
14. 原生依赖打包：服务产物是否自带 Node 与 `node-pty` 的预编译二进制，IDE 产物是否继续依赖 Electron 重建流程。
