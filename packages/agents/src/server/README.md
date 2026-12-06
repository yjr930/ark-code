# Ark Code 服务端网关

本目录实现 Ark Code 的服务端入口：`arkcode-server` CLI、Fastify 网关、认证、WebSocket 信封与文件预览接口。
`start` 命令启动 agent host（`packages/agents/src/node/host-main.ts` 的构建产物 `lib/agents-host.mjs`），由 host 内的 `startWebGateway` 使用本目录的 `createServer` 提供 Web 网关。
`createServer` 也可以单独嵌入其他进程，并通过 `RuntimePort` 注入 agent 运行时。

## 文件

| 文件 | 职责 |
|---|---|
| `config.ts` | 读取 `server.json` 与环境变量，解析 home、监听地址、TLS、用户名与工作区 |
| `auth.ts` | scrypt 密码哈希、登录会话持久化、cookie、登录限流与三个 HTTP 处理函数 |
| `tls.ts` | 在 `<home>/web/tls/` 生成或读取自签证书 |
| `ws.ts` | `/ws/agent` WebSocket 信封、`RuntimePort` 接口与帧推送 |
| `runtime.ts` | 未接入 host 时使用的占位运行时 |
| `server.ts` | Fastify 实例、REST 路由、静态资源与登录页回退 |
| `files.ts` | `GET /api/file` 只读文件预览 |
| `cli.ts` | `arkcode-server` 的 `init`、`start`、`passwd`、`status` |
| `index.ts` | 导出 `createServer` 与公开类型 |
| `tsconfig.json` | 本目录的 ESM 类型检查配置 |

## 构建

依赖由应用根目录的 `node_modules` 提供。
host 与 Web 资产由 `packages/agents` 的构建脚本生成。

```bash
cd app
npm run build:agents
```

该命令生成 `lib/agents-host.mjs` 与 `lib/agents-web/**`。
`start` 需要这两个产物。

server CLI 目前没有 npm 构建脚本，用 esbuild 单独生成入口。

```bash
cd app
npx esbuild packages/agents/src/server/cli.ts \
  --bundle --platform=node --format=esm --target=node22 --packages=external \
  --outfile=lib/arkcode-server.mjs
```

可选地生成供其他进程导入的网关入口。

```bash
cd app
npx esbuild packages/agents/src/server/index.ts \
  --bundle --platform=node --format=esm --target=node22 --packages=external \
  --outfile=lib/agents-server.mjs
```

类型检查：

```bash
cd app/packages/agents
npx tsc -p src/server/tsconfig.json
```

`lib/arkcode-server.mjs` 是 CLI 入口，`lib/agents-host.mjs` 是 host 入口，`lib/agents-server.mjs` 是网关库入口。

## 启动

```bash
node lib/arkcode-server.mjs init --home ~/.arkcode/server --username admin --workspace /srv/project
node lib/arkcode-server.mjs start --home ~/.arkcode/server
node lib/arkcode-server.mjs status --home ~/.arkcode/server
node lib/arkcode-server.mjs passwd --home ~/.arkcode/server
```

`init` 生成 `server.json`、`web/auth.json` 与随机密码，密码只显示一次。
登录用户名以 `web/auth.json` 为准，`server.json` 的 `auth.username` 只作为初始化默认值；修改用户名使用 `passwd --username`。
`init --tls` 同时生成自签证书，证书位于 `<home>/web/tls/`。
`status --json` 输出机器可读的状态，`process.pid` 来自 `<home>/server.pid`。

`start` 在前台运行，执行以下步骤：

1. 读取 `server.json`，应用 `--host`、`--port` 与 `--web-root` 覆盖；TLS 参数只用于启动日志中的警告。
2. 检查 `<home>/web/auth.json` 与工作区。未初始化认证或没有工作区时直接报错。
3. 取 `server.json` 的第一个工作区作为 host 工作区。
4. 以 `<home>` 的父目录作为 host home（即 `ARKCODE_HOME`），启动 `node lib/agents-host.mjs <workspace> <host-home>`。
5. 给子进程设置 `ARKCODE_WEB_PORT`、`ARKCODE_WEB_HOST`、`ARKCODE_WEB_USERNAME`、`ARKCODE_HOME`，`server.json` 配置了 `web.root` 时同时设置 `ARKCODE_WEB_ROOT`。
6. 转发 `SIGINT` 与 `SIGTERM` 给子进程，15 秒后仍未退出时发送 `SIGKILL`。子进程退出后删除 `<home>/server.pid`。

启动日志先打印配置的监听地址，随后 host 输出 `[agents-web] listening <url>` 时打印 `Ark Code server listening on <url>`。
host 的 JSON 帧写入 stdout，CLI 只读取其中的 `ready` 与 `error`，其余帧忽略；非 JSON 的 stdout 日志与 stderr 日志都转发到 CLI 的 stderr。

`start` 要求 host 产物 `lib/agents-host.mjs` 存在。
未设置 `ARKCODE_HOST_ENTRY` 时，CLI 依次检查 CLI 同目录、`lib/` 与源码目录对应的 `lib/`，并给出构建命令；设置了但路径不存在时直接报错。
可以用 `ARKCODE_HOST_ENTRY=/path/to/agents-host.mjs` 指定其他路径。

### 单工作区限制

当前 host 只接收一个工作区。
`server.json` 配置多个工作区时，`start` 只把第一个路径传给 host，并在启动日志列出被忽略的配置数量与第一条路径。
其余工作区的会话、文件预览与命令都不会被这个 host 服务。
多工作区需要 host 支持按工作区路由后再扩展 CLI。

### server home 与 ARKCODE_HOME

host 内的 Web 网关把 `<host-home>/server` 作为自己的服务端 home，并从该目录读取登录凭据与登录会话。
因此 `--home` 指向的目录必须命名为 `server`，其父目录就是 `ARKCODE_HOME`。
默认值 `~/.arkcode/server` 满足这个布局，host home 为 `~/.arkcode`。
`start` 不使用 `server.json` 中的 TLS 配置，host 网关当前只提供 HTTP；需要 HTTPS 时在反向代理终止 TLS，并把监听地址限制为 `127.0.0.1`。

## 配置

`<home>/server.json` 保存以下字段。

```json
{
  "version": 1,
  "listen": { "host": "0.0.0.0", "port": 8444 },
  "tls": { "enabled": false, "keyPath": "...", "certPath": "..." },
  "auth": { "username": "admin" },
  "workspaces": [{ "id": "project", "name": "project", "path": "/srv/project" }],
  "web": { "root": "" }
}
```

环境变量覆盖配置文件。

| 变量 | 含义 |
|---|---|
| `ARKCODE_HOME` | 未给 `--home` 时作为 server home，默认 `~/.arkcode/server`。`start` 校验该目录名为 `server`，并把父目录作为 host 的 `ARKCODE_HOME` |
| `ARKCODE_SERVER_HOST` | 监听地址，默认 `0.0.0.0` |
| `ARKCODE_SERVER_PORT` | 监听端口，默认 `8444` |
| `ARKCODE_SERVER_TLS` | TLS 开关，接受 `1`、`0`、`true`、`false` |
| `ARKCODE_SERVER_TLS_KEY` | 私钥路径 |
| `ARKCODE_SERVER_TLS_CERT` | 证书路径 |
| `ARKCODE_SERVER_USERNAME` | 登录用户名 |
| `ARKCODE_SERVER_WORKSPACES` | 工作区路径列表，用平台路径分隔符分隔 |
| `ARKCODE_AGENTS_WORKSPACE` | 单个工作区路径，`ARKCODE_SERVER_WORKSPACES` 未设置时使用 |
| `ARKCODE_WEB_ROOT` | Web 资产目录；`start` 会用 `server.json` 的 `web.root` 覆盖它 |
| `ARKCODE_HOST_ENTRY` | host 产物路径，仅 `start` 使用 |

`start` 会清除继承的 `ARKCODE_WEB_PASSWORD`，登录密码只从 `<home>/web/auth.json` 读取。

## systemd 安装

示例单元位于 `packaging/systemd/arkcode-server.service`。
模板使用以下占位符。

| 占位符 | 替换为 |
|---|---|
| `__NODE_BIN__` | Node.js 22 或更新版本的二进制路径，例如 `/usr/bin/node` |
| `__INSTALL_DIR__` | 安装目录，包含 `lib/arkcode-server.mjs`、`lib/agents-host.mjs`、`lib/agents-web/`，例如 `/opt/arkcode` |
| `__ARKCODE_USER__` | 服务账号，例如 `arkcode` |
| `__ARKCODE_HOME__` | 运行时 home，例如 `/var/lib/arkcode`；server home 为 `__ARKCODE_HOME__/server` |
| `__WORKSPACE_PATH__` | `server.json` 的第一个工作区路径，例如 `/srv/project` |

安装步骤：

```bash
# 0. 创建服务账号与数据目录，已存在时跳过对应命令。
sudo groupadd --system arkcode
sudo useradd --system --gid arkcode --home /var/lib/arkcode --shell /usr/sbin/nologin arkcode
sudo install -d -o arkcode -g arkcode /var/lib/arkcode

# 1. 以服务账号运行 init，生成 server.json 与登录密码。
sudo -u arkcode env ARKCODE_HOME=/var/lib/arkcode \
  node /opt/arkcode/lib/arkcode-server.mjs init \
  --home /var/lib/arkcode/server --workspace /srv/project

# 2. 复制模板并替换占位符。
sudo cp packaging/systemd/arkcode-server.service /etc/systemd/system/arkcode-server.service
sudoedit /etc/systemd/system/arkcode-server.service

# 3. 启用并启动。
sudo systemctl daemon-reload
sudo systemctl enable --now arkcode-server
sudo systemctl status arkcode-server
sudo journalctl -u arkcode-server -f
```

安装目录需要包含 host 的外部依赖（例如 `fastify`、`@fastify/cookie`、`@fastify/websocket`、`selfsigned`、`qrcode`），因为 host 与 CLI 构建时保持这些依赖为外部引用。
服务账号需要对 `__WORKSPACE_PATH__` 有读写权限，host 会在工作区的 `.arkcode/agents` 下写会话文件。
升级时停止服务，替换 `lib/` 下的产物，再启动服务。

## launchd 安装

示例文件位于 `packaging/launchd/com.arkcode.server.plist`。
模板使用以下占位符。

| 占位符 | 替换为 |
|---|---|
| `__NODE_BIN__` | Node.js 22 或更新版本的二进制路径，例如 `/usr/local/bin/node` |
| `__INSTALL_DIR__` | 安装目录，包含 `lib/arkcode-server.mjs`、`lib/agents-host.mjs`、`lib/agents-web/`，例如 `/opt/arkcode` |
| `__ARKCODE_HOME__` | 运行时 home，例如 `/Users/arkcode/.arkcode`；server home 为 `__ARKCODE_HOME__/server` |
| `__LOG_DIR__` | 日志目录，例如 `/Users/arkcode/Library/Logs` |

LaunchAgent 安装步骤：

```bash
# 1. 以目标用户运行 init。
node /opt/arkcode/lib/arkcode-server.mjs init \
  --home /Users/arkcode/.arkcode/server --workspace /Users/arkcode/project

# 2. 复制模板并替换占位符。
cp packaging/launchd/com.arkcode.server.plist ~/Library/LaunchAgents/
$EDITOR ~/Library/LaunchAgents/com.arkcode.server.plist

# 3. 加载并启动。
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.arkcode.server.plist
launchctl kickstart -k gui/$(id -u)/com.arkcode.server
launchctl print gui/$(id -u)/com.arkcode.server
```

标准输出与标准错误写入 `__LOG_DIR__/arkcode-server.out.log` 与 `__LOG_DIR__/arkcode-server.err.log`，加载前需要创建 `__LOG_DIR__`。
运行服务的用户需要对 `__ARKCODE_HOME__` 与工作区有读写权限。
作为系统级 LaunchDaemon 安装时，把 plist 放到 `/Library/LaunchDaemons/`，增加 `UserName` 键，并使用 `sudo launchctl bootstrap system ...` 加载。
卸载使用 `launchctl bootout gui/$(id -u)/com.arkcode.server`，系统级使用 `sudo launchctl bootout system/com.arkcode.server`。

## HTTP 与 WebSocket

| 路径 | 认证 | 说明 |
|---|---|---|
| `GET /api/health` | 公开 | 返回服务状态、TLS 开关、认证配置与 Web 资产存在性 |
| `POST /api/auth/login` | 公开 | 请求体为 `{ "username", "password" }` |
| `POST /api/auth/logout` | 公开 | 清除 cookie |
| `GET /api/auth/session` | 公开 | 返回当前 cookie 的登录状态 |
| `GET /api/file` | 登录 | 只读预览工作区文件，查询参数为 `path` |
| `GET /ws/agent` | 登录 | Agent 请求与下行帧 |

其余 `/api/*` 路径在未登录时返回 401。
登录 cookie 名为 `arkcode_session`，属性为 `HttpOnly`、`SameSite=Lax`、`Path=/`，网关启用 TLS 时带 `Secure`。
同一 IP 一分钟内累计 5 次失败登录后返回 429。

### 文件预览接口

`GET /api/file?path=<path>` 返回 JSON：

```json
{
  "path": "/srv/project/README.md",
  "name": "README.md",
  "size": 1234,
  "kind": "text",
  "content": "..."
}
```

`path` 可以是相对于 host 工作区的路径，也可以是绝对路径。
路径经过 `realpath` 解析，必须位于工作区内，符号链接指向工作区外时返回 403。
只返回普通文件，目录与不存在的路径分别返回 400 与 404。
文件超过 2 MiB 时只返回 `path`、`name`、`size`、`kind` 与 `truncated: true`。
PNG、JPEG、GIF、WebP 返回 `kind: "image"` 与 `dataUrl`。
文本扩展名或无扩展名且不含 NUL 字节的文件返回 `kind: "text"` 与 UTF-8 `content`。
其余文件返回 `kind: "binary"`，不带内容。
host 只注册第一个工作区，因此 `GET /api/file` 与 `server.json` 的其余工作区无关。

WebSocket 请求信封：

```json
{ "type": "request", "id": "req-1", "method": "getState", "params": {} }
```

响应信封：

```json
{ "type": "response", "id": "req-1", "result": {} }
```

失败时第二项为 `error`，包含 `code` 与 `message`。
运行时推送的 `AgentsFrame` 直接作为下行帧发送，不额外包裹。
未登录连接以关闭码 1008 关闭。

## Web 资产

默认目录为 `app/lib/agents-web`，也可用 `ARKCODE_WEB_ROOT` 指定。
目录至少包含 `login.html` 与 `index.html`，其余资源按相对路径提供。
未登录的页面请求返回 `login.html`；已登录的页面请求返回 `index.html`。
目录或页面缺失时返回 404，响应正文列出期望路径与构建提示。
静态资源本身允许公开读取，页面与 API 的访问控制依赖 cookie。

## RuntimePort 与 host 集成

```ts
interface RuntimePort {
  call(method: string, params: unknown): Promise<unknown>;
  subscribe(listener: (frame: AgentsFrame) => void): () => void;
}
```

`start` 启动的 host 已经实现这条集成路径。
`startWebGateway` 把 host 的 `AgentRuntime` 方法映射为 `RuntimePort.call`，把 host 的 `onFrame` 广播给所有已登录的 WebSocket 客户端。
因此 Web 端调用 `getState`、`sendPrompt` 等方法时走与桌面端相同的运行时实例。
host 退出时网关随进程一起关闭。
`createServer` 未注入 `runtime` 时使用 `createUnavailableRuntimePort()`，所有 WebSocket 命令返回 `runtime_unavailable`；健康检查、登录、静态资源与文件预览仍然可用。

## 当前限制

- host 只支持一个工作区，`start` 只服务 `server.json` 的第一个工作区。
- server home 必须是 `<ARKCODE_HOME>/server`，host 网关按这个固定层级读取凭据与登录会话。
- `start` 不应用 `server.json` 的 TLS 配置，Web 网关只提供 HTTP。
- server CLI 没有 npm 构建脚本，需要用文档中的 esbuild 命令生成 `lib/arkcode-server.mjs`。
- systemd 与 launchd 文件是示例模板，需要按实际安装目录、账号与路径替换占位符。
