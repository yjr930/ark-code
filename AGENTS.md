# Ark Code 开发工作区规则

本目录是 Ark Code 代码仓库的根目录，主分支是 `main`。开发与发布流程的权威文档是 `docs/standard/README.md`。

改动代码或执行发布工作的会话，在开始之前必须先读 `docs/standard/README.md`。

## 不可协商的规则

1. 加载源码改动：源码改动只能通过新快照进入正在运行的实例，可用的操作序列有三种（先执行 `build --label <label>`，再执行 `start <label>`；执行 `preview` 命令；执行 `prerelease --component ide` 之后由操作者运行 `start-arkcode-update.command`）。`restart`、`switch` 与 `rollback` 只在已存在的快照之间切换，不会把源码改动带进正在运行的实例；会话本身运行在这个 IDE 内部，停止或重启实例会结束会话。
2. 版本号：启动脚本推导 prerelease 的版本号，不带 `--bump` 的 `prerelease` 递增开发迭代号。会话不向操作者询问版本号的选取方式，`--bump` 与 `--label` 只在操作者明确要求移动核心版本号或指定标签时使用。
3. 只改文档的改动：这类改动不占用组件版本号，直接提交并推送到 `main`，提交信息用 `docs: <说明>`。
4. 开发记录与日志：`devlog/` 只存放 Markdown 格式的开发记录。日志文件写入工作区根目录的 `.onetime/<YYYY-MM-DD>/<HHMMSS>-<说明>/` 子目录。会话不把 `.log` 文件或其他运行输出写入 `devlog/`。

本文件与代码一起纳入版本管理，它与工作区根目录的 `AGENTS.md` 的内容必须保持一致。
