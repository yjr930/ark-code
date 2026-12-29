# 安装与运行 Ark Code Agent

本文说明 Ark Code Agent 发行版的下载校验流程与安装运行步骤。

## 适用范围

本指南适用于 `agent-service`（内含随服务发布的 Web UI）与桌面 IDE。服务与 IDE 安装到同一个安装目录，共享组件注册表与本地更新源。

发行归档通过安装脚本提供以下命令：

- `arkcode`：管理 `agent-service`（含随服务发布的 Web UI），并提供组件发布与注入命令。
- `arkcode-ide`：启动已安装的 IDE 发行版本，并把组件管理命令转发给 `arkcode`。

## 前置条件

- Node.js 22.19.0 或更新版本，并且 `node` 命令位于 `PATH`。
- 可写的安装目录。安装器默认使用用户级目录，安装时也可以用 `--prefix` 指定其他目录。
- 能够访问 GitHub Releases 以下载归档。离线环境可以先在其他机器下载归档，再复制到目标机器。
- 足够的磁盘空间用于保存安装内容（服务负载、Web UI 与运行依赖）。

检查 Node.js 版本：

```sh
node --version
```

输出中的版本号应不低于 `v22.19.0`。

发行归档包含服务运行依赖。安装发行版时，用户直接使用归档中的安装脚本，不执行 `npm install`，也不准备项目源码。

支持的操作系统与架构：

- Linux x64
- Linux arm64
- macOS x64
- macOS arm64
- Windows x64

## 下载与校验

从 GitHub Releases 页面下载与目标平台对应的服务归档：

https://github.com/yjr930/ark-code/releases

服务归档名称如下，`<version>` 是正式版本号：

- `arkcode-service-<version>-linux-x64.tar.gz`
- `arkcode-service-<version>-linux-arm64.tar.gz`
- `arkcode-service-<version>-darwin-x64.tar.gz`
- `arkcode-service-<version>-darwin-arm64.tar.gz`
- `arkcode-service-<version>-win32-x64.zip`

服务归档已经包含 Web UI，Web UI 位于服务载荷的 `dist/agents-web/`，首次安装与组件更新都使用服务归档。发布流程不提供独立的 Web 归档。

IDE 归档的名称如下，用于单独安装 IDE 或者放入更新源：

- `arkcode-ide-<version>-linux-x64.tar.gz`
- `arkcode-ide-<version>-linux-arm64.tar.gz`
- `arkcode-ide-<version>-darwin-x64.tar.gz`
- `arkcode-ide-<version>-darwin-arm64.tar.gz`
- `arkcode-ide-<version>-win32-x64.zip`

服务归档的根目录带有 `ide/` 目录时，该归档是组合归档，安装时同时安装服务（含 Web UI）与 IDE。安装器支持这种组合归档，当前发布脚本分别构建服务归档与 IDE 归档。
单独下载 IDE 归档时，解压后运行其中的安装脚本，安装器只安装 IDE 组件与启动入口。

同一个 Release 提供 `SHA256SUMS` 校验文件。下载 `SHA256SUMS` 后，计算所下载归档的 SHA-256，并与 `SHA256SUMS` 中对应文件名前的摘要比对。

Linux：

```sh
sha256sum arkcode-service-<version>-linux-x64.tar.gz
```

macOS：

```sh
shasum -a 256 arkcode-service-<version>-darwin-arm64.tar.gz
```

Windows PowerShell：

```powershell
Get-FileHash .\arkcode-service-<version>-win32-x64.zip -Algorithm SHA256
```

`SHA256SUMS` 中的摘要为小写十六进制，`Get-FileHash` 输出大写十六进制，比对时忽略大小写。

## 安装

### Linux 与 macOS

把归档解压到一个临时目录，再运行安装脚本：

```sh
mkdir arkcode-install
tar -xzf arkcode-service-<version>-linux-x64.tar.gz -C arkcode-install
cd arkcode-install
./install.sh
```

归档解压后如果 `install.sh` 没有可执行权限，使用下面的命令运行：

```sh
bash install.sh
```

### Windows

使用 PowerShell 解压归档，并运行安装脚本：

```powershell
Expand-Archive .\arkcode-service-<version>-win32-x64.zip -DestinationPath .\arkcode-install
cd .\arkcode-install
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

也可以在命令提示符中使用 `install.cmd` 运行安装脚本：

```bat
install.cmd
```

### 安装目录

安装器默认把文件写入以下安装目录：

- Unix：`$HOME/.local/share/arkcode`
- Windows：`%LOCALAPPDATA%\ArkCode`

安装结束时会打印实际使用的安装目录。管理命令查找已有安装目录时使用另一套默认值，macOS 为 `$HOME/Library/Application Support/ArkCode`，Linux 在 `/opt/arkcode` 可写时使用 `/opt/arkcode` 并回退到 `$HOME/.local/share/arkcode`。需要避免两套默认值带来的差异时，使用 `--prefix` 指定目录： 

```sh
./install.sh --prefix "$HOME/arkcode"
```

Windows 在 `install.ps1` 或 `install.cmd` 后使用相同的选项：

```bat
install.cmd --prefix "%LOCALAPPDATA%\ArkCode"
```

安装器把服务与随服务发布的 Web UI 写入 `<prefix>/releases/agent-service/<version>/`，Web UI 位于该目录下的 `dist/agents-web/`，把 IDE 写入 `<prefix>/releases/ide/<version>/`，并合并 `<prefix>/components.json` 中已有的组件条目。
重复运行同一个归档的安装器会复用已经暂存的相同发行目录，只刷新注册表与启动入口。

### 命令目录与 PATH

安装器始终在安装目录的 `bin` 目录生成 `arkcode` 与 `arkcode-ide` 启动入口。Windows 的服务 CLI 使用 `arkcode.cmd`。安装 IDE 后，用户可以直接运行带有 Ark Code 图标的 `arkcode-ide.exe`。服务 CLI 还提供别名 `arkcode-agent.cmd`。Git Bash 使用安装目录中同名的无扩展名脚本（`arkcode`、`arkcode-agent`）。

安装器不会修改 `PATH`。省略 `--bin-dir` 时，用户需要把实际安装目录的 `bin` 目录加入 `PATH`。例如在 `~/.profile` 或 `~/.zshrc` 中加入下面的行：

```sh
export PATH="$HOME/.local/share/arkcode/bin:$PATH"
```

示例使用默认安装目录。使用自定义安装目录时，替换为实际安装目录的 `bin` 目录。

Windows 用户需要在用户变量 `Path` 中新增 `%LOCALAPPDATA%\ArkCode\bin`。使用自定义安装目录时，用户把路径改为 `<prefix>\bin`。打开新的终端后，新的 `PATH` 生效。

`--bin-dir <目录>` 让安装器额外在指定目录创建 `arkcode` 与 `arkcode-ide` 的命令入口。目录不存在时安装器会创建它；这个目录需要已经位于 `PATH` 中：

```sh
./install.sh --bin-dir "$HOME/.local/bin"
```

`--no-link` 跳过 `--bin-dir` 指定目录中的额外命令入口创建，安装目录 `bin` 下的 `arkcode` 与 `arkcode-ide` 始终会创建。
`--force` 允许 `--bin-dir` 中不属于 Ark Code 的同名入口被替换；不加 `--force` 时安装器拒绝覆盖其他程序。
`--no-system-entry` 跳过用户级 IDE 启动入口的创建。

### 桌面启动入口

归档包含 IDE 时，安装器创建用户级启动入口。

- macOS：安装器把发行版中的 `Electron.app` 复制到 `<home>/Applications/Ark Code.app`，改写应用名称、标识 `com.arkcode.ide` 与图标，修复框架链接并做 ad-hoc 签名。复制或签名校验失败时安装失败，签名过程中的警告会打印到输出。已有的 `Ark Code.app` 不是 Ark Code bundle 时，安装器拒绝替换。
- Windows：安装器在开始菜单的 Programs 目录创建 `Ark Code.lnk`。快捷方式的目标是 `<prefix>\bin\arkcode-ide.exe`，参数是 `launch`，工作目录是安装目录。快捷方式使用该程序内嵌的 Ark Code 图标。升级 IDE 时，启动器会将指向本安装目录中 `arkcode-ide.cmd` 的默认快捷方式更新为上述入口。快捷方式创建失败时，安装器会输出警告并继续安装。
- Linux：安装器不创建桌面入口。

在 Windows 的任务栏上右键单击 Ark Code 图标，选择 `New Window` 即可打开空窗口。Windows 允许显示最近项目时，`Recent Workspaces` 列出最近使用且仍存在的工作区目录。如果菜单只显示 `New Window`，请检查 Windows 设置中“个性化 > 开始”的最近项目选项。该选项也会影响其他应用。

安装完成后，用户执行下面的命令确认 `arkcode` 可用：

```sh
arkcode --help
```

## 初始化与启动

首次安装后，用户执行初始化。初始化写入服务配置，同时生成自签名证书并创建第一个工作区：

```sh
arkcode setup --username <用户名> --password <密码> --workspace <工作区绝对路径>
```

`--workspace` 接受绝对路径。路径包含空格时，使用引号包裹路径。

初始化结果写入 `<ARKCODE_HOME>/config.json`，证书写入 `<ARKCODE_HOME>/tls/`。`ARKCODE_HOME` 的默认值为 `~/.arkcode`，Windows 的默认值为 `%USERPROFILE%\.arkcode`。

在共享机器上，可以通过 `ARKCODE_USERNAME` 与 `ARKCODE_PASSWORD` 环境变量传入用户名与密码，避免密码出现在 shell 历史中。

启动服务：

```sh
arkcode start
```

`arkcode start` 在后台启动服务，等待 `/api/health` 返回健康状态后退出。

查看运行状态：

```sh
arkcode status
```

`arkcode status` 输出 JSON 格式的运行状态，服务健康时退出码为 0。

查看日志：

```sh
arkcode logs --lines 100
arkcode logs --follow
```

服务日志默认位于 `<ARKCODE_HOME>/logs/arkcode.log`。

停止服务：

```sh
arkcode stop
```

重启服务：

```sh
arkcode restart
```

`arkcode restart` 先停止服务，再重新启动。

初始化时可以追加 `--host` 与 `--port` 修改监听地址与端口。默认值为 `127.0.0.1` 与 `8444`。

## 查看工作区与释放目录占用

在运行服务的机器上执行以下命令，查看服务当前注册的工作区。列表显示工作区的 ID、名称和路径。脚本可以使用 `--json`。

```sh
arkcode workspaces
arkcode workspaces --json
```

准备移动或删除目录时，请先保存工作内容，关闭指向该工作区的 IDE 窗口，并将外部终端的当前目录切换到目标目录之外。
如果需要保留原有的登记和 Memory 关联，请先确认新版服务已生成 `.arkcode/workspace.json`，再按[移动 Ark Code 工作区](pi-ark-session-migration.md#移动-ark-code-工作区)的步骤移动整个目录并打开新路径。

如果需要移除工作区的登记，请从列表中选择工作区，按 ID 或路径执行下列命令之一。相对路径以执行命令时的当前目录为准。

```sh
arkcode detach <workspace-id>
arkcode detach "C:\Projects\Example App"
```

`detach` 会从服务的配置中移除该工作区，停止其中的任务并关闭会话和终端。
服务会等待文件索引和 MCP 列表任务结束，然后解除该工作区的 MCP 订阅。其他工作区仍在使用的共享连接会继续运行。
命令成功后，用户可以自行移动或删除目录。其他工作区继续运行。
服务保留工作区目录及其中的会话文件，也保留原有的 Memory 数据文件。重新添加目录时，服务会沿用目录中的工作区 ID，并建立新的登记记录。原有的 Memory 关联随旧登记移除。

`arkcode service workspaces` 和 `arkcode service detach` 是上述命令的别名。
对于用 `node bin/arkcode.mjs source start` 启动的服务，请在源码仓库中使用 `node bin/arkcode.mjs source workspaces` 和 `node bin/arkcode.mjs source detach <workspace-id>`。

## 访问

服务默认监听 `https://127.0.0.1:8444`。在浏览器打开这个地址，使用初始化时设置的用户名与密码登录。

服务使用自签名证书，浏览器首次访问时会显示证书警告。确认地址与端口正确后，可以继续访问。

自签名证书的主体备用名称包含 `localhost` 与 `127.0.0.1`。通过局域网地址访问时，浏览器会报告证书名称不匹配。

需要局域网访问时，重新执行初始化并指定 `--host 0.0.0.0`：

```sh
arkcode setup --username <用户名> --password <密码> --workspace <工作区绝对路径> --host 0.0.0.0
```

重新执行初始化会重建服务配置、证书与密码哈希。工作区列表按本次参数重建。

初始化只更新配置文件。重启服务使新的监听地址生效：

```sh
arkcode restart
```

然后在主机防火墙上允许 TCP 8444 入站。使用其他端口时，改为对应端口。从局域网内的其他设备访问 `https://<主机地址>:8444`。局域网访问范围应限制在可信网络。

公网访问使用 SSH 隧道，把服务器的回环端口转发到本机。下面的命令使用默认端口 8444：

```sh
ssh -L 8444:127.0.0.1:8444 <用户>@<服务器>
```

隧道建立后，在本机打开 `https://127.0.0.1:8444`。把 8444 直接暴露到公网需要额外的公网访问配置（反向代理、证书与访问控制）。

## 轻量远端连接

需要远端的 Agent 和 Web Terminal 时，可以直接访问服务器上已运行的 Agent Service。轻量连接使用 Web UI，远端按需运行 Agent 与终端。已有的 Remote-SSH 窗口继续独立运行。

### IDE 窗口

在本机 IDE 中选择 **Ark → Open Remote Agents (Lightweight SSH)...**，并输入可信的 OpenSSH 配置别名。请先确认系统的 OpenSSH 已记录主机密钥，且支持非交互登录。远端服务需要在 `127.0.0.1:8444` 提供 HTTPS。

使用远端服务的账号在新窗口登录。关闭这个窗口后，IDE 会结束本次转发并清理临时登录状态。需要完整的编辑能力时，选择 **Open Full Remote Editor...**，然后按 Remote-SSH 的提示选择主机。完整编辑器拥有独立的连接和工作区。

### 浏览器

请在本机选择可信的 SSH 配置别名，确认主机密钥已记录，并确认 OpenSSH 能以非交互方式登录。建议选用专用别名，因为 OpenSSH 也会应用别名中已有的转发配置。以下示例使用 `my-server`。

```sh
arkcode remote-agents my-server
```

在源码工作区的 `app/` 目录中可运行 `node bin/arkcode.mjs remote-agents my-server`。SSH 建立连接后，在浏览器中访问 `https://127.0.0.1:18444/`，并使用远端服务的账号登录。CLI 在前台运行。按下 `Ctrl+C` 可关闭本次转发。

默认情况下，本机的 `127.0.0.1:18444` 转发到服务器的 `127.0.0.1:8444`。如果本机端口已占用，使用 `--local-port` 指定空闲端口。使用 `--remote-port` 指定远端服务的 HTTPS 端口。请依据 SSH 进程的退出状态和浏览器的实际连接结果确认服务是否可达。

## 从 Welcome 和 Open Recent Workspace 打开最近访问的项目

在本机窗口中，Welcome 的 Recent 区域和 Open Recent Workspace 都按用途分组（本机目录、最近登录的 SSH 机器）。
选择本机目录时，IDE 在当前窗口中打开该目录。
选择 SSH 机器时，IDE 在新窗口中连接该机器，并恢复上次打开的目录和当前选择。
在远程窗口中，Recent 显示当前登录目标的最近目录。
关闭最后打开的目录后，下次登录会进入空窗口。你仍可从 Recent 重新打开该目录。

IDE 在本机的 Theia 配置目录中保存 `ssh-history.json` （默认路径为 `<ARKCODE_HOME>/theia/ssh-history.json` ，可通过 `THEIA_CONFIG_DIR` 指定目录）。
使用相同配置目录的 IDE 版本共享记录。
请使用相同的 SSH 用户名和主机地址（或相同的 SSH 别名）重新连接。

## 在 IDE 中重新连接 Remote-SSH

当 SSH 连接正常且远程请求持续等待 15 秒时，IDE 会在右下角显示 `Waiting for the remote workspace…` 通知。
你可以选择 `Reconnect Now` 重新连接，或选择 `Close Remote Connection` 关闭连接。
请求恢复时，通知会自动收起。通知的最长显示时间为 8 秒。
同一段等待期间只提示一次。相邻通知的间隔至少为 60 秒。

连接中断时，远程窗口的右下角会显示主机名和连接状态。页面仍在启动时，窗口中央会显示恢复遮罩和当前阶段，并提供同样的重连与关闭按钮。
如果系统报告网络离线，IDE 会等待网络恢复。
短暂断线时，IDE 在本机后端自动重试 SSH 连接，页面关闭或卡在启动阶段时重试仍会继续。
SSH 隧道断开时，IDE 会按 2 秒、4 秒、8 秒、16 秒与 30 秒的间隔重连，之后保持 30 秒间隔，同一远程连接中的工作区共用重连任务。
重连成功后，IDE 先复用仍然存活的远端后端，工作区页面在原窗口中恢复连接，无需重新加载页面。远端后端已经退出时，IDE 启动新的远端后端并重新加载工作区页面。
远端后端在最后一个页面断开后保留前端连接记录 10 分钟，并在没有页面连接 5 分钟后自动退出。
当提示为 `SSH authentication required` 或 `SSH reconnection failed` 时，请手动重连。

| 操作 | 入口和效果 |
|---|---|
| 立即重连 | 在断线提示或恢复遮罩中选择 `Reconnect Now`，或选择 `Ark → Reconnect to Remote`。重连进行中仍可再次选择，以取消当前尝试并立即重新发起。如果 SSH 要求认证，请按提示输入凭据。 |
| 暂停 SSH 重连 | 选择 `Pause`。需要恢复时，请选择 `Reconnect Now`。 |
| 返回本机 | 选择 `Close Remote Connection`。 |
| 重新加载工作区 | 远端后端已失去原页面的连接记录时，IDE 会自动重新加载前台工作区。也可以在提示或命令面板中选择 `Reload Workspace`。页面启动期间由恢复遮罩显示进度。 |

如果 Editor 和 Terminal 连接正常，只有 Agent 页面提示服务无法连接，请在 Agent 页面选择“重试”，以便立即探测 Agent Service。

从 `Connect to Remote...` 选择之前使用的 SSH 主机。IDE 会恢复上次选中的工作区和工作区栏的顺序。首次选择其他工作区时，IDE 会加载对应的页面。再次选择已经加载的工作区时，IDE 会直接切换页面。

各工作区分别保存上次使用的应用和页面布局。Editor 使用 Theia 保存的文件标签页与分栏。Agent 恢复选中的会话和侧栏宽度。Terminal 恢复侧栏宽度，并在当前的 Theia 后端仍保留原终端时选中对应的标签页。

如果 Agent 页面显示工作区加载超时，请点击 `Retry`。如果 `Loading conversation` 变成超时提示，请在会话列表中重新选择该会话。上述操作会重新读取数据。

## 远端 IDE 目录

Remote-SSH 在远端主目录的 `~/.arkcode-remote` 下保存 IDE 后端、Node.js 运行时与安装暂存文件：

```text
~/.arkcode-remote/
  ide/<version>/
    run/backend.log
    run/backend.json
  node/<nodeDirectory>/
  staging/<timestamp>-<token>/
```

IDE 版本与 Node.js 运行时从暂存目录解压后移动到对应目录。`ide/<version>/run/backend.log` 保存远端后端的输出，每次启动前截断。`ide/<version>/run/backend.json` 记录最近一次启动的进程号、监听端口与启动时间，供排查使用。远端后端以独立会话启动，SSH 断开后继续运行，供后续重连复用。每次连接成功并启动远端后端后，IDE 会保留当前版本与正在运行的版本，并在其余版本中保留最新的两个 IDE 版本与两个 Node.js 运行时。旧布局创建的 `.ark-code-<version>-remote` 目录在超过 10 分钟且对应后端未运行时会被删除，超过 1 小时的暂存目录也会被删除。远端清理失败不会中断已经建立的连接。

## Terminal 的历史回放

IDE 和 Web 的终端宿主会为每个终端保留近期的输出，回放缓冲区的容量上限为 2 MiB（按 UTF-16 存储）。这个上限适用于重新连接时的历史回放。当前页面的滚动记录由终端界面另行管理。

如果 Web 终端的客户端持续落后于输出速度，支持出站积压限制的服务会结束该连接。Web 页面会尝试按上次接收的位置重新连接。持续出现重连提示时，建议将大量输出重定向到文件，并在终端中查看所需的部分。

当断线期间的输出超过保留范围时，终端会显示 `[Earlier terminal output is no longer available.]`，随后显示保留的输出并继续接收新内容。服务更新后，如果旧版 Web 页面提示历史过期，请刷新页面并重新打开终端。需要保留完整日志时，请在运行命令时将输出同时保存到文件。

## 安装目录与管理命令

安装目录的目录结构如下：

```text
<prefix>/
  bin/
    arkcode
    arkcode-ide
    arkcode.mjs
    arkcode-ide.mjs
    platform.mjs
  components.json
  feed/
    index.json
    <component>/<version>/
  releases/
    agent-service/<version>/
      dist/agents-web/
    ide/<version>/
  run/
  logs/
```

`run/` 与 `logs/` 在服务或 IDE 启动后出现。各平台的启动入口见[命令目录与 PATH](#命令目录与-path)。

`components.json` 记录两个组件的管理数据（当前版本、上一版本、服务接口版本与待处理事务），组件为 `agent-service` 与 `ide`。`feed/` 是安装目录下的本地更新源，`feed/index.json` 按组件列出可用版本。

旧版分体发行的安装目录可能包含 `releases/agents-web/<version>/`、`feed/agent-web/` 以及 `components.json` 中的 `agent-web` 条目或 `pending.webPayload` 字段。这些旧条目仍然可以读取，并在下一次写入 `components.json` 或 `feed/index.json` 时移除，旧版 `releases/agents-web` 与 `feed/agent-web` 目录保持原样，供回滚到旧版本使用。

`<ARKCODE_HOME>/install.json` 记录 `servicePrefix` 与 `ideRoot`。服务运行数据（配置、证书、进程状态与日志）位于 `<ARKCODE_HOME>`，默认值为 `~/.arkcode`。

安装方式提供组件更新与回滚命令：

```sh
arkcode update service
arkcode update service --no-restart
arkcode restart
arkcode rollback service
arkcode update ide
arkcode update ide --no-restart
arkcode rollback ide
```

这些命令属于安装方式的管理命令。
首次安装不执行这些命令。
命令从更新源读取组件归档，校验清单与 SHA-256 后安装目标版本。
`update` 与 `rollback` 接受 `service` 与 `ide` 两个组件。`update service` 与 `update ide` 都接受 `--allow-prerelease`、`--check` 与 `--json`，其中 `--json` 需要与 `--check` 一起使用。`rollback` 不接受 `--allow-prerelease`、`--check`、`--json` 与 `--cancel`，`update ide --cancel` 也不受支持。
更新源的选择顺序如下：优先使用 `ARKCODE_RELEASE_FEED` 指定的本地目录或 HTTP 地址；未设置 `ARKCODE_RELEASE_FEED` 时使用 `<prefix>/feed/index.json` 存在时的本地更新源 `<prefix>/feed`；两者都不存在时使用 GitHub Releases，仓库由 `ARKCODE_RELEASE_REPOSITORY` 指定，默认仓库为 `yjr930/ark-code`。
使用前先确认目标版本已经出现在更新源中。

Web UI 位于服务归档的 `dist/agents-web/`，Web UI 的安装、更新、回滚与切换跟随 `agent-service` 一起完成。更新源中的独立 `agent-web` 条目在读取时忽略，并在下一次写入索引时移除。
回滚到旧版分体发行时，如果目标服务发行目录没有 `dist/agents-web/`，运行时使用 `<prefix>/releases/agents-web/<同一版本>/` 作为 Web UI 目录。

服务更新分两个步骤。
`arkcode update service [--to <version>] [--wait]` 下载并安装目标版本，同时在 `<prefix>/components.json` 写入等待重启的事务；不加 `--no-restart` 时，这条命令安装完成后接着执行第二步的切换。
加 `--no-restart` 时，更新任务结束于 `status: ready`，运行中的服务继续提供当前版本，用户随后执行 `arkcode restart` 应用切换。
`arkcode restart` 完成第二步：它停止旧进程，启动目标版本，检查健康状态，提交注册表；新版本启动失败或者健康检查不通过时，它恢复上一版本。
`arkcode update service --cancel [--job <id>]` 丢弃等待重启的暂存更新，注册表清空等待中的事务，服务继续提供当前版本。
`arkcode update service --check --json` 打印更新源里的候选版本与兼容性判断，命令执行前后注册表保持相同的值。
Agent Service 的候选版本查询与更新请求接受 `allowPrerelease` 参数，省略时默认允许预发布版本，显式传入 false 时只检查稳定版本。About 对话框与 Web UI 的 Include pre-releases 复选框默认勾选，并把取值传给服务接口。
当 IDE 连接到远程 Agent Service 时，候选版本查询与更新通过已连接服务的 API 执行，并使用远程服务器的安装目录；IDE 本机的安装目录命令行只用于已连接服务是同一台主机上的安装版服务。
`arkcode status --json` 打印当前版本、安装方式与等待中的更新。
`arkcode update` 与 `arkcode rollback` 默认在后台启动更新进程；需要等待完成时加 `--wait`，命令会打印更新任务的日志路径。

在 Web UI 确认重启后，服务把 `arkcode __switch --job <jobId>` 作为分离进程启动，然后等待 `<prefix>/run/restart.json` 出现与该任务号匹配的记录和存活的 pid。
接管进程记录接管之后，服务结束自己的进程。
接管进程没有在时限内记录接管时，服务继续运行。

IDE 的更新同样分两个步骤。
`arkcode update ide [--to <version>] [--allow-prerelease] [--no-restart]` 下载、校验并暂存目标版本，同时把等待重启的事务写入 `<prefix>/components.json`。
不加 `--no-restart` 时，命令在暂存后继续执行切换与重启。
加 `--no-restart` 时，事务保持等待重启状态，IDE 继续运行当前版本。
`arkcode __switch --job <jobId>` 执行 IDE 的切换：它停止 `<prefix>/run/ide.json` 记录的旧 IDE 进程，启动目标版本并沿用记录中的工作区，新进程存活 3 秒后提交注册表。
目标版本在 3 秒内退出时，切换进程启动回滚版本，撤回事务并把任务标记为 `rolled-back`。
回滚版本也无法启动时，切换进程保留 `pending` 事务并把任务标记为 `failed`，日志路径写入任务记录。
`arkcode update ide --cancel` 不受支持，只有 `service` 组件可以取消等待重启的任务。
Ark Code IDE 的 About 对话框在本地取消等待重启的 IDE 任务：它清空 `<prefix>/components.json` 的 `pending`，并把任务标记为 `cancelled`。该操作直接执行，没有确认区。

被打断的重启会在 `<prefix>/components.json` 留下等待中的事务。
`arkcode start` 与 `arkcode serve` 在提供服务之前解析服务组件的等待事务：启动目标版本并检查健康状态，通过后提交注册表；目标版本不能启动时，启动上一版本并把失败写入任务记录。
IDE 的等待事务通过 `arkcode __switch --job <jobId>` 或 About 对话框完成切换。

0.5.0 安装的更新器使用旧的 `agent-` tag 前缀。升级到使用 `service-` 前缀的版本时，重新运行新归档中的安装脚本覆盖安装。开发者可以在 `app/` 中执行 `node bin/arkcode.mjs source build` 来构建源码，已有的安装记录保持原样。

本地更新源使用 `<更新源>/<component>/<version>/` 目录与 `<更新源>/index.json` 索引。
安装目录下的本地更新源是 `<prefix>/feed`，`<component>` 取值为 `agent-service` 或 `ide`，每个版本目录放置归档与 `SHA256SUMS` 文件。旧版 `feed/agent-web/<version>/` 目录保持原样，`feed/index.json` 中的 `agent-web` 数组在下一次写入时移除。
`arkcode release <service|ide> [--from <releaseDir>] [--feed <dir>] [--no-inject] [--notes <text>] [--no-publish]` 在源码检出中生成一个组件的归档与 `SHA256SUMS`，并合并本地更新源。`--no-publish` 被接受且不执行发布。`release web`、`update web`、`rollback web` 与 `inject web` 会提示 Web UI 随 `agent-service` 发布，并给出对应的 `service` 命令。
`arkcode release` 在 `<prefix>/components.json` 列出该组件时，自动把产物注入 `<prefix>/feed/<component>/<version>/` 并合并 `<prefix>/feed/index.json`，`--no-inject` 跳过注入。
`arkcode inject <service|ide> --from <feed-dir> [--version <version>] [--prefix <path>]` 把更新源里的一个组件版本目录复制到 `<prefix>/feed/<component>/<version>/`，并合并 `<prefix>/feed/index.json`。

在源码工作区的 `app/` 中执行 `node scripts/arkcode-dev/arkcode.mjs prerelease --component service` 时，启动器将服务归档和合并后的 `index.json` 写入工作区的 `release/prerelease/service/feed`。
执行 `node scripts/arkcode-dev/arkcode.mjs prerelease --component ide` 时，非旧版布局的启动器在创建快照后把 IDE 归档和 `index.json` 写入 `release/prerelease/ide/feed/ide/<version>/`，旧版布局只创建快照。
安装方式使用该更新源时，先将 `ARKCODE_RELEASE_FEED` 设为该目录的绝对路径，再执行 `arkcode update service --to <version> --allow-prerelease` 或 `arkcode update ide --to <version> --allow-prerelease --no-restart --wait`。
开发与发布流程见 [项目管理规范](../standard/README.md)。

## 保留与清理

安装目录会保存发行目录、本地更新源、更新任务记录、更新日志与临时文件。更新与回滚不会自动删除这些内容，安装目录会随着更新持续增长。`arkcode prune` 按固定规则清理安装目录，`arkcode update`、`arkcode rollback` 与 `arkcode __switch` 在任务成功结束后也会自动执行同一套清理。

清理保护由 `<prefix>/components.json` 引用的全部路径，包括 `agent-service` 与 `ide` 两个组件的 `current` 与 `previous` 路径，以及 `pending` 事务的 `targetPath`、`rollbackPath` 与 `previousPath`。当前版本、上一版本与等待提交的目标版本目录不会被删除，回滚与切换所需的发行目录因此始终保留。旧版 `pending.webPayload` 在读取时忽略，并在下一次注册表写入时移除。

`releases/agent-service` 与 `releases/ide` 下只删除名称符合 SemVer 且未被保护的版本目录。名称不符合 SemVer 的目录与普通文件保持原样，符号链接条目会被跳过。旧版 `releases/agents-web` 与 `feed/agent-web` 目录保持原样，供回滚到旧版本使用。清理不会删除 `<prefix>/releases/<componentDir>`、`<prefix>/feed/<component>`、`<prefix>/run/jobs`、`<prefix>/logs` 与 `<prefix>/.tmp` 之外的任何路径。

`feed/index.json` 按组件清理版本数组与 `<prefix>/feed/<component>/<version>` 目录。每个组件保留一个严格高于当前版本的最高版本作为更新候选，并保留该组件在 `pending` 事务中的目标版本。当前版本尚未记录时保留最新的一个版本。其余版本条目从索引移除，对应版本目录也会删除，包括与当前版本相等的归档。索引中的其他顶层字段保持原样，旧版 `agent-web` 数组在下一次写入时移除，清理程序不删除 `<prefix>/feed/agent-web` 目录。写入使用临时文件与原子重命名，所有组件数组为空时仍然保留 `index.json`。

`run/jobs` 按文件修改时间保留最新的 20 个任务记录。`logs/update-<jobId>.log` 在对应任务记录不存在时删除。`logs/ide-launch.log` 大于 5 MB 时重命名为 `logs/ide-launch.log.1` 并替换已有的 `.1` 文件，当前文件在重命名后不存在。服务自身的日志不会被清理。`<prefix>/.tmp` 中超过 24 小时的条目与空目录会被删除，等待中的任务目录与包含锁文件的目录会被跳过。

手动清理命令如下：

```sh
arkcode prune --dry-run
arkcode prune
arkcode prune --dry-run --prefix "$HOME/arkcode"
```

`arkcode prune --dry-run` 只打印计划删除的版本、任务数量、日志轮换与预计释放空间，并在每行输出前加 `DRY RUN` 标记，不会改动任何文件。不加 `--dry-run` 时执行实际清理并打印相同格式的摘要。`--json` 输出结构化的清理报告。未提供 `--prefix` 时使用注册表所在的已安装前缀，提供 `--prefix <path>` 时以指定目录作为安装前缀，目录或 `<prefix>/components.json` 不存在时命令以失败退出。

自动清理在更新任务以 `succeeded`、`done`、`ready` 或 `rolled-back` 状态结束时执行，也在 `__switch` 成功处理服务或 IDE 切换后执行。自动清理出错时只向任务日志写入警告，更新任务本身的退出状态不受影响。

提交 `pending` 事务时，如果目标发行目录包含 `bin/arkcode.mjs`、`bin/platform.mjs` 或 `bin/arkcode-ide.mjs`，安装器或更新器会把这些文件通过临时文件与原子重命名刷新到 `<prefix>/bin`。目标目录缺少某个文件时跳过对应的刷新，已安装引导命令的后续版本因此可以随应用内更新生效。

## IDE

`arkcode-ide` 启动已安装的 IDE 发行版本，并提供组件命令的转发入口：

```sh
arkcode-ide launch [workspace]
arkcode-ide version
arkcode-ide help
```

`arkcode-ide version` 显示组件注册表中的 IDE 版本。如果安装目录内仅安装了 Agent Service，命令会输出 `unknown`。请使用 `arkcode status --json` 查看服务版本。

`arkcode-ide launch [workspace]` 读取 `<prefix>/components.json` 中 `ide` 组件的当前版本目录并启动其中的 Electron。macOS 上存在 `<home>/Applications/Ark Code.app` 时，启动器改为启动该应用 bundle 的可执行文件，并通过 `ARKCODE_WORKSPACE` 传入工作区。省略 `workspace` 参数时，启动器从 Theia 配置目录（默认 `<ARKCODE_HOME>/theia`，可用 `THEIA_CONFIG_DIR` 覆盖）的 `recentworkspace.json` 选择第一个仍然存在的最近工作区。`launch` 忽略以 `-` 开头的参数，因此 macOS 传入的 `-psn_*` 参数不会影响启动。启动器只支持带子命令的调用形式，`arkcode-ide` 后直接跟工作区路径的写法不支持。

启动器把运行中的 IDE 记录在 `<prefix>/run/ide.json`，字段包括 `pid`、`version`、`releasePath`、`workspace` 与 `startedAt`。记录中的进程仍然存活时，`launch` 不启动第二个进程，它在 macOS 上用 `open -a` 激活已运行 IDE 的 Electron 应用 bundle，并输出 `action: already-running` 与已有记录。

`arkcode-ide` 的其他子命令转发给 `<prefix>/bin/arkcode.mjs`，包括 `update`、`rollback`、`inject`、`release`、`components` 与 `status`。

在 Ark Code 的 Ark 菜单中打开 About Ark Code 对话框更新 IDE。
对话框包含 `Ark Code` 与 `Agent Service` 两个标签页，内容宽度最大约 920 px，最大高度约 84vh。
两个标签页共用顶部卡片，卡片显示版本、来源标识与来源说明，来源标识显示 `Installed release` 或 `Source build`。
Updates 卡片提供 Check for updates 按钮、默认勾选的 Include pre-releases 复选框、候选版本卡片与更新按钮，候选版本卡片显示版本、大小、来源、归档名称与兼容性说明，更新按钮在 Ark Code 标签页显示 `Update to <version>`，在 Agent Service 标签页显示 `Update`。
回滚入口位于 Updates 卡片的次要操作区，点击后展开内联确认区，确认按钮显示目标版本。
任务卡片显示实时耗时、下载进度条与 Check、Download、Verify、Install、Restart 五个步骤，步骤显示各自的起止时间与状态。
`Ark Code` 标签页的 Restart to Update 与 Roll back 都有内联确认区，Cancel update 直接执行。
Restart to Update 的确认区确认后请求重启并关闭窗口。
失败或回滚的任务显示失败步骤、错误文本、日志路径与 Try again 按钮。
Installation details 默认折叠，展开后显示版本、来源、通道、安装前缀、发行路径或源码路径与上一发行路径。
`Source build` 下界面显示 `Updates require an installed release. This copy runs from local source files.`，检查更新、更新与回滚按钮不可用，命令行与后端返回 `Ark Code updates require an installed release.`。
`Agent Service` 标签页显示单个服务组件、服务版本、来源、Service API、当前与上一发行路径、随服务捆绑的 Web UI 路径、更新源、已连接 IDE 客户端与最新任务日志。
该标签页的 Include pre-releases 复选框默认勾选，检查更新与更新请求会把取值传给服务接口，使 IDE 可以更新 agent-service 的预发布版本。
该标签页的 Restart now 在勾选确认项后开始 5 秒倒计时，倒计时结束后请求服务重启，并轮询 `/api/health` 直到服务报告目标版本，界面提示重新加载以使用更新后的 Web UI。
Agent Service 的 Cancel update 直接执行，失败任务显示失败步骤、错误文本、日志路径与 Try again 按钮。
Web UI 仍通过 Settings > Maintenance 页面管理服务更新，该页面显示 Web UI 随 Agent Service 一同发布。

macOS 上已安装 IDE 的启动入口是 `<home>/Applications/Ark Code.app`，Windows 上是指向 `<prefix>\bin\arkcode-ide.exe launch` 的开始菜单快捷方式。
源码检出的 IDE 使用仓库内的开发启动器 `app/scripts/arkcode-dev/arkcode.mjs` 启动，常用命令有 `build --label <label>`、`start <label>`、`preview` 与 `stop <name|pid>`。

## 故障排查

### 排查内存占用

在支持内存诊断的服务版本上，先登录 Web UI，再在同一浏览器中访问服务地址下的 `api/diagnostics/memory`（例如 `https://127.0.0.1:8444/api/diagnostics/memory`）。如果服务部署在子路径下，请保留该路径。

接口返回 Agent Service 主进程的内存读数（单位为字节）与当前的资源计数。建议在正常使用和关闭工作区后分别采样。观察 `process.heapUsed` 时，同时记录 `process.rss` 与 `process.external`。`process.arrayBuffers` 属于 `process.external` 的一部分。

`sessions.cachedDisplayMessages` 统计服务保留的显示消息数量。支持显示缓存回收的版本会在最后的客户端断开时清理缓存。空闲扫描也会清理当前没有待处理工作的会话的显示缓存。此时 `sessions.loaded` 与 `sessions.connected` 可以保持原值。下次请求会话快照时，服务会重建显示结果。

在支持按需加载委派历史的版本中，`subagents.runs` 表示服务当前保留的完整委派记录数量。查看会话列表时，服务可以根据摘要展示来源。打开子会话后，服务还会读取其父会话的其他委派记录。`subagents.serializedRuns` 统计用于跳过重复写入的缓存条目。

`sessions.mcpSessionRegistrations` 统计每个 Session 注册的 MCP 工具所对应的服务器数量，再对所有 Session 求和。多个 Session 可以共享同一条连接。需要了解实际子进程占用时，请使用[Linux 采样工具](../plans/rust-migration.md#现场采样)。`terminals` 统计 Web 终端，桌面 IDE 的终端由 Theia 后端管理。

### `arkcode: command not found`

`<prefix>/bin` 没有加入 `PATH`，或者安装时使用了其他 `--bin-dir`。重新打开终端，然后执行 `which arkcode` 检查命令位置；Windows 使用 `where arkcode`。

### Node.js 版本不满足

安装器报告 Node.js 版本错误时，执行 `node --version` 检查版本。安装 Node.js 22.19.0 或更新版本。确认 `node` 位于 `PATH`。`arkcode` 命令本身不检查 Node.js 版本。

### macOS 启动时报 `spawn-helper` 权限错误

解压或复制安装目录可能丢失 `spawn-helper` 的可执行权限，node-pty 1.1.0 的 npm 包本身也发布成 0644，`arkcode start` 之后新建终端会报 `posix_spawnp failed.`。服务启动时会自动给解析到的 `spawn-helper` 补执行位，并在 `arkcode logs` 里记录修复路径，所以正常情况下不需要手动处理。

需要提前修复整个检出或安装目录时，执行：

```sh
node <app>/scripts/fix-node-pty-permissions.mjs "<directory>"
node <app>/scripts/fix-node-pty-permissions.mjs --check "<directory>"   # 只检查，缺失时退出码为 1
```

`npm ci` 与 `npm install` 的 postinstall 会对源码检出执行同一个脚本。需要手动修复某个安装版本时，按芯片架构执行：

```sh
chmod +x "<prefix>/releases/agent-service/<version>/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper"
```

Intel Mac 把路径中的 `darwin-arm64` 改为 `darwin-x64`。确认 `spawn-helper` 与 `pty.node` 位于同一个 `prebuilds/darwin-*` 目录。源码构建的实例可能在 `node_modules/node-pty/build/Release/` 下生成 `spawn-helper`。

### Windows 启动时报原生模块加载错误

如果 `arkcode start` 报告缺少运行库 DLL，安装 x64 版本的 Microsoft Visual C++ Redistributable，然后重新执行 `arkcode start`：

https://aka.ms/vs/17/release/vc_redist.x64.exe

### Linux 启动时报 `GLIBC_... not found`

Linux 归档在 Ubuntu 24.04 环境中构建，并在该环境验证。归档中的 Linux 原生模块引用的最高 glibc 符号为 `GLIBC_2.34`，完整运行环境还需要目标机器上的 Node.js 与系统库，最低 glibc 版本没有完整验证。使用更旧的发行版时，先在目标环境执行 `arkcode start` 并查看 `arkcode logs`；如果原生模块加载失败，可以在目标环境从源码构建服务，或者升级发行版。

### 其他启动问题

先执行 `arkcode status` 查看服务状态，再执行 `arkcode logs --lines 200` 查看最近的日志。

## 开发与调试入口

### 并行运行源码版与安装版

在源码工作区的 `app/` 中执行以下命令。`source` 命令使用本地的服务和 Web 构建产物、独立的默认配置目录与源码模式标记。配置与环境变量可以在源码版与安装版之间共享，来源标识以实际运行的发行路径为准，即使终端继承了安装版的环境变量，源码版仍报告 `installed: false` 与 `origin: "source"`，About 对话框显示 `Source build`。安装版发行目录包含独立文件，源码目录的删除、移动或故障不会影响安装版。

```sh
node bin/arkcode.mjs source build
node bin/arkcode.mjs source setup --workspace "<工作区绝对路径>" --port 8445
node bin/arkcode.mjs source start
node bin/arkcode.mjs source status --json
node bin/arkcode.mjs source stop
```

首次初始化前，请设置临时的环境变量（`ARKCODE_USERNAME`、`ARKCODE_PASSWORD`）。`setup` 会写入配置和证书，请在初始化后清除凭据环境变量。后续启动时直接执行 `source start`。
源码版默认使用 `~/.arkcode-source` 和端口 `8445`。如需更换目录，请在上述命令中保持相同的 `ARKCODE_SOURCE_HOME` 值，并选择与安装版分开的目录。端口已占用时，请为源码版选择空闲端口。
在 `source status --json` 的输出中确认 `installed: false`、`healthy: true` 和源码版的 `home`。使用 `arkcode status --json` 单独检查安装版。

#### 源码版的 Rust 查询实验

Agent Service 的默认查询实现为 TypeScript，终端的默认实现为 `node-pty`。以下命令在可信的源码工作区内构建可选程序，并在合成会话与临时终端中验证结果。请从 `app/` 目录执行命令，并使用 Cargo 的默认输出位置。

```sh
npm run build:agents
npm run build:agent-service
cargo build --locked --release --manifest-path rust/session-pages/Cargo.toml --example source_status --example session_search
cargo build --locked --release --manifest-path rust/pty-host/Cargo.toml
node scripts/session-source-integrated.mjs
node scripts/session-index-integrated.mjs
node scripts/session-search-parity.mjs
node scripts/pty-host-shell.mjs
```

在启动目标进程前设置需要验证的环境变量。值为 `1` 时启用对应功能。恢复默认值时，在下次启动前移除相应变量。

| 环境变量 | 作用 |
| --- | --- |
| `ARKCODE_RUST_SESSION_SOURCE` | 在服务中启用记忆来源查询和链接分页索引 |
| `ARKCODE_RUST_SESSION_SEARCH` | 在服务中启用全文搜索的候选行筛选 |
| `ARKCODE_RUST_PTY` | 在目标组件中为新建的终端启用 Rust 宿主。Web 使用 Agent Service 的环境，桌面终端使用 Theia Backend 的环境 |

如需在查询进程退出后保留可重建的索引，请另将 `ARKCODE_RUST_INDEX_DIR` 设为服务账号专用的绝对路径。请选择工作区以外的目录。Unix 现有目录的权限应为 `0700`。保留原始的会话 JSONL。

源码版的启动命令为 `node bin/arkcode.mjs source start`。安装版需要包含目标平台的可选原生组件。构建方式见[开发与发布流程](../standard/README.md#可选的-rust-组件)。查询失败时服务可以使用 TypeScript。终端在确认启动失败时可以回退到 `node-pty`。若宿主在运行期间退出，用户需要新建终端并检查之前的命令是否已经生效。性能对照见[迁移计划](../plans/rust-migration.md#联合验证)。

### 迁移旧安装的依赖链接

旧版的源码安装命令可能将服务的 `node_modules` 链接到源码工作区。迁移工作区前，请在与已安装服务版本和依赖声明一致的源码仓库中恢复 npm workspace 链接，然后在 `app/` 中执行以下命令：

```sh
node scripts/repair-service-dependencies.mjs --prefix "<安装目录的绝对路径>" --dry-run
node scripts/repair-service-dependencies.mjs --prefix "<安装目录的绝对路径>"
```

请先核对预览结果中的服务目录和链接目标，再执行修复命令。修复工具会检查组件状态，并在安装目录中准备独立的生产依赖。切换后的校验失败时，工具会尝试恢复原链接。工具将备份路径输出到终端，备份位于安装目录的 `.recycle_bin/` 下。
运行中的服务仍可能使用已加载的模块。请先结束需要保留的会话，再通过安装版 CLI 执行 `arkcode restart` 和 `arkcode status --json`。请在确认服务健康后再移动原工作区。

发行版的初始化入口为 `arkcode setup`，启动入口为 `arkcode start`。源码开发与调试流程见 [项目管理规范](../standard/README.md)。
