# IDE 需求评估报告

> 输入：`research/demand.md`
> 评估基准：Eclipse Theia Platform
> AI 底层假设：开源 pi agent（earendil-works/pi）
> 评估日期：2026-08-16

## 1. 评估范围与总体结论

本报告对 `demand.md` 中的部署架构、UI、AI 架构、高级交互能力、未来展望五部分逐一评估，判断每项需求在 Theia 架构下的可行性、工作量与主要风险。

总体结论：**Theia Platform 适合作为 IDE 底座，pi 适合作为单 Agent 引擎**。大部分需求可以在 Theia 上落地，但“开箱即用”的程度有限，真正需要投入的是产品层能力：Markdown 批注交互、所见即所得编辑、终端资源监控与回调通知、以及工作流编排。

### 1.1 总览

| 模块 | 结论 | 主要工作量 |
|---|---|---|
| 部署架构 | 高匹配，web/desktop 可行，手机端存疑 | 低到中 |
| UI | 主体可基于 Theia Workbench；浏览器 Panel 用 Webview 渲染本地 HTML/可视化 | 中 |
| AI 架构 | pi 可嵌入或独立 service，方向可行 | 中 |
| editor 与 chat 交互 | 需要自研批注/change 引用产品层 | 高 |
| Markdown 编辑与展示 | WYSIWYG 是高风险项 | 高 |
| agent 与 terminal 交互 | 事件驱动方向正确，资源监测需自研 | 中到高 |
| 未来 webview / 工作流 / 项目管理 | 可分阶段实现，工作流编排需自研 | 中到高 |

## 2. 需求逐项评估

### 2.1 部署架构

**需求原文**

> 原生适合远程部署，有明确的 service 端和 client 端；主服务和 AI agent 都以 service 部署；client 端支持 web、desktop（mac + win），一定程度上支持手机，优先做 web。

**Theia 匹配情况**

Theia 本身就是“前端 client + 后端 service”的双进程架构：

- 前端运行在浏览器或 Electron 渲染进程。
- 后端运行在 Node.js + Express。
- 前后端通过 JSON-RPC over WebSocket 或 REST over HTTP 通信。
- 同一套代码既可跑浏览器，也可打包成 Electron 桌面应用。

因此“远程部署、service/client 分离、优先 web、桌面 mac/win”都直接满足。桌面端只需要在 web 版本基础上做 Electron 打包和本地后端接入。

**AI agent 作为 service**

pi 是 TypeScript/Node.js 的库 + CLI，不是现成 HTTP server。要让它作为独立 service，需要额外封装一层 HTTP/WebSocket 网关；也可以先在 MVP 阶段嵌入 Theia backend，后期再拆分。详见 2.3。

**手机端**

Theia 不是移动端优先框架。浏览器访问在手机上的可用性有限，完整 IDE 体验不建议承诺。建议把手机端定义为“受限查看/消息端”，或放入未来阶段。

**结论**

部署架构与 Theia 高度契合，web/desktop 可行，AI agent service 需要一次网关封装，手机端需要降级预期。

### 2.2 UI

**需求原文**

> 主体类似 vscode/theia/monica 的模式。需要有 panel 层，至少有 editor、git、agent-chat、terminal、浏览器。都在 Panel 级别并列，避免窗口无限切分。同一类别暂定只有 1 个实例。Panel 之间有沟通互联的能力。

**Theia 匹配情况**

Theia Workbench 天然接近 VS Code 布局，有主编辑区和侧边/底部区域，视图以 Widget 形式存在，支持拖拽、分栏、标签页。你的“Panel”可以映射为 Theia 的 Widget/View：

| Panel | Theia 现状 | 结论 |
|---|---|---|
| editor | Monaco 编辑器，原生支持 | 直接用 |
| git | Theia 有内置 Git 视图与 SCM 能力 | 直接用/少量定制 |
| agent-chat | 无内置的 pi chat；可自建 Widget，或参考 Theia AI chat | 自研 |
| terminal | Theia 有内置终端 | 直接用 |
| 浏览器 | 无需完整浏览器；用 Webview 渲染本地 HTML 和简单交互式本地站点，作为 AI 交互可视化输出 | 扩展/轻自研 |

**浏览器 Panel 的定位**

需求明确不需要完整浏览器，而是展示本地 HTML 与简单交互式本地网站，主要用于 AI 交互过程中的可视化。Theia 的 Webview / VS Code Webview API 可以承载本地静态资源和内嵌 JS，足够支撑图表、报告、原型、交互式说明页等场景。需要做的产品层工作是：定义 AI 输出到 HTML/资源的渲染协议，以及 Webview 与 chat/agent 之间的事件通信。

**单实例与避免无限切分**

Theia 的 WidgetManager 支持 `getOrCreate` 单例逻辑；布局可通过自定义 `ShellLayout` 或 Frontend Application Contribution 约束。可以禁用或限制编辑器分栏、限制同一类型 Widget 只保留一个实例。这部分可控，但需要写布局策略。

**Panel 间互联**

Theia 提供 DI、CommandRegistry、MessageService、事件、SelectionService、ContextKey 等标准机制，足以建立 Panel 间通信。你需要额外定义一套自己的 Panel 事件协议。

**结论**

UI 主体可复用 Theia Workbench，主要自研点在 agent-chat；浏览器 Panel 用 Webview 承载本地 HTML 即可，另需定义布局约束策略。

### 2.3 AI 架构

**需求原文**

> 使用 pi 作为 ai agent 的底层。

**pi 是什么**

pi 是 badlogic（Mario Zechner）主导的开源 AI Agent Harness，仓库为 `earendil-works/pi`，MIT 协议，TypeScript/Node.js。主要包：

| 包 | 作用 |
|---|---|
| `pi-ai` | 统一多 provider LLM API（Anthropic、OpenAI、Google、Ollama、vLLM 等） |
| `pi-agent-core` | Agent loop、事件流、工具执行、状态机 |
| `pi-coding-agent` | CLI/SDK、会话管理、工具注册、扩展系统 |
| `pi-tui` | 终端 UI，本方案基本不用 |
| `pi-web-ui` | Web UI 组件，可参考 |
| `pi-pods` | 远程 vLLM Pod 管理 |

关键机制包括 `AgentSession` / `AgentSessionRuntime`、25+ 事件类型、`beforeToolCall` / `afterToolCall` 钩子、工具三阶段流水线、树形 JSONL 会话持久化、compaction、Skills/Prompt Templates/Packages 资源系统。

**pi 与 Theia 的关系**

两者技术栈一致，可组合。pi 负责 Agent 引擎，Theia 负责 UI 与工具环境。推荐不要让 pi 的 `pi-tui` 参与产品 UI。

**集成方式**

```mermaid
flowchart LR
  F["Theia Frontend"] -->|"JSON-RPC / WebSocket"| B["Theia Backend"]
  B -->|"嵌入或 HTTP/WebSocket"| P["pi Agent Service"]
  P -->|"pi-ai"| L["LLM Provider"]
  P -. "AgentEvent 事件流" .-> B
  B -. "前端推送" .-> F
```

**注意：pi 与 Theia AI 的取舍**

Theia AI 提供更完整的 Chat UI、Agent/ChatAgent、MCP、Response Renderer 等能力；pi 则是刻意极简、单 Agent、默认不引入 MCP/子 Agent/plan mode。若坚持 pi 作为主 Agent 引擎，就不应同时引入 Theia AI 的 Agent 体系，避免两套 Agent 语义冲突。

**结论**

pi 作为 AI 底层方向可行，关键是把它接入 Theia 的事件桥接层，并明确是否长期接受 pi 的单 Agent 极简路线。

### 2.4 高级交互能力

#### 2.4.1 editor 与 chat 的批注交互

**需求要点**

- 在 AI 生成的 Markdown 上批注；
- 选择定点修改、立刻修改、或一次性让 AI 回复并修改；
- 让 AI 在 Markdown 上批注而不是直接修改；
- 方便看到 AI 改了哪些，并引用 change。

**Theia 已有能力**

- Monaco 编辑器 decorations、diff editor、code lens；
- chat 与代码的引用/跳转；
- 通过命令与选区事件触发操作。

**pi 已有能力**

- `edit` / `write` / `bash` 等工具；
- 工具执行事件流与 `afterToolCall` 钩子，可用于把结构化 diff 推给前端。

**差距与方案**

“批注”不是 Theia 或 pi 的标准能力，需要自研一套 annotation 数据模型，包含锚点、类型（建议/评论/修改）、状态（待处理/已应用/已拒绝）、change 引用。选择性应用需要在后端把批注映射成 patch 或 pi 工具调用。

**结论**

这是产品层核心工作，工作量高，但技术底座支持。

#### 2.4.2 Markdown 编辑与展示

**需求要点**

- 所见即所得；
- 编码化编辑；
- 与 AI 编辑很好兼容。

**Theia 现状**

Theia 有 Markdown 源码编辑（Monaco）和 Markdown 预览，但没有原生 WYSIWYG Markdown 编辑器。

**方案选项**

1. 源码 + 实时预览：成本低，先做 MVP。
2. 集成 tiptap/ProseMirror 到 Webview/Custom Editor：体验好，但需要处理与源码、AI 编辑、批注锚点的同步。

**结论**

WYSIWYG 是高风险项。建议先以“源码 + 实时预览 + decorations”验证交互，再决定是否引入富文本编辑器。

#### 2.4.3 agent 与 terminal 交互

**需求要点**

- AI bash 执行要人可见；
- 自动日志管理与资源监测；
- 实时看到运行情况；
- 回调式通知，不让 agent 隔 60 秒轮询日志；
- 支持关键字发送通知给 AI；
- 人通过 terminal 交互功能给 AI 发消息，例如 stop 并编辑消息给 agent。

**Theia 已有能力**

- 内置终端、shell integration 事件（`onDidStartTerminalShellExecution` / `onDidEndTerminalShellExecution` / 输出流）；
- 可将终端事件推送到前端。

**pi 已有能力**

- bash 工具执行；
- 事件流与 hooks，适合做“执行完成/输出变化”的回调，而不是轮询。

**差距与方案**

- 资源监测（CPU/内存等）需要自建采集服务并推送。
- 关键字通知：监听终端输出，命中关键字后触发事件给 pi。
- terminal → agent 消息：需要定义消息通道，把用户输入作为 follow-up 或 steering 消息注入 pi。

**结论**

方向正确、可落地，但资源监测、关键词解析、消息注入需要产品层开发。

### 2.5 未来展望

**需求要点**

- 基于 webview 和已有 AI 架构的高级交互；
- skill 或工作流可视化；
- 相对原生的项目管理工具，并良好结合 AI。

**Theia 匹配情况**

- webview：Theia 支持 VS Code Webview API；本地 HTML 和简单交互式站点的渲染已作为当前浏览器 Panel 使用，未来可在此基础上扩展更复杂的高级交互。
- skill：pi 资源系统已支持 Skills、Prompt Templates、Packages；可视化编排需要额外自研，可考虑 React Flow 或 GLSP。
- 项目管理：Theia 自定义 view/tree + 后端服务 + 语言服务可支撑，但业务逻辑需自建。

**结论**

未来能力可分阶段实现，建议不进入首版 MVP。

## 3. 关键风险

1. **pi 哲学与未来扩展冲突**：pi 拒绝 MCP、子 Agent、plan mode。未来若要工作流编排、多 Agent 或 MCP 生态，会与其设计冲突。
2. **权限与安全**：pi 没有内置权限系统，默认以启动进程权限运行；AI 执行 bash 需要容器化或沙箱。
3. **Markdown WYSIWYG**：最容易被低估的工程风险，需要明确的序列化协议和 AI 编辑同步策略。
4. **移动端**：Theia 非移动端优先，手机端需要降级预期。
5. **社区与维护**：pi 个人主导、生态较小；Theia 有 Eclipse Foundation 治理。两者维护风险不同。

## 4. MVP 范围与优先级建议

**P0（首版必须验证）**

- Theia 前端/后端骨架，web 优先。
- editor、git、terminal、agent-chat 四个基础 Panel。
- 基础 Webview 浏览器 Panel：渲染本地 HTML 与简单交互式本地站点，作为 AI 交互可视化输出。
- pi 作为 headless Agent 接入，完成文本流式对话。
- AI 改动以 diff 形式可见。

**P1（核心体验）**

- 终端执行可见 + 事件回调通知。
- Markdown 源码 + 实时预览 + 批注锚点。
- Panel 单实例与布局约束。

**P2（后续）**

- 桌面端 Electron 打包。
- 手机端受限访问。
- 资源监测、关键字通知、terminal → agent 消息。
- skill 可视化、项目管理工具、工作流编排。

## 5. 建议 PoC 验证项

1. 在 Theia backend 启动 headless pi `AgentSession`，订阅 `AgentEvent`，把流式文本和工具调用推进最小 chat widget。
2. 用 pi 自定义工具 + `afterToolCall`，把 `edit` / `write` 的结构化 diff 事件传到 Theia diff/editor，验证“改动可见与引用”。
3. 打通 pi 的 bash 工具与 Theia terminal widget，验证“执行可见 + 回调通知 + 关键字通知”的最小闭环。

## 6. 待决策问题

- 是否坚持 pi 的极简单 Agent 路线，还是未来引入 MCP / 多 Agent / 工作流编排？
- AI agent 先嵌入 Theia backend，还是一开始就独立 service？
- 手机端目标定义为“受限查看/消息端”，还是完整 IDE？
- Markdown 是否接受“源码 + 实时预览”折中，还是必须 WYSIWYG？

## 7. 参考来源

- [Eclipse Theia Architecture Overview](https://theia-ide.org/docs/architecture/)
- [Eclipse Theia AI: Building Custom AI assistants](https://theia-ide.org/docs/theia_ai/)
- [Eclipse Theia Widgets](https://eclipse-theia.github.io/theia-website-previews/pr-previews/pr-559/docs/widgets)
- [Eclipse Theia FAQ](https://theia-ide.org/docs/faq/)
- [Eclipse Theia: tool platform in production](https://newsroom.eclipse.org/eclipse-newsletter/2026/march/eclipse-theia-eclipse-foundation-tool-platform-production)
- [earendil-works/pi](https://github.com/earendil-works/pi)
- [pi 架构学习笔记](https://github.com/yamsfeer/learning-pi-agent/blob/main/notes/02-coding-agent-architecture.md)
