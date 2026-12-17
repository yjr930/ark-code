# Ark Code 开发工作区规则

工作区的 `app/` 是 Ark Code 的代码仓库，主分支是 `main`。开发与发布流程的权威文档是 `app/docs/standard/README.md`（仓库内的 `docs/standard/README.md`）。

改动代码或执行发布工作的会话，在开始之前必须先读 `docs/standard/README.md`。

## 不可协商的规则

1. 加载源码改动：源码改动只能通过新快照进入正在运行的实例，可用的操作序列有三种（先执行 `build --label <label>`，再执行 `start <label>`；执行 `preview` 命令；执行 `prerelease --component ide` 之后，启动器构建归档并注入 `<prefix>/feed`，操作者在 Ark 菜单 > About Ark Code 中更新并重启，或者执行 `arkcode update ide --to <version> --allow-prerelease` 后重启）。`preview` 只复制当前 `app/lib`，不执行编译。改动 Theia 扩展包后先执行 `npx theia build --mode development` 或 `build --label <label>`。`restart`、`switch` 与 `rollback` 只在已存在的快照之间切换，不会把源码改动带进正在运行的实例；会话本身运行在这个 IDE 内部，停止或重启实例会结束会话。
2. 版本号：启动脚本推导 prerelease 的版本号，不带 `--bump` 的 `prerelease` 递增开发迭代号。会话不向操作者询问版本号的选取方式，`--bump` 与 `--label` 只在操作者明确要求移动核心版本号或指定标签时使用。
3. 只改文档的改动：这类改动不占用组件版本号，直接提交并推送到 `main`，提交信息用 `docs: <说明>`。
4. 每次迭代更新文档：改动代码的会话在完成前按 `docs/standard/README.md` 的文档维护规则更新受影响的 spec、规范与指南，并把文档改动与代码改动放在同一次提交。文档体系入口是 `docs/README.md`，代码是最终权威，spec 只记录索引、设计理由与模块关联。

## 工作区目录与清理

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
- 服务的开发版本和正式版本各自在对应的 `service/` 下使用 `feed/index.json` 记录更新源的索引，使用 `stage/<version>/` 暂存产物。开发版本的本地更新源是 `release/prerelease/service/feed`。正式发布的作业目录是 `release/stable/service/process/<version>/`，其中的 `candidate/` 是候选版本的 Git worktree。
- `release/state/index.json` 记录快照和版本角色，`release/state/running.json` 记录运行中的实例，`release/state/plugin-set.json` 记录插件集合。执行 `node scripts/arkcode-dev/build-plugin-set.mjs` 生成插件集合文件。

每次会改动产物或状态的作业结束时，无论成功或失败，清理程序都将过期产物和可清理的作业残留移入工作区的 `.recycle_bin/`，并同步更新快照索引与更新源索引。
清理程序保留版本角色（`latest`、`backup`）对应的快照、运行中的实例及其依赖、进行中的作业和有未提交改动的 Git worktree。遇到目录结构或元数据异常时，清理程序跳过相关条目。保护规则优先于表中的保留数量。

在 `app/` 中执行 `node scripts/arkcode-dev/arkcode.mjs prune [--dry-run]` 可手动清理。`--dry-run` 只预览清理计划，`prune-archive` 是 `prune` 的别名。移入 `.recycle_bin/` 的文件仍占用磁盘空间，用户定期清空该目录以释放空间。

`app/AGENTS.md` 随代码纳入版本管理。工作区的 `AGENTS.md` 与 `app/AGENTS.md` 的内容必须保持一致。
