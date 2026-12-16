# Ark Code 组件独立版本与自举更新设计

状态：决策已定，安装方式的发布、注入与更新流程已实施
日期：2026-12-11
参照实现：[pi-ark 0.1.22-dev.5](https://github.com/yjr930/pi-ark/tree/503cdef60354fcc275050dd41ca3cb6b7b6b8bfc)
依据材料（`app/docs/research/2026-12-11-component-release-notes.md`、`app/docs/design/agent-service-split.md`）
适用仓库：`app`（Eclipse Theia 1.74.0，electron target，自研包 `app/packages/agents`）

标记约定：本文用 `现状` 标注当前代码的事实，用 `提案` 标注本次设计新增的行为；没有标注的条目属于通用规则或已确认的决策。
源码工作区的路径以 `D:/workspace/arkcode` 为基准。文中的 `versions/` 指外部安装的 IDE 的目录。源码工作区的启动器使用 `release/`，目录与清理规则见 [项目管理规范](../../standard/README.md#工作区目录与清理)。
除 `现状` 明确标注的观察外，第 2 节到第 8 节描述的目标行为都属于本次设计的提案内容。

## 1. 目标与范围

### 1.1 目标

- 把 Ark Code 的发布单位从单一 IDE 快照拆成 `agent-service`、`agent-web` 与 `ide` 三个组件，各组件拥有独立的归档产物；`agent-service` 与 `ide` 各有独立的更新入口，`agent-web` 的产物随 `agent-service` 发布。
- IDE 版本与服务版本各自独立递增，版本号与阶段划分见 `docs/standard/README.md`。
- 允许只更新其中一个组件，并在更新前后用 manifest 与 `serviceApi` 判断兼容性。
- 为各组件建立自举更新入口，使被替换的负载不执行自身的文件系统切换。
- 让更新过程可恢复：切换前记录待提交事务，启动失败时回到上一版本，失败版本与日志保留。
- 为维护界面提供 agent service、随其发布的 agent web 产物与在线 IDE 客户端的版本与兼容性信息，并提供 agent service 的更新、重启与回滚操作；已安装 IDE 的更新、重启与回滚入口位于 Ark Code 的 About 对话框，源码检出继续使用桌面启动器。
- 保持源码检出模式可用，已安装 IDE 的启动入口与开发启动器在迁移后仍有明确职责。

### 1.2 非目标

- 不引入多租户、跨机器分发或集中式发布服务器。
- 不改变 `ARKCODE_HOME` 的数据布局、认证方式与端口约定。
- 不为 IDE 引入服务端渲染或远程 IDE 托管。
- 不改变 Theia 与 Electron 的版本，也不改动工作区会话格式。
- 不引入容器、systemd 单元或系统级守护进程作为默认运行方式。

### 1.3 设计原则

- 稳定入口位于被替换负载之外：服务与已安装的 IDE 使用安装目录下的 `bin/arkcode.mjs`、`bin/platform.mjs` 与 `bin/arkcode-ide.mjs`；源码检出或旧版安装的 IDE 使用 `app/scripts/arkcode-dev/arkcode.mjs` 开发启动器。
- 注册表是安装状态的权威来源：服务与 Web 的当前版本、上一版本与 `serviceApi`、IDE 的当前版本与上一版本记录在 `<prefix>/components.json`，指针用 JSON 表达，不使用符号链接；源码检出或旧版安装的 IDE 状态保留在 `<ide-root>/versions/index.json`。
- 服务是兼容性中心：`serviceApi` 由服务提供，Web 与 IDE 声明支持的整数集合，依赖方向只有 Web 到服务、IDE 到服务。
- 事务按先写入 `pending`，再切换，最后提交的顺序执行：任何切换前都写入 `pending`，健康检查通过后才改写 `current`。
- 客户端可以先行：破坏性变更期间，新 Web 与新 IDE 同时支持旧、新 `serviceApi`，服务单方面更新不会让客户端无法连接。
- 更新范围保持最小：一次只更新一个组件，一次只保留一个更新任务，测试按状态各启动一次。

## 2. 组件边界与产物

### 2.1 组件定义

| 组件 | 清单名 | 代码范围 | 产物 | 运行位置 | 更新触发 |
|---|---|---|---|---|---|
| agent service | `agent-service` | `app/packages/agent-service` 运行时与 `app/bin/arkcode.mjs` 服务命令 | 平台相关的服务归档 | 按机器单实例运行的服务进程，数据目录 `ARKCODE_HOME` | Web 维护页、`arkcode update service` |
| agent web | `agent-web` | `app/packages/agents-web` 的 Vite 构建产物 | 平台无关的静态资源归档 | 由服务同源托管 | 随 `agent-service` 的更新事务切换 |
| IDE | `ide` | `app` 根包与 `app/packages/agents` 等 Theia 扩展，启动器位于 `app/scripts/arkcode-dev/arkcode.mjs` | 自包含的 Theia 应用归档，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules/`（含固定的 Electron 运行时），以及 `RELEASE.json` | 桌面进程，快照位于 `<ide-root>/versions/<version>` | IDE 菜单、桌面启动器 `update ide` |

### 2.2 依赖方向

```text
agent web ──HTTP/WS + serviceApi──> agent service <──HTTP/WS + serviceApi── ide
```

- Web 与服务之间使用同源 HTTP 与 WebSocket，接口类别包括认证、工作区、会话、终端、设置与组件管理。
- IDE 与服务之间使用回环 HTTP 或 HTTPS 与 WebSocket，接口与 Web 相同，客户端通过 `serviceApi` 声明兼容范围。
- 服务单独运行即可提供全部 agent 能力，Web 与 IDE 都是客户端。
- Web 与 IDE 之间没有运行期依赖，Web 与 IDE 只共享同一套服务接口。
- IDE 不内嵌 Web UI，两边各自实现界面并调用同一套接口。

### 2.3 职责边界

| 事项 | agent service | agent web | IDE |
|---|---|---|---|
| 会话状态、终端状态、模型调用与工作区状态 | 拥有 | 通过接口使用 | 通过接口使用 |
| 静态资源的解析与缓存头 | 拥有 | 产物提供方 | 无 |
| 服务的更新、重启与回滚操作 | 提供管理接口 | 维护页触发 | 无 |
| IDE 自身的更新操作 | 提供 `serviceApi` 与版本信息 | 显示在线 IDE 版本 | 菜单触发、启动器执行 |
| 数据目录 | `ARKCODE_HOME` | 无 | `versions/` 与工作区文件 |

- `现状`：服务从 `app/packages/agent-service/dist/index.js` 启动（`app/bin/arkcode.mjs:25`），Web 从 `app/lib/agents-web` 读取（`app/packages/agent-service/src/index.ts:446`），IDE 快照只复制 `app/lib` 与 `app/package.json`（`app/scripts/arkcode-dev/arkcode.mjs:693-694`）。
- `现状`：服务版本与 Web 版本都停留在 `0.1.22-dev.5`（`app/packages/agent-service/package.json:3`、`app/packages/agents-web/package.json:3`），IDE 版本为 `0.4.1`（`app/package.json:3`）。

## 3. 版本基线与递增规则

### 3.1 0.5.0 拆分基线

| 组件 | 拆分前版本 | 0.5.0 基线 | 版本说明 | `serviceApi` |
|---|---|---|---|---|
| `agent-service` | `0.1.22-dev.5` | `0.5.0` | 版本号与上游 pi-ark 脱钩，从 0.5.0 开始独立计数 | `provides.serviceApi = 1` |
| `agent-web` | `0.1.22-dev.5` | `0.5.0` | 与上游版本号脱钩，随拆分基线重置 | `requires.serviceApi = [1]` |
| `ide` | `0.4.1` | `0.5.0` | 延续 0.4.x 的 MINOR 功能版本 | `requires.serviceApi = [1]` |

- 拆分基线统一为 `0.5.0`，IDE 从 `0.4.1` 升到 `0.5.0` 属于 MINOR 升级。
- 服务与 Web 从上游 `0.1.22-dev.5` 直接改号为 `0.5.0`，版本号不再表示上游提交。
- `app/package.json`、`app/packages/agent-service/package.json`、`app/packages/agents-web/package.json` 的 `version` 字段都写 `0.5.0`（`app/package.json:3`、`app/packages/agent-service/package.json:3`、`app/packages/agents-web/package.json:3`）。
- 服务包新增编译期常量 `SERVICE_API = 1`，作为 `provides.serviceApi` 的来源。

### 3.2 各组件递增规则

| 变更类型 | 组件版本 | `serviceApi` | 示例 |
|---|---|---|---|
| 缺陷修复 | PATCH 加 1 | 不变 | 服务 `0.5.0` → `0.5.1` |
| 兼容功能 | MINOR 加 1 | 不变 | 服务 `0.5.1` → `0.6.0` |
| 服务的 1.0.0 之前破坏性变更 | MINOR 加 1 | `serviceApi` 加 1 | 服务 `0.6.0`（api 1）→ `0.7.0`（api 2） |
| 服务的 1.0.0 之后破坏性变更 | MAJOR 加 1 | `serviceApi` 加 1 | 服务 `1.4.2` → `2.0.0` |
| Web 的破坏性变更（0.x） | 服务版本 MINOR 加 1 | 不适用 | 服务版本 `0.6.0` → `0.7.0` |
| IDE 的破坏性变更（0.x） | MINOR 加 1 | 不适用 | IDE `0.6.0` → `0.7.0` |
| Web 或 IDE 的 1.0.0 之后破坏性变更 | MAJOR 加 1 | 不适用 | 服务版本 `1.4.2` → `2.0.0` 与 IDE `1.4.2` → `2.0.0` |

- `serviceApi` 只在服务接口发生破坏性变化时加 1，包括 HTTP 路由、请求与响应字段、WebSocket 帧类型与认证约定的不兼容变化。
- 服务接口新增可选字段、新增路由或新增事件类型属于兼容变化，`serviceApi` 保持不变。
- Web 的版本号跟随 agent service 的版本号；兼容范围由 manifest 的 `requires.serviceApi` 表达。
- Web 与 IDE 的版本变化不改变服务的 `serviceApi`，只有服务接口的破坏性变化才调整该值。
- 组件的版本号各自独立递增，不要求跨组件数字相等。

### 3.3 `serviceApi` 规则

- `serviceApi` 是从 1 开始的整数，由服务声明，例如 `provides.serviceApi = 1`。
- Web 与 IDE 用整数数组声明支持范围，例如 `requires.serviceApi = [1]`，过渡期为 `[1, 2]`。
- 兼容性判断只检查成员关系：服务的 `provides.serviceApi` 必须出现在客户端的 `requires.serviceApi` 数组中。
- `requires.agentService` 是 SemVer 范围字符串，表示已测试的服务版本区间，只作为提示与诊断信息，不参与更新拒绝。
- 破坏性变更期间，新版 Web 与 IDE 同时支持旧、新 `serviceApi`，保留一个 MINOR 周期后再移除旧值。

### 3.4 版本号来源

| 组件 | 权威字段 | 派生位置 | 备注 |
|---|---|---|---|
| `agent-service` | `app/packages/agent-service/package.json` 的 `version` | 服务的 `RELEASE.json`、`/api/health` 的 `version` | `SERVICE_API` 与版本号分离 |
| `agent-web` | `app/packages/agents-web/package.json` 的 `version` | Web 的 `RELEASE.json`、构建期注入的前端常量 | 版本号跟随 agent service，前端在加载时校验 `serviceApi` |
| `ide` | `app/package.json` 的 `version` | `<ide-root>/versions/<version>/RELEASE.json` 与 `version.json` | 快照目录名与版本号一致 |

## 4. 发布清单与依赖

### 4.1 `RELEASE.json` 公共字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `schemaVersion` | 整数 | 清单格式版本，首个版本为 `1` |
| `component` | 字符串 | `agent-service`、`agent-web`、`ide` |
| `version` | 字符串 | SemVer，与归档文件名和 tag 一致 |
| `builtAt` | 字符串 | ISO 8601 UTC 时间 |
| `platform` | 字符串 | `win32`、`linux`、`darwin`；Web 为 `any` |
| `architecture` | 字符串 | `x64`、`arm64`；Web 为 `any` |
| `provides` | 对象 | 服务写 `{ "serviceApi": <整数> }`，Web 与 IDE 写空对象 |
| `requires` | 对象 | Web 与 IDE 写 `serviceApi` 数组与 `agentService` 范围；服务写空对象 |

- 服务清单额外记录 `piCoreVersion`、`sourceCommit` 与 `sourceDirty` 字段。
- 清单放在归档根目录，文件名固定为 `RELEASE.json`。
- 清单中的平台与架构必须与宿主一致，Web 清单的 `any` 表示平台无关。
- `sourceDirty` 为 `true` 的服务产物只用于开发验证，正式发布要求 `false`。

### 4.2 服务清单示例

```json
{
  "schemaVersion": 1,
  "component": "agent-service",
  "version": "0.5.0",
  "builtAt": "2026-12-12T02:00:00.000Z",
  "platform": "win32",
  "architecture": "x64",
  "provides": { "serviceApi": 1 },
  "requires": {},
  "piCoreVersion": "1.8.0",
  "sourceCommit": "0123456789abcdef0123456789abcdef01234567",
  "sourceDirty": false
}
```

### 4.3 Web 清单示例

```json
{
  "schemaVersion": 1,
  "component": "agent-web",
  "version": "0.5.0",
  "builtAt": "2026-12-12T02:00:00.000Z",
  "platform": "any",
  "architecture": "any",
  "provides": {},
  "requires": {
    "serviceApi": [1],
    "agentService": ">=0.5.0 <0.8.0"
  }
}
```

### 4.4 IDE 清单示例

```json
{
  "schemaVersion": 1,
  "component": "ide",
  "version": "0.5.0",
  "builtAt": "2026-12-12T02:00:00.000Z",
  "platform": "win32",
  "architecture": "x64",
  "provides": {},
  "requires": {
    "serviceApi": [1],
    "agentService": ">=0.5.0 <0.8.0"
  }
}
```

### 4.5 `components.json`

- `components.json` 位于 `<prefix>/components.json`，在所有平台上都是服务与 Web 安装状态的权威来源，IDE 的状态保留在 `<ide-root>/versions/index.json`。
- 顶层字段为 `schemaVersion`、`servicePrefix`、`updatedAt`、`components`、`pending`。
- 每个组件条目包含 `version`、`serviceApi`、`current`、`previous`、`installedAt`、`failed`。
- `serviceApi` 对服务条目为整数，对 Web 条目为 `null`。
- `pending` 在空闲时为 `null`，一次只允许一个事务。
- `failed` 在空闲时为 `null`，失败后记录失败版本与路径，并记录失败时间、日志与原因。

```json
{
  "schemaVersion": 1,
  "servicePrefix": "C:\\Users\\me\\AppData\\Local\\ArkCode",
  "updatedAt": "2026-12-12T02:10:00.000Z",
  "components": {
    "agent-service": {
      "version": "0.5.0",
      "serviceApi": 1,
      "current": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agent-service\\0.5.0",
      "previous": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agent-service\\0.4.9",
      "installedAt": "2026-12-12T01:00:00.000Z",
      "failed": null
    },
    "agent-web": {
      "version": "0.5.0",
      "serviceApi": null,
      "current": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agents-web\\0.5.0",
      "previous": null,
      "installedAt": "2026-12-12T01:00:00.000Z",
      "failed": null
    }
  },
  "pending": {
    "jobId": "2026-12-12T02-10-00-123Z-agent-service",
    "component": "agent-service",
    "action": "update",
    "targetVersion": "0.5.1",
    "targetPath": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agent-service\\0.5.1",
    "rollbackVersion": "0.5.0",
    "rollbackPath": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agent-service\\0.5.0",
    "previousVersion": "0.4.9",
    "previousPath": "C:\\Users\\me\\AppData\\Local\\ArkCode\\releases\\agent-service\\0.4.9",
    "startedAt": "2026-12-12T02:10:00.000Z",
    "pid": 12345,
    "log": "C:\\Users\\me\\AppData\\Local\\ArkCode\\logs\\update-2026-12-12T02-10-00-123Z-agent-service.log"
  }
}
```

- 注册表写入使用临时文件加 `rename`，文件权限为 `0600`，Windows 上对 `EPERM`、`EACCES`、`EBUSY` 做有限重试。
- 注册表写入先写 `<prefix>/.tmp/components.<pid>.json`，再 `rename` 到 `components.json`。
- 读取方只接受 `current` 与 `previous` 为绝对路径且在 `<prefix>/releases/` 下的条目，路径不合法时按注册表损坏处理。
- 提交时把 `pending.targetVersion` 与 `pending.targetPath` 写为 `current`，把 `pending.rollbackPath` 写为 `previous`，随后清空 `pending`。
- 放弃时把 `pending.rollbackVersion` 与 `pending.rollbackPath` 写回 `current`，把 `pending.previousPath` 写回 `previous`，随后清空 `pending` 并写入 `failed`。

### 4.6 兼容性规则

| 候选 | 检查对象 | 规则 | 不满足时 |
|---|---|---|---|
| 服务更新 | 已安装 Web 的 `requires.serviceApi` | 候选 `provides.serviceApi` 属于该数组 | 拒绝更新，给出 Web 版本与目标 `serviceApi` |
| 服务更新 | 在线 IDE 客户端的 `requires.serviceApi` | 候选 `provides.serviceApi` 属于每个客户端的数组 | 拒绝更新，列出客户端版本与最后活动时间 |
| 服务更新携带 Web 载荷 | 目标服务的 `provides.serviceApi` | 候选 Web 的 `requires.serviceApi` 包含该整数 | 拒绝更新，提示先更新服务 |
| IDE 更新 | 可达服务的 `provides.serviceApi`，或 `install.json` 指向的已安装服务 | 候选 `requires.serviceApi` 包含该整数 | 拒绝更新，提示先更新服务或启动服务 |
| 服务回滚 | 已安装 Web 与在线 IDE | 目标版本的 `serviceApi` 同时满足已安装 Web 与在线 IDE 的兼容性要求 | 拒绝回滚并说明不兼容的组件 |

- 在线 IDE 客户端的判定窗口为最近 60 秒内出现在探测请求中的客户端，探测间隔为 5 秒（`app/packages/agents/src/backend/agent-service/connection.ts:20`）。
- 已安装 Web 的状态来自 `components.json` 的 `agent-web` 条目。
- 已安装 Web 条目不存在时，服务更新与服务回滚跳过 Web 兼容性检查；在线 IDE 客户端为空时跳过 IDE 兼容性检查。
- 服务版本区间 `requires.agentService` 只用于提示，更新器在拒绝消息中附带实际版本，但不以它作为拒绝条件。

### 4.7 破坏性接口变更的过渡

| 阶段 | 服务 `serviceApi` | Web `requires` | IDE `requires` | 允许的更新 |
|---|---|---|---|---|
| 过渡前 | 1 | `[1]` | `[1]` | 常规更新 |
| 客户端先行 | 1 | `[1, 2]` | `[1, 2]` | IDE 可以单独更新，Web 随下一次服务更新切换 |
| 服务切换 | 2 | `[1, 2]` | `[1, 2]` | 服务可以更新，客户端继续工作 |
| 清理旧值 | 2 | `[2]` | `[2]` | 下一个 MINOR 周期移除对 1 的支持 |

- 过渡期的顺序固定为：先发布同时支持旧、新 `serviceApi` 的 Web 与 IDE，再更新服务，最后在下一个 MINOR 版本移除旧值。
- 任一步骤都可以单独回滚，回滚目标必须满足当时的兼容性规则。

## 5. 安装方式与稳定入口

### 5.1 服务安装目录

| 平台 | 默认安装目录 | 说明 |
|---|---|---|
| Windows | `%LOCALAPPDATA%\ArkCode` | 当前用户安装，更新器无需提升权限 |
| Linux | `/opt/arkcode` | 机器级安装 |
| macOS | `~/Library/Application Support/ArkCode` | 当前用户安装 |
| 任意平台 | `ARKCODE_INSTALL_PREFIX` | 显式覆盖，优先于默认值 |

- Windows 默认安装目录示例为 `C:\Users\<user>\AppData\Local\ArkCode`；`%PROGRAMDATA%\ArkCode` 只作为机器级安装选项，通过显式 `ARKCODE_INSTALL_PREFIX` 或后续安装器启用，不是默认值。

- `提案`：安装目录的解析顺序为环境变量 `ARKCODE_INSTALL_PREFIX`、`<ARKCODE_HOME>/install.json` 的 `servicePrefix`、按平台计算的默认值。
- 服务的数据目录保持 `ARKCODE_HOME`，默认 `~/.arkcode`（`app/packages/agent-service/src/config.ts:59`）。
- 安装目录只保存发布内容、注册表、更新事务与更新日志，配置文件、TLS 证书、pi SDK 数据与运行状态等数据保留在数据目录。

### 5.2 安装目录结构

```text
<prefix>/
  bin/
    arkcode.mjs              # 稳定引导命令
    platform.mjs             # 稳定发布辅助模块
  components.json            # 服务与 Web 的安装注册表
  update.lock                # 单任务更新锁
  restart.lock               # 重启接管的锁
  run/
    control.token            # 本机管理令牌（0600）
    restart.json             # 接管握手记录
    jobs/
      <jobId>.json           # 更新任务记录
  logs/
    update-<jobId>.log       # 更新任务日志
  .tmp/
    <jobId>/                 # 下载与解压临时目录
  releases/
    agent-service/
      <version>/
        dist/
        node_modules/
        package.json
        RELEASE.json
    agents-web/
      <version>/
        index.html
        assets/
        RELEASE.json
```

Windows 的默认安装目录为 `C:\Users\<user>\AppData\Local\ArkCode`，下表中的 `<prefix>` 按该路径展开。

| 路径 | 写入方 | 读取方 | 生命周期 |
|---|---|---|---|
| `bin/arkcode.mjs` | `arkcode install` 或安装器 | 用户、IDE、更新器 | 跨版本保留 |
| `bin/platform.mjs` | `arkcode install` 或安装器 | 引导命令 | 跨版本保留 |
| `components.json` | 安装器或更新器 | 引导命令、服务、维护页、更新器 | 每次事务更新 |
| `update.lock` | 更新器 | 更新器 | 安装步骤期间存在 |
| `restart.lock` | 接管进程 | 接管进程 | 重启步骤期间存在 |
| `run/control.token` | 已安装模式的服务启动 | 引导命令、更新器、接管进程 | 每次服务启动重建；权限 0600 |
| `run/restart.json` | 接管进程 | 服务、接管进程 | 接管期间存在，接管结束时删除 |
| `run/jobs/<jobId>.json` | 更新器 | 服务、维护页 | 保留最近任务 |
| `logs/update-<jobId>.log` | 更新器 | 维护页、用户 | 保留最近任务 |
| `releases/agent-service/<version>` | 安装器或更新器 | 引导命令 | 保留当前与上一版本 |
| `releases/agents-web/<version>` | 安装器或更新器 | 服务 | 保留当前与上一版本 |

- 更新器在启动前创建 `.tmp/<jobId>`，任务结束后删除该目录。
- `bin/arkcode.mjs` 通过 `./platform.mjs` 导入稳定辅助逻辑。
- Web 的安装目录名为 `agents-web`，与包目录一致；清单与注册表中的组件名仍为 `agent-web`。
- 更新过程不删除 `previous` 指向的目录，也不删除当前正在运行的目录。

### 5.3 IDE 根目录

- `提案`：外部安装的 IDE 根目录包含 `versions/`，默认示例为 `D:\arkcode`。源码开发时，代码仓库 `app/` 与 `release/` 位于工作区的顶层目录（例如 `D:/workspace/arkcode`）。
- 已安装 IDE 的启动入口由 `arkcode-ide launch` 提供，macOS 使用 `~/Applications/Ark Code.app`，Windows 使用开始菜单快捷方式。
- 桌面启动器保留在 `<ide-root>/app/scripts/arkcode-dev/arkcode.mjs`，源码开发时该路径就是仓库内的脚本。
- 生产 IDE 版本目录是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules/`（含固定的 Electron 运行时），以及元数据文件（`RELEASE.json`、`version.json`）。
- 源码工作区的启动器按阶段保存快照（`release/build/<label>/`、`release/preview/<label>/`、`release/prerelease/ide/<label>/`、`release/stable/ide/<version>/`）。快照中的 `node_modules` 链接到 `app/node_modules`，启用的插件链接到 `app/plugins/` 下的对应目录。Electron 来自 `app/node_modules/electron`。
- 源码工作区的 `release/state/index.json` 记录 `latest` 与 `backup` 角色，`release/state/running.json` 记录运行中的实例，`release/state/plugin-set.json` 记录插件集合。外部安装的 IDE 沿用 `versions/index.json` 与 `versions/running.json`。
- 版本号与目录名一致，目录名必须是 SemVer，现有校验保持不变。

### 5.4 `install.json`

- `提案`：`arkcode install` 或安装器写入 `<ARKCODE_HOME>/install.json`，文件权限为 `0600`。
- 字段为 `schemaVersion`、`servicePrefix`、`ideRoot`、`writtenAt`、`writtenBy`。
- `servicePrefix` 是 IDE 解析服务命令的依据，`ideRoot` 供启动器与诊断信息使用。

```json
{
  "schemaVersion": 1,
  "servicePrefix": "C:\\Users\\me\\AppData\\Local\\ArkCode",
  "ideRoot": "D:\\arkcode",
  "writtenAt": "2026-12-12T01:00:00.000Z",
  "writtenBy": "arkcode-setup"
}
```

- 已安装模式下服务启动时若发现 `install.json` 缺失，按当前安装目录写入。
- 服务升级不修改 `install.json`，安装目录变化由安装器或显式命令更新。

### 5.5 数据目录与安装目录分离

| 目录 | 默认值 | 内容 | 更新影响 |
|---|---|---|---|
| 服务安装目录 | `%LOCALAPPDATA%\ArkCode` 等 | 发布内容、注册表、更新日志 | 更新写入 `releases/` 与 `components.json` |
| IDE 根目录 | `D:\arkcode` 等 | `app/` 启动器、`versions/` | 更新写入 `versions/<version>` |
| 数据目录 | `~/.arkcode` | `config.json`、`tls/`、`auth-sessions.json`、`pi-agent/`、`logs/`、`run/` | 更新不改写数据文件 |

- 工作区状态继续保存在 `<workspace>/.arkcode/agents`，与安装目录无关。
- IDE 的 `versions/` 与服务安装目录的 `releases/` 保持分离，前者由桌面启动器管理，后者由服务更新器管理。
- 服务更新、Web 更新与 IDE 更新都不迁移数据目录，回滚同样保留数据。

### 5.6 IDE 的服务命令解析顺序

| 顺序 | 来源 | 使用条件 | 备注 |
|---|---|---|---|
| 1 | 环境变量 `ARKCODE_AGENT_CLI` | 始终优先 | 值为文件路径或命令名 |
| 2 | `<ARKCODE_HOME>/install.json` 的 `servicePrefix` 加 `bin/arkcode.mjs` | 文件存在 | 安装模式的主要来源 |
| 3 | `<appRoot>/bin/arkcode.mjs` | 源码检出 | 保持现有行为 |
| 4 | PATH 上的 `arkcode` | 最后回退 | 用于开发机全局链接 |

- `现状`：`resolveCli` 的顺序为 `ARKCODE_AGENT_CLI`、`appRoot/bin/arkcode.mjs`、PATH（`app/packages/agents/src/backend/agent-service/connection.ts:569`）。
- `提案`：在第 1 步与第 3 步之间插入 `install.json` 的解析，并在解析成功时把 `cwd` 设为服务安装目录。

### 5.7 稳定引导入口

| 组件 | 稳定入口 | 读取 | 负责 | 不负责 |
|---|---|---|---|---|
| `agent-service` | `<prefix>/bin/arkcode.mjs` 与 `<prefix>/bin/platform.mjs` | `components.json`、`config.json`、`run/arkcode.json` | 启动、停止、状态、日志、更新、回滚 | 会话、终端、模型调用 |
| `agent-web` | 服务的资源解析器与 `components.json` 的 `agent-web` 条目 | `components.json`、`RELEASE.json` | 解析 Web 目录、按注册表条目加载 Web 根目录 | 下载、校验、写注册表 |
| `ide` | `arkcode-ide launch` 与 `<ide-root>/app/scripts/arkcode-dev/arkcode.mjs` | `versions/index.json`、`versions/running.json`、`install.json` | 下载、校验、暂存、角色切换、重启 | 会话、工作区数据 |

- 被替换的负载不执行自身的文件系统切换：服务进程不移动自己的目录，Web 产物不写注册表，Electron 进程不暂存或切换版本目录。
- 引导入口的代码位于发布目录之外，更新只替换 `releases/` 下的内容。
- 引导命令在源码检出模式下回退到 `app/packages/agent-service/dist/index.js`（`app/bin/arkcode.mjs:25`），保证开发流程不变。

## 6. 构建与发布

### 6.1 命令

| 命令 | 所在入口 | 行为 | 备注 |
|---|---|---|---|
| `arkcode install --prefix <path>` | 服务 CLI | 在源码检出中把服务、Web 与引导命令写入前缀、写入 `install.json` | `提案`，用于源码安装；发行归档的安装由 `install.mjs` 完成 |
| `install.sh` / `install.ps1` / `install.cmd` | 发行归档根目录 | 把服务、Web 与 IDE 写入同一前缀，生成启动入口与注册表 | 支持 `--prefix`、`--bin-dir`、`--no-link`、`--force`、`--no-system-entry` |
| `arkcode release <service\|web\|ide> [--from <releaseDir>] [--feed <dir>] [--no-inject]` | 服务 CLI | 生成一个组件的本地归档与 `SHA256SUMS` 并合并本地更新源；已安装前缀列出该组件时注入 `<prefix>/feed` | 只写本地产物，不创建 tag 与 GitHub Release |
| `arkcode inject <service\|web\|ide> --from <feed-dir> [--version <version>] [--prefix <path>]` | 服务 CLI | 把一个组件版本目录复制到 `<prefix>/feed/<component>/<version>/` 并合并 `<prefix>/feed/index.json` | 要求前缀存在 `components.json`，`--version` 缺省时取唯一的版本目录 |
| `arkcode build` | 服务 CLI | 构建 Web 与服务产物 | 现有行为（`app/bin/arkcode.mjs:421`） |
| `arkcode update service\|ide [--to <version>] [--check] [--json] [--allow-prerelease] [--no-restart] [--wait]` | 服务 CLI | 触发指定组件的更新 | 服务更新默认执行安装与重启两个步骤，`--no-restart` 只执行安装；IDE 更新在安装步骤后把任务停在 `ready`，重启由 `__switch` 完成 |
| `arkcode update service\|ide --check [--json]` | 服务 CLI | 查询更新源并报告候选版本 | 不建任务，不写注册表 |
| `arkcode update service --cancel [--job <jobId>]` | 服务 CLI | 清空 `pending` 并把任务标记为 `cancelled` | 只适用于 `ready` 状态的 agent-service 任务；IDE 任务在 About 对话框本地取消 |
| `arkcode __switch --job <jobId>` | 服务 CLI | 执行一个 `ready` 任务的切换：服务接管重启或 IDE 停止旧进程后启动目标版本 | IDE 切换在新进程存活 3 秒后提交，否则启动回滚版本并标记 `rolled-back` |
| `arkcode restart` | 服务 CLI | 解析遗留的 `pending` 事务并重启服务 | 切换动作与接管进程相同 |
| `arkcode rollback service\|ide [--to <version>] [--no-restart] [--wait]` | 服务 CLI | 回滚指定组件 | 目标缺省为 `previous`，与更新走同一套事务与切换路径 |
| `arkcode.mjs update ide [--to <version>] [--check]` | 桌面启动器 | 更新源码检出或旧版安装的 IDE 快照并重启 | `--check` 只报告可用版本 |
| `arkcode.mjs update ide --rollback` | 桌面启动器 | 交换 `latest` 与 `backup` 并重启 | 等价于现有的 `rollback` 语义 |

- `arkcode release` 只写本地产物与本地更新源，不创建 tag 与 GitHub Release。
- `arkcode release` 一次只处理一个组件，只改动目标组件的版本字段与清单。
- `arkcode release` 在 `<prefix>/components.json` 存在且列出目标组件时，自动把产物注入 `<prefix>/feed/<component>/<version>/` 并合并 `<prefix>/feed/index.json`，`--no-inject` 跳过这一步。
- 在源码工作区的 `app/` 中执行 `node scripts/arkcode-dev/arkcode.mjs build --stable --label <version>` 构建正式的 IDE 快照，再执行 `node bin/arkcode.mjs release ide --from release/stable/ide/<version> --feed <更新源>` 生成归档与 `SHA256SUMS`。正式发布的命令、发起人与产物见 [项目管理规范](../../standard/README.md)。

### 6.2 tag 与资产命名

| 组件 | tag | Windows 资产 | 其他平台资产 |
|---|---|---|---|
| `agent-service` | `service-<version>` | `arkcode-service-<version>-win32-<arch>.zip` | `arkcode-service-<version>-<platform>-<arch>.tar.gz` |
| `agent-web` | 随 `service-<version>` 的 Release 发布 | `arkcode-web-<version>.zip` | `arkcode-web-<version>.tar.gz` |
| `ide` | `ide-<version>` | `arkcode-ide-<version>-win32-<arch>.zip` | `arkcode-ide-<version>-<platform>-<arch>.tar.gz` |

- 首个版本的 tag 分别为 `service-0.5.0` 与 `ide-0.5.0`。
- `agent-service` 与 `ide` 的每个版本对应一个 GitHub Release，Release 标题使用组件名与版本号。
- agent web 的归档放在 `service-<version>` 的 Release 内，与服务归档同属一个版本号。
- 每个 Release 附带该版本各平台的归档文件与一个 `SHA256SUMS` 文件。
- `SHA256SUMS` 的内容为每个归档一行 `<sha256>  <归档文件名>`，哈希按归档文件的字节计算。
- 归档根目录包含 `RELEASE.json`；Web 归档还包含入口文件与资源目录（`index.html`、`assets/`）；服务归档还包含运行所需内容（`dist/`、`node_modules/`、`package.json`）；IDE 归档是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules/`（含固定的 Electron 运行时），以及 `RELEASE.json`。
- 0.6.0 起服务归档同时包含安装脚本（`install.mjs`、`install.sh`、`install.ps1`、`install.cmd`）与命令行入口（`bin/arkcode.mjs`、`bin/platform.mjs`、`bin/arkcode-ide.mjs`）。用户运行安装脚本后通过 `arkcode` 命令管理服务。
- IDE 归档在应用载荷（`lib/`、`package.json`、`plugins/`、`node_modules/`、`RELEASE.json`）旁边包含引导命令（`bin/arkcode.mjs`、`bin/platform.mjs`、`bin/arkcode-ide.mjs`）与安装脚本（`install.mjs`、`install.sh`、`install.ps1`、`install.cmd`），所以解压后可以直接运行安装脚本，安装后的 IDE 不再依赖源码检出。
- `提案`：服务归档的 `node_modules` 只包含生产依赖，原生模块按平台与架构构建。
- `提案`：服务产物不包含 Node 运行时，使用宿主 Node 启动，原生模块按宿主 Node 的 ABI 构建。
- 0.5.0 发布以 GitHub Release 的 `SHA256SUMS` 加 HTTPS 作为完整性要求。
- `提案`：使用 `ARKCODE_RELEASE_PUBLIC_KEY` 验证分离签名的能力列为后续项，不作为 0.5.0 发布门槛。

### 6.3 版本与清单一致性

- 归档文件名、tag、`RELEASE.json` 的 `version` 与组件 `package.json` 的 `version` 必须一致。
- 服务清单的 `piCoreVersion` 取自服务包依赖 `@earendil-works/pi-coding-agent` 的版本，当前为 `1.8.0`（`app/packages/agent-service/package.json:16`）。
- 服务清单的 `sourceCommit` 与 `sourceDirty` 取自构建时的 Git 状态，正式发布要求 `sourceDirty` 为 `false`。
- Web 与 IDE 清单不记录源码字段，发布流程仍要求从已提交的工作区构建。
- 构建脚本在打包前执行一次清单校验，在打包后计算 `SHA256SUMS`。

### 6.4 发布通道

- 发布源默认为 `yjr930/ark-code` 的 GitHub Releases，环境变量 `ARKCODE_RELEASE_REPOSITORY` 可覆盖仓库（`app/packages/agent-service/src/pi-core.ts:15`）。
- `ARKCODE_RELEASE_FEED` 可以指向本地目录或 HTTP 基地址，用于离线验证与本地测试。
- 安装方式的更新源选择顺序为：先取显式设置的 `ARKCODE_RELEASE_FEED`，未设置时取 `<prefix>/feed/index.json` 存在时的本地更新源 `<prefix>/feed`，两者都不存在时使用 GitHub Releases。
- 本地与测试更新源可以使用 HTTP 或本地目录；0.5.0 的 HTTPS 要求只作用于默认的 GitHub Release 通道。
- 本地更新源的目录结构为 `<更新源>/<component>/<version>/`，其中放置归档与 `SHA256SUMS`，`<更新源>/index.json` 按组件列出可用版本。
- 源码工作区的服务开发版本使用 `release/prerelease/service/feed` 作为本地更新源，IDE 开发版本使用 `release/prerelease/ide/feed`，正式版本使用 `release/stable/service/feed`。对应的 `service/` 目录下的 `stage/<version>/` 存放暂存产物。正式发布流程在 `release/stable/service/process/<version>/` 下维护候选版本的 Git worktree 和发布状态。
- 稳定通道只接受不带 `-` 的版本号，带 prerelease 后缀的版本在稳定通道中被忽略。
- 更新检查按组件解析。服务与 Web 共用 `service-` tag 前缀，IDE 使用 `ide-` 前缀。
- 更新器列出 Releases 并按 `tag_name` 前缀过滤，不使用跨组件的 `releases/latest`。

### 6.5 发布策略变更

- 旧规范只要求推送提交，不创建 tag 与 GitHub Release；现行策略为每个正式版本创建一个 GitHub Release，并附带 `SHA256SUMS`。
- `service-<version>` 与 `ide-<version>` 是现阶段实际使用的 tag；agent web 没有独立的 tag。
- tag 不使用 `v` 前缀，tag 名称以组件名开头，避免与 IDE 的历史版本号混淆。
- 发布顺序为以下步骤（提交并推送源码、创建并推送 tag、创建 GitHub Release）；任一步失败时保留已完成步骤并报告。
- 发布 workflow 按 tag 前缀选择组件与平台矩阵，服务与 Web 按平台构建，Web 只构建一次。
- 各阶段的发起人与命令见 `docs/standard/README.md`。

## 7. 自举更新

### 7.1 事务模型、锁与日志

| 组件 | 稳定入口 | 更新执行者 | 切换动作 |
|---|---|---|---|
| `agent-service` | `<prefix>/bin/arkcode.mjs` | 分离的更新器进程（安装）与接管进程（重启） | 写入 `pending`、停止旧服务、启动新服务 |
| `agent-web` | 服务的资源解析器与 `components.json` 的 `agent-web` 条目 | 服务更新任务 | 在同一个 `pending` 事务里改写 Web 条目，服务启动时加载新的 Web 根目录 |
| `ide` | `<prefix>/bin/arkcode.mjs` 与 `<prefix>/bin/arkcode-ide.mjs` | 分离的更新器进程（安装）与 `__switch` 切换进程（重启） | 写入 `pending`、停止 `run/ide.json` 记录的旧 IDE、启动新 IDE 并沿用同一工作区 |

- 服务与 Web 的更新任务由稳定入口创建，任务记录写入 `<prefix>/run/jobs/<jobId>.json`，日志写入 `<prefix>/logs/update-<jobId>.log`；安装方式的 IDE 使用同一套任务记录与日志路径。源码检出或旧版安装的 IDE 仍由桌面启动器记录任务状态与日志路径。
- 更新器从 `<home>/run/arkcode.json` 读取服务端口，从 `<prefix>/run/control.token` 读取管理令牌。
- 任务 ID 由 UTC 时间与组件名组成，例如 `2026-12-12T02-10-00-123Z-agent-service`。
- 更新器在开始下载前获取 `<prefix>/update.lock`，文件以 `wx` 创建，内容为 `{ jobId, component, pid, startedAt }`。服务与 IDE 共用这把锁。
- 锁的持有进程不存在或锁文件早于 2 小时时视为过期，更新器可以删除并重新获取。
- 同一时间只允许一个组件更新任务，第二个任务以 “Another Ark Code component update is running” 拒绝。
- 旧版安装的 IDE 与源码检出的 IDE 更新使用独立的 `<ide-root>/versions/update.lock`，启动前检查 `<prefix>/update.lock`，服务或 Web 更新进行中时提示等待。
- 注册表的 `pending` 在安装步骤结束时写入，提交、取消或回退后清空。服务、Web 与 IDE 的事务都记录在 `<prefix>/components.json`。
- 服务、Web 与 IDE 的版本字符串在拼接路径前按 SemVer 校验，发布目录必须位于 `releases/<component>/` 下；源码检出与旧版安装的 IDE 版本目录必须位于 `<ide-root>/versions/` 下。
- 任务在安装步骤结束时写为 `status: ready` 与 `restartRequired: true`，更新器随即释放 `update.lock`；重启步骤由 `<prefix>/restart.lock` 保证同一时间只有一个接管进程。

| 阶段 | 含义 | 注册表状态 | 失败动作 |
|---|---|---|---|
| `resolving` | 查询更新源并选择候选 | 无变化 | 结束任务 |
| `downloading` | 下载归档与 `SHA256SUMS` | 无变化 | 删除临时文件并结束任务 |
| `verifying` | 校验哈希与清单 | 无变化 | 删除候选并结束任务 |
| `staging` | 解压到临时目录并校验 | 无变化 | 删除暂存目录并结束任务 |
| `validating` | 检查必需文件与原生模块 | 无变化 | 删除候选目录并结束任务 |
| `ready` | 安装步骤结束，等待重启 | `pending` 已写入 | 无 |
| `switching` | 停止旧服务并启动目标版本 | `pending` 已写入 | 启动 `rollbackPath` 并把任务标记为 `rolled-back` |
| `health-check` | 启动新版本并轮询健康检查 | `pending` 已写入 | 停止新进程、恢复旧版本 |
| `committed` | 提交注册表并清空 `pending` | `current` 指向新版本 | 无 |
| `rolled-back` | 回退到 `previous` | `current` 指向旧版本 | 无 |
| `failed` | 记录失败版本与日志 | `pending` 清空，`failed` 写入 | 无 |

- 更新器以 `--until install` 运行时停在 `validating` 之后的 `ready` 阶段，不进入 `switching`；服务与 IDE 在整段时间内继续运行。
- 更新器以 `--until all` 运行时连续执行 `switching` 与 `health-check`，供操作者命令行使用。
- 安装方式的 IDE 更新与回滚使用同一张阶段表。它的 `health-check` 阶段是启动目标 IDE 后等待 3 秒并检查进程存活：存活时提交 `pending` 并把任务标记为 `done`，退出时重新启动回滚版本并标记 `rolled-back`，回滚版本也退出时保留 `pending` 并标记 `failed`。
- IDE 与服务的兼容性检查都读取注册表的最新已提交版本；两个组件共用 `<prefix>/update.lock`，同一时间只运行一个更新任务。

### 7.2 服务自举更新

- `现状`：服务更新分两个步骤执行，安装步骤下载、校验与暂存发布内容并写入 `pending` 事务，服务在这段时间内继续提供当前版本与当前 Web 根目录；重启步骤停止旧服务、启动目标版本并通过健康检查后提交注册表。
- 安装步骤由分离的更新器进程执行，重启步骤由接管进程执行；服务进程既不自行启动新进程，也不在接管进程存活之前结束自身。
- 安装步骤结束后任务停在 `status: ready`，`pending` 事务承载服务载荷与可选的 `webPayload`，两者在同一个事务里提交。

#### 安装步骤

1. 触发入口为 `POST /api/components/agent-service/update` 或 `arkcode update service --no-restart --wait`，请求体可带 `{ "version": "0.5.1", "allowPrerelease": false }`。
2. 服务校验调用方持有管理令牌或已认证的维护页会话，创建任务记录，返回 `202` 与 `{ jobId, logPath, component, action }`；管理令牌只接受回环地址的请求。
3. 服务以分离进程启动更新器，命令为 `arkcode.mjs __update --job <jobId> --until install`，环境变量包含 `ARKCODE_INSTALL_PREFIX`、`ARKCODE_HOME` 与 `ARKCODE_RELEASE_FEED`。
4. 更新器获取 `<prefix>/update.lock`，读取 `components.json`，解析更新源并选择大于当前版本、稳定、且 `provides.serviceApi` 被已安装 Web 与在线 IDE 客户端接受的最新版本。
5. 更新器下载归档与 `SHA256SUMS`，下载过程带有字节级进度回调，回调把进度写入任务记录的 `progress` 字段，写入频率限制为 500 ms 一次。
6. 更新器校验归档哈希、文件大小与 `RELEASE.json` 的组件名、版本、平台、架构与 `provides.serviceApi`。
7. 更新器解压到 `<prefix>/.tmp/<jobId>/payload`，校验必需文件与原生模块加载，再把服务载荷移动到 `releases/agent-service/<version>`。
8. 更新源在同一版本下列出 `agent-web` 发布时，更新器暂存该版本的 Web 载荷；更新源没有列出该版本时，更新器要求已安装 Web 发布的 `requires.serviceApi` 包含目标的 `provides.serviceApi`。
9. 更新器写入 `pending` 事务，记录服务载荷、可选的 `webPayload`、回退版本与上一版本。
10. 更新器把任务写为 `status: ready` 与 `restartRequired: true`，释放 `update.lock`，删除 `.tmp/<jobId>` 并结束本次进程。
11. 服务在整段安装时间内保持运行，继续提供当前版本与当前 Web 根目录，客户端连接不受影响。

- `--until all` 保留给操作者命令行，更新器在同一个进程里完成安装与重启两个步骤，行为与单次运行一致。
- 服务已停止时，`arkcode update service` 直接创建任务并启动更新器，安装步骤与上述流程相同。

#### 重启步骤

1. 触发入口为 `POST /api/components/agent-service/restart`，请求体为 `{ "jobId": "<jobId>" }`；操作者也可以运行 `arkcode restart`。
2. 服务校验任务状态为 `ready`，并要求 `run/restart.json` 不存在；状态不符返回 `409`，任务不存在返回 `404`。
3. 服务以分离进程启动 `arkcode.mjs __switch --job <jobId>`。
4. 服务在最多 5 秒内轮询 `run/restart.json`，只有记录中的任务号与请求一致且记录中的进程存活时才接受该接管记录。
5. 握手成功后服务返回 `202`，随后通过现有的优雅退出流程结束自身进程。
6. 握手的 5 秒窗口内没有出现有效接管记录时，服务结束接管进程并返回 `503`，服务继续运行。

- `arkcode restart` 先停止服务，再由启动流程解析 `pending` 事务，切换动作与接管进程相同。

#### 接管进程的切换动作

1. `__switch` 获取 `<prefix>/restart.lock`，把自身进程号写入 `run/restart.json`。
2. 接管进程用管理令牌请求 `POST /api/components/agent-service/shutdown` 停止旧服务，并等待旧进程退出。
3. 接管进程以 `pending` 的 Web 根目录启动目标版本，工作目录为目标发布目录。
4. 接管进程每秒请求一次 `/api/health`，要求 HTTP 200、`status` 为 `ok`、`version` 等于目标版本、`serviceApi` 等于目标清单的 `provides.serviceApi`。
5. 健康检查通过后，接管进程提交注册表：`current` 指向目标版本，`previous` 指向回退版本，`pending` 带有 `webPayload` 时同时提交 Web 条目，随后清空 `pending`，任务标记为 `succeeded`。
6. 健康检查不通过时，接管进程启动 `rollbackPath` 并对其执行同样的健康检查，通过后把任务标记为 `rolled-back`。
7. 回退版本启动失败时，接管进程保留 `pending` 与日志，并把任务标记为 `failed`。

- 服务进程自身不启动新进程，在接管进程确认存活之前保持运行，因此接管失败时留下的是运行中的服务与可恢复的 `pending` 事务。
- 接管进程结束时删除 `run/restart.json` 并释放 `restart.lock`。

#### 启动恢复

- `arkcode start` 与 `arkcode serve` 在提供服务之前解析遗留的 `pending` 事务。
- 目标版本可用时，启动命令启动目标版本、执行健康检查并在通过后提交注册表。
- 目标版本不可用时，启动命令启动 `rollbackPath` 并把失败版本写入 `failed`，随后清空 `pending`。
- 已经运行的服务报告的版本等于 `pending.targetVersion` 时，启动命令直接提交注册表，不再启动第二个进程。
- `arkcode start` 在解析失败时保留 `pending`、任务记录与日志，并按注册表的 `current` 启动。
- `arkcode serve` 在回退版本的健康检查也不通过时保留 `pending` 与日志，等待人工处理。

#### 取消

- `POST /api/components/agent-service/cancel` 执行 `arkcode update service --cancel --job <jobId>`。
- 该命令清空 `pending` 并把任务标记为 `cancelled`，服务与 Web 的注册表条目保持原值，运行中的服务继续提供当前版本。
- 只有 `ready` 状态的任务可以取消；其他状态返回 `409` 与 CLI 的错误消息，`pending` 保持原样。

#### 回滚

- `arkcode rollback service --no-restart --wait` 或 `POST /api/components/agent-service/rollback` 使用同一套两步流程，目标缺省为 `previous`，`previous` 为空时返回错误。
- 回滚前校验目标版本的 `RELEASE.json`、必需文件与 `provides.serviceApi` 对已安装 Web 与在线 IDE 的兼容性，指定版本必须存在于 `releases/agent-service/`。
- 回滚成功后，原当前版本成为新的 `previous`，注册表的 `failed` 清空。
- 回滚同样走安装步骤与重启步骤，失败处理与更新相同。

#### 失败恢复

- 下载、校验或暂存失败时，注册表保持不变，任务标记为 `failed`，服务继续提供当前版本。
- 服务启动失败或健康检查超时时，接管进程启动回退版本，回退版本通过健康检查后把任务标记为 `rolled-back`。
- 回退版本启动失败时保留 `pending` 与日志，任务标记为 `failed`，维护页显示失败原因与日志路径。
- 失败版本目录保留在 `releases/agent-service/<version>`，供诊断与后续清理。
- 更新过程不删除 `previous` 指向的目录，也不删除当前正在运行的目录。

#### 任务记录字段

| 字段 | 取值 | 说明 |
|---|---|---|
| `status` | `queued`、`running`、`ready`、`succeeded`、`rolled-back`、`failed`、`cancelled` | 任务整体状态，`ready` 表示安装完成并等待重启 |
| `phase` | 7.1 阶段表中的阶段名 | 当前阶段 |
| `progress` | `receivedBytes`、`totalBytes` | 下载进度，写入频率限制为 500 ms 一次 |
| `steps` | 每个阶段的 `startedAt`，可选的 `finishedAt` 与 `message` | 分阶段的时间与说明，供维护页显示步骤表 |
| `restartRequired` | 布尔值 | 安装步骤结束后为 `true`，重启开始后为 `false` |
| `targetVersion` | 字符串 | 目标版本 |
| `message` | 字符串 | 面向用户的进度说明 |
| `error` | 字符串 | 失败原因 |
| `logPath` | 字符串 | 任务日志路径 |

- 任务记录写入 `<prefix>/run/jobs/<jobId>.json`；`queued`、`running` 与 `ready` 状态的任务阻止新的安装任务。
- 服务每秒读取一次 `run/jobs/` 下任务文件的修改时间与大小，任务文件变化时向 `GET /api/components/events` 的订阅者广播 `job-changed`，事件数据为任务记录。
- 注册表在其他进程里变化时，服务广播 `components-changed`。

#### 面向 Agent 的内置技能

- `skills/arkcode-service-update/SKILL.md` 随服务发布进入服务发布目录的 `skills/`，服务把它作为内置技能加载。
- 该技能把同样的两个步骤教给 Agent 会话：安装步骤使用 `arkcode update service --to <version> --no-restart --wait`，重启步骤使用 `arkcode restart`，并给出与安装方式对应的命令前缀（PATH 上的 `arkcode`、`node <prefix>/bin/arkcode.mjs`、源码检出的 `node app/bin/arkcode.mjs`）。
- 技能声明两条规则：不得用 `kill`、`pkill`、`killall`、`taskkill`、`Stop-Process` 或容器命令结束服务进程；不得自行启动第二个服务进程。
- 服务由外部服务管理器托管时，技能要求 Agent 只执行安装步骤，并把重启交给管理器，命令为 `systemctl --user restart arkcode`、`launchctl kickstart -k gui/$(id -u)/<label>` 或 `docker restart <container>`。
- 技能要求 Agent 在重启前取得用户确认，并说明重启会结束所有运行中的会话，包括当前会话。

### 7.3 Web 产物的切换

- `现状`：Web 产物随 `agent-service` 发布，同一个版本的更新源同时列出 `agent-service` 与 `agent-web` 两个归档。
- Web 的注册表条目在服务更新的同一个 `pending` 事务里切换：安装步骤暂存 Web 载荷，接管进程以 `pending` 的 Web 根目录启动目标版本，提交时同时改写两个组件的条目。
- 更新源列出的 Web 版本不高于已安装版本时，更新器不暂存 Web 载荷，改用已安装 Web 的 `requires.serviceApi` 做兼容性判断。
- 更新源没有为服务版本列出 Web 归档时，已安装 Web 继续提供服务，其 `requires.serviceApi` 必须包含目标的 `provides.serviceApi`。
- 注册表的 `agent-web` 条目缺少版本或当前目录时，安装步骤报错并结束任务。
- 回滚服务时按同一规则暂存回退版本的 Web 载荷，两个组件回到回退版本的组合。
- Web 产物没有独立的更新路由：`POST /api/components/agents-web/update`、`POST /api/components/agents-web/rollback` 与 `POST /api/components/agents-web/reload` 已移除。
- Web 与服务在同一个事务里切换，服务端不再需要单独切换 Web 根目录的接口。
- 失败处理与 7.2 相同：健康检查不通过时两个条目都不提交，回退版本启动失败时 `pending` 保留。

#### 客户端加载与兼容性界面

- Web 构建期注入自身版本 `__ARKCODE_WEB_VERSION__` 与支持的 `__ARKCODE_WEB_SERVICE_API__`。
- 页面启动时请求 `/api/health`，比较 `serviceApi` 与自身支持范围。
- 不匹配时渲染阻塞式兼容性界面，显示服务版本、服务 `serviceApi`、Web 版本与支持范围，并提供重新加载按钮。
- 匹配时正常渲染，版本信息在维护页显示。
- `index.html` 使用 `no-cache`，哈希资源使用长期缓存（`app/packages/agent-service/src/index.ts:469`），因此新 bundle 在刷新后加载。

### 7.4 IDE 自举更新

1. 触发入口为 IDE 菜单的更新命令或 `node <ide-root>/app/scripts/arkcode-dev/arkcode.mjs update ide [--to <version>] [--check]`。
2. IDE 菜单命令由 Theia backend 派生启动器进程，启动器脱离 Electron 运行，界面在退出前显示进度通知。
3. 启动器解析 `<ide-root>` 与 `versions/index.json`，读取 `versions/running.json` 与 `<ARKCODE_HOME>/install.json`；更新模式获取 `versions/update.lock`，锁被占用时报告任务冲突并退出；`--check` 只读取版本信息，不获取锁。
4. 启动器解析更新源，选择大于当前 `latest`、稳定、平台与架构匹配、且 `requires.serviceApi` 包含可达服务 `provides.serviceApi` 的最新 IDE 版本；`--check` 在此输出结果并退出。
5. 可达服务优先取 `install.json` 的 `servicePrefix` 加 `<ARKCODE_HOME>/config.json` 的监听端口，健康检查失败时读取 `<prefix>/components.json` 的 `provides.serviceApi`。
6. 启动器下载归档与 `SHA256SUMS`，校验以下内容（归档哈希、`RELEASE.json`、`lib/backend/electron-main.js`、`package.json` 与 `node_modules/electron`）。
7. 启动器解压到 `versions/.install-<jobId>`，从解压目录的 `node_modules/electron` 解析 Electron，并以 `ELECTRON_RUN_AS_NODE` 模式执行一次 `node-pty` 加载检查，校验通过后 `rename` 到 `versions/<version>`，同名目录存在且未被引用时先移入 `versions/archive`，被引用时拒绝更新。
8. 启动器停止 `running.json` 中属于本根目录的实例，记录每个实例的工作区与启动参数。
9. 启动器更新 `versions/index.json`：新版本写为 `latest`，旧 `latest` 写为 `backup`，旧 `backup` 按现有规则移入 `versions/archive`。
10. 启动器确认 `versions/<version>/RELEASE.json`，写入 `versions/<version>/version.json`，状态写为 `good`。
11. 启动器按记录的工作区与参数启动新 `latest`，等待目标版本的 `run.log` 出现 `Changed application state from 'initialized_layout' to 'ready'`，超时 180 秒。
12. 启动成功后更新 `versions/running.json`，释放锁，任务状态写为 `succeeded`。
13. 启动器退出，Electron 新实例连接服务，会话列表从服务加载。

#### 失败恢复

- 没有可用版本时，启动器报告当前已是最新版本，释放 `update.lock`，`index.json` 保持不变。
- 下载、校验或暂存失败时，`index.json` 保持不变，释放 `update.lock`，任务状态写为 `failed`。
- 新版本启动失败时，启动器把角色恢复为原 `latest` 与原 `backup`，按记录的工作区启动旧版本，释放 `update.lock`，并把失败版本与日志写入 `versions/index.json` 的 `failed` 字段。
- 旧版本也无法启动时，启动器保留失败记录并输出日志路径，等待人工处理。
- 启动器在下载前获取 `versions/update.lock`，异常退出后按锁文件中的 pid 与时间判断过期。

#### 回滚

- `update ide --rollback` 或现有的 `rollback` 命令交换 `latest` 与 `backup`，随后按记录的工作区重启；`backup` 缺失时返回错误。
- 回滚前校验目标版本目录存在 `lib/backend/electron-main.js` 与 `RELEASE.json`。
- 回滚不修改服务，会话仍在服务侧，IDE 重启后重新连接。

#### 安装方式的 IDE 更新（已实施）

- 已安装 IDE 的更新由 `<prefix>/bin/arkcode.mjs update ide` 执行，`--no-restart` 时任务停在 `ready` 等待重启，切换通过 `arkcode __switch --job <jobId>` 完成；它与服务更新共用同一套任务记录、`update.lock`、`restart.lock` 与 `pending` 事务。
- 任务记录写入 `<prefix>/run/jobs/<jobId>.json`，日志写入 `<prefix>/logs/update-<jobId>.log`。提交后注册表的 `ide` 条目指向目标版本，原版本成为 `previous`。
- 安装步骤下载、校验并暂存目标版本到 `<prefix>/releases/ide/<version>/`，验证 `RELEASE.json`、`lib/backend/electron-main.js`、`package.json`、`plugins/` 与 `node_modules/electron` 等必需文件。
- 切换步骤先停止 `<prefix>/run/ide.json` 记录的旧 IDE 进程，再以相同工作区启动目标版本并写入新的 `run/ide.json`；进程存活 3 秒后提交注册表并把任务标记为 `done`。
- 目标版本在 3 秒内退出时，切换步骤停止失败的进程，启动 `pending.rollbackPath` 指向的回滚版本，撤回 `pending` 并把任务标记为 `rolled-back`；回滚版本也失败时保留 `pending` 与日志，任务标记为 `failed`。
- `arkcode update ide --cancel` 不受支持；IDE 的 `ready` 任务由 Ark Code 的 About 对话框在本地取消，清空 `pending` 并把任务标记为 `cancelled`。
- 运行中的 IDE 启动器 `<prefix>/bin/arkcode-ide.mjs launch` 把运行记录写入 `<prefix>/run/ide.json`，包括 `pid`、`version`、`releasePath`、`workspace` 与 `startedAt`，切换步骤从这个记录取得工作区。

#### 安装方式的回滚（已实施）

- `arkcode rollback ide [--to <version>]` 使用与更新相同的安装与切换流程，目标缺省为注册表记录的 `previous`，`previous` 为空时返回错误。
- 回滚同样先校验目标目录存在、必需文件完整且 `requires.serviceApi` 包含已安装服务的 `provides.serviceApi`，然后写入 `action` 为 `rollback` 的 `pending` 事务。
- 切换步骤停止当前 IDE，启动回滚版本并沿用记录的工作区；回滚版本存活 3 秒后提交注册表，原当前版本成为新的 `previous`。
- 服务回滚不变，继续使用 `arkcode rollback service` 与同一套两条步骤。

### 7.5 部分更新矩阵

| 场景 | 服务 | Web | IDE | 允许条件 | 结果与客户端动作 |
|---|---|---|---|---|---|
| 服务 PATCH，`serviceApi` 不变 | `0.5.0` → `0.5.1` | 不变 | 不变 | 目标 `provides` 属于已装 Web 与在线 IDE 的 `requires` | 服务重启，Web 与 IDE 重连，页面无需刷新 |
| 服务 MINOR 兼容，`serviceApi` 不变 | `0.5.1` → `0.6.0` | 不变 | 不变 | 同上 | 同上 |
| 服务 MINOR 破坏，api 1 → 2 | `0.6.0` → `0.7.0` | 已装 Web 支持 `[1, 2]` | 在线 IDE 支持 `[1, 2]` | 已装 Web 与在线 IDE 都满足 | 服务重启，Web 刷新，IDE 重连 |
| Web 产物随服务更新 | 不变 | `0.5.0` → `0.5.1` | 不变 | 更新源在该服务版本下列出 Web 归档，或已装 Web 的 `requires` 含目标 `serviceApi` | 同一个 `pending` 事务提交两个条目，重启后页面刷新 |
| IDE PATCH 或 MINOR | 不变 | 不变 | `0.5.0` → `0.5.1` | 候选 `requires` 含可达 `serviceApi` | IDE 重启，会话保留 |
| 协调破坏性变更 | 最后更新 | 随服务更新 | 先更新 | 按 7.6 的顺序 | 见 7.6 |
| 不兼容的 Web 载荷 | 目标提供 api 2 | 候选 Web 要求 api 1 | 不变 | 条件不满足 | 拒绝更新并提示先更新服务 |
| 不兼容的服务更新 | 候选提供 api 2 | 已装 Web 只支持 `[1]` | 不变 | 条件不满足 | 拒绝更新并提示先更新 Web |
| 不兼容的服务更新 | 候选提供 api 2 | 已装 Web 支持 `[1, 2]` | 在线 IDE 只支持 `[1]` | 条件不满足 | 拒绝更新并列出在线 IDE |

### 7.6 协调破坏性变更的顺序

1. 发布一个携带同时支持 `[1, 2]` 的 Web 产物的服务版本，该服务仍提供 api 1；安装后重启，Web 在同一个事务里切换。
2. 发布同时支持 `[1, 2]` 的 IDE 版本，更新 IDE 并确认客户端重新连接。
3. 发布 `provides.serviceApi = 2` 的服务版本，安装并重启；此时已装 Web 与在线 IDE 都能接受 api 2，兼容性检查通过。
4. 观察一个 MINOR 周期，确认在线 IDE 与已装 Web 都已升级。
5. 发布只支持 `[2]` 的 Web 产物与 IDE 版本，随后服务可以在下一个 MINOR 版本移除对 api 1 的兼容代码。

### 7.7 拒绝消息

| 场景 | 消息 |
|---|---|
| 服务更新被已装 Web 阻止 | `Agent service <target> provides serviceApi <n>, but installed agent web <version> requires serviceApi [<list>]. Update agent web first.` |
| 服务更新被在线 IDE 阻止 | `Agent service <target> provides serviceApi <n>, but connected Ark Code IDE <version> requires serviceApi [<list>]. Update the IDE first, or close those IDE windows.` |
| Web 载荷与服务接口不兼容 | `Agent web <target> requires serviceApi [<list>], but the running agent service provides serviceApi <n>. Update the agent service first.` |
| IDE 更新被服务阻止 | `Ark Code IDE <target> requires serviceApi [<list>], but the reachable agent service provides serviceApi <n>. Update the agent service first.` |
| 已有更新任务 | `Another Ark Code component update is running (job <id>, pid <pid>).` |
| 没有兼容候选 | `No stable <component> release newer than <version> is compatible with serviceApi <n>.` |
| 源码检出调用更新 | `Ark Code updates require an installed release.` |

- 消息使用英文，保持与服务现有错误文案一致（`app/packages/agent-service/src/pi-core.ts:177`）。
- 服务管理接口返回 `409` 与消息，CLI 以非零退出码结束并把消息写入标准错误。
- 维护页把消息显示在对应组件行，并附上日志路径。

## 8. 与现有系统的衔接

### 8.1 启动入口

- 已安装 IDE 由 `arkcode-ide launch` 启动，macOS 的入口是 `~/Applications/Ark Code.app`，Windows 的入口是开始菜单快捷方式。
- 启动器传给 Electron 的参数保持为版本目录与工作区。
- 已安装 IDE 的更新与回滚通过 Ark 菜单 > About Ark Code 对话框，或者 `arkcode update ide`、`arkcode rollback ide` 与 `arkcode __switch --job <jobId>` 完成。更新完成后由启动器直接启动新 `latest`。
- 源码检出继续使用 `app/scripts/arkcode-dev/arkcode.mjs` 的 `build`、`start`、`preview`、`stop` 等开发启动器命令。
- 服务的启动、停止与更新由服务 CLI 负责。

### 8.2 桌面启动器

- `app/scripts/arkcode-dev/arkcode.mjs` 提供 `build`、`start`、`stop`、`preview` 与 `prerelease` 命令，`update ide` 与 `--check`、`--to`、`--rollback` 选项沿用。
- `node scripts/arkcode-dev/arkcode.mjs prerelease --component service` 同时写服务包与 Web 包的版本号，`app/package-lock.json` 的对应条目随之更新。
- IDE 快照包含 `RELEASE.json`，`version.json` 的现有字段保留（`app/scripts/arkcode-dev/arkcode.mjs:699`）。
- 启动器从版本目录的 `node_modules/electron` 解析 Electron；源码检出的目录联接快照沿用 `<ide-root>/app/node_modules/electron/cli.js`。
- 启动器在实例记录中增加 `arguments` 与 `serviceUrl`，用于失败后按原参数重启。源码工作区的记录位于 `release/state/running.json`，外部安装的记录位于 `versions/running.json`。

### 8.3 开发与发布流程的衔接

- 四个阶段的发起人、命令与产物见 `docs/standard/README.md`。
- 源码工作区的开发启动器与 IDE 更新流程共用 `release/state/update.lock`，避免同时修改 `release/state/index.json`。外部安装的 IDE 沿用 `<ide-root>/versions/update.lock` 与 `versions/index.json`。
- 启动器推送失败时以非零码退出并保留本地提交（`app/scripts/arkcode-dev/arkcode.mjs:552`）。

### 8.4 维护界面

- `现状`：维护页位于设置的 `maintenance` 分类，页面由 agent service 托管（`app/packages/agents-web/src/components/Settings.tsx`）。
- 页面只管理 agent service 一个组件。Agent 应用的 Settings > Maintenance 管理 agent service 与随其发布的 web 产物；由 agent service 托管的 Web UI 的 Settings > Maintenance 只管理 agent service。
- 已安装 IDE 的更新、重启与回滚入口位于 Ark Code 的 Ark 菜单 > About Ark Code 对话框，详见下节的对话框说明。
- 页面说明服务与其提供的 Web 产物同属一个发布版本：更新在服务运行期间安装，重启等待用户确认。
- 服务卡片显示版本、`serviceApi`、发布通道、当前目录与上一版本目录。
- 服务卡片同时显示当前由服务提供的 Web 产物版本，并标注该产物随服务发布一起切换。
- 服务卡片显示最近 60 秒内出现过的在线 IDE 客户端及其兼容性判定；没有客户端时显示相应的说明文字。
- 服务卡片的动作为检查更新、更新与回滚；注册表没有上一版本时回滚按钮不可用。
- 检查更新请求 `GET /api/components/agent-service/candidate?refresh=true`，结果以候选区块显示。
- 候选区块显示可用版本、归档大小、更新源、归档文件名、不兼容标记与检查时间；没有候选时显示当前已是最新版本的说明，读取失败时显示原因。
- 任务区块在任务存在时显示动作、状态、目标版本与任务消息。
- 任务区块的步骤表固定为五行，每行覆盖一组更新阶段：

| 行 | 覆盖的阶段 |
|---|---|
| Check for updates | `resolving` |
| Download | `downloading` |
| Verify | `verifying`、`validating` |
| Install | `staging` |
| Restart | `switching`、`health-check` |

- 每行显示状态（`Pending`、`Running`、`Done`、`Failed`）、开始时间、结束时间与阶段消息；开始时间来自任务记录的 `steps`，缺失时按 `phase` 推算。
- 下载行显示进度条与已接收、总字节数，两者按 MB 显示。
- 任务处于 `ready` 时显示重启区块：目标版本、重启会结束运行中的会话与终端的提示、确认勾选框，以及 `Later`、`Restart now` 与 `Cancel update` 三个动作。
- `Restart now` 在用户点击后开始 5 秒倒计时，倒计时期间由 `Cancel countdown` 取消；倒计时结束才提交 `POST /api/components/agent-service/restart`。
- 重启请求提交后，页面每秒请求一次 `/api/health`，最多持续 90 秒；返回 `status` 为 `ok` 且版本等于目标版本时刷新页面。
- 90 秒内没有等到目标版本时，页面显示重启失败的说明与超时时间。
- 任务失败或回退时显示失败面板：失败步骤、错误文本、日志路径与重试按钮。
- 页面通过 `components-changed` 与 `job-changed` 事件刷新组件数据与任务记录，任务运行时每秒读取一次任务记录；事件流缺失时每 30 秒重新读取一次组件数据与任务记录。
- 源码检出模式下页面显示组件更新需要安装版本的提示，更新与回滚按钮不可用。

#### Ark Code 的 About 对话框（已实施）

- Ark 菜单 > About Ark Code 是唯一的 About 入口；Theia 的 `core.about` 菜单项与命令已移除。
- About 区显示运行中的应用名称与版本、发行目录或 `Source checkout`、安装前缀与仓库入口。
- IDE updates 区提供 Check for updates、默认勾选的 Include pre-releases、候选版本、Update、Restart to Update、Cancel update 与 Roll back。
- 候选检查调用 `<prefix>/bin/arkcode.mjs update ide --check --json`，Include pre-releases 勾选时附加 `--allow-prerelease`；候选区显示可用版本、归档大小、更新源、归档文件名与检查时间，不兼容时显示 Incompatible 标记。
- Update 调用 `arkcode update ide --no-restart`（勾选 Include pre-releases 时附加 `--allow-prerelease`），任务在 `ready` 状态等待重启；对话框按任务记录显示进度条与五个步骤，步骤名与维护页的步骤表一致。
- Restart to Update 需要二次确认，确认后由对话框派生 `arkcode __switch --job <jobId>`；确认文案提示 IDE 会重启并关闭当前窗口。
- Roll back 只在注册表存在 `ide.previous` 时显示，需要二次确认，确认后调用 `arkcode rollback ide --no-restart`，任务停在 `ready`，再由 Restart to Update 完成重启。
- Cancel update 由对话框在本地清空 `<prefix>/components.json` 的 `pending` 并把任务标记为 `cancelled`，因为 CLI 只支持取消 agent-service 任务。
- 失败或回滚的任务显示错误文本与日志路径。
- Agent Service 区只读显示 agent-service 与 agent-web 的版本，并提示更新与回滚入口位于 Agent > Settings > Maintenance。
- 源码检出运行时对话框在 Release 行显示 `Source checkout`，检查更新与操作按钮不可用，后端候选检查返回 `Ark Code updates require an installed release.`。

### 8.5 接口与客户端

- `现状`：`GET /api/health` 返回 `status`、`version`、`home`、`serviceApi` 与 `webVersion`；`webVersion` 取自当前 Web 根目录。
- `GET /api/components` 保持原有结构，返回 `installed`、服务的版本与 `serviceApi`、Web 的版本与 `requires.serviceApi`、在线 IDE 客户端、`pending`、最近任务与更新源信息（`app/packages/agent-service/src/components.ts`）。
- `GET /api/components/jobs/:jobId` 返回一个任务记录，任务不存在时返回 `404`。
- `GET /api/components/events` 使用 `text/event-stream`，响应头包含 `Cache-Control: no-cache` 与 `X-Accel-Buffering: no`，事件名为 `components-changed` 与 `job-changed`，并使用与维护页相同的会话认证。
- `GET /api/components/agent-service/candidate?refresh=true` 执行 `arkcode update service --check --json`，超时为 20 秒，结果缓存 5 分钟；`refresh=true` 跳过缓存。
- 候选接口在更新源不可达时返回 `502` 与 `{ error, reason }`，`reason` 为 CLI 的错误消息；上一次的缓存结果保留给后续读取。
- `POST /api/components/agent-service/restart` 的请求体为 `{ jobId }`，接管握手成功后返回 `202` 与 `{ restarting: true }`，握手失败返回 `503`。
- `POST /api/components/agent-service/cancel` 的请求体为 `{ jobId }`，执行 `arkcode update service --cancel --job <jobId>`，成功后返回 `{ cancelled: true }`，CLI 拒绝时返回 `409` 与 CLI 的错误消息。
- `POST /api/components/agent-service/shutdown` 只接受来自回环地址的管理令牌，请求服务优雅退出；接管进程 `__switch` 用它停止旧服务。
- `GET /api/settings/release` 保留现有字段，`version` 取自运行中的服务，`previousVersion` 与 `rollbackAvailable` 由注册表派生，`commands` 由当前安装目录生成（`app/packages/agent-service/src/index.ts:242`）。
- `POST /api/settings/release/update`、`POST /api/settings/release/restart` 与 `POST /api/settings/release/rollback` 继续返回 `409`，并提示改用组件接口（`app/packages/agent-service/src/index.ts:243`）。
- 已移除的路由为 `POST /api/components/agents-web/update`、`POST /api/components/agents-web/rollback` 与 `POST /api/components/agents-web/reload`。
- Web 产物随服务发布，并在同一个 `pending` 事务里切换，服务端因此不再需要单独切换 Web 根目录的接口。
- IDE 探测请求携带 `X-ArkCode-Client-Id`、`X-ArkCode-Client-Version` 与 `X-ArkCode-Requires-Service-Api` 三个请求头，`Client-Id` 由 IDE 生成并持久化，`Requires-Service-Api` 的值为 JSON 数组字符串，服务记录最近 60 秒的客户端（`app/packages/agents/src/backend/agent-service/connection.ts:377`）。
- IDE 在 `health.serviceApi` 不在自身支持范围时进入 `incompatible` 状态，Agents 视图显示阻塞提示，并显示服务版本与 IDE 版本。
- `现状`：`AgentServicePhase` 只有 `unknown`、`stopped`、`unreachable`、`unauthorized`、`connected`（`app/packages/agents/src/common/agent-service-api.ts:15`）。

### 8.6 管理通道

- `提案`：已安装模式的服务启动时生成 `<prefix>/run/control.token`，文件权限为 `0600`，每次服务启动重新生成。
- `提案`：`/api/components/*` 的读操作、update、rollback、restart 与 cancel 接受已认证的维护页会话，会话可以来自服务监听的任意地址；这些操作也接受回环地址上的管理令牌。
- `提案`：shutdown 与其他仅令牌控制的路由只接受来自回环地址的管理令牌。
- `提案`：0.5.0 使用文件令牌；命名管道作为后续版本的控制通道选项，推迟实施。
- 浏览器不读取管理令牌；维护页的写操作由服务进程校验会话后执行，接管进程仍使用令牌调用 shutdown。
- 服务的监听地址由 `listen.host` 控制，默认只监听 `127.0.0.1`；把服务暴露到其他地址时，维护页的会话认证与 TLS 配置共同决定访问边界。
- 源码检出模式下管理令牌不存在，管理接口只返回源码模式信息。

### 8.7 源码检出与向后兼容

- `提案`：仓库内的 `app/bin/arkcode.mjs` 与 `app/scripts/arkcode-dev/arkcode.mjs` 继续可用，源码检出不需要创建安装目录或 `components.json`。
- 服务在源码检出模式下从 `app/packages/agent-service/dist/index.js` 启动，Web 从 `app/lib/agents-web` 或 `ARKCODE_WEB_DIR` 解析，与当前行为一致（`app/bin/arkcode.mjs:25`、`app/packages/agent-service/src/index.ts:446`）。
- 源码检出模式的 `/api/health` 仍返回 `serviceApi` 与 `version`，`installedRelease` 为 false，更新与回滚返回 `409`。
- 源码检出模式下 IDE 视为支持当前服务的 `serviceApi`，不执行 manifest 兼容性检查。
- 已安装模式与源码检出模式共用同一套接口、同一套 manifest 校验与同一套维护页布局，差异只在注册表是否存在与更新按钮是否可用。
- 源码检出模式下 IDE 的 About 对话框显示 `Source checkout`，更新按钮不可用，命令行与后端候选检查返回 `Ark Code updates require an installed release.`；源码检出继续使用开发启动器的 `build`、`start`、`preview`、`switch`、`rollback` 与 `update ide`、`rollback ide` 命令，已安装 IDE 继续使用 `arkcode-ide launch` 与 About 对话框或 `arkcode update ide`、`arkcode rollback ide`。
- 迁移后的首个安装版本为 `0.5.0`，旧 `0.4.1` 快照在首次发布后成为 `backup`，更早的快照按现有规则进入 `versions/archive`。

## 9. 迁移步骤

1. 版本改号：把 `app/package.json`、`app/packages/agent-service/package.json`、`app/packages/agents-web/package.json` 的版本改为 `0.5.0`，并同步 `package-lock.json` 的对应条目。
2. 服务接口常量：在服务代码中新增 `SERVICE_API = 1`，在 `/api/health` 返回 `serviceApi` 与 `webVersion`，版本信息在源码检出模式下仍可读取。
3. 清单生成：为服务、Web 与 IDE 的构建增加 `RELEASE.json` 生成步骤，字段遵循第 4 节，构建时校验版本与平台。
4. 服务安装目录与引导命令：新增 `app/bin/platform.mjs`，把 `app/bin/arkcode.mjs` 扩展为稳定引导命令，引导命令通过 `./platform.mjs` 导入辅助逻辑，支持从 `components.json` 解析当前服务版本，并保留源码检出回退。
5. 安装记录：`arkcode install` 把 `app/bin/arkcode.mjs` 与 `app/bin/platform.mjs` 复制到 `<prefix>/bin/`，并写入 `<ARKCODE_HOME>/install.json`。
6. 注册表：实现 `components.json` 的读写、原子写入、`update.lock`、任务记录与 `pending` 事务。
7. Web 根目录加载：服务启动时从注册表解析 Web 目录，保留 `ARKCODE_WEB_DIR` 作为源码覆盖（`app/packages/agent-service/src/index.ts:446`）。
8. 组件接口：新增的组件路由包括 `/api/components`、`/api/components/events`、`/api/components/jobs/:jobId` 与 agent service 的 update、rollback、restart、cancel 路由，`/api/settings/release` 改为读取注册表。
9. 更新器：实现 `arkcode __update` 内部命令、更新源解析、SHA256 校验、暂存、验证、切换、健康检查与失败恢复。
10. 发布构建：新增服务与 Web 的产物构建脚本、归档打包与 `SHA256SUMS` 生成；IDE 产物是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules`（含固定的 Electron），以及 `RELEASE.json`。
11. IDE 启动器：新增 `update ide` 命令、`RELEASE.json` 校验、Electron 解析回退、`running.json` 参数记录与 `versions/update.lock`。
12. IDE 菜单：新增更新命令与进度通知，经 Theia backend 派生启动器。
13. 维护界面：把维护页改为显示服务卡片、步骤表、重启区块与失败面板，接入组件接口与事件流，源码检出保持提示。
14. 发布流程：新增 `node scripts/arkcode-dev/arkcode.mjs prerelease --component <ide|service|both>` 与 `npm run release:prepare`、`npm run release:status`、`npm run release:publish`，新增按 tag 前缀触发的 GitHub workflow；阶段划分见 `docs/standard/README.md`。
15. 规范与文档：在 `docs/standard/README.md` 中记录开发与发布流程，在本文补充组件版本规范、更新命令与最小测试范围等内容。
16. 开发记录：按 [项目管理规范](../../standard/README.md#工作区目录与清理) 在 `devlog/` 的 Markdown 记录中写明拆分基线、策略变更、验证结果与遗留事项。

## 10. 验收与最小测试

| 用例 | 准备 | 操作 | 预期 |
|---|---|---|---|
| 产物构建 | 各包版本为 `0.5.0` | 构建服务、Web、IDE 归档 | 各组件的 `RELEASE.json` 字段正确，`SHA256SUMS` 与归档字节一致 |
| 服务更新 | 本地更新源含服务 `0.5.0` 与 `0.5.1`，两者的 `serviceApi` 都为 1 | `arkcode update service --to 0.5.1` | 注册表 `current` 为 `0.5.1`、`previous` 为 `0.5.0`，健康检查返回 `0.5.1` |
| 服务回滚 | 同上，服务已为 `0.5.1` | `arkcode rollback service` | 服务回到 `0.5.0`，注册表角色互换，数据目录不变 |
| 两步更新 | 本地更新源含服务 `0.5.1` 及其 Web 归档，服务运行中 | `arkcode update service --to 0.5.1 --no-restart --wait` | 任务为 `ready` 与 `restartRequired: true`，`pending` 已写入，服务仍提供 `0.5.0` |
| 重启提交 | 上一步的任务为 `ready` | `arkcode restart` | 服务重启，两个注册表条目同时提交，`pending` 清空，健康检查返回 `0.5.1` |
| IDE 更新 | IDE 运行中，更新源含 IDE `0.5.0` 与 `0.5.1` | `arkcode.mjs update ide --to 0.5.1` | 旧实例停止，`latest` 为 `0.5.1`，新实例出现 ready 标记，会话仍在服务侧 |
| 拒绝服务更新 | 已装 Web 只支持 `[1]`，更新源的服务 `0.7.0` 提供 2 | `arkcode update service --to 0.7.0` | 退出码非零，消息列出 Web 版本，服务继续运行 |
| 部分更新 | 服务 `0.5.0`，Web 与 IDE `0.5.0` | 只更新服务到 `0.5.1` | Web 与 IDE 版本不变，客户端重连后继续工作 |
| 源码检出 | 无安装目录，无 `components.json` | 打开维护页并调用更新 | `installedRelease` 为 false，版本行可见，更新与回滚返回 409 |
| 启动恢复 | 手工写入指向可用目标目录的 `pending` | 启动服务 | 服务启动目标版本，健康检查通过后提交注册表，`pending` 清空 |
| 启动回退 | `pending` 的目标目录不可用，`rollbackPath` 可用 | 启动服务 | 服务按 `rollbackPath` 启动，`pending.targetVersion` 写入 `failed`，`pending` 清空 |

- 每个更新状态只启动一次服务，回滚复用同一实例。
- IDE 更新只为新版本启动一次，失败恢复的启动单独记录。
- 测试工作区使用 `.onetime/<YYYY-MM-DD>/<HHMMSS>-<说明>/test_workspace/`。测试使用本地目录作为更新源，不访问 GitHub。
- 测试结束后停止测试实例，将更新日志存入本次测试的 `.onetime/<YYYY-MM-DD>/<HHMMSS>-<说明>/` 目录，并将验证结论写入开发记录。

## 11. 风险与决策记录

| 事项 | 影响 | 处理建议 | 状态 |
|---|---|---|---|
| Windows 默认安装目录的写权限 | 使用机器级安装目录时需要管理员权限 | 采用 `%LOCALAPPDATA%\ArkCode` 作为默认，更新器无需提升权限；`%PROGRAMDATA%\ArkCode` 只通过显式 `ARKCODE_INSTALL_PREFIX` 或后续安装器启用 | 已定 |
| IDE 归档体积 | 自带 `node_modules`（含 Electron）与 `plugins` 会使归档达到数百 MB | 采用自包含归档；体积增加作为接受的代价，构建与下载耗时记入发布检查 | 已定 |
| 组件发布的默认行为 | 本地归档命令可能被当作正式发布 | `arkcode release` 只写本地产物，正式发布由 `npm run release:publish` 创建 tag 与 Release（见 `docs/standard/README.md`） | 已定 |
| Windows 更新器的进程树 | 服务停止可能连带结束更新器 | 更新器以独立进程组分离启动并校验不在服务进程树内；服务停止保留 `taskkill /T`，更新器存活 | 已定 |
| 管理令牌的安全边界 | 同一用户可读取 `<prefix>/run/control.token` | 使用权限 `0600` 的文件令牌，每次服务启动重新生成，只用于回环控制路由；命名管道推迟到后续版本 | 已定 |
| GitHub 发布策略变更 | 旧规范只推送提交，不创建 tag 与 Release | 策略已批准：`service-<version>` 与 `ide-<version>` 各对应一个 GitHub Release，并附带 `SHA256SUMS`；流程见 `docs/standard/README.md` | 已定 |
| 跨组件版本对齐 | 两个组件的版本号可能被写成同一个值 | 两个版本号独立递增，一次改动只递增涉及的组件（见 `docs/standard/README.md`） | 已定 |
| 服务启动恢复 | `pending` 指向不可用版本 | 启动时先启动目标版本并做 30 秒健康检查；健康检查失败时启动 `pending.rollbackPath`，记录 `pending.targetVersion` 到 `failed` 并清空 `pending`；回退版本也无法通过健康检查时保留 `pending` 与日志 | 已定 |
| SSE 与代理缓冲 | 事件流经反向代理时可能被缓冲 | 响应头使用 `Cache-Control: no-cache` 与 `X-Accel-Buffering: no`；维护页在事件流失败或疑似被缓冲时每 5 秒轮询 `/api/components` | 已定 |
| 回滚时的端口占用 | 旧进程未退出会导致新进程监听失败 | 健康检查前先确认端口空闲，超时后按 pid 结束 | 已定 |
| 旧 Web 缓存 | `index.html` 缓存导致加载旧入口 | 保持 `no-cache`，事件触发重新加载 | 已定 |
| SHA256 与归档同通道 | 发布通道被替换时校验无法发现 | 0.5.0 使用 GitHub Release 的 `SHA256SUMS` 加 HTTPS；分离签名与 `ARKCODE_RELEASE_PUBLIC_KEY` 作为后续项 | 已定 |
| 源码模式与安装模式并存 | 源码模式与安装模式的解析路径增加测试负担 | 以 `installedRelease` 与注册表存在性分流，验收覆盖源码模式与安装模式 | 已定 |
| 迁移期间的版本显示 | 服务与 Web 从 `0.1.22-dev.5` 直接变为 `0.5.0` | 维护页显示迁移提示，开发记录记录原因 | 已定 |

- 本文记录全部已定决策；实现过程中发现新的取舍时，写入开发记录并回写本文。

### 11.1 相对既定决策的细化

- 清单与注册表增加 `schemaVersion` 字段，用于后续格式演进。
- Web 与 IDE 清单增加 `requires.agentService` 范围，按既定决策作为提示信息。
- 增加 `arkcode install` 命令与 `install.json` 的 `ideRoot`、`writtenBy` 字段，用于首次安装与诊断。
- 增加管理令牌与 `/api/components/agent-service/shutdown`，用于接管进程停止旧服务；并为 IDE 增加 `versions/update.lock`。
- 服务更新拆为安装与重启两个步骤：`pending` 在安装步骤写入，重启由 `run/restart.json` 的接管握手保护。
- 增加 `arkcode restart`、`update service --cancel` 与内部参数 `--until install|all`。
- IDE 更新在服务或 Web 更新进行中时等待，避免在服务重启期间切换 IDE。
- 注册表增加 `failed` 字段与任务记录。
- 锁的过期时间设为 2 小时。
- 组件事件流增加 `job-changed` 事件，供维护页显示任务进度。

## 12. 参考 pi-ark 的机制与差异

下表的 pi-ark 路径相对于 [pi-ark 0.1.22-dev.5 的上游仓库](https://github.com/yjr930/pi-ark/tree/503cdef60354fcc275050dd41ca3cb6b7b6b8bfc)。

| 机制 | pi-ark 0.1.22-dev.5 | Ark Code 方案 | 差异原因 |
|---|---|---|---|
| 发布状态 | `<prefix>/releases/<version>` 加 `current` 与 `previous`（`scripts/platform.mjs:102`） | `<prefix>/components.json` 记录各组件指针 | 需要按组件独立更新 |
| 指针表达 | POSIX 符号链接，Windows `release-state.json`（`scripts/platform.mjs:79`） | 所有平台统一 JSON 注册表 | 避免 Windows 符号链接权限与多组件指针分散 |
| 待提交事务 | `pending-release.json`（`scripts/platform.mjs:107`） | `components.json` 的 `pending` 对象 | 同一注册表承载多个组件 |
| 预检 | `verifyRelease` 检查清单、必需文件与原生模块（`scripts/pi-ark.mjs:142`） | 同样的检查，增加归档 SHA256 | 下载通道之外的完整性校验 |
| 下载与切换 | 下载、解压、`stageRelease`、`switchRelease`、重启（`scripts/pi-ark.mjs:457`） | 安装步骤完成下载、校验、暂存与 `pending`，重启步骤完成停止、启动、健康检查与提交 | 安装与重启分属两个进程，安装期间服务继续运行 |
| 启动监督 | 常驻 supervisor 按 `current` 启动子进程（`scripts/pi-ark.mjs:411`） | 稳定引导命令加更新器，按需启动服务 | Ark Code 不引入常驻监督进程 |
| 健康检查 | 30 次、每次 1 秒、目标 `/api/health`（`scripts/pi-ark.mjs:390`） | 30 秒轮询，额外校验版本与 `serviceApi` | 组件版本需要参与判定 |
| 稳定入口 | `<prefix>/bin/<cli>.mjs` 注入环境并加载 `current`（`scripts/install-release.mjs:116`） | `<prefix>/bin/arkcode.mjs` 与同目录的 `platform.mjs` | 保留同一思路，增加组件命令 |
| 发布通道 | GitHub Releases、tag `v<version>`、多平台产物（`.github/workflows/release.yml:141`） | 每个组件一个 tag 与 Release，标签带组件前缀 | 组件独立发布 |
| 完整性 | 没有 SHA256，依赖 HTTPS 与清单自检 | 归档 SHA256 加清单与原生模块检查；分离签名为后续项 | 组件来自多个发布单元 |
| Web 位置 | Web 产物在服务发布目录内，随服务一起切换（`scripts/build-release.mjs:44`） | Web 作为独立归档随服务发布，在同一个 `pending` 事务里切换 | Web 版本与服务版本绑定 |
| 数据目录 | 发布目录与数据目录分离（`docs/architecture.md:1066`） | 同样的分离，数据目录保持 `ARKCODE_HOME` | 保持升级与回滚的数据安全 |
| 平台分支 | 平台模块集中处理路径、解压与健康检查等逻辑（`scripts/platform.mjs`） | 同一思路，注册表统一为 JSON | 减少平台差异 |
| 开发版本 | `<next-version>-dev.<iteration>` 与稳定版共用流程（`docs/architecture.md:756`） | 组件版本独立递增，开发版使用 prerelease 后缀 | 对应 `docs/standard/README.md` 的阶段 3 |
