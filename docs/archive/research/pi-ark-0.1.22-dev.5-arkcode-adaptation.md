# pi-ark 0.1.22-dev.5 到 Ark Code 的适配对照

> **历史资料（2026-12-10）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../standard/README.md)为准。

状态：调研稿
日期：2026-12-10
基准：pi-ark 0.1.22-dev.5，提交 `503cdef60354fcc275050dd41ca3cb6b7b6b8bfc`
上游仓库：`yjr930/pi-ark`
范围：`apps/server` 与 `apps/web` 的代码移植，以及 Ark Code 桌面适配层的方法映射
约定：`arkcode.ts` 指 `app/packages/agent-service/src/arkcode.ts`，`agents-web/src/arkcode.ts` 指 `app/packages/agents-web/src/arkcode.ts`；`[infer]` 表示依据现有源码推断的结论

## 1. 常量与路径对照

下表按常量类别汇总出现位置，同一文件内的重复引用合并到同一单元格。
「改动位置」列取以下多种值：`arkcode.ts` 表示只改适配模块；`arkcode.ts + 调用点` 表示常量集中在模块内并由调用点引用；`原文件` 表示文案或界面常量留在复制后的原文件。

| 项目 | 出现位置 | 当前值 | Ark Code 目标值 | 改动位置 |
|---|---|---|---|---|
| 数据目录环境变量 | `apps/server/src/config.ts:59`、`scripts/pi-ark.mjs:29`、`scripts/setup.mjs:13`、`scripts/install-release.mjs:96` | `PI_ARK_HOME`，默认 `~/.pi-ark` | `ARKCODE_HOME`，默认 `~/.arkcode` | `arkcode.ts` |
| pi agent 目录环境变量 | `apps/server/src/config.ts:60`、`apps/server/src/agent-tools/exa-proxy.ts:25`、`scripts/pi-ark.mjs:509`、`scripts/install-release.mjs:96` | `PI_ARK_AGENT_DIR`，默认 `<home>/pi-agent` | `ARKCODE_AGENT_DIR`，默认 `<home>/pi-agent` | `arkcode.ts` |
| SDK agent 目录变量 | `apps/server/src/index.ts:32`、`apps/server/src/index.ts:35`、`apps/server/src/mcp.ts:405` | `PI_CODING_AGENT_DIR` 指向 pi agent 目录 | 保留变量名，值改为 Ark Code 的 agent 目录 | `arkcode.ts + 调用点` |
| base path | `apps/server/src/auth.ts:25`、`scripts/install-release.mjs:96` | `PI_ARK_BASE_PATH` | `ARKCODE_BASE_PATH` | `arkcode.ts` |
| 监听端口 | `apps/server/src/config.ts:118`、`apps/web/vite.config.ts:9`、`apps/web/vite.config.ts:10` | 默认 `127.0.0.1:31415`，开发代理指向 `31415` | 默认 `127.0.0.1:8444` | `arkcode.ts` |
| 登录 Cookie | `apps/server/src/auth.ts:28`、`apps/server/src/auth.ts:126` | `pi_ark_session` | `arkcode_session` | `arkcode.ts` |
| Workspace 状态目录 | `apps/server/src/config.ts:289`、`apps/server/src/agents.ts:561`、`apps/server/src/approval-settings.ts:21`、`apps/server/src/attachments.ts:23`、`apps/server/src/resource-loader.ts:15`、`apps/server/src/session-metadata.ts:20`、`apps/server/src/session-reader.ts:196`、`apps/server/src/session-reader.ts:205`、`apps/server/src/subagent-store.ts:22`、`apps/server/src/subagent-store.ts:48`、`apps/server/src/workspace-notebook.ts:9`、`apps/server/src/workspace-notebook.ts:25` | `<workspace>/.pi-ark` | `<workspace>/.arkcode/agents` | `arkcode.ts + 调用点` |
| 私有目录路径守卫 | `apps/server/src/workspaces.ts:10` | 拒绝 `.pi-ark` 段 | 拒绝 `.arkcode` 段 | `arkcode.ts + 调用点` |
| 迁移标记 | `apps/server/src/config.ts:77` | `<agentDir>/.pi-ark-migration.json` | `<agentDir>/.arkcode-migration.json` | `arkcode.ts` |
| Provider 插件标记 | `apps/server/src/provider-plugins.ts:10` | `<agentDir>/.pi-ark-provider-plugins.json` | `<agentDir>/.arkcode-provider-plugins.json` | `arkcode.ts` |
| Web 静态目录 | `apps/server/src/index.ts:435`、`scripts/build-release.mjs:45`、`apps/web/vite.config.ts:14` | `apps/web/dist` | 构建期为 `packages/agents-web/dist`；部署期为 `lib/agents-web` | `arkcode.ts` |
| 发布清单 | `apps/server/src/pi-core.ts:11`、`apps/server/src/pi-core.ts:115`、`scripts/build-release.mjs:54` | `RELEASE.json` | 保留 `RELEASE.json`，字段增加 `arkcodeVersion` 与 `sourceCommit` | `arkcode.ts + 调用点` |
| GitHub 仓库 | `apps/server/src/pi-core.ts:12`、`apps/server/src/pi-core.ts:41`、`apps/server/src/pi-core.ts:46`、`scripts/build-release.mjs:54` | `yjr930/pi-ark` | `yjr930/ark-code` | `arkcode.ts` |
| 发布通道 | `apps/server/src/pi-core.ts:119`、`apps/server/src/pi-core.ts:131`、`apps/web/src/components/Settings.tsx:610` | 版本含 `-` 为 `development`，其余为 `stable` | 保留同一判定；M1 关闭远端检查 | 服务与 Web 的常量模块 + 调用点 |
| 内部链接 scheme | `apps/server/src/internal-links.ts:16`、`apps/server/src/internal-links.ts:23`、`apps/server/src/internal-links.ts:27`、`apps/server/src/internal-links.ts:46`、`apps/web/src/components/Chat.tsx:1244` | `pi-ark://workspace/<id>/session/<id>/message/<id>` | `agent://workspace/<id>/session/<id>/message/<id>`，解析器同时接受 `pi-ark://` | 服务与 Web 的常量模块 + 调用点 |
| 链接工具名 | `apps/server/src/agent-tools/read-pi-ark-link.ts:5`、`apps/server/src/agent-tools/read-pi-ark-link.ts:15`、`apps/server/src/agent-tools/read-pi-ark-link.ts:17`、`apps/server/src/agents.ts:13`、`apps/server/src/agents.ts:1050`、`apps/server/src/agents.ts:1107` | `read_pi_ark_link`，标签 `Read Pi-Ark link` | `read_link`，标签 `Read Ark Code link` | `arkcode.ts + 调用点` |
| 包名 | `apps/server/package.json:2`、`apps/web/package.json:2`、`package.json:2` | `@pi-ark/server`、`@pi-ark/web`、`pi-ark` | `@arkcode/agent-service`、`@arkcode/agents-web`、`arkcode`（可选别名 `arkcode-agent`） | 包清单 |
| 安装 prefix | `scripts/platform.mjs:10`、`scripts/platform.mjs:13`、`scripts/platform.mjs:17`、`scripts/platform.mjs:19`、`scripts/install-release.mjs:96` | `/opt/pi-ark`、`%LOCALAPPDATA%\Pi-Ark\app`、`~/Library/Application Support/Pi-Ark/app`、`~/.local/share/pi-ark` | 开发机 `<Ark Code 源码目录>/agent-versions`；服务器 `/opt/arkcode` 加 `releases/<version>` 加 `current` | `arkcode.ts + 调用点` |
| 界面品牌文案 | `apps/web/src/App.tsx:477`、`apps/web/src/App.tsx:499`、`apps/web/src/App.tsx:511`、`apps/web/src/App.tsx:516`、`apps/web/src/App.tsx:530`、`apps/web/src/components/Login.tsx:29`、`apps/web/src/components/Settings.tsx:609`、`apps/web/src/components/Settings.tsx:646`、`apps/web/src/components/ReleaseUpdateDialog.tsx:12`、`apps/web/src/components/ReleaseUpdateDialog.tsx:82`、`apps/web/src/components/ReleaseUpdateDialog.tsx:136`、`apps/web/src/components/ReleaseUpdateDialog.tsx:138` | `Pi-Ark`、`Pi-Ark session link`、`Welcome to Pi-Ark` | `Ark Code`、`Ark Code session link`、`Welcome to Ark Code` | 原文件 |
| 服务与 CLI 名称 | `apps/server/src/pi-core.ts:116`、`apps/server/src/resource-loader.ts:107`、`apps/web/src/components/McpSettings.tsx:196`、`apps/web/src/components/McpSettings.tsx:287`、`apps/web/src/components/McpSettings.tsx:299` | `pi-ark` 或 `$PI_ARK_CLI_NAME` | `arkcode` 或 `$ARKCODE_CLI_NAME`（`arkcode-agent` 为可选别名） | 服务与 Web 的常量模块 + 调用点 |
| Skill 来源标识 | `apps/server/src/resource-loader.ts:31`、`apps/server/src/resource-loader.ts:80`、`apps/server/src/resource-loader.ts:83`、`apps/web/src/types.ts:469`、`apps/web/src/components/SkillsSettings.tsx:11`、`apps/web/src/components/SkillsSettings.tsx:15`、`apps/web/src/components/SkillsSettings.tsx:16` | `"pi-ark"`、`Pi-Ark global`、`Pi-Ark workspace` | `"arkcode"`、`Ark Code global`、`Ark Code workspace` | 服务与 Web 的常量模块 + 调用点 |
| Skill 路径提示 | `apps/web/src/components/SkillsSettings.tsx:246` | `.pi-ark/skills` | `.arkcode/agents/skills` | 原文件 |
| localStorage 前缀 | `apps/web/src/App.tsx:69`、`apps/web/src/App.tsx:70`、`apps/web/src/App.tsx:72`、`apps/web/src/App.tsx:287`、`apps/web/src/App.tsx:294`、`apps/web/src/App.tsx:308`、`apps/web/src/appearance.ts:20`、`apps/web/src/appearance.ts:21`、`apps/web/src/appearance.ts:22`、`apps/web/src/components/Chat.tsx:516`、`apps/web/src/components/Chat.tsx:908`、`apps/web/src/components/Files.tsx:37`、`apps/web/src/components/Files.tsx:110`、`apps/web/src/components/Terminal.tsx:53`、`apps/web/src/terminal-preferences.ts:9`、`apps/web/src/terminal-preferences.ts:10` | `pi-ark-sidebar-*`、`pi-ark-appearance`、`pi-ark-theme`、`pi-ark-chat-width`、`pi-ark-files-browser-width`、`pi-ark-terminal-active`、`pi-ark-terminal-appearance` | `arkcode-sidebar-*`、`arkcode-appearance`、`arkcode-theme`、`arkcode-chat-width`、`arkcode-files-browser-width`、`arkcode-terminal-active`、`arkcode-terminal-appearance` | 原文件 |
| IndexedDB 前缀 | `apps/web/src/session-cache.ts:23` | `pi-ark-session-cache:` | `arkcode-session-cache:` | 原文件 |
| 已读状态键 | `apps/web/src/session-status.ts:7` | `pi-ark-viewed-sessions:` | `arkcode-viewed-sessions:` | 原文件 |
| 数据属性 | `apps/web/src/App.tsx:482`、`apps/web/src/App.tsx:492`、`apps/web/src/components/Chat.tsx:191`、`apps/web/src/components/MemoryDraftFields.tsx:65`、`apps/web/src/components/SubagentRun.tsx:10` | `data-pi-ark-link` 与 `data-pi-ark-file-link` | `data-arkcode-link` 与 `data-arkcode-file-link` | 原文件 |
| 图标与标题 | `apps/web/index.html:7`、`apps/web/index.html:8`、`apps/web/public/pi-ark.svg` | `pi-ark.svg` 与 `<title>Pi-Ark</title>` | `arkcode.svg` 与 `<title>Ark Code</title>` | 原文件 |
| 旧 Web 登录二维码 | `app/packages/agents/src/server/server.ts:17`、`app/packages/agents/src/server/server.ts:195`、`app/packages/agents/src/web/app.tsx:115` | Ark Code 旧网关提供二维码登录 | 移植后的 Web UI 没有二维码；桌面 `连接服务` 对话框可以显示服务地址 | 原文件与适配层 |
| 旧服务配置 | `app/packages/agents/src/server/config.ts:78` 与 `app/packages/agents/src/server/config.ts:82` | `<旧 ARKCODE_HOME>/server.json`，默认 `~/.arkcode/server/server.json` | `<新 ARKCODE_HOME>/config.json` | 迁移器 |
| 旧认证文件 | `app/packages/agents/src/server/config.ts:89` 与 `app/packages/agents/src/server/config.ts:90` | `<home>/server/web/auth.json` 与 `<home>/server/web/auth-sessions.json` | `<home>/config.json` 的 `auth` 字段与 `<home>/auth-sessions.json` | 迁移器 |
| 旧 TLS 文件 | `app/packages/agents/src/server/config.ts:92` | `<home>/server/web/tls/key.pem` 与 `<home>/server/web/tls/cert.pem` | `<home>/tls/server.key` 与 `<home>/tls/server.crt` | 迁移器 |
| 旧设置与凭据 | `app/packages/agents/src/node/agent/paths.ts:54`、`app/packages/agents/src/node/agent/paths.ts:58`、`app/packages/agents/src/node/agent/settings.ts:26` | `<home>/settings.json` 版本 3 与 `<home>/credentials.json` | `<home>/pi-agent/settings.json` 与 `<home>/pi-agent/auth.json`；v3 设置按字段拆分 | 迁移器 |
| 旧 Web 产物 | `app/packages/agents/scripts/build-web.mjs:8` 与 `app/scripts/verify-agents-bundle.mjs:7` | `app/lib/agents-web`，入口为 `app.js`、`index.html` 与 `login.html` | `app/lib/agents-web`，入口为 Vite 产物 `index.html` 与 `assets/*` | 构建脚本 |
| 环境变量族 | `scripts/install-release.mjs:96`、`scripts/pi-ark.mjs:250`、`scripts/pi-ark.mjs:511`、`apps/server/src/index.ts:32`、`apps/server/src/auth.ts:23`、`apps/server/src/auth.ts:25`、`apps/server/src/pi-core.ts:12`、`apps/server/src/pi-core.ts:112`、`apps/server/src/pi-core.ts:116`、`apps/server/src/pi-core.ts:119`、`apps/server/src/mcp.ts:78` | `PI_ARK_INSTALL_PREFIX`、`PI_ARK_DAEMON_TOKEN`、`PI_ARK_NODE_PATH`、`PI_ARK_CLI_NAME`、`PI_ARK_SERVICE_NAME`、`PI_ARK_PORTABLE`、`PI_ARK_RELEASE_REPOSITORY`、`PI_ARK_MIGRATE_AGENT_DIR` | 同名的 `ARKCODE_*` 变量 | `arkcode.ts + 调用点` |
| IPC 关闭消息 | `apps/server/src/index.ts:475` | `pi-ark-shutdown` | `arkcode-shutdown` | `arkcode.ts` |
| 开发检查变量 | `scripts/check-file-links-ui.mjs:13` 与 `scripts/check-markdown-ui.mjs:7` | `PI_ARK_CHECK_*` | 移植时改写为 `ARKCODE_CHECK_*`；这些脚本默认不复制 | 原文件 |

以下文件与文档中的 `RELEASE.json` 与 `apps/web/dist` 属于 pi-ark 安装器与文档（`scripts/pi-ark.mjs`、`scripts/install-release.mjs`、`scripts/release-process.mjs`、`docs/architecture.md`），不进入 Ark Code 服务代码；测试脚本中的 `PI_ARK_*` 同样只做夹具改写。

## 2. Workspace 与数据布局

| 数据 | pi-ark 0.1.22-dev.5 路径 | Ark Code 目标路径 | 现状 | 迁移动作 |
|---|---|---|---|---|
| 数据目录顶层 | `PI_ARK_HOME`，默认 `~/.pi-ark` | `ARKCODE_HOME`，默认 `~/.arkcode` | Ark Code 旧服务使用 `~/.arkcode/server` | 新建顶层布局；旧目录保留 |
| 服务配置 | `<home>/config.json` | `<home>/config.json` | 旧文件为 `<home>/server/server.json` | 一次性转换 |
| 登录会话 | `<home>/auth-sessions.json` | 同一路径 | 旧文件在 `<home>/server/web/auth-sessions.json` | 指纹一致时直接复制 |
| 口令哈希 | `config.json` 的 `auth.passwordHash` | 同一字段 | 旧文件为 `<home>/server/web/auth.json` | 一次性转换 |
| TLS 材料 | `<home>/tls/server.key` 与 `<home>/tls/server.crt` | 同一路径 | 旧文件在 `<home>/server/web/tls` | 复制并改名 |
| pi SDK 数据 | `<home>/pi-agent` | 同一路径 | Ark Code 已使用同一路径 | 保留 |
| Provider 凭据 | `<home>/pi-agent/auth.json` | 同一路径 | Ark Code 使用 `<home>/credentials.json` | 一次性转换 |
| pi 全局设置 | `<home>/pi-agent/settings.json` | 同一路径 | Ark Code 已有版本 3 的 `settings.json` | 备份后由 1.8.0 读取 |
| 模型目录 | `<home>/pi-agent/models.json` 与 `models-store.json` | 同一路径 | Ark Code 已有 | 保留 |
| MCP 定义 | `<home>/pi-agent/mcp.json` | 同一路径 | Ark Code 已有 | 保留；首次启动补齐内置项 |
| 扩展 | `<home>/pi-agent/extensions` | 同一路径 | Ark Code 已有 | 保留 |
| 全局 Skill | `<home>/pi-agent/skills` | 同一路径 | Ark Code 已有 | 保留 |
| Provider 插件 | `<home>/pi-agent/provider-plugins`、`provider-instances.json`、`provider-model-cache.json` | 同一路径 | Ark Code 当前没有对应目录 | 新增 |
| Workspace 状态目录 | `<workspace>/.pi-ark` | `<workspace>/.arkcode/agents` | Ark Code 已使用 `.arkcode/agents` | 保留目录；只改常量 |
| 会话文件 | `<workspace>/.pi-ark/sessions/*.jsonl` | `<workspace>/.arkcode/agents/sessions/*.jsonl` | Ark Code 已有同位置会话 | 直接读取 |
| 会话元数据 | `<workspace>/.pi-ark/sessions-meta.json` | `<workspace>/.arkcode/agents/sessions-meta.json` | 双方格式版本均为 2 | 直接读取 |
| 删除审批覆盖 | `<workspace>/.pi-ark/settings.json` | `<workspace>/.arkcode/agents/settings.json` | Ark Code 当前没有该文件 | 新增 |
| 附件 | `<workspace>/.pi-ark/attachments/<sessionId>` | `<workspace>/.arkcode/agents/attachments/<sessionId>` | Ark Code 已使用 | 保留 |
| 子会话记录 | `<workspace>/.pi-ark/subagent-runs/<runId>.json` | `<workspace>/.arkcode/agents/subagent-runs/<runId>.json` | Ark Code 已使用 | 保留 |
| Notebook | `<workspace>/.pi-ark/notebook.md` | `<workspace>/.arkcode/agents/notebook.md` | Ark Code 当前没有 | 新增 |
| Workspace Skill | `<workspace>/.pi-ark/skills` | `<workspace>/.arkcode/agents/skills` | Ark Code 已使用 | 保留 |
| Memory | `<home>/memory/<storeId>.json` | 同一路径 | Ark Code 当前没有 | 新增 |
| 运行状态 | `<home>/run` 与 `<home>/logs` | 同一路径 | 旧服务使用 `<home>/server/server.pid` | 新增 |
| 测试专用 Provider | 无 | `app/packages/agent-service/src/testing/fake-provider.ts` | 旧运行时在 `app/packages/agents/src/node/agent/runtime.ts:281` 有 fake provider | 新增；只在 `ARKCODE_AGENTS_FAKE=1` 时注册 |

IDE 解析服务 CLI 的顺序如下（`ARKCODE_AGENT_CLI`、已安装的 `agent-versions/current` 或服务器 `current` 符号链接、`npm link` 后的全局 `arkcode` 命令或源码入口 `app/bin/arkcode.mjs`）。
agent 服务按机器单实例运行，使用一个 `ARKCODE_HOME` 与一个端口；旧桌面与新服务可以访问同一工作区，不新增跨运行时锁。

## 3. Web UI 适配

| 项目 | 当前位置 | 当前值 | Ark Code 目标值 | 改动位置 |
|---|---|---|---|---|
| API base path | `apps/web/src/base-path.ts:1`、`apps/web/src/base-path.ts:11`、`apps/web/vite.config.ts:5` | 从 `document.baseURI` 推导，资源路径相对 | 保持同一逻辑 | 原文件 |
| API 请求 | `apps/web/src/api.ts:10` 与 `apps/web/src/api.ts:14` | `fetch` 加 `credentials: "same-origin"` | 保持；服务同源托管 | 原文件 |
| 品牌名称 | `apps/web/src/App.tsx:477`、`apps/web/src/App.tsx:499`、`apps/web/src/App.tsx:511`、`apps/web/src/App.tsx:516`、`apps/web/src/App.tsx:530` | `Pi-Ark` | `Ark Code` | 原文件 |
| 登录页 | `apps/web/src/components/Login.tsx:29` | `Welcome to Pi-Ark` | `Welcome to Ark Code` | 原文件 |
| 页面标题与图标 | `apps/web/index.html:7` 与 `apps/web/index.html:8` | `pi-ark.svg` 与 `Pi-Ark` | `arkcode.svg` 与 `Ark Code` | 原文件 |
| 内部链接 | `apps/server/src/internal-links.ts:16`、`apps/web/src/components/Chat.tsx:1244`、`apps/web/src/App.tsx:421`、`apps/web/src/App.tsx:511`、`apps/web/src/App.tsx:530` | `pi-ark://` | `agent://`，解析器兼容 `pi-ark://` | 服务与 Web 的常量模块 + 调用点 |
| 链接属性 | `apps/web/src/App.tsx:482`、`apps/web/src/App.tsx:492`、`apps/web/src/components/Chat.tsx:191` | `data-pi-ark-link` 与 `data-pi-ark-file-link` | `data-arkcode-link` 与 `data-arkcode-file-link` | 原文件 |
| localStorage 前缀 | `apps/web/src/App.tsx:69`、`apps/web/src/appearance.ts:20`、`apps/web/src/components/Chat.tsx:516`、`apps/web/src/components/Files.tsx:37`、`apps/web/src/components/Terminal.tsx:53`、`apps/web/src/terminal-preferences.ts:9` | `pi-ark-*` | `arkcode-*` | 原文件 |
| IndexedDB 前缀 | `apps/web/src/session-cache.ts:23` | `pi-ark-session-cache:` | `arkcode-session-cache:` | 原文件 |
| 已读状态 | `apps/web/src/session-status.ts:7` | `pi-ark-viewed-sessions:` | `arkcode-viewed-sessions:` | 原文件 |
| Release 面板 | `apps/web/src/components/Settings.tsx:609`、`apps/web/src/components/Settings.tsx:610`、`apps/web/src/components/ReleaseUpdateDialog.tsx:12`、`apps/server/src/pi-core.ts:12` | 显示 Pi-Ark 版本，仓库为 `yjr930/pi-ark` | 显示 Ark Code 服务版本；仓库改为 `yjr930/ark-code`；M1 隐藏更新按钮 | 原文件与 `agents-web/src/arkcode.ts` |
| Release 接口 | `apps/server/src/index.ts:171`、`apps/server/src/index.ts:172`、`apps/server/src/index.ts:173`、`apps/server/src/index.ts:174` | 检查、更新、重启、回退 | M1 返回只含版本身份的信息；更新接口返回 409 | `arkcode.ts + 调用点` |
| 服务名称 | `apps/web/src/components/McpSettings.tsx:196`、`apps/web/src/components/McpSettings.tsx:287`、`apps/web/src/components/McpSettings.tsx:299` | `pi-ark mcp` | `arkcode mcp` | 原文件 |
| Skill 来源 | `apps/web/src/types.ts:469` 与 `apps/web/src/components/SkillsSettings.tsx:11` | `pi-ark` 与 `Pi-Ark` | `arkcode` 与 `Ark Code` | `agents-web/src/arkcode.ts + 调用点` |
| Skill 路径提示 | `apps/web/src/components/SkillsSettings.tsx:246` | `.pi-ark/skills` | `.arkcode/agents/skills` | 原文件 |
| 二维码登录 | `app/packages/agents/src/server/server.ts:195` 与 `app/packages/agents/src/web/app.tsx:115` | 旧 Web 登录页显示二维码 | 移植后的 Web UI 没有二维码 | 原文件 |
| 图标资源 | `apps/web/public/pi-ark.svg` | `pi-ark.svg` | `arkcode.svg` | 资源文件 |
| 仓库 URL | `apps/server/src/pi-core.ts:41` 与 `apps/server/src/pi-core.ts:46` | `api.github.com/repos/yjr930/pi-ark` | `api.github.com/repos/yjr930/ark-code` | `arkcode.ts` |

Web UI 的界面部分（组件结构、样式、会话视图、终端、设置页、Memory 页、Notebook 页）保持 pi-ark 0.1.22-dev.5 的形态。
上表的替换值由 `app/packages/agents-web/src/arkcode.ts` 集中定义，Web 构建只导入该模块。
上表之外的文件按原样复制，品牌与路径常量通过 `arkcode.ts` 或原文件中的少量替换完成。

## 4. 桌面适配层映射

`AgentsService` 的 60 个方法定义在 `app/packages/agents/src/common/agents-api.ts:211`。
状态列取以下值：`直连` 表示 pi-ark 路由已经覆盖，适配层只做请求与响应转换；`适配` 对应 `implement in adapter`；`新增` 对应 `add Ark Code route`。

| AgentsService 方法 | pi-ark 0.1.22-dev.5 路由或命令 | 状态 | 说明 |
|---|---|---|---|
| `getState` | `GET /api/workspaces`、`GET /api/settings/global`、`GET /api/settings/preferences`、`GET /api/workspaces/:wid/sessions` | 适配 | 组合多个响应；工作区绑定来自连接上下文 |
| `selectWorkspace` | `GET /api/workspaces` 或 `POST /api/workspaces` | 适配 | 改为幂等的 `ensureWorkspace`；服务没有活动工作区概念 |
| `listWorkspaceCandidates` | `GET /api/workspaces` 或 `GET /api/directories?path=` | 适配 | 已登记项取自 `workspaces`；目录建议另行调用 `directories` |
| `createWorkspace` | `POST /api/workspaces` | 适配 | 目录须已存在；桌面端改为选择目录，或在服务端新增创建目录路由；创建后重新取 `getState` |
| `listSessions` | `GET /api/workspaces/:wid/sessions` | 直连 | 响应字段基本一致 |
| `listSessionGroups` | `GET /api/workspaces/:wid/session-groups` | 直连 | 无 |
| `createSessionGroup` | `POST /api/workspaces/:wid/session-groups` | 直连 | 无 |
| `renameSessionGroup` | `PATCH /api/workspaces/:wid/session-groups/:gid` | 直连 | 无 |
| `deleteSessionGroup` | `DELETE /api/workspaces/:wid/session-groups/:gid` | 直连 | 无 |
| `setSessionPinned` | `PATCH /api/workspaces/:wid/sessions/:sid` | 直连 | 请求体 `{ pinned }` |
| `setSessionArchived` | `PATCH /api/workspaces/:wid/sessions/:sid` | 直连 | 请求体 `{ archived }` |
| `setSessionGroups` | `PATCH /api/workspaces/:wid/sessions/:sid` | 直连 | 请求体 `{ groups }` |
| `createSession` | `POST /api/workspaces/:wid/sessions` | 直连 | 返回 `{ id }` |
| `openSession` | `WS /ws/agent/:wid/:sid` 的首个 `snapshot` | 适配 | 服务没有独立的快照 GET 路由 |
| `closeSession` | 关闭该会话的 WebSocket | 适配 | 服务保留惰性句柄；没有关闭路由 |
| `renameSession` | `PATCH /api/workspaces/:wid/sessions/:sid` | 直连 | 请求体 `{ name }` |
| `deleteSession` | `DELETE /api/workspaces/:wid/sessions/:sid` | 直连 | 无 |
| `clearSession` | 无对应路由 | 新增 | 增加 `POST /api/workspaces/:wid/sessions/:sid/clear` |
| `exportSession` | 无对应路由 | 新增 | 增加 `GET /api/workspaces/:wid/sessions/:sid/export` |
| `prompt` | `WS prompt` | 适配 | 附件与队列语义由适配层转换 |
| `abort` | `WS abort` 或 `POST .../abort` | 直连 | 通道等价 |
| `compact` | `WS compact` | 直连 | 无 |
| `loadEarlier` | `WS load-earlier` | 直连 | 使用 `start` 与 `leafEntryId` |
| `updateQueue` | `PATCH .../queue/:itemId` | 直连 | 请求体含 `operationId` |
| `takeQueuedMessage` | `DELETE .../queue/:itemId` | 直连 | 查询参数含 `operationId` |
| `mergeFollowUps` | `POST .../queue/merge-follow-ups` | 直连 | 请求体含 `operationId` |
| `forkSession` | `POST .../fork` | 直连 | 请求体 `{ entryId }` |
| `rollbackSession` | `POST .../rollback` | 直连 | 请求体 `{ entryId }` |
| `restoreRollback` | `POST .../rollback/restore` | 直连 | 无 |
| `answerQuestion` | `POST .../questions/:toolCallId/answer` | 直连 | 请求体 `{ answers }` |
| `dismissQuestion` | `POST .../questions/:toolCallId/dismiss` | 直连 | 无 |
| `setModel` | `WS set-model` | 直连 | 无 |
| `setThinkingLevel` | `WS set-thinking-level` | 直连 | 无 |
| `listModels` | `GET /api/settings/models?provider=` 或 `GET /api/settings/session-models` | 适配 | 组合多个响应 |
| `refreshModels` | `POST /api/settings/models/refresh` | 直连 | 无 |
| `getModelPreferences` | `GET /api/settings/model-preferences` | 直连 | 无 |
| `saveModelPreferences` | `PUT /api/settings/model-preferences` | 直连 | 无 |
| `saveSettings` | `PUT /api/settings/global`、`PUT /api/settings/agent-defaults`、`PUT /api/settings/preferences`、`PUT /api/settings/system-prompt` | 适配 | Ark Code 的单一设置对象拆到多条路由 |
| `loginProvider` | `POST /api/settings/providers/:id/api-key` 或 `POST /api/settings/subscription-logins` | 适配 | 按凭据类型选择接口 |
| `respondToAuthPrompt` | `POST /api/settings/subscription-logins/:flowId/answer` | 直连 | 无 |
| `cancelProviderLogin` | `DELETE /api/settings/subscription-logins/:flowId` | 直连 | 无 |
| `logoutProvider` | `DELETE /api/settings/providers/:id/credential` | 直连 | 无 |
| `listSkills` | `GET /api/skills?workspaceId=` | 直连 | 无 |
| `saveSkillSelection` | `PUT /api/skills/selection` | 直连 | 无 |
| `reloadSkills` | `POST /api/skills/reload` | 直连 | 无 |
| `listMcpServers` | `GET /api/mcp?workspaceId=` | 直连 | 无 |
| `setMcpEnabled` | `PUT /api/mcp/servers/:name/state` | 直连 | 请求体含 `workspaceId` |
| `listExtensions` | `GET /api/extensions?workspaceId=` | 直连 | 无 |
| `reloadExtensions` | `POST /api/extensions/reload` | 直连 | 无 |
| `resolveFileLinks` | `POST /api/workspaces/:wid/file-links/resolve` | 直连 | 无 |
| `searchWorkspaceFiles` | `GET /api/workspaces/:wid/file-search?q=` | 直连 | 无 |
| `openExternal` | 无服务路由 | 适配 | 由 Theia backend 调用 Electron shell |
| `listTerminals` | `GET /api/workspaces/:wid/terminals` | 直连 | 无 |
| `createTerminal` | `POST /api/workspaces/:wid/terminals` | 直连 | 无 |
| `attachTerminal` | `WS /ws/terminal/:wid/:tid?offset=` 的 `ready` 帧 | 适配 | 连接时返回重放输出 |
| `writeTerminal` | `WS input` | 适配 | 无 |
| `resizeTerminal` | `WS resize` | 适配 | 无 |
| `closeTerminal` | `DELETE /api/workspaces/:wid/terminals/:tid` | 直连 | 无 |
| `getTerminalSettings` | `GET /api/settings/terminal` | 直连 | 无 |
| `saveTerminalSettings` | `PUT /api/settings/terminal` | 直连 | 无 |

帧映射如下。

| pi-ark 帧 | Ark Code 帧 | 处理 |
|---|---|---|
| `snapshot` | `snapshot` | 把 `session` 字段映射为 `AgentSnapshot`；`cacheRetention`、`modelPresetId`、`activity`、`approvals`、`modelSpeed` 没有对应字段，丢弃或并入 `notice` |
| `snapshot` 的问题字段 | `questions` | `questions` 与 `backgroundQuestions` 合并为 `QuestionGroupState[]`；`approvals` 转 `notice` |
| `agent-event` | `event` | 事件对象原样转发；`stream=2` 的增量片段先合并为完整窗口 |
| `queue-state` | `queue` | 取 `queue` 与 `queueRevision` |
| `subagent-state` | `subagents` | 取 `subagents` |
| `model-presets` | 无 | 更新适配层缓存的设置；需要提示时发 `notice` |
| `model-speed` | 无 | 丢弃；Ark Code 没有对应视图 |
| `notice` | `notice` | 保留 `message`；`sessionId` 从连接绑定补入 |
| `session-deleted` | `sessionDeleted` | 补入 `sessionId` |
| `ping` | 无 | 作为心跳处理，不转发 |
| `error` | `notice` | 转成错误提示；同时拒绝待完成请求 |
| `GET /session-statuses` 轮询 | `status` | 适配层按工作区每秒轮询并合成状态帧 |
| `auth` 流程 REST 轮询 | `auth` | 适配层轮询 `subscription-logins` 并合成 `auth` 帧 |
| 终端 `ready` | `attachTerminal` 返回值 | 转成 `TerminalSnapshot` |
| 终端 `output` | `terminal` 且 `event: "data"` | 带 `terminalId` 与 `offset` |
| 终端 `exit` | `terminal` 且 `event: "exit"` | 带 `exitCode` |
| 终端 `closed` | `terminal` 且 `event: "closed"` | 无 |
| 终端 `error` | `notice` | 关闭对应终端视图 |

## 5. 设置与凭据迁移

| 数据 | Ark Code 现状 | pi-ark 目标 | 处理 |
|---|---|---|---|
| 默认模型与 thinking | `<home>/settings.json` 的 `provider`、`model`、`thinkingLevel` | `<agentDir>/settings.json` 的默认 provider、默认 model、默认 thinking | 一次性写入；之后由 `/api/settings/model-preferences` 管理 |
| 队列模式 | `<home>/settings.json` 的 `steeringMode` 与 `followUpMode` | `<agentDir>/settings.json` | 一次性写入 |
| 压缩与重试 | `<home>/settings.json` 的 `compactionEnabled` 与 `retryEnabled` | `<agentDir>/settings.json` | 一次性写入 |
| 追加提示词 | `<home>/settings.json` 的 `agent.systemPrompt.append` | `<home>/config.json` 的 `preferences.agent.systemPrompt.append` | 一次性迁移 |
| Files 显示 | `<home>/settings.json` 的 `files` | `<home>/config.json` 的 `preferences.files` | 一次性迁移 |
| 终端 | `<home>/settings.json` 的 `terminal` | `<home>/config.json` 的 `preferences.terminal` | 一次性迁移 |
| Skill 停用清单 | `<home>/settings.json` 的 `skills` | `<home>/config.json` 的 `preferences.skills` | 一次性迁移；来源标识改为 `arkcode` |
| 会话显示偏好 | `<home>/settings.json` 的 `conversation` | pi-ark 没有对应字段 | 留在桌面端本地偏好；Web 端使用自己的 appearance 存储 |
| API key | `<home>/credentials.json` 的 `{ type: "api_key", key }` | `<agentDir>/auth.json` 的同名字段 | 一次性转换；迁移前备份 |
| OAuth 凭据 | `<home>/credentials.json` 的 `{ type: "oauth", access, refresh, expires }` | `<agentDir>/auth.json` 的同名字段 | 一次性转换；过期后重新登录 |
| 模型目录 | `<agentDir>/models.json` | 同一路径 | 直接读取 |
| Provider 插件 | 无 | `<agentDir>/provider-plugins` 与 `provider-instances.json` | 新增；旧桌面不使用 |
| 旧桌面读取 | `<home>/settings.json`、`<home>/credentials.json`、`<home>/pi-agent` | 同一组文件 | 迁移期继续读取；旧桌面与新服务可以读取同一工作区，不设置迁移期互斥 |

以下文件可以直接读取（`pi-agent/settings.json`、`models.json`、`models-store.json`）；`settings.json` 版本 3 与 `credentials.json` 需要一次性转换；旧桌面在迁移期继续读取旧文件。
迁移脚本遇到 `ARKCODE_HOME` 指向的目录内有 `server.json` 时，把该目录的上级目录作为新的数据顶层目录。

## 6. 构建与依赖

| 组件 | pi-ark 0.1.22-dev.5 | Ark Code 当前 | 建议 |
|---|---|---|---|
| Node | `>=22.19` | 桌面使用 Node 22 运行时 | 服务与 Web 构建都按 Node 22 目标 |
| pi SDK | `@earendil-works/pi-coding-agent` 1.8.0 与 `@earendil-works/pi-ai` 1.8.0 | 1.8.0 | 全仓库统一 1.8.0；旧桌面已升级并构建通过 |
| Fastify | 5.6.2 | 5.12.8（`app/packages/agents/package.json:38`） | 服务端沿用 pi-ark 的 5.x 范围；以复制后的锁文件为准 |
| Cookie 与 WebSocket | `@fastify/cookie` 11 与 `@fastify/websocket` 11 | 11.1.5 与 11.3.7 | 保持 11.x |
| 原生终端 | `node-pty` 1.1.0 | 随 Electron 重建 | 服务单独 rebuild；构建时保持 external |
| WebSocket 客户端 | `ws` 8.18.3 | 由 Theia 与 host 提供 | 服务端使用 `ws`；桌面适配层使用 `ws` 的 Node 客户端 |
| 自签证书 | `selfsigned` 5.5.0 | 5.5.0 | 保留 |
| Web 框架 | React 19.2 与 Vite 6.2 | 顶层依赖 React 19.2.8（`app/package-lock.json:17192`）；Theia 1.74 | `agents-web` 单独包与单独 Vite 构建 |
| 终端 UI | xterm 5.5 | xterm 5.5 | 保留 |
| 桌面框架 | 无 | Theia 1.74 与 Electron 42.3 | 保持 |
| 服务构建 | `tsc` 输出 `apps/server/dist` | esbuild 输出单文件 host | `tsc` 做类型检查并输出 `app/packages/agent-service/dist`；CLI 入口为 `app/bin/arkcode.mjs` |
| Web 构建 | `tsc -b` 加 `vite build` 输出 `apps/web/dist` | esbuild 输出 `app/lib/agents-web` | `agents-web` 使用 Vite，输出 `app/lib/agents-web` |
| 依赖隔离 | 服务与 Web 分目录 | 顶层 workspace 统一 hoist | 各包分别声明依赖；Web 包不产生第二份 React 副本 |

`agents-web` 的 React 与 Theia 前端的 React 设计上通过包边界隔离。
`agents-web` 由服务以独立页面托管，与 Theia 前端不共享 DOM 与 React 树。
`packages/agents` 不导入 `agents-web`，Theia 前端继续使用自己的 React 解析结果。
Theia 1.74 已使用 React 19.2.8（`app/package-lock.json:17192`），与 Web 的 React 19.2 属于同一主版本；是否出现第二份 React 副本尚未验证。
M0 在 app 顶层执行 `npm ls react`，并在安装 `agents-web` 后构建 Theia 前端。
如果 Web 包产生第二份 React 副本，把 Web 依赖安装到包内，或为 Vite 构建使用独立安装目录。

## 7. 风险最高的适配点

| 优先级 | 风险点 | 位置 | 影响 | 应对 |
|---|---|---|---|---|
| P0 | Workspace 状态路径仍出现 `.pi-ark` | `apps/server/src/config.ts:289`、`apps/server/src/agents.ts:561`、`apps/server/src/session-reader.ts:196`、`apps/server/src/subagent-store.ts:22` | 会话与附件写到错误目录，旧会话不可见 | 全部改为 `workspaceStateDir()`；构建后扫描 `.pi-ark` 常量 |
| P0 | 链接 scheme 与 workspace id 不一致 | `apps/server/src/internal-links.ts:16`、`apps/server/src/workspaces.ts:65`、`app/packages/agents/src/node/agent/paths.ts:107` | `agent://` 链接指向错误工作区 | 用 FNV id 覆盖 slug；解析器兼容多个 scheme 与旧的无工作区形式 |
| P0 | 旧运行时 SDK 行为差异 | `apps/server/package.json:14` 与 `app/packages/agents/package.json:28` | 旧桌面的事件字段与工具行为在 1.8.0 下变化 | M0 已升级到 1.8.0 并完成构建；M2 跑桌面冒烟；M3 删除旧运行时 |
| P1 | Cookie 与 TLS 行为 | `apps/server/src/auth.ts:28`、`apps/server/src/auth.ts:126`、`apps/server/src/index.ts:37` | 桌面 Node 客户端没有 Cookie 罐；客户端拒绝自签证书 | 适配层维护 Cookie 罐；回环地址信任自签证书 |
| P1 | 快照字段形状 | `apps/server/src/agents.ts:1385` 与 `app/packages/agents/src/common/agents-api.ts:192` | 桌面聊天视图缺字段或渲染错误 | 适配层做字段映射；先覆盖消息、队列、问题与状态 |
| P1 | 缺少状态帧与认证帧 | `apps/server/src/index.ts:303` 与 `apps/server/src/index.ts:198` | 桌面侧栏运行状态与登录流程不更新 | 适配层轮询并合成 `status` 与 `auth` 帧 |
| P1 | 发布面板指向 pi-ark 仓库 | `apps/server/src/pi-core.ts:12` 与 `apps/web/src/components/Settings.tsx:609` | 更新按钮下载错误产品 | M1 隐藏更新按钮；M4 接入 Ark Code 发布流程 |
| P1 | React 副本重复 | `apps/web/package.json:18`、`apps/web/package.json:26`、`app/package-lock.json:17192` | Web 包安装第二份 React 时出现 hook 运行时不一致 | M0 执行 `npm ls react` 并构建 Theia 前端；必要时把 Web 依赖安装到包内，或为 Vite 构建使用独立安装目录 |
| P1 | 测试专用 Provider 泄漏到生产 | `app/packages/agent-service/src/testing/fake-provider.ts` | 生产服务暴露 fake 模型 | 只在 `ARKCODE_AGENTS_FAKE=1` 时注册；入口放在 `src/testing`；A11 验证未设置变量时不注册 |
| P2 | 静态目录路径 | `apps/server/src/index.ts:435` | 服务启动后 Web 页面 404 | 用 `arkcode.ts` 的 `webDist`；构建后检查 `index.html` |
| P2 | 多 IDE 窗口与 running.json | 启动器 `versions/running.json` | 不同工作区并行时启动记录重叠，状态显示过期 | 按工作区追加与清理记录；重复工作区只输出 warning |
