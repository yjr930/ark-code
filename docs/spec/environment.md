# 当前开发环境

本文记录当前开发与验证所用的主机环境与工作区布局。环境信息随主机变化，更新时修改本文即可。

## 当前主机

- 操作系统：macOS 26.1，Apple Silicon（arm64）
- 原生构建工具：Xcode Command Line Tools，Python 3.14
- Node.js：`/opt/homebrew/opt/node@24/bin/node` 为 v24.23.0，当前 `PATH` 默认解析到 Homebrew 的 node v26.14.0
- npm：11.x
- Theia：以 npm 包形式使用 v1.74.0，依赖位于 `app/node_modules`，工作区没有 Theia 源码检出

## 工作区布局

- `app/` 是本仓库，Eclipse Theia Electron 应用与自研包
- `release/` 保存开发启动器生成的快照、更新源、状态与运行实例记录
- `.onetime/` 保存临时日志、实验文件与一次性脚本
- `.recycle_bin/` 保存清理程序移动的过期产物
- `<ARKCODE_HOME>/credentials/github-token` 保存发版凭据，默认 `<ARKCODE_HOME>` 为 `~/.arkcode`
- 已安装 IDE 位于 `<home>/Applications/Ark Code.app`，开发实例通过 `scripts/arkcode-dev/arkcode.mjs` 启动

## 平台验证

共享代码的检查可以在 macOS 主机执行。Windows 桌面端的构建与验证在 Windows 主机进行，macOS 桌面端的构建与验证在 macOS 主机进行。发布前的双平台验证项见 [项目管理规范](../standard/README.md#双平台冒烟清单)。

## 环境注意事项

- shell 环境中存在 `NODE_ENV=production` 时，`npm ci` 会跳过开发依赖，随后 `patch-package` 无法执行。安装依赖前执行 `unset NODE_ENV`。
- 原生模块 `drivelist`、`keytar` 与 `native-keymap` 通过 `theia rebuild:electron` 编译，`node-pty` 使用 `prebuilds/darwin-arm64` 中的预编译产物。
- 使用 Homebrew 升级 Node 时避免同时升级共享库。共享库升级后 `node` 无法启动时可以执行 `brew upgrade node` 修复。
