# Ark Code 组件独立版本与自举更新设计

状态：决策已定，待实施
日期：2026-12-11
参照实现：pi-ark 0.1.22-dev.5，本地副本位于 `research/pi-ark-0.1.22-dev.5`
依据材料：`research/2026-12-11-component-release-notes.md`、`app/docs/design/agent-service-split.md`
适用仓库：`app`（Eclipse Theia 1.74.0，electron target，自研包 `app/packages/agents`）

标记约定：本文用 `现状` 标注当前代码的事实，用 `提案` 标注本次设计新增的行为；没有标注的条目属于通用规则或已确认的决策。
所有路径以工作区 `D:/workspace/arkcode` 为基准。
除 `现状` 明确标注的观察外，第 2 节到第 8 节描述的目标行为都属于本次设计的提案内容。

## 1. 目标与范围

### 1.1 目标

- 把 Ark Code 的发布单位从单一 IDE 快照拆成 `agent-service`、`agent-web`、`ide` 三个组件，各组件拥有独立版本号与独立发布节奏。
- 允许只更新其中一个组件，并在更新前后用 manifest 与 `serviceApi` 判断兼容性。
- 为各组件建立自举更新入口，使被替换的负载不执行自身的文件系统切换。
- 让更新过程可恢复：切换前记录待提交事务，启动失败时回到上一版本，失败版本与日志保留。
- 为维护界面提供 agent service、agent web 与在线 IDE 客户端的版本与兼容性信息，并提供 agent service 与 agent web 的更新与回滚操作；IDE 的更新操作位于 IDE 内，由 IDE 菜单与桌面启动器执行。
- 保持源码检出模式可用，现有启动脚本与 `finish` 流程在迁移后仍有明确职责。

### 1.2 非目标

- 不引入多租户、跨机器分发或集中式发布服务器。
- 不改变 `ARKCODE_HOME` 的数据布局、认证方式与端口约定。
- 不为 IDE 引入服务端渲染或远程 IDE 托管。
- 不改变 Theia 与 Electron 的版本，也不改动工作区会话格式。
- 不引入容器、systemd 单元或系统级守护进程作为默认运行方式。

### 1.3 设计原则

- 稳定入口位于被替换负载之外：服务使用安装 prefix 下的 `bin/arkcode.mjs` 与 `bin/platform.mjs`，IDE 使用安装根目录下的启动脚本与 `app/scripts/arkcode-dev/arkcode.mjs`。
- 注册表是服务与 Web 安装状态的权威来源：服务与 Web 的当前版本、上一版本与 `serviceApi` 记录在 `<prefix>/components.json`，指针用 JSON 表达，不使用符号链接；IDE 的安装状态保留在 `<ide-root>/versions/index.json`。
- 服务是兼容性中心：`serviceApi` 由服务提供，Web 与 IDE 声明支持的整数集合，依赖方向只有 Web 到服务、IDE 到服务。
- 事务按先写入 `pending`，再切换，最后提交的顺序执行：任何切换前都写入 `pending`，健康检查通过后才改写 `current`。
- 客户端可以先行：破坏性变更期间，新 Web 与新 IDE 同时支持旧、新 `serviceApi`，服务单方面更新不会让客户端无法连接。
- 更新范围保持最小：一次只更新一个组件，一次只保留一个更新任务，测试按状态各启动一次。

## 2. 组件边界与产物

### 2.1 组件定义

| 组件 | 清单名 | 代码范围 | 产物 | 运行位置 | 更新触发 |
|---|---|---|---|---|---|
| agent service | `agent-service` | `app/packages/agent-service` 运行时与 `app/bin/arkcode.mjs` 服务命令 | 平台相关的服务归档 | 按机器单实例运行的服务进程，数据目录 `ARKCODE_HOME` | Web 维护页、`arkcode update service` |
| agent web | `agent-web` | `app/packages/agents-web` 的 Vite 构建产物 | 平台无关的静态资源归档 | 由服务同源托管 | Web 维护页、`arkcode update web` |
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
| 服务与 Web 的更新操作 | 提供管理接口 | 维护页触发 | 无 |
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
| Web 的破坏性变更（0.x） | MINOR 加 1 | 不适用 | Web `0.6.0` → `0.7.0` |
| IDE 的破坏性变更（0.x） | MINOR 加 1 | 不适用 | IDE `0.6.0` → `0.7.0` |
| Web 或 IDE 的 1.0.0 之后破坏性变更 | MAJOR 加 1 | 不适用 | Web `1.4.2` → `2.0.0` |

- `serviceApi` 只在服务接口发生破坏性变化时加 1，包括 HTTP 路由、请求与响应字段、WebSocket 帧类型与认证约定的不兼容变化。
- 服务接口新增可选字段、新增路由或新增事件类型属于兼容变化，`serviceApi` 保持不变。
- Web 与 IDE 的版本递增只描述自身产物，兼容范围由 manifest 的 `requires.serviceApi` 表达。
- Web 与 IDE 的版本变化不改变服务的 `serviceApi`，只有服务接口的破坏性变化才调整该值。
- 组件的版本号各自独立递增，不要求跨组件数字相等；`finish` 只在协调发布时把各组件版本对齐。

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
| `agent-web` | `app/packages/agents-web/package.json` 的 `version` | Web 的 `RELEASE.json`、构建期注入的前端常量 | 前端在加载时校验 `serviceApi` |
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
| Web 更新 | 运行中服务的 `provides.serviceApi` | 候选 `requires.serviceApi` 包含该整数 | 拒绝更新，提示先更新服务 |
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
| 客户端先行 | 1 | `[1, 2]` | `[1, 2]` | Web 与 IDE 可以单独更新 |
| 服务切换 | 2 | `[1, 2]` | `[1, 2]` | 服务可以更新，客户端继续工作 |
| 清理旧值 | 2 | `[2]` | `[2]` | 下一个 MINOR 周期移除对 1 的支持 |

- 过渡期的顺序固定为：先发布同时支持旧、新 `serviceApi` 的 Web 与 IDE，再更新服务，最后在下一个 MINOR 版本移除旧值。
- 任一步骤都可以单独回滚，回滚目标必须满足当时的兼容性规则。

## 5. 安装布局与稳定入口

### 5.1 服务 prefix

| 平台 | 默认 prefix | 说明 |
|---|---|---|
| Windows | `%LOCALAPPDATA%\ArkCode` | 当前用户安装，更新器无需提升权限 |
| Linux | `/opt/arkcode` | 机器级安装 |
| macOS | `~/Library/Application Support/ArkCode` | 当前用户安装 |
| 任意平台 | `ARKCODE_INSTALL_PREFIX` | 显式覆盖，优先于默认值 |

- Windows 默认 prefix 示例为 `C:\Users\<user>\AppData\Local\ArkCode`；`%PROGRAMDATA%\ArkCode` 只作为机器级安装选项，通过显式 `ARKCODE_INSTALL_PREFIX` 或后续安装器启用，不是默认值。

- `提案`：prefix 的解析顺序为环境变量 `ARKCODE_INSTALL_PREFIX`、`<ARKCODE_HOME>/install.json` 的 `servicePrefix`、按平台计算的默认值。
- 服务的数据目录保持 `ARKCODE_HOME`，默认 `~/.arkcode`（`app/packages/agent-service/src/config.ts:59`）。
- 服务 prefix 只保存发布内容、注册表、更新事务与更新日志，配置文件、TLS 证书、pi SDK 数据与运行状态等数据保留在数据目录。

### 5.2 prefix 目录结构

```text
<prefix>/
  bin/
    arkcode.mjs              # 稳定引导命令
    platform.mjs             # 稳定发布辅助模块
  components.json            # 服务与 Web 的安装注册表
  update.lock                # 单任务更新锁
  run/
    control.token            # 本机管理令牌（0600）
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

Windows 的默认 prefix 为 `C:\Users\<user>\AppData\Local\ArkCode`，下表中的 `<prefix>` 按该路径展开。

| 路径 | 写入方 | 读取方 | 生命周期 |
|---|---|---|---|
| `bin/arkcode.mjs` | `arkcode install` 或安装器 | 用户、IDE、更新器 | 跨版本保留 |
| `bin/platform.mjs` | `arkcode install` 或安装器 | 引导命令 | 跨版本保留 |
| `components.json` | 安装器或更新器 | 引导命令、服务、维护页、更新器 | 每次事务更新 |
| `update.lock` | 更新器 | 更新器 | 任务期间存在 |
| `run/control.token` | 已安装模式的服务启动 | 引导命令、更新器 | 每次服务启动重建；权限 0600 |
| `run/jobs/<jobId>.json` | 更新器 | 服务、维护页 | 保留最近任务 |
| `logs/update-<jobId>.log` | 更新器 | 维护页、用户 | 保留最近任务 |
| `releases/agent-service/<version>` | 安装器或更新器 | 引导命令 | 保留当前与上一版本 |
| `releases/agents-web/<version>` | 安装器或更新器 | 服务 | 保留当前与上一版本 |

- 更新器在启动前创建 `.tmp/<jobId>`，任务结束后删除该目录。
- `bin/arkcode.mjs` 通过 `./platform.mjs` 导入稳定辅助逻辑。
- Web 的安装目录名为 `agents-web`，与包目录一致；清单与注册表中的组件名仍为 `agent-web`。
- 更新过程不删除 `previous` 指向的目录，也不删除当前正在运行的目录。

### 5.3 IDE 根目录

- `提案`：IDE 根目录是包含启动脚本与 `versions/` 的目录，默认示例为 `D:\arkcode`，源码开发时沿用 `D:/workspace/arkcode`。
- 启动脚本保留在 IDE 根目录，文件名仍为 `start-arkcode.cmd`、`start-arkcode-backup.cmd`、`start-arkcode-update.cmd`。
- 桌面启动器保留在 `<ide-root>/app/scripts/arkcode-dev/arkcode.mjs`，源码开发时该路径就是仓库内的脚本。
- 生产 IDE 版本目录是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules/`（含固定的 Electron 运行时），以及元数据文件（`RELEASE.json`、`version.json`）。
- 源码开发时 `versions/<version>/node_modules` 与 `plugins` 仍使用指向 `app` 的目录联接，Electron 沿用 `<ide-root>/app/node_modules/electron`，保持现有行为（`app/scripts/arkcode-dev/arkcode.mjs:695-697`）。
- `versions/index.json` 继续记录 `latest` 与 `backup` 角色（`versions/index.json:35`），`versions/running.json` 继续记录存活实例。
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

- 已安装模式下服务启动时若发现 `install.json` 缺失，按当前 prefix 写入。
- 服务升级不修改 `install.json`，prefix 变化由安装器或显式命令更新。

### 5.5 数据目录与安装目录分离

| 目录 | 默认值 | 内容 | 更新影响 |
|---|---|---|---|
| 服务 prefix | `%LOCALAPPDATA%\ArkCode` 等 | 发布内容、注册表、更新日志 | 更新写入 `releases/` 与 `components.json` |
| IDE 根目录 | `D:\arkcode` 等 | 启动脚本、`app/` 启动器、`versions/` | 更新写入 `versions/<version>` |
| 数据目录 | `~/.arkcode` | `config.json`、`tls/`、`auth-sessions.json`、`pi-agent/`、`logs/`、`run/` | 更新不改写数据文件 |

- 工作区状态继续保存在 `<workspace>/.arkcode/agents`，与安装目录无关。
- IDE 的 `versions/` 与服务 prefix 的 `releases/` 保持分离，前者由桌面启动器管理，后者由服务更新器管理。
- 服务更新、Web 更新与 IDE 更新都不迁移数据目录，回滚同样保留数据。

### 5.6 IDE 的服务命令解析顺序

| 顺序 | 来源 | 使用条件 | 备注 |
|---|---|---|---|
| 1 | 环境变量 `ARKCODE_AGENT_CLI` | 始终优先 | 值为文件路径或命令名 |
| 2 | `<ARKCODE_HOME>/install.json` 的 `servicePrefix` 加 `bin/arkcode.mjs` | 文件存在 | 安装模式的主要来源 |
| 3 | `<appRoot>/bin/arkcode.mjs` | 源码检出 | 保持现有行为 |
| 4 | PATH 上的 `arkcode` | 最后回退 | 用于开发机全局链接 |

- `现状`：`resolveCli` 的顺序为 `ARKCODE_AGENT_CLI`、`appRoot/bin/arkcode.mjs`、PATH（`app/packages/agents/src/backend/agent-service/connection.ts:569`）。
- `提案`：在第 1 步与第 3 步之间插入 `install.json` 的解析，并在解析成功时把 `cwd` 设为服务 prefix。

### 5.7 稳定引导入口

| 组件 | 稳定入口 | 读取 | 负责 | 不负责 |
|---|---|---|---|---|
| `agent-service` | `<prefix>/bin/arkcode.mjs` 与 `<prefix>/bin/platform.mjs` | `components.json`、`config.json`、`run/arkcode.json` | 启动、停止、状态、日志、更新、回滚 | 会话、终端、模型调用 |
| `agent-web` | 服务的资源解析器与 `POST /api/components/agents-web/reload` | `components.json`、`RELEASE.json` | 解析 Web 目录、切换内存中的 Web 根目录、广播事件 | 下载、校验、写注册表 |
| `ide` | 启动脚本与 `<ide-root>/app/scripts/arkcode-dev/arkcode.mjs` | `versions/index.json`、`versions/running.json`、`install.json` | 下载、校验、暂存、角色切换、重启 | 会话、工作区数据 |

- 被替换的负载不执行自身的文件系统切换：服务进程不移动自己的目录，Web 产物不写注册表，Electron 进程不暂存或切换版本目录。
- 引导入口的代码位于发布目录之外，更新只替换 `releases/` 下的内容。
- 引导命令在源码检出模式下回退到 `app/packages/agent-service/dist/index.js`（`app/bin/arkcode.mjs:25`），保证开发流程不变。

## 6. 构建与发布

### 6.1 命令

| 命令 | 所在入口 | 行为 | 备注 |
|---|---|---|---|
| `arkcode install --prefix <path>` | 服务 CLI | 创建 prefix、复制 `app/bin/arkcode.mjs` 与 `app/bin/platform.mjs` 到 `<prefix>/bin/`、写入 `install.json` | `提案`，用于首次安装 |
| `finish --bump patch\|minor\|major` | 桌面启动器 | 协调发布：把各组件版本对齐到同一新版本，构建 IDE 快照并提交 | 沿用现有命令名（`app/scripts/arkcode-dev/arkcode.mjs:861`） |
| `finish --publish` | 桌面启动器 | 在协调发布后创建各组件的 tag 与 GitHub Release | 默认不带发布；显式传入才发布 |
| `release <component> --bump patch\|minor\|major` | 桌面启动器 | 构建并发布一个组件；默认发布，`--no-publish` 只构建 | 组件名为 `service`、`web`、`ide` |
| `release service --bump minor --api 2` | 桌面启动器 | 发布服务并把 `serviceApi` 设为 2 | `--api` 只允许与 MINOR 或 MAJOR 一起使用 |
| `arkcode build` | 服务 CLI | 构建 Web 与服务产物 | 现有行为（`app/bin/arkcode.mjs:421`） |
| `arkcode update service\|web [--to <version>]` | 服务 CLI | 触发指定组件的更新 | 服务与 Web 使用同一套任务接口 |
| `arkcode rollback service\|web [--to <version>]` | 服务 CLI | 回滚指定组件 | 目标缺省为 `previous` |
| `arkcode.mjs update ide [--to <version>] [--check]` | 桌面启动器 | 更新 IDE 快照并重启 | `--check` 只报告可用版本 |
| `arkcode.mjs update ide --rollback` | 桌面启动器 | 交换 `latest` 与 `backup` 并重启 | 等价于现有的 `rollback` 语义 |

- `finish` 计算新版本时以各组件当前版本的最大值为基数，避免把独立发布过的组件降级。
- `finish` 拒绝在新版本低于任一组件当前版本时继续。
- `release` 默认构建并发布目标组件；`--no-publish` 只构建并保留本地产物，不创建 tag 与 GitHub Release。
- `release` 只改动目标组件的版本字段与清单，不改动其他组件的版本。
- `finish` 默认只提交与推送；只有 `--publish` 创建 tag 与 GitHub Release。

### 6.2 tag 与资产命名

| 组件 | tag | Windows 资产 | 其他平台资产 |
|---|---|---|---|
| `agent-service` | `service-<version>` | `arkcode-service-<version>-win32-<arch>.zip` | `arkcode-service-<version>-<platform>-<arch>.tar.gz` |
| `agent-web` | `web-<version>` | `arkcode-web-<version>.zip` | `arkcode-web-<version>.tar.gz` |
| `ide` | `ide-<version>` | `arkcode-ide-<version>-win32-<arch>.zip` | `arkcode-ide-<version>-<platform>-<arch>.tar.gz` |

- 首个版本的 tag 分别为 `service-0.5.0`、`web-0.5.0` 与 `ide-0.5.0`。
- 每个组件版本对应一个 GitHub Release，Release 标题使用组件名与版本号。
- 每个 Release 附带该版本各平台的归档文件与一个 `SHA256SUMS` 文件。
- `SHA256SUMS` 的内容为每个归档一行 `<sha256>  <归档文件名>`，哈希按归档文件的字节计算。
- 归档根目录包含 `RELEASE.json`；Web 归档还包含入口文件与资源目录（`index.html`、`assets/`）；服务归档还包含运行所需内容（`dist/`、`node_modules/`、`package.json`）；IDE 归档是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules/`（含固定的 Electron 运行时），以及 `RELEASE.json`。
- 0.6.0 起服务归档同时包含安装脚本（`install.mjs`、`install.sh`、`install.ps1`、`install.cmd`）与命令行入口（`bin/arkcode.mjs`、`bin/platform.mjs`、`bin/arkcode-ide.mjs`）。用户运行安装脚本后通过 `arkcode` 命令管理服务。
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
- 本地与测试 feed 可以使用 HTTP 或本地目录；0.5.0 的 HTTPS 要求只作用于默认的 GitHub Release 通道。
- 本地 feed 的目录结构为 `<feed>/<component>/<version>/`，其中放置归档与 `SHA256SUMS`，`<feed>/index.json` 按组件列出可用版本。
- 稳定通道只接受不带 `-` 的版本号，带 prerelease 后缀的版本在稳定通道中被忽略。
- 更新检查按组件解析，服务、Web 与 IDE 各自查询自己的 tag 前缀。
- 更新器列出 Releases 并按 `tag_name` 前缀过滤，不使用跨组件的 `releases/latest`。

### 6.5 发布策略变更

- `现状`：`AGENTS.md` 规定 `finish` 完成快照后提交并推送，不创建 tag，不创建 GitHub Release（`AGENTS.md:171`）。
- 组件发布创建以组件前缀（`service-`、`web-`、`ide-`）加版本号命名的 tag 与 GitHub Release，并附带 `SHA256SUMS`。
- `提案`：`finish` 默认只提交与推送，`--publish` 显式创建各组件发布；`release` 默认构建并发布目标组件，`--no-publish` 只构建。
- tag 不使用 `v` 前缀，tag 名称以组件名开头，避免与 IDE 的历史版本号混淆。
- 发布顺序为以下步骤（提交并推送源码、创建并推送 tag、创建 GitHub Release）；任一步失败时保留已完成步骤并报告。
- 发布 workflow 按 tag 前缀选择组件与平台矩阵，服务与 IDE 按平台构建，Web 只构建一次。
- 该批准记录在本文；`AGENTS.md` 的修订随实现进行，列入迁移步骤 15。

## 7. 自举更新

### 7.1 事务模型、锁与日志

| 组件 | 稳定入口 | 更新执行者 | 切换动作 |
|---|---|---|---|
| `agent-service` | `<prefix>/bin/arkcode.mjs` | 分离的更新器进程 | 停止旧服务、启动新服务 |
| `agent-web` | 服务的资源解析器与 reload 路由 | 分离的更新器进程 | 交换内存中的 Web 根目录 |
| `ide` | 启动脚本与桌面启动器 | 桌面启动器进程 | 切换 `versions/index.json` 角色并重启 |

- 服务与 Web 的更新任务由稳定入口创建，任务记录写入 `<prefix>/run/jobs/<jobId>.json`，日志写入 `<prefix>/logs/update-<jobId>.log`；IDE 更新由启动器记录任务状态与日志路径。
- 更新器从 `<home>/run/arkcode.json` 读取服务端口，从 `<prefix>/run/control.token` 读取管理令牌。
- 任务 ID 由 UTC 时间与组件名组成，例如 `2026-12-12T02-10-00-123Z-agent-service`。
- 更新器在开始下载前获取 `<prefix>/update.lock`，文件以 `wx` 创建，内容为 `{ jobId, component, pid, startedAt }`。
- 锁的持有进程不存在或锁文件早于 2 小时时视为过期，更新器可以删除并重新获取。
- 同一时间只允许一个服务或 Web 更新任务，第二个任务以 “Another Ark Code component update is running” 拒绝。
- IDE 更新使用独立的 `<ide-root>/versions/update.lock`，启动前检查 `<prefix>/update.lock`，服务或 Web 更新进行中时提示等待。
- 注册表的 `pending` 在切换前写入，提交或回退后清空。
- 服务与 Web 的版本字符串在拼接路径前按 SemVer 校验，发布目录必须位于 `releases/<component>/` 下；IDE 版本目录必须位于 `<ide-root>/versions/` 下。
- 任务结束时更新任务记录的 `status`、`phase`、`error` 与 `finishedAt`，并释放锁。

| 阶段 | 含义 | 注册表状态 | 失败动作 |
|---|---|---|---|
| `resolving` | 查询 feed 并选择候选 | 无变化 | 结束任务 |
| `downloading` | 下载归档与 `SHA256SUMS` | 无变化 | 删除临时文件并结束任务 |
| `verifying` | 校验哈希与清单 | 无变化 | 删除候选并结束任务 |
| `staging` | 解压到临时目录并校验 | 无变化 | 删除暂存目录并结束任务 |
| `validating` | 检查必需文件与原生模块 | 无变化 | 删除候选目录并结束任务 |
| `switching` | 写入 `pending` 并停止旧进程 | `pending` 已写入 | 恢复旧进程并回退注册表 |
| `health-check` | 启动新版本并轮询健康检查 | `pending` 已写入 | 停止新进程、恢复旧版本 |
| `committed` | 提交注册表并清空 `pending` | `current` 指向新版本 | 无 |
| `rolled-back` | 回退到 `previous` | `current` 指向旧版本 | 无 |
| `failed` | 记录失败版本与日志 | `pending` 清空，`failed` 写入 | 无 |

- Web 更新在 `switching` 阶段只写入 `pending`，服务进程保持运行。
- IDE 更新在服务或 Web 更新完成后执行，兼容性检查读取注册表的最新已提交版本。

### 7.2 服务自举更新

- 服务更新会短暂中断所有客户端连接，Web 与 IDE 在健康检查通过后重连；更新器在提交注册表后才报告成功。

1. 触发入口为 `POST /api/components/agent-service/update` 或 `arkcode update service [--to <version>]`，请求体可带 `{ "version": "0.5.1", "allowPrerelease": false }`。
2. 服务校验调用方持有管理令牌或已认证的维护页会话，随后创建任务记录，返回 `202` 与 `{ jobId, logPath, targetVersion }`；管理令牌只接受回环地址的请求。
3. 服务运行时由服务以分离进程启动更新器，更新器拥有自己的进程组，并在启动后校验自己不在服务进程树内；服务停止时由 CLI 直接启动更新器；命令为 `node <prefix>/bin/arkcode.mjs __update --job <jobId>`，环境变量包含以下变量（`ARKCODE_INSTALL_PREFIX`、`ARKCODE_HOME` 与 `ARKCODE_RELEASE_FEED`），命令行参数包含任务 ID。
4. 更新器获取 `update.lock`，读取 `components.json`，确认当前版本与目标版本。
5. 更新器解析 feed，选择大于当前版本、稳定、且 `provides.serviceApi` 被已安装 Web 与在线 IDE 客户端接受的最新版本。
6. 更新器下载归档与 `SHA256SUMS` 到 `<prefix>/.tmp/<jobId>`，校验归档哈希与文件大小。
7. 更新器解压到 `<prefix>/.tmp/<jobId>/payload`，校验 `RELEASE.json` 的 `component`、`version`、`platform`、`architecture` 与 `provides.serviceApi`。
8. 更新器校验以下必需文件（`dist/index.js`、`package.json`、`node_modules/@earendil-works/pi-coding-agent/package.json`、`node_modules/node-pty`），并用宿主 Node 执行一次原生模块加载检查。
9. 更新器把 payload 移动到 `releases/agent-service/<version>`，已存在同版本目录时先比较 `RELEASE.json` 并抽查必需文件，一致且齐全则复用，否则报错。
10. 更新器写入 `components.json` 的 `pending`，记录目标版本、回退版本与上一版本；服务正在运行时调用 `POST /api/components/agent-service/shutdown` 请求优雅关闭，服务已停止时跳过该请求。
11. 服务收到关闭请求后执行现有退出流程，释放会话、终端与 Fastify（`app/packages/agent-service/src/index.ts:477`）。
12. 更新器等待旧进程退出最多 30 秒；超时后按服务 pid 结束服务进程树，Windows 上使用 `taskkill /PID <pid> /T /F`，更新器因位于独立进程组而继续运行。
13. 更新器以目标版本启动新进程：`node <target>/dist/index.js`，工作目录为目标目录，环境变量包含 `ARKCODE_HOME` 与 `ARKCODE_INSTALL_PREFIX`，其余环境变量继承当前服务进程，标准输出与标准错误追加到 `<home>/logs/arkcode.log`。
14. 更新器写入 `<home>/run/arkcode.json`，字段与现有状态文件一致（`app/bin/arkcode.mjs:318`）。
15. 更新器按服务配置选择 `http` 或 `https`，每秒请求一次 `127.0.0.1:<port>` 的 `/api/health`，最多持续 30 秒，要求 HTTP 200、`status` 为 `ok`、`version` 等于目标版本、`serviceApi` 等于目标清单的 `provides.serviceApi`。
16. 健康检查通过后，更新器提交注册表：`current` 指向目标版本，`previous` 指向回退版本，清空 `pending`，更新任务状态为 `succeeded`。
17. 更新器释放 `update.lock` 并退出，服务 CLI 与维护页通过任务记录或日志读取结果。

- 服务停止时，`arkcode update service` 直接创建任务记录并启动更新器，后续步骤与上述流程相同。

#### 失败恢复

- 没有可用版本时，更新器释放 `update.lock`，报告当前已是最新版本，注册表保持不变。
- 启动失败或健康检查超时时，更新器停止新进程，写入回退注册表，并以回退版本启动服务。
- 注册表提交失败时，更新器停止新服务，按 `rollbackPath` 启动旧版本，任务状态写为 `rolled-back`，并保留日志。
- 回退启动同样执行健康检查，通过后把任务状态写为 `rolled-back`，并把目标版本写入 `failed` 字段。
- 回退启动失败时保留 `pending` 与日志，任务状态写为 `failed`，维护页显示失败原因与日志路径。
- 服务启动时发现 `pending` 指向 `agent-service`，先按 `current` 启动并执行 30 秒健康检查。
- `current` 健康检查通过时，清空 `pending` 并按 `current` 运行。
- `current` 健康检查失败时，原子切换到 `pending.rollbackPath` 启动并执行同样的 30 秒健康检查；成功后把 `pending.targetVersion` 写入 `failed` 并清空 `pending`。
- `current` 与 `rollbackPath` 都启动失败时，保留 `pending`、日志与错误信息，等待人工处理。
- 失败版本目录保留在 `releases/agent-service/<version>`，供诊断与后续清理。
- 更新过程不删除 `previous` 指向的目录。

#### 回滚

- `arkcode rollback service [--to <version>]` 或 `POST /api/components/agent-service/rollback` 使用同一事务模型，目标缺省为 `previous`，`previous` 为空时返回错误。
- 回滚前校验目标版本的 `RELEASE.json`、必需文件与 `provides.serviceApi` 对已安装 Web 与在线 IDE 的兼容性，指定版本必须存在于 `releases/agent-service/`。
- 回滚成功后，原当前版本成为新的 `previous`，注册表的 `failed` 清空。
- 回滚同样执行健康检查与失败恢复。

### 7.3 Web 自举更新

- HTTP 路由沿用包目录名 `agents-web`，CLI 组件名为 `web`，注册表与清单中的组件名为 `agent-web`。

1. 触发入口为 `POST /api/components/agents-web/update` 或 `arkcode update web [--to <version>]`。
2. Web 更新要求服务正在运行；服务停止时命令返回错误并提示先启动服务。
3. 服务创建任务并启动更新器，更新器获取 `update.lock`。
4. 更新器解析 feed，选择大于当前版本、稳定、且 `requires.serviceApi` 包含运行中服务 `provides.serviceApi` 的最新 Web 版本。
5. 更新器下载归档与 `SHA256SUMS`，校验哈希、`RELEASE.json` 的组件名、版本、`platform: "any"`、`architecture: "any"` 与 `requires.serviceApi`。
6. 更新器解压归档到 `<prefix>/.tmp/<jobId>/payload`，校验其中包含 `index.html`、`assets/` 与 `RELEASE.json`，并把 payload 移动到 `releases/agents-web/<version>`。
7. 更新器写入 `components.json` 的 `pending`，记录目标 Web 版本与回退版本。
8. 更新器调用 `POST /api/components/agents-web/reload`，请求体为 `{ "version": "<version>" }`，请求头携带管理令牌。
9. 服务校验版本字符串符合 SemVer、目录位于 `releases/agents-web/` 下、目录存在 `index.html`，校验 `RELEASE.json` 的组件名与版本与请求一致，把内存中的 Web 根目录切换到目标目录，返回 `{ version, previousVersion }`。
10. 服务向 `GET /api/components/events` 的订阅者广播 `components-changed` 事件，并通过现有 WebSocket 通道通知已连接的 IDE 客户端，事件数据包含服务与 Web 版本。
11. 更新器提交注册表，`current` 指向新 Web 版本，`previous` 指向旧版本，清空 `pending`，任务状态写为 `succeeded`。
12. 更新器释放锁并退出，维护页显示新版本并提示刷新页面。

- `现状`：`webDist` 是模块加载时计算的常量（`app/packages/agent-service/src/index.ts:446`），实现 reload 时需要改为可变的当前 Web 根目录，并由资源处理函数在每次请求时读取。
- Web 更新与回滚都不重启服务进程，服务只替换内存中的 Web 根目录。
- 该方案选择内存指针切换，保留 `ARKCODE_WEB_DIR` 作为源码模式的覆盖，服务重启切换作为回退手段。

#### 失败恢复

- 下载、校验或暂存失败时，注册表保持原值，任务状态写为 `failed`，旧 Web 继续提供服务。
- reload 失败时，更新器以旧版本再次调用 reload，确认旧目录仍然可用，然后清空 `pending` 并把任务状态写为 `rolled-back`。
- reload 成功但注册表提交失败时，服务下一次启动按 `components.json` 的 `current` 解析 Web 根目录，回退到旧版本。
- 提交失败期间，服务内存中的 Web 根目录为新版本，注册表为旧版本；维护页显示待提交状态并允许重试提交。
- 服务启动时发现 `pending` 指向 Web 组件，按 `current` 解析 Web 根目录并清空 `pending`。

#### 回滚

- `arkcode rollback web [--to <version>]` 或 `POST /api/components/agents-web/rollback` 选择 `previous` 或指定版本，`previous` 为空且未指定版本时返回错误，指定版本必须存在于 `releases/agents-web/`。
- 回滚调用 reload 切换内存中的 Web 根目录，提交注册表，清空 `failed` 并广播事件。
- 回滚不重启服务，客户端按事件提示刷新页面。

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
4. 启动器解析 feed，选择大于当前 `latest`、稳定、平台与架构匹配、且 `requires.serviceApi` 包含可达服务 `provides.serviceApi` 的最新 IDE 版本；`--check` 在此输出结果并退出。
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

### 7.5 部分更新矩阵

| 场景 | 服务 | Web | IDE | 允许条件 | 结果与客户端动作 |
|---|---|---|---|---|---|
| 服务 PATCH，`serviceApi` 不变 | `0.5.0` → `0.5.1` | 不变 | 不变 | 目标 `provides` 属于已装 Web 与在线 IDE 的 `requires` | 服务重启，Web 与 IDE 重连，页面无需刷新 |
| 服务 MINOR 兼容，`serviceApi` 不变 | `0.5.1` → `0.6.0` | 不变 | 不变 | 同上 | 同上 |
| 服务 MINOR 破坏，api 1 → 2 | `0.6.0` → `0.7.0` | 已装 Web 支持 `[1, 2]` | 在线 IDE 支持 `[1, 2]` | 已装 Web 与在线 IDE 都满足 | 服务重启，Web 刷新，IDE 重连 |
| Web PATCH 或 MINOR | 不变 | `0.5.0` → `0.5.1` | 不变 | 候选 `requires` 含运行中 `serviceApi` | reload，广播事件，页面刷新 |
| IDE PATCH 或 MINOR | 不变 | 不变 | `0.5.0` → `0.5.1` | 候选 `requires` 含可达 `serviceApi` | IDE 重启，会话保留 |
| 协调破坏性变更 | 最后更新 | 先更新 | 先更新 | 按 7.6 的顺序 | 见 7.6 |
| 不兼容的 Web 更新 | 不变 | 候选要求 api 2 | 不变 | 服务提供 api 1 | 拒绝更新并提示先更新服务 |
| 不兼容的服务更新 | 候选提供 api 2 | 已装 Web 只支持 `[1]` | 不变 | 条件不满足 | 拒绝更新并提示先更新 Web |
| 不兼容的服务更新 | 候选提供 api 2 | 已装 Web 支持 `[1, 2]` | 在线 IDE 只支持 `[1]` | 条件不满足 | 拒绝更新并列出在线 IDE |

### 7.6 协调破坏性变更的顺序

1. 发布同时支持 `[1, 2]` 的 Web 版本，更新 Web 并确认页面正常。
2. 发布同时支持 `[1, 2]` 的 IDE 版本，更新 IDE 并确认客户端重新连接。
3. 发布 `provides.serviceApi = 2` 的服务版本，更新服务并确认健康检查与兼容性检查通过。
4. 观察一个 MINOR 周期，确认在线 IDE 与已装 Web 都已升级。
5. 发布只支持 `[2]` 的 Web 与 IDE 版本，随后服务可以在下一个 MINOR 版本移除对 api 1 的兼容代码。

### 7.7 拒绝消息

| 场景 | 消息 |
|---|---|
| 服务更新被已装 Web 阻止 | `Agent service <target> provides serviceApi <n>, but installed agent web <version> requires serviceApi [<list>]. Update agent web first.` |
| 服务更新被在线 IDE 阻止 | `Agent service <target> provides serviceApi <n>, but connected Ark Code IDE <version> requires serviceApi [<list>]. Update the IDE first, or close those IDE windows.` |
| Web 更新被服务阻止 | `Agent web <target> requires serviceApi [<list>], but the running agent service provides serviceApi <n>. Update the agent service first.` |
| IDE 更新被服务阻止 | `Ark Code IDE <target> requires serviceApi [<list>], but the reachable agent service provides serviceApi <n>. Update the agent service first.` |
| 已有更新任务 | `Another Ark Code component update is running (job <id>, pid <pid>).` |
| 没有兼容候选 | `No stable <component> release newer than <version> is compatible with serviceApi <n>.` |
| 源码检出调用更新 | `Ark Code updates require an installed release.` |

- 消息使用英文，保持与服务现有错误文案一致（`app/packages/agent-service/src/pi-core.ts:177`）。
- 服务管理接口返回 `409` 与消息，CLI 以非零退出码结束并把消息写入标准错误。
- 维护页把消息显示在对应组件行，并附上日志路径。

## 8. 与现有系统的衔接

### 8.1 启动脚本

- `start-arkcode.cmd` 继续执行 `start latest`，`start-arkcode-backup.cmd` 继续执行 `start backup`（`start-arkcode.cmd:4`、`start-arkcode-backup.cmd:4`）。
- `start-arkcode-update.cmd` 继续执行 `restart latest`，负责停止当前实例并启动 `latest`（`start-arkcode-update.cmd:4`）。
- 启动脚本的命令保持 `start latest "%~dp0."` 形式，启动器传给 Electron 的参数保持为版本目录与工作区（`app/scripts/arkcode-dev/arkcode.mjs:1307`）。
- IDE 自举更新完成后由启动器直接启动新 `latest`，用户之后仍可使用启动脚本。
- 服务的启动、停止与更新由服务 CLI 负责，启动脚本不参与服务更新。

### 8.2 桌面启动器

- `app/scripts/arkcode-dev/arkcode.mjs` 的现有命令保留，新增 `update ide` 与 `--check`、`--to`、`--rollback` 选项。
- `finish` 在协调发布中把 `app/package.json`、`app/package-lock.json`、服务包与 Web 包的版本写到同一新版本。
- `finish` 生成的 IDE 快照增加 `RELEASE.json`，`version.json` 的现有字段保留（`app/scripts/arkcode-dev/arkcode.mjs:699`）。
- 启动器从版本目录的 `node_modules/electron` 解析 Electron；源码检出的目录联接快照沿用 `<ide-root>/app/node_modules/electron/cli.js`。
- `versions/running.json` 的记录增加 `arguments` 与 `serviceUrl`，用于失败后按原参数重启（`app/scripts/arkcode-dev/arkcode.mjs:1324`）。

### 8.3 `finish` 的职责

- `现状`：`finish` 读取 `app/package.json`，递增版本，构建 Theia 工作区，轮换角色，提交并推送（`app/scripts/arkcode-dev/arkcode.mjs:861`、`AGENTS.md:150`）。
- `提案`：`finish` 以各组件当前版本的最大值为基数计算新版本，写入各包的版本字段，构建 IDE 快照，并在需要时构建服务与 Web 产物。
- `提案`：`finish` 默认只提交与推送；带 `--publish` 时创建各组件的 tag 与 GitHub Release。
- `提案`：`release` 默认构建并发布目标组件，`--no-publish` 只构建。
- `提案`：`finish` 与 IDE 更新共用 `<ide-root>/versions/update.lock`，避免同时修改 `versions/index.json`。
- `finish` 推送失败时仍以非零码退出，保留本地提交，与现有行为一致（`app/scripts/arkcode-dev/arkcode.mjs:552`）。

### 8.4 维护界面

- `现状`：维护页只有一组 “Ark Code release” 信息，操作按钮按 `release.installedRelease` 显示（`app/packages/agents-web/src/components/Settings.tsx:608`）。
- `提案`：维护页按组件显示信息行，分别为 agent service、agent web 与在线 IDE 客户端。
- `提案`：服务行显示版本、`serviceApi`、上一版本、兼容性与操作按钮，操作按钮包括以下动作（检查更新、更新、回滚、查看日志）。
- `提案`：Web 行显示版本、支持的 `serviceApi`、兼容性与操作按钮，操作按钮包括以下动作（检查更新、更新、回滚）。
- `提案`：IDE 行显示在线客户端版本、最后活动时间、兼容性与提示，更新操作位于 IDE 内。
- `提案`：维护页订阅 `GET /api/components/events`，收到 `components-changed` 后刷新组件数据。
- `提案`：事件流失败或疑似被缓冲时，维护页每 5 秒轮询 `GET /api/components` 作为回退。
- `现状`：源码检出没有 `RELEASE.json`，`installedRelease` 为 false，更新与回滚返回 409（`app/packages/agent-service/src/pi-core.ts:123`、`app/packages/agent-service/src/pi-core.ts:177`）。
- `提案`：源码检出继续显示版本行，更新与回滚按钮保持隐藏或禁用，`/api/components` 返回空注册表。

### 8.5 接口与客户端

- `提案`：`GET /api/health` 增加 `serviceApi` 与 `webVersion`，保留 `status`、`version`、`home`；`webVersion` 取自内存中的 Web 根目录。
- `提案`：`GET /api/components` 返回注册表、可用版本、在线 IDE 客户端与最近任务。
- `提案`：`GET /api/components/events` 使用 `text/event-stream`，响应头包含 `Cache-Control: no-cache` 与 `X-Accel-Buffering: no`，事件名为 `components-changed` 与 `job-changed`，并使用与维护页相同的会话认证。
- `提案`：`POST /api/components/agent-service/shutdown` 只接受来自回环地址的管理令牌，请求服务优雅退出，供更新器在切换前调用。
- `提案`：`GET /api/settings/release` 保留现有字段，`version` 取自运行中的服务，`previousVersion` 与 `rollbackAvailable` 由注册表派生，`commands` 由当前 prefix 生成（`app/packages/agent-service/src/index.ts:179`）。
- `提案`：IDE 探测请求携带 `X-ArkCode-Client-Id`、`X-ArkCode-Client-Version` 与 `X-ArkCode-Requires-Service-Api` 三个请求头，`Client-Id` 由 IDE 生成并持久化，`Requires-Service-Api` 的值为 JSON 数组字符串，服务记录最近 60 秒的客户端（`app/packages/agents/src/backend/agent-service/connection.ts:377`）。
- `提案`：IDE 在 `health.serviceApi` 不在自身支持范围时进入 `incompatible` 状态，Agents 视图显示阻塞提示，并显示服务版本与 IDE 版本。
- `现状`：`AgentServicePhase` 只有 `unknown`、`stopped`、`unreachable`、`unauthorized`、`connected`（`app/packages/agents/src/common/agent-service-api.ts:15`）。

### 8.6 管理通道

- `提案`：已安装模式的服务启动时生成 `<prefix>/run/control.token`，文件权限为 `0600`，每次服务启动重新生成。
- `提案`：`/api/components/*` 的读操作、update 与 rollback 接受已认证的维护页会话，会话可以来自服务监听的任意地址；这些操作也接受回环地址上的管理令牌。
- `提案`：reload、shutdown 与其他仅令牌控制的路由只接受来自回环地址的管理令牌。
- `提案`：0.5.0 使用文件令牌；命名管道作为后续版本的控制通道选项，推迟实施。
- 浏览器不读取管理令牌；维护页的写操作由服务进程校验会话后执行，更新器仍使用令牌调用 reload 与 shutdown。
- 服务的监听地址由 `listen.host` 控制，默认只监听 `127.0.0.1`；把服务暴露到其他地址时，维护页的会话认证与 TLS 配置共同决定访问边界。
- 源码检出模式下管理令牌不存在，管理接口只返回源码模式信息。

### 8.7 源码检出与向后兼容

- `提案`：仓库内的 `app/bin/arkcode.mjs`、`app/scripts/arkcode-dev/arkcode.mjs` 与现有启动脚本继续可用，源码检出不需要创建 prefix 或 `components.json`。
- 服务在源码检出模式下从 `app/packages/agent-service/dist/index.js` 启动，Web 从 `app/lib/agents-web` 或 `ARKCODE_WEB_DIR` 解析，与当前行为一致（`app/bin/arkcode.mjs:25`、`app/packages/agent-service/src/index.ts:446`）。
- 源码检出模式的 `/api/health` 仍返回 `serviceApi` 与 `version`，`installedRelease` 为 false，更新与回滚返回 `409`。
- 源码检出模式下 IDE 视为支持当前服务的 `serviceApi`，不执行 manifest 兼容性检查。
- 已安装模式与源码检出模式共用同一套接口、同一套 manifest 校验与同一套维护页布局，差异只在注册表是否存在与更新按钮是否可用。
- 迁移后的首个安装版本为 `0.5.0`，旧 `0.4.1` 快照在首次发布后成为 `backup`，更早的快照按现有规则进入 `versions/archive`。

## 9. 迁移步骤

1. 版本改号：把 `app/package.json`、`app/packages/agent-service/package.json`、`app/packages/agents-web/package.json` 的版本改为 `0.5.0`，并同步 `package-lock.json` 的对应条目。
2. 服务接口常量：在服务代码中新增 `SERVICE_API = 1`，在 `/api/health` 返回 `serviceApi` 与 `webVersion`，版本信息在源码检出模式下仍可读取。
3. 清单生成：为服务、Web 与 IDE 的构建增加 `RELEASE.json` 生成步骤，字段遵循第 4 节，构建时校验版本与平台。
4. 服务 prefix 与引导命令：新增 `app/bin/platform.mjs`，把 `app/bin/arkcode.mjs` 扩展为稳定引导命令，引导命令通过 `./platform.mjs` 导入辅助逻辑，支持从 `components.json` 解析当前服务版本，并保留源码检出回退。
5. 安装记录：`arkcode install` 把 `app/bin/arkcode.mjs` 与 `app/bin/platform.mjs` 复制到 `<prefix>/bin/`，并写入 `<ARKCODE_HOME>/install.json`。
6. 注册表：实现 `components.json` 的读写、原子写入、`update.lock`、任务记录与 `pending` 事务。
7. Web 根目录切换：服务启动时从注册表解析 Web 目录，新增 `POST /api/components/agents-web/reload`，保留 `ARKCODE_WEB_DIR` 作为源码覆盖（`app/packages/agent-service/src/index.ts:446`）。
8. 组件接口：新增的组件路由包括 `/api/components`、`/api/components/events`、`/api/components/jobs/:jobId` 与各组件的 update、rollback 路由，`/api/settings/release` 改为读取注册表。
9. 更新器：实现 `arkcode __update` 内部命令、feed 解析、SHA256 校验、暂存、验证、切换、健康检查与失败恢复。
10. 发布构建：新增服务与 Web 的产物构建脚本、归档打包与 `SHA256SUMS` 生成；IDE 产物是自包含的，包含运行所需内容（`lib/`、`package.json`、`plugins/`）与生产 `node_modules`（含固定的 Electron），以及 `RELEASE.json`。
11. IDE 启动器：新增 `update ide` 命令、`RELEASE.json` 校验、Electron 解析回退、`running.json` 参数记录与 `versions/update.lock`。
12. IDE 菜单：新增更新命令与进度通知，经 Theia backend 派生启动器。
13. 维护界面：把维护页改为按组件显示信息行，接入组件接口与事件流，源码检出保持现有提示。
14. 发布流程：修订 `finish` 的同号规则，新增 `release <component>`（默认发布，支持 `--no-publish`）与 `finish --publish`，新增按 tag 前缀触发的 GitHub workflow。
15. 规范与文档：修订 `AGENTS.md` 中关于 tag 与 GitHub Release 的条目，补充组件版本规范、更新命令与最小测试范围等内容。
16. 开发记录：按 `devlog/README.md` 记录拆分基线、策略变更、验证结果与遗留事项等内容。

## 10. 验收与最小测试

| 用例 | 准备 | 操作 | 预期 |
|---|---|---|---|
| 产物构建 | 各包版本为 `0.5.0` | 构建服务、Web、IDE 归档 | 各组件的 `RELEASE.json` 字段正确，`SHA256SUMS` 与归档字节一致 |
| 服务更新 | 本地 feed 含服务 `0.5.0` 与 `0.5.1`，两者的 `serviceApi` 都为 1 | `arkcode update service --to 0.5.1` | 注册表 `current` 为 `0.5.1`、`previous` 为 `0.5.0`，健康检查返回 `0.5.1` |
| 服务回滚 | 同上，服务已为 `0.5.1` | `arkcode rollback service` | 服务回到 `0.5.0`，注册表角色互换，数据目录不变 |
| Web 更新 | 服务运行中，feed 含 Web `0.5.0` 与 `0.5.1` | `arkcode update web --to 0.5.1` | 服务 pid 不变，收到 `components-changed`，页面刷新后资源哈希变化 |
| IDE 更新 | IDE 运行中，feed 含 IDE `0.5.0` 与 `0.5.1` | `arkcode.mjs update ide --to 0.5.1` | 旧实例停止，`latest` 为 `0.5.1`，新实例出现 ready 标记，会话仍在服务侧 |
| 拒绝 Web 更新 | 服务 `serviceApi` 为 1，feed 的 Web `0.7.0` 要求 `[2]` | `arkcode update web --to 0.7.0` | 退出码非零，消息说明需要先更新服务，注册表不变 |
| 拒绝服务更新 | 已装 Web 只支持 `[1]`，feed 的服务 `0.7.0` 提供 2 | `arkcode update service --to 0.7.0` | 退出码非零，消息列出 Web 版本，服务继续运行 |
| 部分更新 | 服务 `0.5.0`，Web 与 IDE `0.5.0` | 只更新服务到 `0.5.1` | Web 与 IDE 版本不变，客户端重连后继续工作 |
| 源码检出 | 无 prefix，无 `components.json` | 打开维护页并调用更新 | `installedRelease` 为 false，版本行可见，更新与回滚返回 409 |
| 启动恢复 | 手工写入指向不存在目录的 `pending`，`current` 可用 | 启动服务 | 服务按 `current` 启动，`pending` 被清空 |
| 启动回退 | `pending` 的 `rollbackPath` 可用，`current` 不可用 | 启动服务 | 服务按 `rollbackPath` 启动，`pending.targetVersion` 写入 `failed`，`pending` 清空 |

- 每个更新状态只启动一次服务，回滚复用同一实例。
- IDE 更新只为新版本启动一次，失败恢复的启动单独记录。
- 测试使用 `data/test_workspace` 作为工作区，更新 feed 使用本地目录，不访问 GitHub。
- 测试实例完成后停止，保留一份更新日志作为验证材料。

## 11. 风险与决策记录

| 事项 | 影响 | 处理建议 | 状态 |
|---|---|---|---|
| Windows 默认 prefix 的写权限 | 使用机器级 prefix 时需要管理员权限 | 采用 `%LOCALAPPDATA%\ArkCode` 作为默认，更新器无需提升权限；`%PROGRAMDATA%\ArkCode` 只通过显式 `ARKCODE_INSTALL_PREFIX` 或后续安装器启用 | 已定 |
| IDE 归档体积 | 自带 `node_modules`（含 Electron）与 `plugins` 会使归档达到数百 MB | 采用自包含归档；体积增加作为接受的代价，构建与下载耗时记入发布检查 | 已定 |
| 组件发布的默认行为 | `release` 可能误发布，`finish` 可能漏发布 | `release` 默认构建并发布，`--no-publish` 只构建；`finish` 默认只提交与推送，`--publish` 显式发布 | 已定 |
| Windows 更新器的进程树 | 服务停止可能连带结束更新器 | 更新器以独立进程组分离启动并校验不在服务进程树内；服务停止保留 `taskkill /T`，更新器存活 | 已定 |
| 管理令牌的安全边界 | 同一用户可读取 `<prefix>/run/control.token` | 使用权限 `0600` 的文件令牌，每次服务启动重新生成，只用于回环控制路由；命名管道推迟到后续版本 | 已定 |
| GitHub 发布策略变更 | 现行规范禁止 tag 与 Release | 策略已批准：组件发布创建以组件前缀（`service-`、`web-`、`ide-`）加版本号命名的 tag 与 GitHub Release，并附带 `SHA256SUMS`；`AGENTS.md` 修订随实现进行，列入迁移步骤 15 | 已定 |
| 协调发布与独立版本冲突 | 独立发布过的组件可能在 `finish` 时被降级 | `finish` 以最高版本为基数并拒绝降级 | 已定 |
| 服务启动恢复 | `pending` 指向不可用版本 | 启动时先按 `current` 启动并做 30 秒健康检查；失败时原子切换 `pending.rollbackPath`，记录 `pending.targetVersion` 到 `failed` 并清空 `pending`；两者都失败时保留 `pending` 与日志 | 已定 |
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
- 增加管理令牌与 `/api/components/agent-service/shutdown`，并为 IDE 增加 `versions/update.lock`，用于更新器与服务之间的控制。
- IDE 更新在服务或 Web 更新进行中时等待，避免在服务重启期间切换 IDE。
- 注册表增加 `failed` 字段与任务记录。
- 锁的过期时间设为 2 小时。
- 组件事件流增加 `job-changed` 事件，供维护页显示任务进度。

## 12. 参考 pi-ark 的机制与差异

| 机制 | pi-ark 0.1.22-dev.5 | Ark Code 方案 | 差异原因 |
|---|---|---|---|
| 发布状态 | `<prefix>/releases/<version>` 加 `current` 与 `previous`（`research/pi-ark-0.1.22-dev.5/scripts/platform.mjs:102`） | `<prefix>/components.json` 记录各组件指针 | 需要按组件独立更新 |
| 指针表达 | POSIX 符号链接，Windows `release-state.json`（`research/pi-ark-0.1.22-dev.5/scripts/platform.mjs:79`） | 所有平台统一 JSON 注册表 | 避免 Windows 符号链接权限与多组件指针分散 |
| 待提交事务 | `pending-release.json`（`research/pi-ark-0.1.22-dev.5/scripts/platform.mjs:107`） | `components.json` 的 `pending` 对象 | 同一注册表承载多个组件 |
| 预检 | `verifyRelease` 检查清单、必需文件与原生模块（`research/pi-ark-0.1.22-dev.5/scripts/pi-ark.mjs:142`） | 同样的检查，增加归档 SHA256 | 下载通道之外的完整性校验 |
| 下载与切换 | 下载、解压、`stageRelease`、`switchRelease`、重启（`research/pi-ark-0.1.22-dev.5/scripts/pi-ark.mjs:457`） | 下载、校验、暂存、写 `pending`、停止、启动、健康检查、提交 | 事务边界覆盖停止与启动 |
| 启动监督 | 常驻 supervisor 按 `current` 启动子进程（`research/pi-ark-0.1.22-dev.5/scripts/pi-ark.mjs:411`） | 稳定引导命令加更新器，按需启动服务 | Ark Code 不引入常驻监督进程 |
| 健康检查 | 30 次、每次 1 秒、目标 `/api/health`（`research/pi-ark-0.1.22-dev.5/scripts/pi-ark.mjs:390`） | 30 秒轮询，额外校验版本与 `serviceApi` | 组件版本需要参与判定 |
| 稳定入口 | `<prefix>/bin/<cli>.mjs` 注入环境并加载 `current`（`research/pi-ark-0.1.22-dev.5/scripts/install-release.mjs:116`） | `<prefix>/bin/arkcode.mjs` 与同目录的 `platform.mjs` | 保留同一思路，增加组件命令 |
| 发布通道 | GitHub Releases、tag `v<version>`、多平台产物（`research/pi-ark-0.1.22-dev.5/.github/workflows/release.yml:141`） | 每个组件一个 tag 与 Release，标签带组件前缀 | 组件独立发布 |
| 完整性 | 没有 SHA256，依赖 HTTPS 与清单自检 | 归档 SHA256 加清单与原生模块检查；分离签名为后续项 | 组件来自多个发布单元 |
| Web 位置 | Web 产物在服务发布目录内，随服务一起切换（`research/pi-ark-0.1.22-dev.5/scripts/build-release.mjs:44`） | Web 独立发布，服务 reload 切换目录 | Web 需要独立更新 |
| 数据目录 | 发布目录与数据目录分离（`research/pi-ark-0.1.22-dev.5/docs/architecture.md:1066`） | 同样的分离，数据目录保持 `ARKCODE_HOME` | 保持升级与回滚的数据安全 |
| 平台分支 | 平台模块集中处理路径、解压与健康检查等逻辑（`research/pi-ark-0.1.22-dev.5/scripts/platform.mjs`） | 同一思路，注册表统一为 JSON | 减少平台差异 |
| 开发版本 | `<next-version>-dev.<iteration>` 与稳定版共用流程（`research/pi-ark-0.1.22-dev.5/docs/architecture.md:756`） | 组件版本独立，开发版使用 prerelease 后缀 | 与现有 `finish` 流程衔接 |
