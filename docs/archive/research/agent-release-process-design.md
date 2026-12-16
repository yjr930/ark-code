# Ark Code Agent 正式发版流程设计（2026-12-12）

> **历史资料（2026-12-12）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../standard/README.md)为准。

本文是本次实施的唯一设计依据。参照 `yjr930/pi-ark` 的 0.1.22-dev.6（提交 `193043aace2cd4df95daff11cbb2bc9147c42386`），针对 Ark Code 的组件结构做适配。

## 目标

1. 日常开发使用 `<next-version>-dev.<iteration>` 版本标记，不创建 tag 与 GitHub Release。
2. 用户下达发版指令后，`agent-service` 与 `agents-web` 合并为一个 GitHub Release；IDE 使用独立流程，本次只保留位置。
3. CI/CD 使用 GitHub Actions，服务端产物覆盖以下平台与架构：
   - linux/x64
   - linux/arm64
   - darwin/x64
   - darwin/arm64
   - win32/x64
4. 正式 Release 只在 tag 推送后由 workflow 创建，资产包含服务归档、Web 归档、`SHA256SUMS` 与发布说明。
5. 首次正式版本为 `0.5.0`，tag 为 `service-0.5.0`。tag 前缀集中为一个常量，当前值为 `service-`，IDE 保持 `ide-`。2026-12-13 用户选择 `service-0.5.0`；首次发布后已从 `agent-0.5.0` 迁移。

## 版本规则

- 开发版本：`<core>-dev.<n>`，例如 `0.5.0-dev.1`。
- 三个 package 的版本在开发期保持对齐：`app/package.json`、`app/packages/agent-service/package.json`、`app/packages/agents-web/package.json`。
- `finish` 默认把 dev 迭代加一；`finish --bump patch|minor|major` 移动到新的 core 并写 `-dev.1`。
- 正式发版的候选分支只把 `agent-service` 与 `agents-web` 写成稳定版本 `<core>`。`app/package.json` 保持开发版本。
- `release:prepare` 校验候选版本：service 与 web 的 core 必须等于请求的正式版本，且当前版本带 `-dev.` 或已经等于正式版本。
- 发布后主分支手动进入下一个 dev 版本，例如 `0.5.1-dev.1`。

## 组件与 tag

| 项目 | 值 |
| --- | --- |
| 合并发布组件 | `agent-service` + `agent-web` |
| tag 前缀 | `service-` |
| 首次 tag | `service-0.5.0` |
| workflow 文件 | `.github/workflows/release-agent.yml` |
| workflow 名称 | `Release Agent` |
| 候选分支 | `release/<version>` |
| GitHub 仓库 | `yjr930/ark-code` |

IDE 保留 `ide-` 前缀与独立 workflow 名称 `release-ide.yml`，本次不实现。

## 发布命令

在 `app` 目录执行：

```text
npm run release:prepare -- --version 0.5.0 [--source <ref>] [--refresh] [--dry-run]
npm run release:status -- --version 0.5.0 [--watch] [--interval 180]
npm run release:publish -- --version 0.5.0 [--watch] [--interval 180]
```

- `prepare` 默认以当前 `HEAD` 为源码。要求工作区干净、无同名远端 tag、源码 commit 包含当前 workflow 与 `scripts/release-candidate.mjs`。
- `prepare` 在 `<workspace>/data/release-process/<version>/candidate` 创建 git worktree 与 `release/<version>` 分支；只改写两个 agent package 的版本与 `package-lock.json` 中这两个 workspace 的版本；提交信息为 `Prepare release <version>`，正文包含 `Ark-Code-Source: <sourceCommit>`；推送候选分支。
- `--refresh --source <ref>` 用新源码重建候选 commit，并以 `--force-with-lease` 替换候选分支；只允许在正式 tag 不存在时使用。
- `--dry-run` 只创建 worktree 与候选 commit，不推送、不检查远端 tag；用于本地验收。
- `status` 查询 `Release Agent` 在候选分支与候选 commit 上的运行，输出 run、job、step 状态；成功时校验 6 个 artifact；失败时输出失败 job 与 annotation；`--watch` 轮询直到完成。
- `publish` 再次校验候选运行与 artifact，创建 annotated tag `service-<version>` 并推送；`--watch` 等待 Release 资产完整。
- 未配置 `GH_TOKEN` 或 `GITHUB_TOKEN` 时使用匿名 GitHub API。默认轮询间隔 180 秒，避免触发速率限制。

状态文件：`<workspace>/data/release-process/<version>/state.json`。

## CI 构建

触发条件：

- push 到 `main`
- push 到 `release/**`
- push tag `service-*`
- `workflow_dispatch`

构建 job（tag 推送时不运行）：

- 服务矩阵：5 个原生 runner，`npm ci` 后执行 `npm run build:agent-service`、`npm run build:agents-web`、`npm run release:build -- --component service`。
- Web job：`ubuntu-24.04`，`npm ci` 后执行 `npm run build:agents-web`、`npm run release:build -- --component web`。
- 每个 job 在归档后立即执行解压 smoke，启动真实服务并访问 `/api/health`。
- 上传 artifact 名称：`arkcode-service-<platform>-<arch>` 与 `arkcode-web`。

发布 job（仅 tag `service-*`）：

- 校验候选 commit、候选 workflow run、6 个 artifact。
- 下载全部 artifact，校验文件名集合与版本。
- 生成 `SHA256SUMS`。
- 用 `scripts/release-notes.mjs` 生成发布说明。
- 用 `softprops/action-gh-release@v2` 创建 Release，资产包含 6 个归档与 `SHA256SUMS`。

## 产物

服务归档：

- 文件名：`arckode-service-<version>-<platform>-<arch>.tar.gz`，win32 使用 `.zip`。
- 内容根目录：`dist/`、`dist/agents-web/`、`package.json`、`node_modules/`、`scripts/setup.mjs`、`RELEASE.json`。
- 产品安装内容：`bin/arkcode.mjs`、`bin/platform.mjs`、`bin/arkcode-ide.mjs`、`install.mjs`、`install.sh`、`install.ps1` 与 `install.cmd`。用户运行归档中的安装脚本后，通过 `arkcode` 命令初始化与管理服务。
- `RELEASE.json`：`component=agent-service`、`provides.serviceApi=1`、`platform`、`architecture`、`piCoreVersion`、`sourceCommit`、`sourceDirty=false`。

Web 归档：

- 文件名：`arckode-web-<version>.tar.gz`。
- 内容根目录：`index.html`、`assets/`、`RELEASE.json`。
- `RELEASE.json`：`component=agent-web`、`platform=any`、`architecture=any`、`requires.serviceApi=[1]`。

`SHA256SUMS` 使用文件名作为条目路径。Release 不提供顶层 `RELEASE.json`，更新器从归档内读取 manifest。

## 服务归档的 node_modules

构建脚本不重新执行 `npm install`。它从当前已安装的依赖图中收集服务运行时依赖：

1. 执行 `npm query .prod --workspace @arkcode/agent-service --json`。
2. 找到 `location === "packages/agent-service"` 的节点。
3. 从该节点的 `dependencies` 与 `optionalDependencies` 出发，沿 `to` 边遍历全部可达节点。
4. 对每个可达节点，读取 `realpath`：
   - 位于 `app/packages/agent-service/` 下时，目标路径为相对服务包目录的路径。
   - 位于 `app/` 下时，目标路径为相对 `app/` 的路径。
5. 用 `cpSync(..., { recursive: true, dereference: true })` 复制到 staging。
6. 校验 `node_modules/node-pty`、`node_modules/@earendil-works/pi-coding-agent/package.json`、`node_modules/fastify/package.json`。

该方式保留 npm 的嵌套布局与精确版本，排除 Theia 与 Electron。

## 更新器改动

- `bin/platform.mjs` 的 `githubTagPrefix` 对 `agent-service` 与 `agent-web` 都返回 `service-`。
- 两个组件的 GitHub feed 读取同一个 `service-<version>` Release，各自选择自己的归档。
- IDE 更新逻辑继续读取 `ide-<version>`。
- `arkcode release service|web` 只生成本地归档与本地 feed，不创建 tag 与 GitHub Release；`--publish` 直接报错，提示使用 `npm run release:prepare` 与 `npm run release:publish`。

## 文件归属

实施 A（发布流水线）：

- `app/scripts/release-process.mjs`
- `app/scripts/release-candidate.mjs`
- `app/scripts/release-notes.mjs`
- `app/scripts/release-source.mjs`
- `app/scripts/build-release.mjs`
- `app/scripts/check-release.mjs`
- `app/.github/workflows/release-agent.yml`

实施 B（版本与更新器）：

- `app/package.json`
- `app/packages/agent-service/package.json`
- `app/packages/agents-web/package.json`
- `app/package-lock.json`
- `app/scripts/arkcode-dev/arkcode.mjs`
- `app/bin/platform.mjs`
- `app/bin/arkcode.mjs`
- `app/scripts/component-release.mjs`

实施 C（文档）：

- `AGENTS.md`
- `devlog/2026-12-12-agent-release-process.md`

## 验收

本地最小验收：

- `node --check` 全部新增与修改的 `.mjs` 文件。
- `npm run build:agent-service` 与 `npm run build:agents-web` 成功。
- `node scripts/build-release.mjs --component web` 生成归档，`node scripts/check-release.mjs` 通过。
- `node scripts/build-release.mjs --component service` 生成归档，解压 smoke 启动服务并通过 `/api/health`。
- `node scripts/release-process.mjs prepare --version 0.5.0 --dry-run` 生成的候选 commit 只包含两个 package 与 lock 的版本改动，两个 agent 版本等于 `0.5.0`。
- `node scripts/release-notes.mjs --version 0.5.0` 输出 Markdown。
- `node bin/arkcode.mjs release web --no-publish` 不创建 tag。
- 禁止执行完整测试、全量回归与多发版矩阵。

正式发版验收：

- `service-0.5.0` tag 指向候选 commit。
- GitHub Release 为正式状态，资产恰好包含 7 个文件。
- `SHA256SUMS` 与资产文件名一致。
- 下载 Windows 服务归档并再次执行 `check-release.mjs` 通过。
