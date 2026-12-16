# spec 总览

spec 是 Ark Code 的架构索引与背景知识。代码是最终权威，spec 承担三项职责。

- 索引：给出模块、入口文件与协议路径，让读者快速定位代码。
- 设计理由：记录为什么这样划分与这样实现，优先引用代码中的注释。
- 关联说明：记录模块之间的依赖、调用与数据流关系。

spec 不重复代码细节。字段清单、路由表、常量值、算法与配置项以代码为准。

## 页面索引

| 页面 | 主题 | 主要代码位置 |
| --- | --- | --- |
| [architecture.md](architecture.md) | 组件地图、运行时拓扑、通信与数据位置 | `app/packages`、`app/lib`、`app/bin` |
| [ide-shell.md](ide-shell.md) | IDE 外壳、应用切换、编辑器、Markdown、主题与插件 | `app/packages/app-bar`、`editor-app`、`markdown-editor`、`ide-themes`、`palette`、`plugin-ext` |
| [agents-app.md](agents-app.md) | 桌面 Agent 应用与终端应用 | `app/packages/agents` |
| [agents-web.md](agents-web.md) | Web UI | `app/packages/agents-web` |
| [agent-service.md](agent-service.md) | 服务进程、协议、存储与 pi 集成 | `app/packages/agent-service` |
| [release-and-update.md](release-and-update.md) | 版本轴、快照、更新源、安装与自举更新 | `app/bin`、`app/scripts`、`app/install.mjs` |
| [environment.md](environment.md) | 当前开发环境与平台事实 | 工作区与主机环境 |

## 阅读顺序

初次了解项目时，按 architecture、ide-shell、agents-app、agents-web、agent-service、release-and-update 的顺序阅读。

排查具体问题时，先在本页找到对应页面，再从页面中的代码位置进入源码。

## 写作约定

- 新增条目时写出代码位置与关联对象，让读者可以从 spec 跳到代码。
- 行为变化影响架构或关联时，同步更新对应页面。
- 行为细节变化但不影响索引与理由时，spec 保持不变。
