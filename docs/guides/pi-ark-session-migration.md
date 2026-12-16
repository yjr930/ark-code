# Pi-Ark 历史会话迁移手册（单工作区）

本文说明把 Pi-Ark 在单个工作区中的历史会话迁移到 Ark Code 的操作流程。
迁移对象是工作区内的数据（会话文件、会话元数据、subagent 委派记录、附件与工作区笔记本）。

## 文档用途与适用范围

本文的目标读者是需要保留 Pi-Ark 历史记录的操作者。

迁移范围是工作区本地数据，包含以下类别：

- 会话文件：`<workspace>/.pi-ark/sessions/*.jsonl`。
- 会话元数据：`<workspace>/.pi-ark/sessions-meta.json`。
- subagent 委派记录：`<workspace>/.pi-ark/subagent-runs/<runId>.json`。
- 附件：`<workspace>/.pi-ark/attachments/<sessionId>/`。
- 工作区笔记本：`<workspace>/.pi-ark/notebook.md`。当前 Ark Code 不读取 `<workspace>/.arkcode/agents/notebook.md`，工作区记忆保存在 `<ARKCODE_HOME>/memory/<workspaceMemoryStoreId>.json`，旧记录中的 `notebook` 类型条目由 `workspace-memory.ts` 转换为 Memory 条目。
- 工作区技能：`<workspace>/.pi-ark/skills/`。

全局的 pi-agent 文件不属于本文的迁移步骤。

服务启动时，`app/packages/agent-service/src/config.ts` 中的 `ensurePiArkAgentState` 只在以下条件同时满足时复制全局文件：`ARKCODE_MIGRATE_AGENT_DIR` 或 `PI_CODING_AGENT_DIR` 已设置（通常指向 Pi-Ark 的 `pi-agent` 目录）；源目录与目标目录不同；目标目录下的 `.arkcode-migration.json` 不存在。
目标目录为 `<ARKCODE_HOME>/pi-agent`，可以用 `ARKCODE_AGENT_DIR` 覆盖。
复制范围包含以下文件（`auth.json`、`settings.json`、`models.json` 与 `models-store.json`）。
执行之后写入 `.arkcode-migration.json`，之后的启动不再执行这次复制。
Ark Code 服务启动时在 `app/packages/agent-service/src/index.ts` 中把 `PI_CODING_AGENT_DIR` 设为 `<ARKCODE_HOME>/pi-agent`，因此默认启动不满足复制条件。
服务启动还会执行 `migrateLegacyDesktopData`，每次启动都把旧版的 `credentials.json`、`settings.json` 与偏好迁移到 pi 目录与 `config.json`，该步骤不带标记文件。
桌面端的 `app/packages/agents/src/electron-main/agents-migration.ts` 还负责把旧 Electron 设置中的加密凭据解密并写入 `<ARKCODE_HOME>/settings.json` 与 `<ARKCODE_HOME>/credentials.json`。
以下文件（`mcp.json`、`mcp-auth.json`、`provider-instances.json`、`provider-model-cache.json`、`provider-plugins/`、`secrets/` 与 `trust.json`）不在复制范围内。
需要全局数据时，操作者单独复制这些文件。

本文适用于 Pi-Ark 与 Ark Code 安装在同一操作系统的场景。
迁移开始之前需要停止 Ark Code 服务。
工作区路径保持不变时，迁移步骤最少。
工作区路径发生变化时，还需要处理会话头部的 `cwd` 与消息文本中的附件绝对路径，见「工作区路径变化时的改写」。

## 结论摘要

正确的迁移把工作区数据（会话文件、委派记录、会话元数据与附件）一起复制到 `<workspace>/.arkcode/agents/`，然后重启 Ark Code 服务。

`.arkcode/agents/subagent-runs/` 下的委派记录决定 subagent 会话是否出现在会话列表中。
委派记录的 `tasks[].sessionId` 与某个会话文件的头部 `id` 相同时，Ark Code 把该会话识别为 subagent 会话，界面把它从会话列表中隐藏。
会话文件中的 `pi-ark.subagent-origin` 自定义条目不参与列表过滤。
最新委派任务带有 `deleted: true` 时，该会话重新出现在会话列表中。

只复制 `sessions` 目录会让全部 subagent 会话出现在列表中，这是迁移中容易出现的错误。
「已知问题：subagent 会话全部出现在会话列表」给出代码路径与纠正方式。

迁移完成之后重启 Ark Code 服务，新的委派记录才会生效。

## 数据布局与格式对照

Pi-Ark 与 Ark Code 的可迁移数据都位于工作区目录下，两者的子目录结构一一对应。

| 数据类别 | Pi-Ark 路径 | Ark Code 路径 | 格式 | 迁移动作 |
| --- | --- | --- | --- | --- |
| 会话文件 | `<workspace>/.pi-ark/sessions/*.jsonl` | `<workspace>/.arkcode/agents/sessions/*.jsonl` | session JSONL，`version` 为 3 | 复制全部文件，包含 subagent 会话文件 |
| 会话元数据 | `<workspace>/.pi-ark/sessions-meta.json` | `<workspace>/.arkcode/agents/sessions-meta.json` | `version` 为 2 的 JSON | 合并，保留目标已有条目 |
| subagent 委派记录 | `<workspace>/.pi-ark/subagent-runs/<runId>.json` | `<workspace>/.arkcode/agents/subagent-runs/<runId>.json` | `version` 为 1 的 JSON | 复制全部合法记录 |
| 附件 | `<workspace>/.pi-ark/attachments/<sessionId>/` | `<workspace>/.arkcode/agents/attachments/<sessionId>/` | 原始文件 | 按会话目录复制 |
| 工作区笔记本 | `<workspace>/.pi-ark/notebook.md` | `<workspace>/.arkcode/agents/notebook.md` | Markdown 文本 | 当前 Ark Code 不读取目标文件，保留该文件不会影响会话与记忆 |
| 工作区技能 | `<workspace>/.pi-ark/skills/` | `<workspace>/.arkcode/agents/skills/` | 技能目录 | 按需复制 |
| 全局 agent 文件 | Pi-Ark 的数据目录中的 `pi-agent/` | `<ARKCODE_HOME>/pi-agent/` | JSON | 按「文档用途与适用范围」的条件处理 |

Pi-Ark 与 Ark Code 的会话文件使用同一个 SDK 的 `SessionManager`。
会话文件头部的字段（`type`、`version`、`id`、`timestamp`、`cwd`）在两侧相同。

委派记录中的可选字段（`preset`、`task.configuration`、`task.tier`）在较旧的 Pi-Ark 记录中可能缺失，Ark Code 读取时按缺省值处理。

自定义条目的名称保持 `pi-ark.` 前缀，涉及的条目（`pi-ark.steering`、`pi-ark.rollback`、`pi-ark.compaction-timing` 与 `pi-ark.subagent-origin`）继续有效。

自定义条目与记录字段中，需要改写的只有工作区链接。
工作区路径变化时，还需要处理会话头部的 `cwd` 与消息文本中的附件路径。
以下字段（`parentLink`、`tasks[].sessionLink`、`tasks[].references[].link` 与 `resultLink`）包含工作区链接，会话正文也会出现同类链接。
两侧的链接判定逻辑位于 `app/packages/agent-service/src/internal-links.ts`，它接受 `agent://` 与 `pi-ark://` 前缀，工作区片段必须是 Ark Code 的工作区 id。

## 迁移前准备

### 停止 Ark Code 服务

`app/packages/agent-service/src/subagent-store.ts` 中的 `SubagentStore.load` 按工作区路径缓存委派记录，缓存保存在进程内存中。
该类没有重新载入的接口，服务运行期间新增的委派记录只在重启之后进入缓存。
迁移之前停止服务，迁移完成之后启动服务，缓存会在启动时重新构建。

安装版执行 `arkcode stop`。
该命令只处理 `arkcode start` 启动的服务，服务记录位于 `<ARKCODE_HOME>/run/arkcode.json`。
开发启动器启动的实例由启动器管理，关闭该窗口，或者执行 `node app/scripts/arkcode-dev/arkcode.mjs stop <name|pid>`。已安装 IDE 通过关闭窗口退出。
停止之后，安装版用 `arkcode status` 查看服务状态，开发版用 `node app/scripts/arkcode-dev/arkcode.mjs list` 查看实例状态。

### 关闭 Pi-Ark

Pi-Ark 关闭之后，工作区下的 `.pi-ark` 目录停止变化，复制得到的会话文件都是完整文件。

### 备份目标目录

把 `<workspace>/.arkcode/agents` 复制到工作区之外的位置，保留迁移之前的副本。
迁移脚本不删除文件；目标已有的 `sessions-meta.json` 会在保留已有条目的前提下重写整份文件。

```sh
WS="D:/workspace/arkcode"
cp -a "$WS/.arkcode/agents" "D:/workspace/backup/agents-20260101"
```

PowerShell 用 `Copy-Item -Recurse` 完成同样的复制。

### 盘点数量

迁移之前记录两侧的数量，迁移之后按同一命令比对。

```sh
WS="D:/workspace/arkcode"
find "$WS/.pi-ark/sessions" -name '*.jsonl' | wc -l
find "$WS/.arkcode/agents/sessions" -name '*.jsonl' | wc -l
find "$WS/.pi-ark/subagent-runs" -name '*.json' | wc -l
find "$WS/.arkcode/agents/subagent-runs" -name '*.json' | wc -l
```

### 决定工作区路径

工作区路径保持不变时，会话头部的 `cwd` 与消息文本中的附件绝对路径继续有效。
消息文本中的附件记录从空行开始，随后是 `Attached files:`，再后面每行是 `- <name>: <path>`。
保留原工作区路径并且保留 `.pi-ark` 目录时，这些历史路径仍然指向存在的文件。

工作区路径发生变化时，会话头部的 `cwd` 决定会话是否出现在列表中，见 `app/packages/agent-service/src/session-list.ts` 中的 `cwdMatches`。
消息文本中的附件绝对路径需要另行改写。
附录 A 的 `--cwd` 只改写新复制会话的头部，已经复制到目标的会话保持原样。
完整步骤见「工作区路径变化时的改写」。

### 生成工作区 id 映射

Pi-Ark 的工作区登记在数据目录的 `config.json` 中，`workspaces[]` 条目的字段（`id`、`name`、`path`）用于匹配与显示。
匹配时使用 `path`；映射的键是 `id`；`name` 只用于显示。
Pi-Ark 在 `app/install.json` 中记录 `dataDir`，该目录与 `app` 同级。
Windows 默认安装的数据目录是 `%LOCALAPPDATA%\Pi-Ark\data`，`C:/Applications/Pi-Ark/data` 是便携安装的路径。
从源码启动并且没有设置 `PI_ARK_HOME` 时，数据目录是 `~/.pi-ark`。
Pi-Ark 的设置页显示数据目录的实际路径。

Ark Code 的工作区登记在 `<ARKCODE_HOME>/config.json` 中，`<ARKCODE_HOME>` 默认为用户主目录下的 `.arkcode`。
Ark Code 的工作区 id 由路径推导，实现在 `app/packages/agent-service/src/workspaces.ts` 的 `workspaceIdFor` 中。
该函数在 Windows 上先把绝对路径转为小写，再用不同的 FNV-1a 初始值分别计算同一个字符串，把得到的哈希值拼在 `w` 之后。
实际 id 形如 `wb507b1ef08b63ff9`。

按路径匹配 Pi-Ark 与 Ark Code 的配置，即可得到映射表。
下面的脚本读取 Pi-Ark 与 Ark Code 的 `config.json`，解析路径之后匹配工作区，输出映射 JSON。

```js
// workspace-id-map.mjs
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const [piArkConfigPath, arkConfigPath] = process.argv.slice(2);
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const key = (path) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

const piArk = await read(piArkConfigPath);
const ark = await read(arkConfigPath);
const arkByPath = new Map((ark.workspaces ?? []).map((workspace) => [key(workspace.path), workspace]));
const map = {};
const unmatched = [];
for (const workspace of piArk.workspaces ?? []) {
  const match = arkByPath.get(key(workspace.path));
  if (match) map[workspace.id] = match.id;
  else unmatched.push(workspace.path);
}
console.log(JSON.stringify(map, null, 2));
if (unmatched.length > 0) console.error(`Workspaces missing in Ark Code: ${unmatched.join(", ")}`);
```

用法：

```sh
node workspace-id-map.mjs "C:/Applications/Pi-Ark/data/config.json" "C:/Users/<user>/.arkcode/config.json" > map.json
```

输出示例：

```json
{
  "arkcode": "wb507b1ef08b63ff9",
  "assistant": "w355a5e3712715031"
}
```

未匹配的 Pi-Ark 工作区先在 Ark Code 中登记，再重新生成映射。
附录 A 的脚本通过 `--map-file` 读取上述 JSON，也可以通过重复的 `--map arkcode=wb507b1ef08b63ff9` 直接给出映射。

## 推荐迁移流程

以下步骤使用附录 A 的脚本。
示例假定仓库位于 `D:/workspace/arkcode`，脚本位于仓库根目录。

1. 停止 Ark Code 服务。
2. 关闭 Pi-Ark。
3. 备份 `.arkcode/agents`。
4. 用「生成工作区 id 映射」中的脚本生成 `map.json`。
5. 带 `--dry-run` 执行迁移脚本，检查报告。
6. 去掉 `--dry-run` 重新执行，写入数据。
7. 按「工作区技能」复制 `.pi-ark/skills`。
8. 启动 Ark Code 服务，按「验证」中的项目检查结果。

附录 A 的脚本不复制 `.pi-ark/skills`，也不复制全局 `pi-agent` 文件。

预演命令：

```sh
cd "D:/workspace/arkcode"
WS="D:/workspace/arkcode"

node migrate-pi-ark-sessions.mjs \
  --workspace "$WS" \
  --source "$WS/.pi-ark" \
  --target "$WS/.arkcode/agents" \
  --map-file "map.json" \
  --dry-run
```

省略 `--source` 与 `--target` 时分别使用 `<workspace>/.pi-ark` 与 `<workspace>/.arkcode/agents`。
工作区路径发生变化时追加 `--cwd "<new-workspace-path>"`，并阅读「工作区路径变化时的改写」。

预演输出与正式执行相同，区别在于不写文件。
报告先给出复制计数，再给出迁移之后目标状态的统计。

```
Sessions       copied <n>, skipped <n>, duplicate ids in source <n>
Subagent runs  copied <n>, skipped <n>, invalid <n>
Metadata       <n> session entries added, <n> groups added
Attachments    <n> files copied, <n> existing files skipped, <n> symlinks skipped, <n> session directories without a target session
Notebook       <action>

Target sessions on disk: <n>
  listed after the cwd filter:                                <n>
  subagent sessions, hidden from the session list:            <n>
  visible in the list, archived sessions included:            <n>
  newest run task marked deleted, session stays visible:      <n>
  sessions without any run record:                            <n>
  sessions whose header cwd differs from the workspace:       <n>
  run tasks whose session id is not in the listed sessions:   <n>

Unmapped workspace ids in links: <ids or none>
Warnings: <n>
```

检查要点：

- `Sessions copied` 与 `skipped` 之和等于源 `sessions` 目录的文件数量；重复执行时已存在的会话计入 `skipped`。
- `Subagent runs copied` 与 `skipped` 之和等于源 `subagent-runs` 目录中的 `.json` 文件数量；`invalid` 是 `skipped` 中格式不可用的部分，重复执行时已存在的记录也计入 `skipped`。
- `Metadata` 的条目数量通常小于会话数量，多数会话没有元数据记录。
- `subagent sessions` 大于零说明委派记录已经生效，界面会隐藏这些会话。
- `Target sessions on disk` 与 `listed after the cwd filter` 不相等时，差值是头部 `cwd` 与工作区不一致的会话。
- `run tasks whose session id is not in the listed sessions` 应为零，大于零说明委派记录指向的会话不在列表中。
- `Unmapped workspace ids in links` 应为空，出现旧 id 时补充 `--map` 之后重新执行。
- 退出码为 0 表示迁移完成，为 1 表示出现致命错误，或者目标存在损坏的委派记录与元数据。

正式执行：

```sh
node migrate-pi-ark-sessions.mjs \
  --workspace "$WS" \
  --source "$WS/.pi-ark" \
  --target "$WS/.arkcode/agents" \
  --map-file "map.json"
```

脚本可以重复执行。
重复执行时，会话文件与委派记录按 `id` 跳过，附件按文件跳过，元数据只补充缺失的条目。
部分迁移之后重新执行可以补齐缺失的委派记录，修复「subagent 会话全部可见」的现象。

## 工作区路径变化时的改写：头部 cwd 与消息路径

工作区路径变化时，需要改写会话头部的 `cwd` 与消息文本中的附件绝对路径。

`--cwd` 只改写迁移脚本本次复制的新会话。
目标已有的会话按头部 `id` 跳过，头部保持原样。
报告中的 `sessions whose header cwd differs from the workspace` 列出这些会话，脚本同时给出警告。
这些会话用下面的路径改写脚本就地处理，目标 `sessions` 目录中不含旧前缀的会话保持不动。

### 改写步骤

1. 停止 Ark Code 服务。
2. 备份 `<workspace>/.arkcode/agents`。
3. 执行 `rewrite-message-paths.mjs`，把旧工作区路径替换为新工作区路径；脚本同时改写头部 `cwd` 与消息文本。
4. 旧路径还以正斜杠形式出现时，用正斜杠写法再次执行脚本。
5. 执行附录 B 的校验脚本，确认 `sessions whose header cwd differs from the workspace` 为 0。
6. 带 `--dry-run` 执行附录 A 的迁移脚本，确认报告中的同一计数为 0。
7. 启动 Ark Code 服务。

```sh
WS="D:/workspace/new-location"
BACKUP="D:/workspace/backup/agents-20260101"

cp -a "$WS/.arkcode/agents" "$BACKUP"
node rewrite-message-paths.mjs "$WS/.arkcode/agents/sessions" "D:\workspace\arkcode" "D:\workspace\new-location"
node rewrite-message-paths.mjs "$WS/.arkcode/agents/sessions" "D:/workspace/arkcode" "D:/workspace/new-location"
node validate-pi-ark-sessions.mjs --workspace "$WS"
node migrate-pi-ark-sessions.mjs --workspace "$WS" --map-file "map.json" --cwd "$WS" --dry-run
```

脚本的参数依次是以下路径（会话目录、旧工作区路径、新工作区路径）。
迁移预演带上 `--cwd "$WS"`，本次复制的新会话也会写入新路径。
校验脚本与迁移预演的输出中，`sessions whose header cwd differs from the workspace` 应为 0。

### 路径改写脚本

用户消息里的附件记录形如：

```
Attached files:
- image.png: D:\workspace\arkcode\.pi-ark\attachments\01a1d653-113d-743f-a1e6-01eb0148278f\8bc6dc90-8146-4d04-a2f0-88df4a7b3803-image.png
```

脚本逐行解析会话 JSONL，再用 `JSON.stringify` 写回，每一行都会重新序列化。
文件中的所有字符串字段只要包含旧前缀都会被替换，会话头部 `cwd` 与消息文本都在改写范围内。
脚本直接改写会话文件，执行之前备份 `.arkcode/agents`。

```js
// rewrite-message-paths.mjs
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const [sessionDir, oldPrefix, newPrefix] = process.argv.slice(2);
if (!sessionDir || !oldPrefix || !newPrefix) throw new Error("Usage: node rewrite-message-paths.mjs <session-dir> <old-prefix> <new-prefix>");

const replace = (value) => {
  if (typeof value === "string") {
    const parts = value.split(oldPrefix);
    replacements += parts.length - 1;
    return parts.join(newPrefix);
  }
  if (Array.isArray(value)) return value.map(replace);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
  return value;
};

let replacements = 0;
for (const name of (await readdir(sessionDir)).filter((item) => item.endsWith(".jsonl"))) {
  const path = join(sessionDir, name);
  replacements = 0;
  const lines = (await readFile(path, "utf8")).split("\n");
  const output = lines.map((line) => {
    if (!line.trim()) return line;
    return JSON.stringify(replace(JSON.parse(line)));
  }).join("\n");
  if (replacements === 0) {
    console.log(`unchanged ${name}`);
    continue;
  }
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, output, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
  console.log(`rewritten ${name}: ${replacements} replacements`);
}
```

### 用法与核对

把脚本保存为 `rewrite-message-paths.mjs`，下面的命令在仓库根目录执行，或者写出脚本的实际路径。

```sh
node rewrite-message-paths.mjs "$WS/.arkcode/agents/sessions" "D:\workspace\arkcode" "D:\workspace\new-location"
```

参数按消息文本中的实际路径写法给出，Windows 路径使用反斜杠。
消息文本里还有正斜杠写法时，按同样方式再次执行脚本。
替换之后再次执行脚本用于核对；新路径不包含旧前缀时，输出 `unchanged` 表示旧前缀已经不存在。

## 手工迁移流程

脚本不适用时，可以按以下规则手工复制。
手工方式需要自己完成链接改写，出错概率高于脚本方式。

准备目录：

```sh
WS="D:/workspace/arkcode"
SRC="$WS/.pi-ark"
DST="$WS/.arkcode/agents"
mkdir -p "$DST/sessions" "$DST/subagent-runs" "$DST/attachments"
```

### 会话文件

```sh
cp -a "$SRC/sessions/." "$DST/sessions/"
```

复制 `sessions` 目录的全部内容，包含 subagent 会话文件。
按文件头筛选会漏掉 subagent 会话，父会话的 Subagents 面板列出任务，进入任务时得到新建的空会话。
Ark Code 按会话头部的 `id` 发现会话，文件名不参与发现。

### 委派记录

```sh
cp -a "$SRC/subagent-runs/." "$DST/subagent-runs/"
```

记录的文件名必须等于记录内的 `id` 加 `.json`。
记录的 `version` 必须为 1，`tasks` 必须为数组。
不满足条件的记录会让会话列表的请求失败，复制之前先把它们移到回收目录。

### 会话元数据

`sessions-meta.json` 的格式为 `version` 2，顶层字段是 `groups` 与 `sessions`。
合并规则如下：

- 保留目标已有的 `groups` 条目与 `sessions` 条目。
- 源 `groups` 按 `id` 合并，目标已有相同 `id` 时保留目标的名称。
- 源 `sessions` 条目只在以下条件满足时加入：对应的会话文件已经复制到目标，并且目标缺少该 `id`。
- 保留源条目的字段原样（`pinned`、`archived`、`groups`、`modelPreset`、`nameSource` 与自动化字段等）。

### 附件

```sh
cp -a "$SRC/attachments/." "$DST/attachments/"
```

附件按会话 id 分目录保存。
只在目标存在对应会话时复制该目录，目标附件目录只保留被引用的文件。

### 工作区笔记本

当前 Ark Code 不读取 `<workspace>/.arkcode/agents/notebook.md`，工作区记忆改为保存在 `<ARKCODE_HOME>/memory` 下，旧记录中的 `notebook` 类型条目由 `workspace-memory.ts` 转换为 Memory 条目。
附录脚本对 `notebook.md` 的复制与冲突处理仅用于保留旧文件，不作为会话迁移的必要步骤。

### 链接改写

会话文件与委派记录中包含工作区链接，需要按映射改写：

- `pi-ark://workspace/<旧 id>` 改为 `agent://workspace/<新 id>`。
- `agent://workspace/<旧 id>` 改为 `agent://workspace/<新 id>`。
- 未在映射中的 id 保持原样，并记录到报告里。

改写范围覆盖整个文件文本，包含委派记录的链接字段（`parentLink`、`tasks[].sessionLink`、`tasks[].references[].link`、`resultLink`）以及会话正文中的链接。
改写之后用 `grep` 确认旧 id 不再出现：

```sh
grep -rn "pi-ark://workspace/arkcode" "$DST/sessions" "$DST/subagent-runs"
grep -rn "agent://workspace/arkcode" "$DST/sessions" "$DST/subagent-runs"
```

### 工作区技能

把 `<workspace>/.pi-ark/skills/` 下的技能目录复制到 `<workspace>/.arkcode/agents/skills/`。
目录名与目录内的 `SKILL.md` 保持不变。
Ark Code 从 `.arkcode/agents/skills` 读取工作区技能，实现位于 `app/packages/agent-service/src/resource-loader.ts`。
附录 A 的脚本不复制这个目录。

## 已知问题：subagent 会话全部出现在会话列表

现象：迁移之后，Pi-Ark 中的 subagent 会话与普通会话一起出现在 Ark Code 的会话列表中。
界面本意是只显示顶层会话，subagent 会话通过父会话的 Subagents 面板进入。

### 代码路径

处理会话列表请求的代码位于 `app/packages/agent-service/src/agents.ts` 的 `list()`。
该方法同时读取以下内容（会话摘要、会话元数据、委派记录），然后为每条摘要附加字段 `subagentOrigin`：

```ts
return sessions.map((info) => ({ ...info, subagentOrigin: this.subagents.store.state(workspace, info.id).origin, pinned: metadata[info.id]?.pinned || false, archived: metadata[info.id]?.archived || false, groups: metadata[info.id]?.groups || [] })).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modified.getTime() - a.modified.getTime());
```

`app/packages/agent-service/src/subagent-store.ts` 的 `state()` 调用 `findTask()`。
`findTask()` 按 `createdAt` 倒序扫描工作区的全部委派记录，返回首个包含目标 `sessionId` 的任务。
任务的 `deleted` 为真时 `origin` 为空，该会话进入会话列表。
其他情况下 `origin` 记录以下字段（`runId`、`parentSessionId`、`parentLink`、`parentLeafEntryId`、`parentDeleted`、任务标题与任务状态）。

界面在 `app/packages/agents-web/src/components/SessionList.tsx` 中按 `!session.subagentOrigin` 过滤列表：

```tsx
const active = sessions.filter((session) => !session.archived && !session.subagentOrigin);
const archived = sessions.filter((session) => session.archived && !session.subagentOrigin);
```

带有 `origin` 的会话因此不进入列表。
这些会话通过父会话的 Subagents 面板进入，`agents.ts` 处理进入请求。

`agents.ts` 与 `subagents.ts` 在创建 subagent 会话时追加会话文件中的 `pi-ark.subagent-origin` 条目。
列表过滤不读取该条目，读取范围限于 `subagent-runs` 目录下的记录。

结论：只复制 `sessions` 目录时，`subagent-runs` 目录为空，全部会话的 `origin` 都为空，subagent 会话与顶层会话一起显示。

### 会话文件缺失时的行为

subagent 会话文件缺失，并且委派任务没有删除标记时，`agents.ts` 的 `getOrOpen()` 用 `SessionManager.create` 创建新会话，并追加 `pi-ark.subagent-origin` 与任务标题。
界面不报错，Subagents 面板继续列出该任务，进入该任务看到没有历史消息的新建会话。
要恢复历史消息，把正确的会话文件放回 `sessions` 目录，并保持头部 `id` 与任务的 `sessionId` 一致。

### 错误做法与纠正

| 错误做法 | 现象 | 纠正 |
| --- | --- | --- |
| 只复制 `sessions` 目录 | subagent 会话全部出现在列表，父会话的 Subagents 面板没有记录 | 复制 `subagent-runs` 下的全部记录，重启服务 |
| 按文件头筛选，只复制顶层会话 | subagent 会话文件缺失，Subagents 面板列出任务，进入任务得到新建的空会话 | 复制 `sessions` 下的全部文件 |
| 服务运行期间复制委派记录 | 列表没有变化，subagent 会话仍然可见 | 停止服务之后复制，或复制完成之后重启服务 |
| 委派记录放错目录 | 记录被忽略，subagent 会话全部可见 | 放入 `<workspace>/.arkcode/agents/subagent-runs/` |
| 委派记录格式损坏 | 会话列表的请求失败，界面报错 | 修正记录，或把损坏的记录移出目录 |
| 会话头部 `cwd` 与工作区不一致 | 会话不出现在列表，列表数量少于文件数量 | 按「工作区路径变化时的改写」就地改写头部 `cwd` 与消息路径 |
| 链接保留旧工作区 id | 进入父会话链接时提示 `The linked workspace is not open` 或 `The linked session does not exist` | 按映射改写链接 |
| 改动会话头部的 `id` | 委派记录的 `tasks[].sessionId` 找不到会话，原文件变成顶层会话，进入任务时出现新建的空会话 | 保持头部 `id` 与委派记录一致；文件名不参与发现 |
| 同一个 `id` 的会话文件重复出现 | 列表出现重复的会话 | 保留该 `id` 对应的文件，把多余文件移入回收目录 |
| 最新委派任务带有 `deleted: true` | 该 subagent 会话出现在列表中 | 这是预期行为；需要隐藏时重新委派任务 |

### 设计文档的过时描述

归档文档 `app/docs/archive/design/agents-migration.md` 中关于 `subagentOrigin` 来源的描述写的是会话中的 `arkcode.subagent-origin` 条目。
当前实现的来源是 `.arkcode/agents/subagent-runs/` 下的委派记录，条目名称是 `pi-ark.subagent-origin`。
排查列表问题时以本文与源码为准。

## 验证

### 文件级检查

迁移之后先比对数量与结构：

- `sessions` 目录的 `.jsonl` 文件数量等于 Pi-Ark 侧的合法会话文件数量。
- `subagent-runs` 目录的 `.json` 文件数量等于 Pi-Ark 侧合法记录的数量。
- 会话头部 `id` 没有重复。
- 委派记录中的 `tasks[].sessionId` 都能在可列出的会话中找到。
- 会话与委派记录中的工作区 id 都是 Ark Code 的格式。
- 头部 `cwd` 与工作区不一致的会话数量为零。

附录 B 的脚本输出上述检查结果，操作者把它与 Pi-Ark 侧的数量手工比对。
脚本没有 Pi-Ark 数据目录的参数，不能自动比对两侧数量。
脚本对工作区 id 只做格式检查，链接是否指向已登记工作区仍需人工确认。

### 校验脚本

附录 B 的脚本加载 `app/packages/agent-service/dist` 中的 `readSessionList` 与 `SubagentStore`，输出与服务一致的数量。
脚本位于仓库根目录时执行：

```sh
cd "D:/workspace/arkcode"
node validate-pi-ark-sessions.mjs --workspace "D:/workspace/arkcode"
```

脚本需要已构建的服务模块。
缺少 `app/packages/agent-service/dist` 时，先在 `app` 目录执行 `npm run build:agent-service`。
构建目录不在默认位置时，用 `--service-dir` 指定。

脚本读取以下内容（会话文件、会话元数据、委派记录）。
`SubagentStore.load` 会创建缺失的 `subagent-runs` 目录，并把 `queued` 与 `running` 状态的任务改为 `interrupted`，同时写回委派记录。
服务启动时执行同样的处理。
在服务停止的状态下执行校验脚本。

输出包含以下数量：

- `Session files`：`sessions` 目录中的文件数量。
- `Listed sessions`：通过 `cwd` 过滤并且可以列出的会话数量。
- `Subagent sessions`：最新委派任务没有删除标记的会话数量。
- `Visible in the list, archived included`：`Listed sessions` 减去 `Subagent sessions`。

正确迁移之后，`Visible in the list` 等于 `Listed sessions` 减去 `Subagent sessions`。
这个数值等于顶层会话数量加上最新委派任务带有删除标记的会话数量。
归档会话包含在 `Visible in the list` 中，界面把归档会话放在 Archived 分区。

以下计数（`Sessions whose header cwd differs from the workspace`、`Duplicate session ids`、`Session files without a valid header`）应为零。
`Run tasks whose session id has no session file` 与 `Run tasks whose session id is not in the listed sessions` 应为零，前者指向没有文件的会话，后者指向头部 `id` 或 `cwd` 不匹配的会话。

### 界面验收

在 Ark Code 中切换到目标工作区，按以下项目检查：

- 活动会话数量与 Archived 分区数量之和等于脚本输出的 `Visible in the list, archived included`。
- 选中父会话，Subagents 面板列出委派记录中的任务与状态。
- 从 Subagents 面板进入 subagent 会话，会话内容可以查看，会话列表同时保持隐藏状态。
- 从 subagent 会话的引用链接进入父会话的原始消息。
- 置顶状态与归档状态在两侧一致，分组归属也一致。
- 在迁移后的会话中发送新的消息，刷新之后消息仍然存在，会话文件追加对应的记录。
- 如果 Pi-Ark 关闭时有任务处于运行状态，迁移之后该任务显示为 `interrupted`，这是预期行为。

## 回滚

迁移结果不符合预期时，按以下步骤恢复到迁移之前的状态。

1. 停止 Ark Code 服务。
2. 把 `<workspace>/.arkcode/agents` 移动到回收目录。
3. 把迁移之前的备份复制回 `<workspace>/.arkcode/agents`。
4. 启动 Ark Code 服务。

```sh
WS="D:/workspace/arkcode"
STAMP="20260101-120000"
mkdir -p "$WS/.recycle_bin/$STAMP"
mv "$WS/.arkcode/agents" "$WS/.recycle_bin/$STAMP/agents"
cp -a "D:/workspace/backup/agents-20260101" "$WS/.arkcode/agents"
```

服务启动时会重新建立缺失的目录。
回滚使用移动与复制操作。
操作者按需处理回收目录中的内容。

## 排错表

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 全部 subagent 会话出现在列表 | 缺少委派记录，记录不在 `subagent-runs` 目录，或服务没有重启 | 复制记录之后重启服务，用附录 B 确认 subagent 数量 |
| 某个 subagent 会话出现在列表 | 最新委派任务带有 `deleted: true` | 预期行为；需要隐藏时重新委派任务 |
| 会话数量少于文件数量 | 头部 `cwd` 与工作区路径不一致 | 改写 `cwd`，或把工作区恢复到原路径 |
| 会话列表的请求失败，界面报错 | 委派记录格式损坏，或 `sessions-meta.json` 无法解析 | 把损坏的文件移出目录，重新生成元数据 |
| 进入父会话链接报错 | 链接中的工作区 id 不在 Ark Code 的工作区登记中 | 按映射改写链接，确认 id 来自 `config.json` |
| 进入 subagent 任务得到空会话 | 会话头部 `id` 与任务的 `sessionId` 不一致，或会话文件缺失 | 恢复正确的会话文件，保持头部 `id` 不变 |
| 附件无法查看 | 消息中的附件绝对路径指向旧工作区 | 恢复原路径，或按「工作区路径变化时的改写」改写消息文本 |
| 出现重复的会话 | 同一个 `id` 的会话文件重复出现 | 保留该 `id` 对应的文件，把多余文件移入回收目录 |
| 置顶或分组丢失 | 没有合并 `sessions-meta.json`，或会话 id 没有复制到目标 | 合并元数据并确认会话文件已经复制 |
| 迁移后任务显示 `interrupted` | 迁移或校验期间执行了 `SubagentStore.load` | 预期行为，重新委派任务 |

## 附录 A：参考迁移脚本

脚本要求 Node 22 或更新版本，本次在 `v24.19.0` 验证。
把脚本保存为 `migrate-pi-ark-sessions.mjs`，按「推荐迁移流程」执行。
脚本以 0600 权限写入新文件，Windows 上的实际访问控制取决于 NTFS 权限。

```js
#!/usr/bin/env node
/**
 * migrate-pi-ark-sessions.mjs
 *
 * Copies the workspace-local Pi-Ark session state of one workspace into the Ark Code
 * workspace state directory. Node 22 or newer, built-in modules only.
 *
 * Usage:
 *   node migrate-pi-ark-sessions.mjs --workspace <path> [options]
 *
 * Options:
 *   --workspace <path>   Workspace directory. Required.
 *   --source <path>      Pi-Ark state directory. Default: <workspace>/.pi-ark
 *   --target <path>      Ark Code state directory. Default: <workspace>/.arkcode/agents
 *   --map <old=new>      Workspace id map entry. Repeatable.
 *   --map-file <json>    JSON object of old workspace id to new workspace id.
 *   --cwd <path>         Rewrite the session header cwd of newly copied sessions.
 *                        Sessions already in the target keep their header cwd.
 *                        Absolute attachment paths inside user messages keep the
 *                        old workspace path; relocating a workspace needs a separate
 *                        rewrite of those paths.
 *   --dry-run            Read and report only. Write nothing.
 *   --help               Print this text.
 *
 * Exit codes: 0 for a completed run, 1 for a fatal error or for a completed run that
 * leaves an invalid target run record or an invalid target sessions-meta.json.
 */

import { chmod, copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const RUN_FILE_PATTERN = /^[0-9a-f-]{36}\.json$/;
const LINK_PATTERN = /(?:pi-ark|agent):\/\/workspace\/([A-Za-z0-9_-]+)/g;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const USAGE = `Usage: node migrate-pi-ark-sessions.mjs --workspace <path> [options]

  --workspace <path>   workspace directory, required
  --source <path>      Pi-Ark state directory, default <workspace>/.pi-ark
  --target <path>      Ark Code state directory, default <workspace>/.arkcode/agents
  --map <old=new>      workspace id map entry, repeatable
  --map-file <json>    JSON object of old workspace id to new workspace id
  --cwd <path>         rewrite the header cwd of newly copied sessions; sessions
                       already in the target keep their cwd, and attachment paths
                       inside user messages need a separate rewrite
  --dry-run            read and report only, write nothing
  --help               print this text`;

class Fatal extends Error {}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function readText(path) {
  return stripBom(await readFile(path, "utf8"));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function comparisonKey(path) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function cwdMatches(cwd, workspacePath) {
  return typeof cwd === "string" && cwd.length > 0 && comparisonKey(cwd) === comparisonKey(workspacePath);
}

function assertWorkspaceId(value, label) {
  if (!WORKSPACE_ID_PATTERN.test(value)) throw new Fatal(`${label} must contain letters, digits, underscore or hyphen only: ${value}`);
}

function addMapEntry(maps, value) {
  const separator = value.indexOf("=");
  if (separator <= 0) throw new Fatal(`Invalid --map value: ${value}; expected old=new`);
  const from = value.slice(0, separator).trim();
  const to = value.slice(separator + 1).trim();
  assertWorkspaceId(from, "--map source id");
  assertWorkspaceId(to, "--map target id");
  maps.set(from, to);
}

function parseArgs(argv) {
  const options = { maps: new Map(), dryRun: false, help: false };
  const take = (index, name) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new Fatal(`Option ${name} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--workspace") { options.workspace = take(index + 1, arg); index += 1; }
    else if (arg === "--source") { options.source = take(index + 1, arg); index += 1; }
    else if (arg === "--target") { options.target = take(index + 1, arg); index += 1; }
    else if (arg === "--map") { addMapEntry(options.maps, take(index + 1, arg)); index += 1; }
    else if (arg === "--map-file") { options.mapFile = take(index + 1, arg); index += 1; }
    else if (arg === "--cwd") { options.cwd = take(index + 1, arg); index += 1; }
    else throw new Fatal(`Unknown option: ${arg}`);
  }
  return options;
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readHeader(text) {
  const breakIndex = text.indexOf("\n");
  const line = breakIndex === -1 ? text : text.slice(0, breakIndex);
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return undefined;
  return parsed;
}

function rewriteHeaderCwd(text, cwd) {
  const breakIndex = text.indexOf("\n");
  const line = breakIndex === -1 ? text : text.slice(0, breakIndex);
  const rest = breakIndex === -1 ? "" : text.slice(breakIndex);
  const carriageReturn = line.endsWith("\r") ? "\r" : "";
  const header = JSON.parse(carriageReturn ? line.slice(0, -1) : line);
  header.cwd = cwd;
  return JSON.stringify(header) + carriageReturn + rest;
}

function rewriteLinks(text, maps, unmapped) {
  return text.replace(LINK_PATTERN, (match, id) => {
    const target = maps.get(id);
    if (!target) {
      unmapped.set(id, (unmapped.get(id) ?? 0) + 1);
      return match;
    }
    return `agent://workspace/${target}`;
  });
}

async function listFiles(directory, suffix) {
  try {
    const names = await readdir(directory);
    return names.filter((name) => name.endsWith(suffix)).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function listDirectories(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeAtomic(path, content, mode) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

async function copyTree(sourceDir, targetDir, context) {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(sourceDir, entry.name);
    const to = join(targetDir, entry.name);
    if (entry.isSymbolicLink()) {
      context.warn(`Skip symbolic link ${from}: only regular files and directories are copied`);
      context.report.attachmentsSymlinks += 1;
      continue;
    }
    if (entry.isDirectory()) {
      if (!context.dryRun) await mkdir(to, { recursive: true, mode: 0o700 });
      await copyTree(from, to, context);
      continue;
    }
    if (!entry.isFile()) continue;
    if (await exists(to)) {
      context.report.attachmentsSkipped += 1;
      continue;
    }
    if (!context.dryRun) {
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      await copyFile(from, to);
      await chmod(to, 0o600);
    }
    context.report.attachmentsCopied += 1;
  }
}

function createContext(options, maps, workspace) {
  return {
    workspace,
    source: resolve(options.source ?? join(workspace, ".pi-ark")),
    target: resolve(options.target ?? join(workspace, ".arkcode", "agents")),
    cwd: options.cwd ? resolve(options.cwd) : undefined,
    dryRun: Boolean(options.dryRun),
    maps,
    warnings: [],
    problems: [],
    unmapped: new Map(),
    sessionIds: new Set(),
    sessions: new Map(),
    runs: new Map(),
    report: {
      sessionsCopied: 0,
      sessionsSkipped: 0,
      sessionsDuplicateInSource: 0,
      runsCopied: 0,
      runsSkipped: 0,
      runsInvalid: 0,
      metadataAdded: 0,
      metadataGroupsAdded: 0,
      attachmentsCopied: 0,
      attachmentsSkipped: 0,
      attachmentsSymlinks: 0,
      attachmentsForMissingSession: 0,
      notebook: "no source notebook",
    },
    warn(message) {
      this.warnings.push(message);
    },
    problem(message) {
      this.problems.push(message);
    },
  };
}

async function loadTargetSessions(targetDirectory, context) {
  const index = new Map();
  for (const name of await listFiles(targetDirectory, ".jsonl")) {
    let text;
    try {
      text = await readText(join(targetDirectory, name));
    } catch (error) {
      context.warn(`Cannot read target session file ${name}: ${error.message}`);
      continue;
    }
    const header = readHeader(text);
    if (!header) {
      context.warn(`Target session file ${name} has no valid header; it stays untouched and is ignored here`);
      continue;
    }
    const entry = { name, cwd: typeof header.cwd === "string" ? header.cwd : "" };
    index.set(header.id, entry);
    context.sessionIds.add(header.id);
    context.sessions.set(header.id, entry);
  }
  return index;
}

async function loadTargetRuns(targetDirectory, context) {
  const runs = new Map();
  for (const name of await listFiles(targetDirectory, ".json")) {
    if (!RUN_FILE_PATTERN.test(name)) continue;
    const id = name.slice(0, -".json".length);
    try {
      const run = JSON.parse(await readText(join(targetDirectory, name)));
      if (!run || run.version !== 1 || run.id !== id || !Array.isArray(run.tasks)) throw new Error("record does not match version 1");
      runs.set(id, run);
    } catch (error) {
      context.warn(`Target run record ${name} is invalid (${error.message}); the session list request fails while this file stays in place`);
      context.problem(`invalid target run record ${name}: ${error.message}`);
    }
  }
  return runs;
}

async function migrateSessions(context, targetIndex) {
  const sourceDirectory = join(context.source, "sessions");
  const targetDirectory = join(context.target, "sessions");
  const seen = new Map();
  for (const name of await listFiles(sourceDirectory, ".jsonl")) {
    const from = join(sourceDirectory, name);
    let text;
    try {
      text = await readText(from);
    } catch (error) {
      context.warn(`Skip session file ${name}: ${error.message}`);
      context.report.sessionsSkipped += 1;
      continue;
    }
    const header = readHeader(text);
    if (!header) {
      context.warn(`Skip session file ${name}: the first line is not a session header with a string id`);
      context.report.sessionsSkipped += 1;
      continue;
    }
    if (seen.has(header.id)) {
      context.warn(`Skip session file ${name}: session id ${header.id} already read from ${seen.get(header.id)}`);
      context.report.sessionsDuplicateInSource += 1;
      context.report.sessionsSkipped += 1;
      continue;
    }
    seen.set(header.id, name);
    if (targetIndex.has(header.id)) {
      const existing = targetIndex.get(header.id);
      if (context.cwd && !cwdMatches(existing.cwd, context.cwd)) {
        context.warn(`Target session ${header.id} keeps header cwd ${existing.cwd || "(missing)"}; --cwd changes newly copied sessions only. Stop the service, back up the target, and rewrite the path in place with rewrite-message-paths.mjs (see the guide section "工作区路径变化时的改写").`);
      }
      context.report.sessionsSkipped += 1;
      continue;
    }
    if (await exists(join(targetDirectory, name))) {
      context.warn(`Skip session file ${name}: a file with this name already exists in the target under a different header id. Rename the source file to copy the session; Ark Code discovers sessions by the header id, not the file name.`);
      context.report.sessionsSkipped += 1;
      continue;
    }
    let output = text;
    if (context.cwd) output = rewriteHeaderCwd(output, context.cwd);
    output = rewriteLinks(output, context.maps, context.unmapped);
    const effectiveCwd = context.cwd ?? (typeof header.cwd === "string" ? header.cwd : "");
    if (!cwdMatches(effectiveCwd, context.workspace)) {
      context.warn(`Copied session ${header.id} has header cwd ${effectiveCwd || "(missing)"}, which differs from the workspace; the session list hides it. Pass --cwd or rewrite the header with rewrite-message-paths.mjs.`);
    }
    if (!context.dryRun) {
      await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
      await writeAtomic(join(targetDirectory, name), output, 0o600);
    }
    const entry = { name, cwd: effectiveCwd };
    targetIndex.set(header.id, entry);
    context.sessionIds.add(header.id);
    context.sessions.set(header.id, entry);
    context.report.sessionsCopied += 1;
  }
}

async function migrateRuns(context) {
  const sourceDirectory = join(context.source, "subagent-runs");
  const targetDirectory = join(context.target, "subagent-runs");
  for (const name of await listFiles(sourceDirectory, ".json")) {
    if (!RUN_FILE_PATTERN.test(name)) {
      context.warn(`Skip run file ${name}: the file name is not a run id`);
      context.report.runsSkipped += 1;
      context.report.runsInvalid += 1;
      continue;
    }
    const id = name.slice(0, -".json".length);
    let run;
    try {
      run = JSON.parse(await readText(join(sourceDirectory, name)));
    } catch (error) {
      context.warn(`Skip run file ${name}: ${error.message}`);
      context.report.runsSkipped += 1;
      context.report.runsInvalid += 1;
      continue;
    }
    if (!run || run.version !== 1 || run.id !== id || !Array.isArray(run.tasks)) {
      context.warn(`Skip run file ${name}: version 1, a matching id and a tasks array are required`);
      context.report.runsSkipped += 1;
      context.report.runsInvalid += 1;
      continue;
    }
    if (await exists(join(targetDirectory, name))) {
      context.report.runsSkipped += 1;
      continue;
    }
    const serialized = JSON.stringify(run, null, 2) + "\n";
    const output = rewriteLinks(serialized, context.maps, context.unmapped);
    if (!context.dryRun) {
      await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
      await writeAtomic(join(targetDirectory, name), output, 0o600);
    }
    context.runs.set(id, run);
    context.report.runsCopied += 1;
  }
}

async function migrateAttachments(context) {
  const sourceDirectory = join(context.source, "attachments");
  const targetDirectory = join(context.target, "attachments");
  for (const sessionId of await listDirectories(sourceDirectory)) {
    if (!context.sessionIds.has(sessionId)) {
      context.report.attachmentsForMissingSession += 1;
      continue;
    }
    if (!context.dryRun) await mkdir(join(targetDirectory, sessionId), { recursive: true, mode: 0o700 });
    await copyTree(join(sourceDirectory, sessionId), join(targetDirectory, sessionId), context);
  }
}

async function migrateNotebook(context) {
  const source = join(context.source, "notebook.md");
  if (!(await exists(source))) return;
  const target = join(context.target, "notebook.md");
  const sourceText = rewriteLinks(await readText(source), context.maps, context.unmapped);
  const targetText = await exists(target) ? await readText(target) : undefined;
  if (targetText === undefined) {
    if (!context.dryRun) {
      await mkdir(context.target, { recursive: true, mode: 0o700 });
      await writeAtomic(target, sourceText, 0o600);
    }
    context.report.notebook = context.dryRun ? "would copy" : "copied";
    return;
  }
  if (targetText === sourceText) {
    context.report.notebook = "unchanged, identical content";
    return;
  }
  const mergePath = join(context.target, "notebook.pi-ark.md");
  const existingMerge = await exists(mergePath) ? await readText(mergePath) : undefined;
  if (existingMerge === sourceText) {
    context.report.notebook = "conflict, notebook.pi-ark.md already holds the Pi-Ark content";
    return;
  }
  if (!context.dryRun) await writeAtomic(mergePath, sourceText, 0o600);
  context.report.notebook = context.dryRun
    ? "conflict, would write notebook.pi-ark.md for manual merge"
    : "conflict, wrote notebook.pi-ark.md for manual merge";
  context.warn(context.dryRun
    ? "The target notebook.md differs from the source; the migration would write notebook.pi-ark.md for a manual merge"
    : "The target notebook.md differs from the source; review notebook.pi-ark.md and merge by hand");
}

async function migrateMetadata(context) {
  const sourcePath = join(context.source, "sessions-meta.json");
  if (!(await exists(sourcePath))) return;
  let sourceStore;
  try {
    sourceStore = JSON.parse(await readText(sourcePath));
  } catch (error) {
    context.warn(`Source sessions-meta.json cannot be parsed (${error.message}); metadata is skipped`);
    return;
  }
  if (!sourceStore || typeof sourceStore !== "object") {
    context.warn("Source sessions-meta.json is not a JSON object; metadata is skipped");
    return;
  }
  const targetPath = join(context.target, "sessions-meta.json");
  let targetStore = { version: 2, groups: [], sessions: {} };
  if (await exists(targetPath)) {
    try {
      const parsed = JSON.parse(await readText(targetPath));
      if (!parsed || typeof parsed !== "object") throw new Error("not a JSON object");
      targetStore = {
        version: 2,
        groups: Array.isArray(parsed.groups) ? parsed.groups.filter((group) => group && typeof group.id === "string") : [],
        sessions: parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions) ? parsed.sessions : {},
      };
    } catch (error) {
      context.warn(`Target sessions-meta.json is invalid (${error.message}); it stays untouched and metadata is skipped`);
      context.problem(`invalid target sessions-meta.json: ${error.message}`);
      return;
    }
  }
  const knownGroups = new Set(targetStore.groups.map((group) => group.id));
  if (Array.isArray(sourceStore.groups)) {
    for (const group of sourceStore.groups) {
      if (!group || typeof group.id !== "string" || typeof group.name !== "string" || knownGroups.has(group.id)) continue;
      targetStore.groups.push(group);
      knownGroups.add(group.id);
      context.report.metadataGroupsAdded += 1;
    }
  }
  let changed = context.report.metadataGroupsAdded > 0;
  const sourceSessions = sourceStore.sessions && typeof sourceStore.sessions === "object" ? sourceStore.sessions : {};
  for (const [sessionId, metadata] of Object.entries(sourceSessions)) {
    if (!metadata || typeof metadata !== "object") continue;
    if (!context.sessionIds.has(sessionId)) continue;
    if (Object.prototype.hasOwnProperty.call(targetStore.sessions, sessionId)) continue;
    targetStore.sessions[sessionId] = metadata;
    context.report.metadataAdded += 1;
    changed = true;
  }
  if (!changed) return;
  if (!context.dryRun) {
    await mkdir(context.target, { recursive: true, mode: 0o700 });
    await writeAtomic(targetPath, JSON.stringify(targetStore, null, 2) + "\n", 0o600);
  }
}

function analyze(context) {
  const runs = [...context.runs.values()].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const decided = new Map();
  for (const run of runs) {
    for (const task of run.tasks) {
      if (!task || typeof task.sessionId !== "string" || decided.has(task.sessionId)) continue;
      decided.set(task.sessionId, { runId: run.id, deleted: Boolean(task.deleted) });
    }
  }
  const all = [...context.sessions.entries()].map(([id, entry]) => ({ id, ...entry }));
  const listed = all.filter((session) => cwdMatches(session.cwd, context.workspace));
  const cwdMismatch = all.filter((session) => !cwdMatches(session.cwd, context.workspace));
  const subagent = listed.filter((session) => decided.has(session.id) && !decided.get(session.id).deleted).length;
  const visible = listed.length - subagent;
  const deletedVisible = listed.filter((session) => decided.has(session.id) && decided.get(session.id).deleted).length;
  const listedIds = new Set(listed.map((session) => session.id));
  const referenced = new Set();
  const missingTaskSessions = new Set();
  let deletedTasks = 0;
  for (const run of runs) {
    for (const task of run.tasks) {
      if (!task || typeof task.sessionId !== "string") continue;
      referenced.add(task.sessionId);
      if (task.deleted) deletedTasks += 1;
      if (!listedIds.has(task.sessionId)) missingTaskSessions.add(task.sessionId);
    }
  }
  return {
    onDisk: all.length,
    listed: listed.length,
    subagent,
    visible,
    deletedVisible,
    cwdMismatch,
    withoutRun: listed.filter((session) => !referenced.has(session.id)).length,
    missingTaskSessions: [...missingTaskSessions],
    deletedTasks,
  };
}

function printReport(context, incomplete = false) {
  const report = context.report;
  const analysis = analyze(context);
  const lines = [];
  lines.push("");
  lines.push("Pi-Ark session migration");
  lines.push(`  workspace: ${context.workspace}`);
  lines.push(`  source:    ${context.source}`);
  lines.push(`  target:    ${context.target}`);
  lines.push(`  id map:    ${context.maps.size === 0 ? "(none)" : [...context.maps].map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
  lines.push(`  header cwd: ${context.cwd ?? "(kept as written)"}`);
  lines.push(`  mode:      ${context.dryRun ? "dry run, nothing written" : "apply"}`);
  lines.push("");
  lines.push(`Sessions       copied ${report.sessionsCopied}, skipped ${report.sessionsSkipped}, duplicate ids in source ${report.sessionsDuplicateInSource}`);
  lines.push(`Subagent runs  copied ${report.runsCopied}, skipped ${report.runsSkipped}, invalid ${report.runsInvalid}`);
  lines.push(`Metadata       ${report.metadataAdded} session entries added, ${report.metadataGroupsAdded} groups added`);
  lines.push(`Attachments    ${report.attachmentsCopied} files copied, ${report.attachmentsSkipped} existing files skipped, ${report.attachmentsSymlinks} symlinks skipped, ${report.attachmentsForMissingSession} session directories without a target session`);
  lines.push(`Notebook       ${report.notebook}`);
  lines.push("");
  lines.push(`Target sessions on disk: ${analysis.onDisk}`);
  lines.push(`  listed after the cwd filter:                                ${analysis.listed}`);
  lines.push(`  subagent sessions, hidden from the session list:            ${analysis.subagent}`);
  lines.push(`  visible in the list, archived sessions included:            ${analysis.visible}`);
  lines.push(`  newest run task marked deleted, session stays visible:      ${analysis.deletedVisible}`);
  lines.push(`  sessions without any run record:                            ${analysis.withoutRun}`);
  lines.push(`  sessions whose header cwd differs from the workspace:       ${analysis.cwdMismatch.length}${analysis.cwdMismatch.length ? ` (${analysis.cwdMismatch.map((session) => session.id).join(", ")})` : ""}`);
  lines.push(`  run tasks whose session id is not in the listed sessions:   ${analysis.missingTaskSessions.length}${analysis.missingTaskSessions.length ? ` (${analysis.missingTaskSessions.join(", ")})` : ""}`);
  if (analysis.deletedTasks > 0) lines.push(`  run tasks marked deleted:                                   ${analysis.deletedTasks}`);
  lines.push("");
  lines.push(`Unmapped workspace ids in links: ${context.unmapped.size === 0 ? "(none)" : [...context.unmapped].map(([id, count]) => `${id} (${count})`).join(", ")}`);
  if (context.warnings.length > 0) {
    lines.push(`Warnings: ${context.warnings.length}`);
    for (const warning of context.warnings) lines.push(`  - ${warning}`);
  } else {
    lines.push("Warnings: 0");
  }
  if (context.problems.length > 0) {
    lines.push(`Problems that make the session list request fail: ${context.problems.length}`);
    for (const problem of context.problems) lines.push(`  - ${problem}`);
  }
  lines.push("");
  if (incomplete) lines.push("Migration stopped before completion. The counts above cover the work already done.");
  else if (context.problems.length > 0) lines.push("Migration finished with problems. The session list request fails until they are fixed.");
  else if (context.dryRun) lines.push("Dry run complete. No file was written.");
  else lines.push("Migration complete.");
  console.log(lines.join("\n"));
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.workspace) throw new Fatal("--workspace is required");
  const workspace = resolve(options.workspace);
  let workspaceStat;
  try {
    workspaceStat = await stat(workspace);
  } catch {
    throw new Fatal(`The workspace directory does not exist: ${workspace}`);
  }
  if (!workspaceStat.isDirectory()) throw new Fatal(`The workspace path is not a directory: ${workspace}`);
  const maps = new Map();
  if (options.mapFile) {
    let parsed;
    try {
      parsed = JSON.parse(await readText(resolve(options.mapFile)));
    } catch (error) {
      throw new Fatal(`Cannot read --map-file ${options.mapFile}: ${error.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Fatal("--map-file must hold a JSON object of old id to new id");
    for (const [from, to] of Object.entries(parsed)) {
      if (typeof to !== "string") throw new Fatal(`--map-file value for ${from} is not a string`);
      assertWorkspaceId(from, "--map-file source id");
      assertWorkspaceId(to, "--map-file target id");
      maps.set(from, to);
    }
  }
  for (const [from, to] of options.maps) maps.set(from, to);
  const context = createContext(options, maps, workspace);
  if (context.source === context.target) throw new Fatal("The source and target directories must differ");
  if (isInside(context.source, context.target)) throw new Fatal(`The target ${context.target} is inside the source ${context.source}`);
  if (isInside(context.target, context.source)) throw new Fatal(`The source ${context.source} is inside the target ${context.target}`);
  let sourceStat;
  try {
    sourceStat = await stat(context.source);
  } catch {
    throw new Fatal(`The source directory does not exist: ${context.source}`);
  }
  if (!sourceStat.isDirectory()) throw new Fatal(`The source path is not a directory: ${context.source}`);
  try {
    const targetIndex = await loadTargetSessions(join(context.target, "sessions"), context);
    context.runs = await loadTargetRuns(join(context.target, "subagent-runs"), context);
    await migrateSessions(context, targetIndex);
    await migrateRuns(context);
    await migrateAttachments(context);
    await migrateNotebook(context);
    await migrateMetadata(context);
  } catch (error) {
    if (error instanceof Fatal) throw error;
    context.warn(`Stopped after an I/O error: ${error.message}`);
    printReport(context, true);
    console.error("Migration stopped before completion. See the report above.");
    return 1;
  }
  printReport(context);
  if (context.problems.length > 0) {
    console.error("Migration finished with problems. Fix them before starting the service.");
    return 1;
  }
  return 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(error instanceof Fatal ? `Error: ${error.message}` : error);
  process.exitCode = 1;
});
```

## 附录 B：校验脚本

脚本读取构建产物中的会话列表与会话来源逻辑，输出服务侧的数量。
把脚本保存为 `validate-pi-ark-sessions.mjs`，在仓库根目录执行。

```js
#!/usr/bin/env node
/**
 * validate-pi-ark-sessions.mjs
 * Validation check of one Ark Code workspace session store. Node 22 or newer,
 * tested on v24.19.0.
 *
 * Usage:
 *   node validate-pi-ark-sessions.mjs --workspace <path> [--service-dir <path>]
 *
 * The script loads the built modules readSessionList and SubagentStore from the
 * agent-service package, so the numbers follow the running service.
 *
 * It reads sessions, sessions-meta.json and subagent-runs. SubagentStore.load
 * creates the subagent-runs directory when it is missing, and rewrites queued or
 * running tasks to interrupted with a service error message, exactly as service
 * startup does. Stop the service before running the check.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const RUN_FILE_PATTERN = /^[0-9a-f-]{36}\.json$/;
const LINK_PATTERN = /(?:pi-ark|agent):\/\/workspace\/([A-Za-z0-9_-]+)/g;

function parseArgs(argv) {
  const options = {};
  const take = (index, name) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new Error(`Option ${name} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--workspace") { options.workspace = take(index + 1, arg); index += 1; }
    else if (arg === "--service-dir") { options.serviceDir = take(index + 1, arg); index += 1; }
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.workspace) throw new Error("--workspace is required");
  return options;
}

async function listJson(directory) {
  try {
    return (await readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function readHeader(path) {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return { header: undefined, bom: false };
  const bom = text.charCodeAt(0) === 0xfeff;
  const line = text.split("\n")[0];
  try {
    const parsed = JSON.parse(line);
    return { header: parsed && parsed.type === "session" && typeof parsed.id === "string" ? parsed : undefined, bom };
  } catch {
    return { header: undefined, bom };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workspacePath = resolve(options.workspace);
  const serviceDir = resolve(options.serviceDir ?? join(process.cwd(), "app", "packages", "agent-service", "dist"));
  try {
    await readdir(workspacePath);
  } catch {
    throw new Error(`The workspace directory does not exist or cannot be read: ${workspacePath}`);
  }
  try {
    await readdir(serviceDir);
  } catch {
    throw new Error(`The built agent-service modules are not found at ${serviceDir}. Run "npm run build:agent-service" in the app directory, or pass --service-dir <path>.`);
  }
  const agentsDir = join(workspacePath, ".arkcode", "agents");
  const sessionsDir = join(agentsDir, "sessions");
  const runsDir = join(agentsDir, "subagent-runs");
  const workspace = { id: "validation", name: "validation", path: workspacePath };

  const [{ readSessionList, resetSessionListCache }, { SubagentStore }] = await Promise.all([
    import(pathToFileURL(join(serviceDir, "session-list.js")).href),
    import(pathToFileURL(join(serviceDir, "subagent-store.js")).href),
  ]);

  resetSessionListCache();
  const sessions = await readSessionList(workspacePath, sessionsDir);
  const store = new SubagentStore();
  await store.load(workspace);
  const rows = sessions.map((session) => ({ id: session.id, origin: store.state(workspace, session.id).origin }));

  const files = (await listJson(sessionsDir)).filter((name) => name.endsWith(".jsonl"));
  const headers = [];
  const idCounts = new Map();
  const bomFiles = [];
  for (const name of files) {
    const { header, bom } = await readHeader(join(sessionsDir, name));
    if (bom) bomFiles.push(name);
    if (!header) {
      headers.push({ name, id: undefined, cwd: undefined });
      continue;
    }
    headers.push({ name, id: header.id, cwd: header.cwd });
    idCounts.set(header.id, (idCounts.get(header.id) ?? 0) + 1);
  }
  const cwdKey = (value) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
  const cwdMismatch = headers.filter((header) => header.id !== undefined && (header.cwd === undefined || cwdKey(header.cwd) !== cwdKey(workspacePath)));
  const duplicates = [...idCounts].filter(([, count]) => count > 1);
  const invalidHeaders = headers.filter((header) => header.id === undefined);
  const allIds = new Set(headers.filter((header) => header.id !== undefined).map((header) => header.id));
  const listedIds = new Set(sessions.map((session) => session.id));

  const runNames = (await listJson(runsDir)).filter((name) => RUN_FILE_PATTERN.test(name));
  const runProblems = [];
  const tasks = [];
  for (const name of runNames) {
    const id = name.slice(0, -".json".length);
    try {
      const run = JSON.parse(await readFile(join(runsDir, name), "utf8"));
      if (!run || run.version !== 1 || run.id !== id || !Array.isArray(run.tasks)) throw new Error("version 1, matching id and tasks array are required");
      for (const task of run.tasks) tasks.push({ runId: id, sessionId: task?.sessionId, deleted: Boolean(task?.deleted) });
    } catch (error) {
      runProblems.push(`${name}: ${error.message}`);
    }
  }
  const missingTaskFiles = [...new Set(tasks.filter((task) => !allIds.has(task.sessionId)).map((task) => task.sessionId))];
  const missingTaskListed = [...new Set(tasks.filter((task) => !listedIds.has(task.sessionId)).map((task) => task.sessionId))];

  const unmapped = new Map();
  for (const name of files) {
    const text = await readFile(join(sessionsDir, name), "utf8").catch(() => "");
    for (const match of text.matchAll(LINK_PATTERN)) unmapped.set(match[1], (unmapped.get(match[1]) ?? 0) + 1);
  }
  for (const name of runNames) {
    const text = await readFile(join(runsDir, name), "utf8").catch(() => "");
    for (const match of text.matchAll(LINK_PATTERN)) unmapped.set(match[1], (unmapped.get(match[1]) ?? 0) + 1);
  }

  const subagent = rows.filter((row) => row.origin).length;
  const lines = [];
  lines.push("Ark Code session store validation");
  lines.push(`  workspace:   ${workspacePath}`);
  lines.push(`  service dir: ${serviceDir}`);
  lines.push("  mode:        reads sessions and metadata; writes subagent-runs when it resolves active tasks");
  lines.push("");
  lines.push(`Session files:                             ${files.length}`);
  lines.push(`Listed sessions:                           ${rows.length}`);
  lines.push(`Subagent sessions:                         ${subagent}`);
  lines.push(`Visible in the list, archived included:    ${rows.length - subagent}`);
  lines.push("");
  lines.push("Subagent sessions and their run:");
  for (const row of rows.filter((item) => item.origin)) lines.push(`  ${row.id} -> run ${row.origin.runId}, parent ${row.origin.parentSessionId}, state ${row.origin.state}`);
  lines.push("Visible sessions:");
  for (const row of rows.filter((item) => !item.origin)) lines.push(`  ${row.id}`);
  lines.push("");
  lines.push(`Sessions whose header cwd differs from the workspace: ${cwdMismatch.length}${cwdMismatch.length ? ` (${cwdMismatch.map((header) => header.name).join(", ")})` : ""}`);
  lines.push(`Duplicate session ids: ${duplicates.length}${duplicates.length ? ` (${duplicates.map(([id, count]) => `${id} x${count}`).join(", ")})` : ""}`);
  lines.push(`Session files without a valid header: ${invalidHeaders.length}${invalidHeaders.length ? ` (${invalidHeaders.map((header) => header.name).join(", ")})` : ""}`);
  lines.push(`Session files with a UTF-8 BOM: ${bomFiles.length}${bomFiles.length ? ` (${bomFiles.join(", ")})` : ""}`);
  lines.push(`Run records: ${runNames.length}, invalid: ${runProblems.length}${runProblems.length ? ` (${runProblems.join("; ")})` : ""}`);
  lines.push(`Run tasks whose session id has no session file: ${missingTaskFiles.length}${missingTaskFiles.length ? ` (${missingTaskFiles.join(", ")})` : ""}`);
  lines.push(`Run tasks whose session id is not in the listed sessions: ${missingTaskListed.length}${missingTaskListed.length ? ` (${missingTaskListed.join(", ")})` : ""}`);
  lines.push(`Run tasks marked deleted: ${tasks.filter((task) => task.deleted).length}`);
  const workspaceIds = [...unmapped].filter(([id]) => !/^w[0-9a-f]{16}$/.test(id));
  lines.push(`Workspace ids in links that are not Ark Code ids (format check only): ${workspaceIds.length}${workspaceIds.length ? ` (${workspaceIds.map(([id, count]) => `${id} x${count}`).join(", ")})` : ""}`);
  lines.push("Registration of a well-formed workspace id still needs a check against the Ark Code config.json.");
  console.log(lines.join("\n"));
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exitCode = 1;
});
```
