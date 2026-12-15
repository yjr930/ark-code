# 安装与运行 Ark Code Agent

本文说明 Ark Code Agent 发行版的下载校验流程与安装运行步骤。

## 适用范围

本指南适用于 `agent-service` 与随服务一起发布的 Web UI。

发行归档通过安装脚本提供以下命令：

- `arkcode`：管理 `agent-service` 与 Web UI。
- `arkcode-ide`：为后续 IDE 发行通道保留的命令，当前是占位入口。

桌面 IDE 不在本次发行范围内。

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

服务归档已经包含 Web UI，首次安装使用服务归档即可。Web 归档 `arkcode-web-<version>.tar.gz` 用于组件更新源。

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

安装结束时会打印实际使用的安装目录。需要安装到其他目录时，使用 `--prefix`：

```sh
./install.sh --prefix "$HOME/arkcode"
```

Windows 在 `install.ps1` 或 `install.cmd` 后使用相同的选项：

```bat
install.cmd --prefix "%LOCALAPPDATA%\ArkCode"
```

### 命令目录与 PATH

安装器始终在安装目录的 `bin` 目录生成 `arkcode` 与 `arkcode-ide` 启动入口。Windows 上的入口文件为 `arkcode.cmd` 与 `arkcode-ide.cmd`。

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

`--no-link` 跳过额外命令入口的创建。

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
  releases/
    agent-service/<version>/
    agents-web/<version>/
  run/
  logs/
```

`run/` 与 `logs/` 在服务启动后出现。Windows 的启动入口为 `arkcode.cmd` 与 `arkcode-ide.cmd`。Web 组件的目录名为 `agents-web`，组件名为 `agent-web`。

`components.json` 记录组件管理数据（当前版本、上一版本、服务接口版本与待处理事务）。

`<ARKCODE_HOME>/install.json` 记录 `servicePrefix` 与 `ideRoot`。服务运行数据（配置、证书、进程状态与日志）位于 `<ARKCODE_HOME>`，默认值为 `~/.arkcode`。

安装方式提供服务更新与回滚命令：

```sh
arkcode update service
arkcode update service --no-restart
arkcode restart
arkcode rollback service
```

这些命令属于安装方式的管理命令。
首次安装不执行这些命令。
命令从更新源读取服务归档，校验清单与 SHA-256 后安装目标版本。
更新源由 `ARKCODE_RELEASE_FEED` 指定为本地目录或 HTTP 地址，或者由 `ARKCODE_RELEASE_REPOSITORY` 指定为 GitHub 仓库。
默认仓库为 `yjr930/ark-code`。
使用前先确认目标版本已经出现在更新源中。

agent web 的产物随服务归档一起发布，Web UI 的安装、回滚与切换跟随服务一起完成。
服务更新命令只接受 `service` 组件，更新源内同版本的服务归档与 Web 归档在同一个事务里安装。

服务更新分两个步骤。
`arkcode update service [--to <version>] [--wait]` 下载并安装目标版本，同时在 `<prefix>/components.json` 写入等待重启的事务；不加 `--no-restart` 时，这条命令安装完成后接着执行第二步的切换。
加 `--no-restart` 时，更新任务结束于 `status: ready`，运行中的服务继续提供当前版本，用户随后执行 `arkcode restart` 应用切换。
`arkcode restart` 完成第二步：它停止旧进程，启动目标版本，检查健康状态，提交注册表；新版本启动失败或者健康检查不通过时，它恢复上一版本。
`arkcode update service --cancel [--job <id>]` 丢弃等待重启的暂存更新，注册表清空等待中的事务，服务继续提供当前版本。
`arkcode update service --check --json` 打印更新源里的候选版本与兼容性判断，命令执行前后注册表保持相同的值。
`arkcode status --json` 打印当前版本、安装方式与等待中的更新。
`arkcode update` 与 `arkcode rollback` 默认在后台启动更新进程；需要等待完成时加 `--wait`，命令会打印更新任务的日志路径。

在 Web UI 确认重启后，服务把 `arkcode __switch --job <jobId>` 作为分离进程启动，然后等待 `<prefix>/run/restart.json` 出现与该任务号匹配的记录和存活的 pid。
接管进程记录接管之后，服务结束自己的进程。
接管进程没有在时限内记录接管时，服务继续运行。

被打断的重启会在 `<prefix>/components.json` 留下等待中的事务。
`arkcode start` 与 `arkcode serve` 在提供服务之前解析这个事务：启动目标版本并检查健康状态，通过后提交注册表；目标版本不能启动时，启动上一版本并把失败写入任务记录。

0.5.0 安装的更新器使用旧的 `agent-` tag 前缀。升级到使用 `service-` 前缀的版本时，重新运行新归档中的安装脚本覆盖安装。已有安装记录时，源码检出中的 `arkcode build` 会按已安装模式运行并拒绝构建；需要源码安装时，先使用独立的 `ARKCODE_HOME` 或移走 `<ARKCODE_HOME>/install.json`。

本地更新源使用 `<更新源>/<component>/<version>/` 目录与 `<更新源>/index.json` 索引。

在源码工作区的 `app/` 中执行 `node scripts/arkcode-dev/arkcode.mjs prerelease --component service` 时，启动器将服务归档和合并后的 `index.json` 写入工作区的 `release/prerelease/service/feed`。
安装方式使用该更新源时，先将 `ARKCODE_RELEASE_FEED` 设为该目录的绝对路径，再执行 `arkcode update service --to <version> --allow-prerelease`。
开发与发布流程见 [项目管理规范](../standard/README.md)。

## IDE

`arkcode-ide` 是为后续 IDE 发行通道保留的命令。当前发行版安装这个命令的占位入口。执行 `arkcode-ide help` 或 `arkcode-ide version` 可以查看保留状态，其他子命令会提示 IDE 尚未打包。

桌面 IDE 不在本次发行范围内。IDE 的正式发行通道使用 `ide-<version>` tag，当前没有对应的 Release 资产。

## 故障排查

### `arkcode: command not found`

`<prefix>/bin` 没有加入 `PATH`，或者安装时使用了其他 `--bin-dir`。重新打开终端，然后执行 `which arkcode` 检查命令位置；Windows 使用 `where arkcode`。

### Node.js 版本不满足

安装器或 `arkcode` 报告 Node.js 版本错误时，执行 `node --version` 检查版本。安装 Node.js 22.19.0 或更新版本。确认 `node` 位于 `PATH`。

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

`node dist/index.js` 与 `node scripts/setup.mjs` 属于开发与调试入口。发行版用户使用 `arkcode setup` 与 `arkcode start`；这两个 Node.js 命令用于源码检出中的调试。

发行版的初始化入口为 `arkcode setup`，启动入口为 `arkcode start`。源码开发与调试流程见 [项目管理规范](../standard/README.md)。
