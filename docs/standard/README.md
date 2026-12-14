# 项目管理规范

## 目录

- [开发测试环境](#开发测试环境)
- [跨平台开发规则](#跨平台开发规则)
- [核心上游依赖管理](#核心上游依赖管理)

## 开发测试环境

Web UI 由 `packages/agents-web` 提供，由 `packages/agent-service` 托管，IDE 连接该服务。

桌面端需要同时支持 Windows 和 macOS，两个平台都持续迭代。

共享代码的开发和检查可以在 WSL 或 macOS 中进行。

Windows 桌面端的构建和验证在 Windows 主机上进行。

macOS 桌面端的构建和验证在 macOS 主机上进行，环境见 `docs/spec/environment.md`。

## 跨平台开发规则

- 两个平台共用同一套代码与同一个 Git 分支，不维护平台分支。
- 业务代码不直接判断平台。平台差异集中在下列位置，新增差异也放在对应位置：
  - Electron 主进程窗口与菜单：`packages/*/src/electron-main`
  - Electron 前端外壳：`packages/*/src/electron-browser`
  - 主机侧系统调用（shell、路径、外部程序）：`packages/agent-service/src` 中的 `terminal-shells.ts`、`terminal.ts`、`node-pty-spawn-helper.ts`、`file-links.ts`，以及 `packages/agents/src/backend/agent-service/external-links.ts`
  - 界面快捷键文字：`packages/agents/src/ui/keyboard.ts`，Theia 包使用 `@theia/core/lib/common/os` 的 `isOSX`
  - 开发启动器：`scripts/arkcode-dev/arkcode.mjs` 顶部的平台常量与 `killProcessTree`、`activateWindow`
- 快捷键使用 Theia 的 `ctrlcmd` 写法；界面上显示的快捷键文字按平台显示。
- 主机平台与界面平台可能不同（Web 外壳可以连接另一台主机）：判断键盘习惯读取客户端平台，判断 shell 与路径读取主机平台。
- 修改了平台相关的位置时，提交说明写明在哪个平台验证过，另一个平台的验证列入待验证事项。
- 开发验证启动实例时使用启动器的 `--cdp 9233`，通过 CDP 完成截图、读取 DOM 与注入按键；用户启动脚本不携带该选项。
- 发布版本前，两个平台都按 [双平台冒烟清单](#双平台冒烟清单) 验证。

### 双平台冒烟清单

1. 全量构建 `npm run build` 成功，原生模块 rebuild 无错误。
2. 启动后主窗口进入 ready 状态，插件同步数量与上一版本一致。
3. 应用栏位于窗口左侧，菜单行位于窗口顶部，Agent、Editor、Terminal、Browser 四个应用都能切换。
4. 窗口控件与拖动区：三个窗口按钮（最小化、最大化、还原）在右上角可见可点；菜单行空白与全区域应用的标题条带可以拖动窗口，可点击元素（菜单项与应用栏按钮）保持响应。
5. Editor：打开文件、编辑保存、Markdown 编辑器打开与关闭源码编辑。
6. Agent：新建会话，输入框粘贴文字与图片。
7. Terminal：默认 shell 启动；粘贴；复制选区（macOS `Cmd+C`，Windows `Ctrl+Shift+C`）；`Ctrl+C` 中断正在运行的命令。
8. Browser：打开页面、新建标签、前进后退。
9. 开发启动器：`build`、`start`、`restart`、`stop` 后没有残留进程。

## 核心上游依赖管理

### 管理原则

- 优先不改动上游项目的代码。
- 上游项目的版本先冻结（freeze），后续再单独设计依赖更新流程。
- 每个上游依赖都需要记录仓库地址、冻结版本、依赖形式和首次冻结时间。

### 上游依赖清单

| 上游项目 | 仓库地址 | 冻结版本 | 依赖形式 |
|---|---|---|---|
| theia | https://github.com/eclipse-theia/theia | 1.74.0 | npm 包（`@theia/*`） |
| pi | https://github.com/earendil-works/pi | 1.8.0 | npm 包（`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 和 `@earendil-works/pi-schema`） |

### 版本冻结与更新规则

- 冻结版本写入 `package.json` 和 `package-lock.json`。
- `package-lock.json` 必须提交到 Git。
- 升级前先验证兼容性，再单独提交升级记录。
- 升级记录需要包含：上游项目、升级前版本、升级后版本、升级原因、验证结果。
