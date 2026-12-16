# 当前环境

日期：2026-08-16

- 开发环境：Ubuntu 26.04 LTS，WSL 2
- Node.js：v24.19.0
- npm：11.17.0
- Theia：v1.74.0，代码位于工作区 `env/theia`
- Windows 源码路径：`D:\workspace\arkcode\env\theia`
- WSL 源码路径：`/mnt/d/workspace/arkcode/env/theia`
- 当前阶段：桌面端优先，初步不开发 Web UI
- Theia 桌面端示例：`~/theia/examples/electron`
- Windows 桌面端验证环境：已建立，Theia Electron 示例已成功启动
- Windows 原生模块工具：Visual Studio Build Tools 17.14，含 MSVC v143 x64/x86 Spectre 缓解库
- 本项目应用目录：`app`，已建立 Theia Electron 应用骨架和 `@arkcode/app-bar` 扩展

## macOS 环境

日期：2026-12-08

- 系统：macOS 26.1，Apple Silicon（arm64）
- 原生模块工具：Xcode Command Line Tools，Python 3.14
- Node.js：v24.23.0（Homebrew `node@24`，keg-only，使用前把 `/opt/homebrew/opt/node@24/bin` 放到 PATH 前面）
- npm：11.x（随 node@24）
- 工作区布局：`<workspace>/app` 是本仓库，开发启动器的快照与状态保存在 `<workspace>/release`，临时工作保存在 `<workspace>/.onetime`，发版凭据保存在 `<ARKCODE_HOME>/credentials/github-token`
- 原生模块：`theia rebuild:electron` 编译 `drivelist`、`keytar`、`native-keymap`；`node-pty` 使用自带的 `prebuilds/darwin-arm64`
- IDE 启动入口：已安装 IDE 使用 `<home>/Applications/Ark Code.app`，开发实例使用 `scripts/arkcode-dev/arkcode.mjs` 启动

安装依赖时注意：

- shell 环境里有 `NODE_ENV=production` 时，`npm ci` 会跳过 devDependencies，随后 `patch-package` 报 command not found。安装前执行 `unset NODE_ENV`。
- 不要用 Homebrew 升级或安装其他 Node 版本时顺带升级共享库（例如 `simdjson`），否则已安装的 `node` 可能无法启动；出现时执行 `brew upgrade node` 修复。
