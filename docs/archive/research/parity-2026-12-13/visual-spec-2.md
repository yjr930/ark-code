# Ark Code IDE Agent UI 视觉规格

> **历史资料（2026-12-13）**：本文记录当时的项目情况。现行的开发与发布流程以[项目管理规范](../../../standard/README.md)为准。

来源范围：以下条目全部来自逐行读取的样式与组件文件，没有启动实例、没有构建、没有修改 `app/` 下的任何文件。
读取的样式：`packages/agents/src/electron-browser/agents-shell.css`、`packages/agents/src/ui/style/agents.css`、`conversation-parity.css`、`composer-parity.css`、`settings-parity.css`、`pages-parity.css`、`terminal.css`、`packages/agents/src/ui/conversation/session-parity.css`。
读取的组件：`electron-browser/agents-app-v2.tsx`、`ui/session-list.tsx`、`ui/conversation/conversation-view.tsx`、`turn.tsx`、`message.tsx`、`tool-call.tsx`、`approval-card.tsx`、`background-questions.tsx`、`composer.tsx`、`composer-queue.tsx`、`ui/settings/settings-dialog.tsx`、`ui/settings/sections.tsx`、`ui/pages/memory-page.tsx`、`notebook-page.tsx`、`ui/dialog.tsx`。
参考基准：`packages/agents-web/src/styles.css` 的间距节奏、控件高度、圆角、边框与阴影处理、字号与列表密度；以及 VS Code 1.9x、Zed、Cursor 的桌面端约定（13 px 基准字号、22 至 26 px 控件高度、4 至 6 px 圆角、低透明度细边框、只有浮层带阴影、4 px 间距节奏、列边界单像素对齐）。

标注约定：第 1 节的像素值、选择器与文件位置属于 [Fact]，来源是上列文件；同一行里的视觉判断属于 [infer]，依据是与 Web 参考在同行给出的数值对比。

---

## 1. 现状问题

### 1.1 颜色层级在桌面端被抹平

`agents-shell.css` 第 19 至 48 行把共享调色板映射到 Theia 变量，其中成对的令牌写成了同一来源，造成层级丢失。

1. [Fact] `agents-shell.css` `.arkcode-agents-shell` 的 `--arkcode-agents-line` 取 `var(--theia-widget-border, var(--theia-editorWidget-border))`，`--arkcode-agents-line-soft` 取 `var(--theia-editorWidget-border, var(--theia-widget-border))`，两者是同一对变量的交换顺序，默认 dark 主题下 `widget.border` 与 `editorWidget.border` 都是 `#454545`，因此“细线”和“重线”解析成同一个颜色。[infer] 结果是不存在安静的分隔线层级，每条分隔线都是满强度的一像素灰线，卡片边框与列表分隔线的视觉重量相同。
2. [Fact] `--arkcode-agents-muted` 与 `--arkcode-agents-muted-2` 都取 `var(--theia-descriptionForeground)`。[infer] 次级文字与更浅的文字同色，列表里标题、时间戳、状态文字挤在同一灰度。
3. [Fact] `--arkcode-agents-text` 与 `--arkcode-agents-text-soft` 都取 `var(--theia-foreground)`。[infer] 消息正文与页头标题同色，正文字号又比标题小，正文的视觉权重没有下沉。
4. [Fact] `--arkcode-agents-surface-3` 取 `var(--theia-list-inactiveSelectionBackground, var(--theia-list-hoverBackground))`，与 `--arkcode-agents-hover` 在缺省回退时相同。[infer] 悬停态与选中态在部分主题下无法分辨。

### 1.2 左边界在消息行、头部与输入区之间逐级漂移

5. [Fact] `agents.css` 第 149 至 161 行有一个共用列选择器组，成员是 `.arkcode-agents-conversation-head-inner`、`.arkcode-agents-transcript-content`、`.arkcode-agents-composer`、`.arkcode-agents-composer-disabled`、`.arkcode-agents-approval-block`、`.arkcode-agents-composer-questions`、`.arkcode-agents-sticky-user`、`.arkcode-agents-inline-error`、`.arkcode-agents-notice-row`，统一写 `width: calc(100% - 2 * var(--arkcode-agents-content-inset))`、`max-width: var(--arkcode-agents-content-max)`（当前 820 px）、`margin-inline: auto`，但各自的内部内边距不同。[infer] 同一条竖线上出现 4 个左边界：页头标题在列边界 0，消息正文在列边界加 4 px（`.arkcode-agents-feed-segment` 的 `padding: 0 4px`），用户消息卡内的文字在列边界加 4 加 8 共 12 px（`.arkcode-agents-source-message.arkcode-agents-user-message` 的 `padding: 16px 8px 12px`），输入区文字在列边界加 1 加 8 加 8 共 17 px（`.arkcode-agents-composer` 的 `padding: 8px` 与 `.arkcode-agents-composer textarea` 的 `padding: 8px`，再加 1 px 边框）。
6. [Fact] `agents.css` `.arkcode-agents-rollback-bar` 使用 `margin: 8px 12px 0`，没有进入共用列宽的选择器组，也没有 `max-width`。[infer] 在 1440 px 窗口下这条回滚条横跨约 1156 px，而同一屏正文只有 820 px，是当前最明显的一处宽度失控。
7. [Fact] `agents.css` `.arkcode-agents-branch-banner` 使用 `padding: 8px var(--arkcode-agents-content-inset)`（第 303 行），`.arkcode-agents-managed-notice` 使用 `padding: 8px 16px`（第 494 行），两者都不在列宽组内，也没有 `max-width`。[infer] 在宽窗格里横幅文字从 12 px 起排，正文从约 180 px 起排，横幅比正文左移约 168 px，宽窗口下横幅与正文读作两套版式。
8. [Fact] `agents.css` `.arkcode-agents-transcript` 是 `overflow-y: auto` 的滚动容器，`.arkcode-agents-sticky-user` 与 `.arkcode-agents-transcript-content` 作为它的子元素按宽度的百分比计算边距，而这个百分比相对扣除滚动条之后的宽度。[infer] 滚动条出现时消息列整体左移半个滚动条宽度（Theia 滚动条约 10 px，左移约 5 px），页头不动，头部与正文之间出现无法用规则解释的错位。
9. [Fact] `agents.css` `.arkcode-agents-conversation.arkcode-agents-session-rail-open .arkcode-agents-conversation-head { padding-right: var(--arkcode-agents-session-rail-width) }` 用内边距让页头避开信息栏，而 `.arkcode-agents-session-rail` 是独立的一列。[infer] 页头的底边框在信息栏左边缘处中断，信息栏自己的 `head` 底边框又低 12 px，两条线在右上角形成一个 1 px 的台阶。

### 1.3 行高与控件高度不统一

10. [Fact] 侧边栏会话行 `min-height: 32px`（`.arkcode-agents-session-item`），信息栏属性行 `min-height: 32px`（`.arkcode-agents-session-rail-body dl > div`），工具卡摘要行 26 px（`.arkcode-agents-tool-details` 的 `--arkcode-agents-tool-row-height: 26px`），菜单项 28 px（`.arkcode-agents-row-actions > button`），侧边栏分节头 28 px（`.arkcode-agents-shell-sessions-header`），页面导航行 32 px（`.arkcode-agents-shell-page`）。[infer] 同一屏里出现 26 px、28 px、32 px 三个行高取值，纵向节奏无法归纳。
11. [Fact] `agents.css` `.arkcode-agents-primary-button` 的 `min-height` 是 30 px，`.arkcode-agents-secondary-button` 是 28 px。[infer] 审批卡与对话框底部的按钮并排时高低差 2 px，这是“看着不齐”最容易被察觉的来源。
12. [Fact] `agents.css` 输入区内 `.arkcode-agents-model-trigger { height: 28px }`，`.arkcode-agents-attach-button, .arkcode-agents-send-button, .arkcode-agents-stop-button { width: 30px; height: 30px }`。[infer] 同一行里的控件高度 28 与 30 混用，底边相差 1 px。
13. [Fact] `agents.css` `.arkcode-agents-settings-toggle-row { min-height: 56px; padding: 12px 0; grid-template-columns: 180px minmax(0, 1fr); justify-items: start }`，开关是网格第 2 列。[infer] 开关紧贴文字块的左边界，各行开关的横向位置随标题长度变化，一行一个位置，无法形成竖线。
14. [Fact] `agents.css` `.arkcode-agents-settings-field input { padding: 8px }` 且 `font: inherit` 为 13 px，实际高度约 36 px。[infer] 设置页的输入框比设置页内的按钮（28 至 30 px）高出 6 px 以上，表单行参差。

### 1.4 圆角与边框叠加

15. [Fact] 现存圆角取值包括 4 px、6 px、8 px、999 px，另有 `border-radius: 8px` 用在同一页面的嵌套卡片上：`.arkcode-agents-memory-panel` 是 6 px，其内部的 `.arkcode-agents-memory-entry` 是 8 px（`pages-parity.css`）。[infer] 外层卡片比内层卡片更方，嵌套方向与视觉直觉相反。
16. [Fact] `agents.css` `.arkcode-agents-settings-section { border-radius: 6px }` 与 `.arkcode-agents-settings-dialog { border-radius: 8px }`、`.arkcode-agents-dialog { border-radius: 8px }` 并存，输入控件是 4 px。[infer] 圆角取值 4、6、8 px 同时存在，没有一条规则说明哪一级对应哪种容器。
17. [Fact] `agents.css` `.arkcode-agents-run-collapse { border-radius: 8px }` 与 `.arkcode-agents-run-collapse[open] > summary { border-radius: 6px }`。[infer] 展开后摘要条的圆角比容器小 2 px，圆角内侧露出容器底色，形成 2 px 的月牙。
18. [Fact] 记忆页的嵌套边框：`.arkcode-agents-memory-panel` 1 px `--arkcode-agents-line`，内部 `.arkcode-agents-memory-suggestion` 1 px `--arkcode-agents-line-soft`，再内部 `.arkcode-agents-memory-entry-text` 1 px `--arkcode-agents-line-soft`（`pages-parity.css`）。[infer] 三圈线在同一屏内相距 16 px 与 12 px，读作表格套表格。
19. [Fact] `agents.css` `.arkcode-agents-tool-content > .arkcode-agents-source-links { border-bottom: 1px }` 与 `.arkcode-agents-tool-content section + section { border-top: 1px }` 同时存在于同一容器。[infer] 有来源链接的工具卡在链接块与首个 section 之间没有线，首个 section 与第二个 section 之间有线，分隔线位置随内容变化。

### 1.5 阴影用在了不该用的表面

20. [Fact] `agents.css` `.arkcode-agents-composer { box-shadow: 0 14px 34px rgba(0, 0, 0, .18) }`。[infer] 输入区是文档流内的固定块，不覆盖任何内容，投出的 34 px 阴影落在正文底部，在慢速滚动时与正文一起移动，读作一片脏边。
21. [Fact] 现存 21 处 `box-shadow` 全部是字面 rgba：`0 8px 22px .28`（`.arkcode-agents-jump-latest`、`.arkcode-agents-sticky-user > button`）、`0 14px 34px .18`（composer）、`0 18px 44px .38`（`.arkcode-agents-model-popover`）、`0 18px 50px .32`（`.arkcode-agents-row-actions`）、`0 26px 70px .38`（`.arkcode-agents-dialog`）、`0 30px 80px .45`（`.arkcode-agents-settings-dialog`）、`0 10px 30px .28`（`.arkcode-terminal-tooltip`）、`0 4px 18px .14`（`.arkcode-terminal-notice`）、`0 8px 28px .3` 与 `0 24px 80px .5`（图片灯箱）。[infer] 阴影不随主题变化，浅色主题下不合深浅比例，且 8 套强度没有对应关系。
22. [Fact] `agents.css` `.arkcode-agents-status i { box-shadow: 0 0 0 3px color-mix(in srgb, var(--arkcode-agents-session-ready) 12%, transparent) }` 与 `.arkcode-agents-session-state.unread i { box-shadow: 0 0 0 3px ... 13% }`。[infer] 6 px 圆点外扩 3 px 光晕，在 13 px 基准的一行文字里占据 12 px 高度，状态点比旁边的文字更抢眼。

### 1.6 字号在 12、13、14 px 之间没有规则

23. [Fact] `agents.css` 定义了 7 级字号：micro 11、caption 11、dense 12、ui 13、reading 14、section 16、page 20。[infer] micro 与 caption 同为 11，两者没有区别；dense 12 与 ui 13 同时出现在同一行（`.arkcode-agents-status` 用 dense，`.arkcode-agents-approval-title strong` 用 ui），读者无法判断 12 与 13 的分工。
24. [Fact] 有 25 处 `font-size` 是字面量，绕过了令牌：`agents-shell.css` 第 133、204、242、283、359、367、383、439、447、458、486 行（11、12、16 px），`terminal.css` 第 37、100、144、232、299、311、322、432、491、498、514 行（11、12、14、16 px），`agents.css` 第 2308、2322、2332 行（11 px）。[infer] 字号缩放与主题字号无法作用到这些文字，页头标题与控制条文字在不同模块间跳动。
25. [Fact] `agents.css` `.arkcode-agents-conversation-title h2` 使用 `--arkcode-agents-font-section`（16 px），`agents-web/src/styles.css` 的 `.page-header h2` 使用 `--fs-reading`（14 px）。[infer] 桌面端页头标题比 Web 参考大 2 px，而同一行的状态文字只有 12 px，行内比例失衡。
26. [Fact] `agents.css` `.arkcode-agents-markdown { font-size: 14px; line-height: 1.5 }`，Web 参考 `.message-markdown` 是 `font-size: 14px; line-height: 1.7`。[infer] 桌面端正文行距少 2.8 px，长段落读起来更挤，与参考的阅读节奏不同。

### 1.7 盒模型与字体继承在设置页断开

27. [Fact] `agents.css` 第 101 至 106 行的 `box-sizing: border-box` 覆盖 `.arkcode-agents-conversation *`、`.arkcode-agents-session-list *`、`.arkcode-agents-settings-dialog *`、`.arkcode-agents-composer *`、`.arkcode-agents-dialog *`，没有包含 `.arkcode-agents-settings-page *`；`settings-parity.css` 第 372 行专门为 `.arkcode-agents-parity-tier .arkcode-agents-model-trigger` 补写 `box-sizing: border-box`，注释说明“桌面端页面不继承 border-box 重置”。[infer] 桌面端主要使用的设置页走的是 content-box，同一控件的实际宽度比对话框模式宽出内边距的量，出现 2 至 16 px 的溢出与错位。
28. [Fact] 第 108 至 116 行的 `font: inherit` 覆盖列表同样缺少 `.arkcode-agents-settings-page` 与 `.arkcode-agents-session-list input`。[infer] 设置页内的按钮与下拉在部分位置回落到浏览器默认字体，字重与字宽与周围文字不一致。

### 1.8 密度与留白偏大

29. [Fact] `agents.css` `.arkcode-agents-transcript-content { padding: 16px 0 72px }`。[infer] IDE 的输入区是滚动容器之外的兄弟节点，不覆盖正文，底部 72 px 全是空白，每段对话结尾都有约 3 行高的死区。
30. [Fact] `agents.css` `.arkcode-agents-conversation-head { height: 64px }`；`agents.css` `.arkcode-agents-settings-page-header { min-height: 64px }`；`pages-parity.css` `.arkcode-agents-page-head { min-height: 64px; padding: 12px 24px }`。[infer] 三处页头都是 64 px 而内容只有 16 px 标题与 12 px 副标题，纵向留白占页头高度的 56%。
31. [Fact] `session-parity.css` `.arkcode-agents-session-rail { width: clamp(260px, 26vw, 336px) }`。[infer] 信息栏宽度随窗口线性变化，正文列的宽度在拖动窗口时以 26% 的斜率变化，列宽没有稳定值，这是“每次看都不一样”的直接原因。

---

## 2. Token 表

定义位置：在 `packages/agents/src/ui/style/agents.css` 顶部新增一条规则，选择器为 `:is(.arkcode-agents-shell, .arkcode-terminal-shell, .arkcode-agents-conversation, .arkcode-agents-session-list, .arkcode-agents-settings-page, .arkcode-agents-settings-dialog, .arkcode-agents-dialog, .arkcode-agents-composer)`，令牌只在这一处声明，其余样式只引用。[Fact] 这组选择器覆盖了 IDE 的两个外壳与 Web 外壳的渲染根，来源是 `agents-shell.css` 的三列布局与 `agents.css` 第 9 至 11 行的现有调色板选择器组。[infer] 单点声明后，`agents.css`、`settings-parity.css`、`pages-parity.css`、`session-parity.css`、`terminal.css` 内的所有引用都会自动继承，Web 外壳不需要第二份。

颜色来源统一使用 `--theia-*`。`dark` 与 `light` 两列写“跟随主题”的令牌由 Theia 主题解析，不需要分主题声明；两列写具体颜色表达式的令牌是派生值，主题变化时表达式本身不变，解析结果随主题走。

### 2.1 间距

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-space-2xs` | 图标与文字之间、徽标内边距 | `2px` | `2px` | |
| `--ark-agents-space-xs` | 行内元素间隔、按钮之间 | `4px` | `4px` | |
| `--ark-agents-space-sm` | 同行控件间隔、列表行间隔 | `6px` | `6px` | 只用于行内，不用于块间距 |
| `--ark-agents-space-md` | 块间距、卡片内边距基准 | `8px` | `8px` | |
| `--ark-agents-space-lg` | 卡片内边距、区块间距 | `12px` | `12px` | |
| `--ark-agents-space-xl` | 页面内边距、区块分节 | `16px` | `16px` | |
| `--ark-agents-space-2xl` | 页面外边距、分节大间隔 | `24px` | `24px` | |
| `--ark-agents-space-3xl` | 空状态上下留白 | `32px` | `32px` | |

规则：块级内边距与块间距只用 `md`、`lg`、`xl`、`2xl`；行内间隔只用 `2xs`、`xs`、`sm`。禁止出现 10、14、18、20、28、36 px。

### 2.2 控件高度与行高

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-control-compact` | 分节头内的图标按钮、徽标行内的按钮、信息栏开关 | `24px` | `24px` | |
| `--ark-agents-control-default` | 按钮、输入框、下拉、菜单触发器 | `28px` | `28px` | 全应用默认控件高度 |
| `--ark-agents-control-large` | 对话框底部主操作 | `32px` | `32px` | 只在对话框与空状态使用 |
| `--ark-agents-control-icon` | 只读图标按钮的方形边长 | `24px` | `24px` | 与 compact 同值，语义分开 |
| `--ark-agents-row-list` | 会话行、工具摘要行、模型列表行 | `28px` | `28px` | 行高等于默认控件高度 |
| `--ark-agents-row-menu` | 菜单项、下拉项 | `26px` | `26px` | 比列表行矮 2 px，读作从属 |
| `--ark-agents-row-table` | 信息栏属性行、子代理表头行 | `30px` | `30px` | |
| `--ark-agents-row-section` | 分节标题行、分组标题行 | `24px` | `24px` | |
| `--ark-agents-header-height` | 会话页头、设置页头、记忆页头、笔记本页头 | `44px` | `44px` | |
| `--ark-agents-bar-height` | 终端页头、终端状态条、父代理条 | `36px` | `36px` | 比页头矮 8 px |

### 2.3 圆角

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-radius-small` | 徽标、行内代码、菜单项、模式标签 | `4px` | `4px` | |
| `--ark-agents-radius-medium` | 按钮、输入框、下拉、列表行、工具摘要行 | `6px` | `6px` | 默认圆角 |
| `--ark-agents-radius-large` | 卡片、弹出层、对话框、输入区 | `8px` | `8px` | 只有浮层与最外层卡片 |
| `--ark-agents-radius-pill` | 状态徽标、计数徽标、开关 | `999px` | `999px` | |

规则：容器的内层圆角必须小于或等于外层；嵌套卡片必须逐级减小或持平，不得反超。

### 2.4 边框

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-border-width` | 所有边框与分隔线 | `1px` | `1px` | |
| `--ark-agents-border-hairline` | 分组分隔线、卡片边框、表格内线 | `color-mix(in srgb, var(--theia-foreground) 8%, transparent)` | `color-mix(in srgb, var(--theia-foreground) 8%, transparent)` | dark 解析约 `#ffffff14`，light 解析约 `#00000014` |
| `--ark-agents-border-control` | 输入框、按钮、下拉、输入区外框 | `color-mix(in srgb, var(--theia-foreground) 14%, transparent)` | `color-mix(in srgb, var(--theia-foreground) 14%, transparent)` | dark 约 `#ffffff24`，light 约 `#00000024` |
| `--ark-agents-border-emphasis` | 获得焦点的卡片、选中的分段按钮 | `color-mix(in srgb, var(--theia-foreground) 22%, transparent)` | `color-mix(in srgb, var(--theia-foreground) 22%, transparent)` | |
| `--ark-agents-border-accent` | 强调边框 | `color-mix(in srgb, var(--theia-focusBorder) 55%, var(--ark-agents-border-hairline))` | 同左 | |
| `--ark-agents-border-warning` | 审批卡与警告块 | `color-mix(in srgb, var(--theia-editorWarning-foreground) 36%, var(--ark-agents-border-hairline))` | 同左 | |
| `--ark-agents-border-danger` | 错误块 | `color-mix(in srgb, var(--theia-errorForeground) 40%, var(--ark-agents-border-hairline))` | 同左 | |

规则：一屏内同一角色的边框只用同一个取值；分隔线一律用 hairline，不使用 `--theia-widget-border` 的满强度灰。

### 2.5 表面

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-surface-base` | 页面底色 | `var(--theia-editor-background)` | 同左 | |
| `--ark-agents-surface-sidebar` | 侧边栏、信息栏 | `var(--theia-sideBar-background)` | 同左 | |
| `--ark-agents-surface-raised` | 卡片、分节、面板 | `var(--theia-editorWidget-background, var(--theia-editor-background))` | 同左 | |
| `--ark-agents-surface-overlay` | 对话框、弹出层 | `var(--theia-editorWidget-background, var(--theia-editor-background))` | 同左 | 必须配 `--ark-agents-shadow-*` |
| `--ark-agents-surface-menu` | 菜单、下拉面板 | `var(--theia-menu-background, var(--theia-editorWidget-background))` | 同左 | |
| `--ark-agents-surface-sunken` | 代码块、工具内容区、链接码、只读框底 | `var(--theia-input-background)` | 同左 | |
| `--ark-agents-surface-well` | 需要比 sunken 更深的洼地（记忆条目正文、笔记本编辑区） | `color-mix(in srgb, #000 22%, var(--theia-editor-background))` | `color-mix(in srgb, #000 3%, var(--theia-editor-background))` | 深浅主题方向相反，必须分主题声明 |
| `--ark-agents-surface-hover` | 悬停态 | `var(--theia-list-hoverBackground)` | 同左 | |
| `--ark-agents-surface-selected` | 选中态 | `var(--theia-list-inactiveSelectionBackground, var(--theia-list-hoverBackground))` | 同左 | |
| `--ark-agents-surface-accent-soft` | 强调底、选中行底 | `color-mix(in srgb, var(--theia-focusBorder) 12%, transparent)` | 同左 | |

### 2.6 文字

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-text-strong` | 标题、卡片主标题、数值 | `var(--theia-foreground)` | 同左 | |
| `--ark-agents-text-body` | 正文、列表标题、按钮文字 | `color-mix(in srgb, var(--theia-foreground) 92%, transparent)` | 同左 | |
| `--ark-agents-text-muted` | 说明文字、次要点、状态 | `color-mix(in srgb, var(--theia-foreground) 62%, transparent)` | 同左 | |
| `--ark-agents-text-faint` | 时间戳、单位、占位符、计数 | `color-mix(in srgb, var(--theia-foreground) 42%, transparent)` | 同左 | |
| `--ark-agents-text-accent` | 链接、强调标签 | `var(--theia-focusBorder)` | 同左 | |
| `--ark-agents-text-danger` | 错误 | `var(--theia-errorForeground)` | 同左 | |
| `--ark-agents-text-warning` | 警告 | `var(--theia-editorWarning-foreground, var(--theia-charts-yellow))` | 同左 | |
| `--ark-agents-text-ready` | 完成、就绪 | `var(--theia-testing-iconPassed, var(--theia-terminal-ansiGreen))` | 同左 | |

### 2.7 阴影

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-shadow-overlay` | 吸顶条、跳到底部按钮、终端提示 | `0 2px 8px var(--theia-widget-shadow)` | 同左 | 只有浮在内容之上的层使用 |
| `--ark-agents-shadow-popover` | 菜单、模型选择器、下拉面板 | `0 6px 20px var(--theia-widget-shadow)` | 同左 | |
| `--ark-agents-shadow-dialog` | 对话框、设置对话框、灯箱 | `0 16px 48px var(--theia-widget-shadow)` | 同左 | |

规则：文档流内的卡片、输入区、分节、面板一律 `box-shadow: none`，靠边框与底色区分层级。

### 2.8 字号与行高

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-font-micro` | 大写徽标、计数、单位 | `10px` | `10px` | 字号缩放用 `--arkcode-agents-font-scale` 相乘 |
| `--ark-agents-line-micro` | 对应行高 | `14px` | `14px` | |
| `--ark-agents-font-caption` | 时间戳、状态、说明、路径、提示 | `11px` | `11px` | |
| `--ark-agents-line-caption` | 对应行高 | `16px` | `16px` | |
| `--ark-agents-font-body` | 基准字号：按钮、列表、标签、菜单、输入 | `13px` | `13px` | 全应用基准 |
| `--ark-agents-line-body` | 对应行高 | `20px` | `20px` | |
| `--ark-agents-font-title` | 页头标题、对话框标题、设置分节标题 | `14px` | `14px` | 字重 600 |
| `--ark-agents-line-title` | 对应行高 | `20px` | `20px` | |
| `--ark-agents-font-reading` | 消息正文（Markdown） | `14px` | `14px` | 只用于正文段落 |
| `--ark-agents-line-reading` | 正文行高比例 | `1.65` | `1.65` | 14 px 对应约 23 px |
| `--ark-agents-font-display` | 空状态大标题 | `20px` | `20px` | 只在空会话与不兼容页使用 |
| `--ark-agents-line-display` | 对应行高 | `28px` | `28px` | |

规则：12 px 从字号表移除。控件内文字、列表标题、菜单项一律 `body`；元信息、时间戳、徽标、说明一律 `caption`；只有消息正文使用 `reading`。

### 2.9 图标、焦点、动效

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-icon-sm` | 行内元信息图标 | `12px` | `12px` | |
| `--ark-agents-icon-md` | 页头与工具按钮、列表状态图标 | `14px` | `14px` | 默认 |
| `--ark-agents-icon-lg` | 页面导航、对话框图标、空状态 | `16px` | `16px` | |
| `--ark-agents-focus-ring` | 键盘焦点描边 | `1px solid var(--theia-focusBorder)` | 同左 | 配 `outline-offset: 1px` |
| `--ark-agents-focus-ring-inset` | 行内控件的焦点描边 | `1px solid var(--theia-focusBorder)` | 同左 | 配 `outline-offset: -1px` |
| `--ark-agents-focus-glow` | 输入框聚焦的柔光环 | `0 0 0 2px color-mix(in srgb, var(--theia-focusBorder) 18%, transparent)` | 同左 | 只用于输入框 |
| `--ark-agents-transition-fast` | 悬停、透明度、颜色 | `90ms ease` | 同左 | |
| `--ark-agents-transition-base` | 展开、位移、布局 | `140ms ease` | 同左 | |

### 2.10 内容列

| 令牌 | 用途 | dark | light | 备注 |
| --- | --- | --- | --- | --- |
| `--ark-agents-content-inset` | 内容列在窄窗口的最小边距 | `16px` | `16px` | |
| `--ark-agents-content-max` | 内容列最大宽度，随宽度模式变化 | `1180px` | 同左 | 默认 `wide` |
| `--ark-agents-content-gutter` | 内容列边距，派生值 | `max(var(--ark-agents-content-inset), calc((100% - var(--ark-agents-content-max)) / 2))` | 同左 | 只写一次，全应用引用 |
| `--ark-agents-rail-width` | 会话信息栏宽度 | `300px` | `300px` | 固定值，取消 26vw |
| `--ark-agents-card-padx` | 卡片水平内边距 | `12px` | `12px` | |
| `--ark-agents-card-pady` | 卡片垂直内边距 | `10px` | `10px` | |
| `--ark-agents-row-padx` | 单行元素水平内边距 | `8px` | `8px` | |

---

## 3. 逐处改动清单

排序依据是影响面（该样式在界面中出现的次数与偏差幅度）；模块之间的顺序就是建议的执行顺序，模块内部按影响面排列。当前值一列写改动前的字面值，改为一列可以直接粘贴。

模块与任务书里模块名的对应关系：A 与 B 对应全局令牌、外壳框架与会话页头；C 对应会话流的行与消息内容；D 对应工具卡与审批卡；E 对应输入区、队列与背景提问；F 对应侧边栏与会话列表；G 对应会话信息栏；H 对应设置页与各分节（对话框模式的设置外壳在 J 的条目 80）；I 对应记忆页与笔记本页；J 对应对话框与菜单；K 对应终端与终端状态栏；L 对应横幅、提示与空状态。

### A. 全局令牌与主题映射（`electron-browser/agents-shell.css`、`ui/style/agents.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 1 | `agents.css` 顶部新增令牌规则 | 新增全部 `--ark-agents-*` | 不存在 | 按第 2 节整表声明，选择器见第 2 节开头 | 间距、高度、圆角、字号没有单一来源 |
| 2 | 字体令牌与 25 处字面量 `font-size` | `--arkcode-agents-font-*` 与 `font-size` | `micro 11`、`caption 11`、`dense 12`、`ui 13`、`reading 14`、`section 16`、`page 20`，另有 11、12、14、16 px 字面量 | `micro 10`、`caption 11`、`body 13`、`title 14`、`reading 14`、`display 20`；删除 `dense` 与 `section`；字面量替换为令牌 | 12 px 与 13 px 并存是字号漂移的根源 |
| 3 | 全部 21 处 `box-shadow` | `box-shadow` | 8 套字面 rgba | `var(--ark-agents-shadow-overlay)`、`-popover`、`-dialog`；文档流内元素改为 `none` | 阴影不随主题，浅色主题下过重 |
| 4 | `.arkcode-agents-shell, .arkcode-terminal-shell` | `--arkcode-agents-line-soft`、`--arkcode-agents-muted-2`、`--arkcode-agents-text-soft` | 分别取 `var(--theia-editorWidget-border, ...)`、`var(--theia-descriptionForeground)`、`var(--theia-foreground)` | `var(--ark-agents-border-hairline)`、`var(--ark-agents-text-faint)`、`var(--ark-agents-text-body)` | 三条映射让线层级与文字层级同时塌成一级 |
| 5 | `agents.css` 第 101 行 `box-sizing` 重置 | 选择器组 | 缺少 `.arkcode-agents-settings-page *` | 追加 `.arkcode-agents-settings-page *` 与其 `button`、`input`、`select`、`textarea` | 桌面端主要使用的设置页走 content-box，控件宽出内边距 |
| 6 | `agents.css` 第 108 行 `font: inherit` | 选择器组 | 缺少设置页与侧边栏输入 | 追加 `.arkcode-agents-settings-page button`、`.arkcode-agents-settings-page input`、`.arkcode-agents-session-list input` | 设置页按钮回落到浏览器默认字体 |

### B. 列宽与头部（`agents.css`、`session-parity.css`、`conversation-view.tsx`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 7 | `.arkcode-agents-conversation` | `display` | `flex; flex-direction: column` | `grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: auto minmax(0, 1fr)` | 信息栏成为真正的列，页头底边与信息栏左边连续 |
| 8 | `.arkcode-agents-conversation-head` 与 `.arkcode-agents-session-rail-open` 覆盖 | `height`、`padding-right` | `64px`、`var(--arkcode-agents-session-rail-width)` | `var(--ark-agents-header-height)`（44px）；删除 `padding-right` 规则 | 页头留白占 56%；内边距补偿在网格下不再需要 |
| 9 | `.arkcode-agents-conversation-head-inner` 与第 149 行共用列选择器组 | `width`、`max-width`、`margin` | `calc(100% - 2 * 12px)`、`820px`、`auto` | `width: 100%`；新增 `padding-inline: var(--ark-agents-content-gutter)`；删除 `max-width` 与 `margin-inline` | 组内 9 个选择器一次改成边距派生，头部才可能与滚动区内的正文对齐 |
| 10 | `.arkcode-agents-transcript` | `padding-inline`、`scrollbar-gutter` | 无、默认 | `var(--ark-agents-content-gutter)`、`stable both-edges` | 滚动条出现时正文左移半个滚动条宽度 |
| 11 | `.arkcode-agents-transcript-content` | `padding` | `16px 0 72px` | `20px 0 24px` | 72 px 底部留白是覆盖式输入区的假设，IDE 不成立 |
| 12 | `.arkcode-agents-conversation-title h2` | `font-size`、`max-width` | `16px`、`min(42vw, 480px)` | `var(--ark-agents-font-title)`、`min(38vw, 420px)` | 标题比参考大 2 px，与 11 px 状态同行失衡 |
| 13 | `.arkcode-agents-conversation-actions`、`.arkcode-agents-session-rail-actions` | `gap` 与子元素 | `8px`，顶部栏首个按钮是“Reload resources” | `6px`；reload 按钮从顶部栏移除，改放到会话信息栏底部动作行，作为 24 px 图标按钮排在复制按钮之后 | 用户要求 reload 不放在顶部栏；信息栏已有同类动作行 |
| 14 | `.arkcode-agents-context-usage`、`.arkcode-agents-status`、`.arkcode-agents-title-action` | `padding`、`font-size`、`border-radius` | 无、`12px`、`4px` | `0 4px`、`var(--ark-agents-font-caption)`、`var(--ark-agents-radius-medium)` | 页头右侧文字与图标按钮的间距与圆角没有来源 |

### C. 会话流正文（`agents.css`、`session-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 15 | `.arkcode-agents-feed-segment`、`.arkcode-agents-feed-segment.start` | `padding`、`padding-top` | `0 4px`、`8px` | `0`、`12px` | 4 px 让消息相对页头左移；每轮开头 8 px 小于轮内间距 |
| 16 | `.arkcode-agents-ai-turn-header`、`.arkcode-agents-ai-turn-avatar`、`.arkcode-agents-user-avatar` | `min-height`、`padding-bottom`、`width`、`height`、`border-radius` | `28px`、`8px`、`28px`、`28px`、`8px` | `24px`、`6px`、`24px`、`24px`、`var(--ark-agents-radius-medium)` | 头像按 24 px 控件基准，行高随头像 |
| 17 | `.arkcode-agents-source-message.arkcode-agents-user-message`、`.arkcode-agents-user-header` | `margin`、`padding`、`min-height` | `16px 0 16px`、`16px 8px 12px`、`28px` | `12px 0`、`10px 12px 12px`、`24px` | 用户卡内文字 8 px 与卡片内边距基准 12 px 不一致 |
| 18 | `.arkcode-agents-source-message` | `padding` | `4px 0` | `2px 0` | 与块间距叠加后行距忽大忽小 |
| 19 | `.arkcode-agents-text-footer`、`.arkcode-agents-text-meta` | `margin`、`gap`、`min-height` | `4px 0 6px`、`4px`、`24px` | `6px 0 4px`、`2px 8px`、`20px` | 元信息块与正文的距离小于块内距离 |
| 20 | `.arkcode-agents-working-row`、`.arkcode-agents-history-page` | `padding`、`margin-bottom`、按钮 `min-height` | `16px 6px 4px`、`16px`、`28px` | `12px 0 8px`、`8px`、`24px` | 次要行占位过大，6 px 让行与列边界不对齐 |
| 21 | `.arkcode-agents-sticky-user`、`> button`、`.arkcode-agents-sticky-user-avatar` | `height`、`margin`、按钮 `border-radius`、`box-shadow`、头像 `width`、`height` | `32px`、`0 auto -32px`、`4px`、`0 8px 22px rgba(0,0,0,.28)`、`24px`、`24px` | `28px`、`0 0 -28px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-shadow-overlay)`、`20px`、`20px` | 吸顶条比行高高一级，阴影不随主题 |
| 22 | `.arkcode-agents-jump-latest` | `min-height`、`box-shadow` | `30px`、`0 8px 22px rgba(0,0,0,.28)` | `26px`、`var(--ark-agents-shadow-overlay)` | 浮动按钮比默认控件高 |
| 23 | `.arkcode-agents-markdown` | `line-height`、`color` | `1.5`、`var(--arkcode-agents-text-soft)` | `var(--ark-agents-line-reading)`、`var(--ark-agents-text-body)` | 行距比 Web 参考少 2.8 px，正文与标题同色 |
| 24 | `.arkcode-agents-markdown p`、`ul`、`ol`、`li + li` | `margin`、`padding-left` | `0 0 12px`、`24px`、`4px` | `0 0 10px`、`20px`、`2px` | 段间距与列表缩进都比参考大 2 px |
| 25 | `.arkcode-agents-markdown code`、`pre`、`blockquote` | `padding`、`border-radius`、`border-color`、`border-left-width` | `0 4px`、`12px`、`8px`、`var(--arkcode-agents-line)`、`3px` | `1px 4px`、`10px 12px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-border-hairline)`、`2px`，引用块补 `0 4px 4px 0` | 行内代码缺上下内边距挤压行高，代码块圆角比卡片大 |
| 26 | `.arkcode-agents-thinking` | `margin`、`line-height` | `8px 0`、`1.5` | `6px 0 8px`、`1.6` | 推理块与正文行距不一致 |

### D. 工具卡与审批卡（`agents.css`、`conversation-parity.css`、`session-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 27 | `.arkcode-agents-tool-details`、`.arkcode-agents-tool-item` | `--arkcode-agents-tool-row-height`、`margin` | `26px`、`4px 0` | 删除局部变量，摘要行用 `var(--ark-agents-row-list)`（28px）；`margin: 2px 0` | 26 与 28 是同角色的两个行高；相邻工具行 8 px 空隙 |
| 28 | `.arkcode-agents-tool-details > summary`、`.arkcode-agents-tool-logo` | `padding`、`width`、`height` | `0 8px 0 4px`、`20px`、`26px` | `0 8px 0 6px`、`16px`、`28px` | 左右内边距 4 与 8 不对称，图标框让标签起点在卡片边界加 30 px |
| 29 | `.arkcode-agents-tool-details > summary strong`、`> summary code` | `font-size` | `12px`、`12px` | `var(--ark-agents-font-body)`、`var(--ark-agents-font-caption)` | 行主标题与参数预览同字号，层级不分 |
| 30 | `.arkcode-agents-tool-content`、`section`、`pre` | `border-top-color`、`padding`、`font` | `var(--arkcode-agents-line-soft)`、`8px`、`12px/1.55` | `var(--ark-agents-border-hairline)`、`10px 12px`、`13px/1.55` | 展开区文字比摘要更贴边；细线与内部 section 线同强度 |
| 31 | `.arkcode-agents-tool-details.arkcode-agents-permalink-target` | `border-color`、`box-shadow` | `accent 55%`、`inset 2px 0 accent` | `var(--ark-agents-border-accent)`、只保留 `inset 2px 0` | 边框与竖条同时强调，读作重复的选中强调 |
| 32 | `.arkcode-agents-tool-divider`、`.arkcode-agents-tool-sequence-toggle` | `height`、`min-height`、`padding` | `16px`、`26px`、`4px 6px` | `12px`、`24px`、`2px 6px` | 分隔竖条高于行内文字，折叠开关比菜单项高 |
| 33 | `.arkcode-agents-run-collapse`、`[open] > summary`、`> summary` | `border-radius`、`min-height`、`padding` | `8px`、`6px`、`38px`、`0 12px` | `8px`、`8px 8px 0 0`、`30px`、`0 10px` | 摘要条圆角比容器小 2 px，圆角内侧露底色 |
| 34 | `.arkcode-agents-approval-card`、`.arkcode-agents-approval-command` | `border-color`、`padding`、`border`、`border-radius` | `warning 40%`、`12px`、`1px solid var(--arkcode-agents-tool-line)`、`6px` | `var(--ark-agents-border-warning)`、`10px 12px`、`0`、`var(--ark-agents-radius-small)` | 卡片内 12 px 范围内出现另一圈边框 |
| 35 | `.arkcode-agents-approval-icon`、`.arkcode-agents-approval-state` | `width`、`height`、`padding`、`font-size` | `26px`、`26px`、`4px 6px`、`11px` | `24px`、`24px`、`1px 6px`、`var(--ark-agents-font-micro)` | 徽标 4 px 内边距使胶囊达到 26 px，高于行高 |
| 36 | `.arkcode-agents-primary-button`、`.arkcode-agents-secondary-button`、`.arkcode-agents-question-option` | `min-height`、`border-radius` | `30px`、`28px`、`40px`、`4px` | 按钮都用 `var(--ark-agents-control-default)`（28px）；选项 `36px` 与 `var(--ark-agents-radius-medium)` | 并排按钮高低差 2 px，选项行比列表行高 12 px |
| 37 | `.arkcode-agents-subagent-list`、`.arkcode-agents-subagent-row` | `padding-inline`、`min-height`、`padding` | `4px max(var(--arkcode-agents-content-inset), calc((100% - 820px) / 2))`、`32px`、`6px 8px` | `var(--ark-agents-space-xs) var(--ark-agents-content-gutter)`、`var(--ark-agents-row-list)`、`0 var(--ark-agents-row-padx)` | 自算一份列宽，与共用列规则重复 |

### E. 输入区与队列（`agents.css`、`composer-parity.css`、`session-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 38 | `.arkcode-agents-composer` | `box-shadow` | `0 14px 34px rgba(0,0,0,.18)` | `none` | 文档流内的输入区不应投影 |
| 39 | `.arkcode-agents-composer` | `padding`、`border-radius`、`border-color`、`margin` | `8px`、`8px`、`var(--arkcode-agents-line)`、`8px auto 12px` | `10px 12px`、`8px`、`var(--ark-agents-border-control)`、`8px var(--ark-agents-content-gutter) 12px` | 输入文字落在列边界加 17 px，宽度由边距派生 |
| 40 | `.arkcode-agents-composer textarea` | `padding`、`min-height`、`max-height`、`line-height` | `8px`、`42px`、`220px`、`1.5` | `2px 0`、`40px`、`200px`、`var(--ark-agents-line-body)` | 去掉重复的 8 px 内边距，输入文字与 12 px 内边距对齐 |
| 41 | `.arkcode-agents-composer-toolbar`、`.arkcode-agents-model-trigger`、`.arkcode-agents-runtime-select select` | `gap`、`font-size`、`border-color`、`border-radius`、`max-width` | `6px`、`12px`、`var(--arkcode-agents-line)` 与 `line-soft`、`4px`、`190px` | `4px`、`13px`、`var(--ark-agents-border-control)`、`var(--ark-agents-radius-medium)`、`200px` | 同一行两个控件用两种边框颜色与两种字号 |
| 42 | `.arkcode-agents-attach-button`、`.arkcode-agents-send-button`、`.arkcode-agents-stop-button`、`.arkcode-agents-composer-actions` | `width`、`height`、`border-radius`、`gap` | `30px`、`30px`、`4px`、`6px` | `28px`、`28px`、`var(--ark-agents-radius-medium)`、`4px` | 与模型触发器 28 px 相差 2 px，按钮悬停背景不相连 |
| 43 | `.arkcode-agents-composer-hint` | `margin-left`、`color` | `12px`、`var(--arkcode-agents-muted-2)` | `6px`、`var(--ark-agents-text-faint)` | 提示文字与按钮的间隔小于按钮之间 |
| 44 | `.arkcode-agents-attachment`、`.arkcode-agents-attachment-thumbnail` | `min-width`、`height`、`padding`、`width`、`height` | `165px`、`56px`、`6px 32px 6px 8px`、`42px`、`42px` | `150px`、`48px`、`6px 28px 6px 6px`、`36px`、`36px` | 附件卡比输入区一行高 16 px |
| 45 | `.arkcode-agents-composer-notice` | `border-color`、`background` | `var(--arkcode-agents-line-soft)`、`var(--arkcode-agents-input)` | `var(--ark-agents-border-hairline)`、`var(--ark-agents-surface-sunken)` | 提示块与输入区底色相同，边界读不出来 |
| 46 | `.arkcode-agents-composer-confirm`、`.arkcode-agents-composer-disabled` | `padding`、`border-radius`、`margin-inline` | `8px`、`8px`、`auto` | `8px 10px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-content-gutter)` | 与输入区同级圆角，读作第二个输入区 |
| 47 | `.arkcode-agents-message-queue`、`.arkcode-agents-queued-message` | `padding`、`gap`、`min-height`、`border-radius` | `6px`、`4px`、`30px`、`6px` | `4px`、`2px`、`28px`、`var(--ark-agents-radius-small)` | 容器内边距大于行间距，行读作悬浮块 |
| 48 | `.arkcode-agents-queue-mode`、`.arkcode-agents-queue-merge` | `padding`、`font-size`、`min-height`、`border-radius` | `4px`、`11px`、`26px`、`6px` | `1px 5px`、`var(--ark-agents-font-micro)`、`24px`、`var(--ark-agents-radius-small)` | 模式徽标 4 px 内边距占满 28 px 行 |
| 49 | `.arkcode-agents-composer-questions`、`-head` | `gap`、`margin-inline`、`min-height`、`max-height` | `6px`、`auto`、`30px`、`420px` | `8px`、`var(--ark-agents-content-gutter)`、`32px`、`400px` | 与输入区内部间距不一致，折叠头里放 28 px 与 24 px 的子元素 |
| 50 | `.arkcode-agents-composer-questions-toggle`、`.arkcode-agents-composer-questions-close` | `min-height`、`border-radius` | `28px`、`6px` 与 `24px`、`6px` | `24px`、`var(--ark-agents-radius-small)` | 同行按钮高度不同，右侧按钮下沉 2 px |

### F. 侧边栏与会话列表（`agents-shell.css`、`agents.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 51 | `.arkcode-agents-session-item`、`.arkcode-agents-session-items` | `min-height`、`padding`、`gap` | `32px`、`0 8px`、`4px` | `var(--ark-agents-row-list)`（28px）、`0 6px`、`2px` | 会话行 32 px 密度低于桌面端惯例，行距等于行内间隔 |
| 52 | `.arkcode-agents-session-open`、`.arkcode-agents-session-section-label`、`.arkcode-agents-session-section-toggle` | `min-height`、`padding` | 行 `32px`、`0 6px`；分组标题 `28px`、`0 4px`；折叠按钮 `28px`、`0 4px` | 行 `28px`、`0 var(--ark-agents-row-padx)`；分组标题 `24px`、`0 4px`；折叠按钮 `24px`、`0 4px` | 分组标题文字在 12 px，子行文字在 14 px，只差 2 px；改成 12 px 与 16 px，层级前进 4 px |
| 53 | `.arkcode-agents-session-quick-action`、`.arkcode-agents-row-menu-trigger` | `width`、`height` | `24px`、`24px` | `22px`、`22px` | 行内两个图标按钮占 52 px，标题被压缩 |
| 54 | `.arkcode-agents-session-new > button` | `min-height`、`border-radius`、`border-color` | `28px`、`4px`、`var(--arkcode-agents-line)` | `26px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-border-hairline)` | 虚线占位行的边框比实体行更强 |
| 55 | `.arkcode-agents-row-actions`、`.arkcode-agents-row-actions > button` | `width`、`border-radius`、`box-shadow`、`min-height` | `176px`、`6px`、`0 18px 50px rgba(0,0,0,.32)`、`28px` | `180px`、`var(--ark-agents-radius-large)`、`var(--ark-agents-shadow-popover)`、`var(--ark-agents-row-menu)` | 菜单圆角应比行大 2 px，菜单项与列表行同高 |
| 56 | `.arkcode-agents-session-item.active` | `box-shadow` | `inset 2px 0 var(--arkcode-agents-accent)` | `::before` 定位条：`left: 0; top: 4px; bottom: 4px; width: 2px; border-radius: 1px` | 内阴影竖条在 6 px 圆角处被切平 |
| 57 | `.arkcode-agents-shell-sessions-header`、`.arkcode-agents-shell-session-actions` | `min-height`、`padding`、`font-size`、`gap`、按钮尺寸 | `28px`、`0 12px`、`11px`、`0`、`24px` | `26px`、`0 8px`、`var(--ark-agents-font-micro)`、`2px`、`22px` | 分节头内边距 12 px 与行内边距 8 不一致，相邻按钮无间隔 |
| 58 | `.arkcode-agents-shell-pages`、`.arkcode-agents-shell-page`、`.arkcode-agents-shell-page-badge` | `padding`、`gap`、`border-top-color`、`min-height`、`font-size`、`border-radius` | `8px 8px 8px`、`4px`、`var(--arkcode-agents-shell-line)`、`32px`、`12px`、`18px`、`8px` | `6px`、`2px`、`var(--ark-agents-border-hairline)`、`28px`、`13px`、`16px`、`var(--ark-agents-radius-small)` | 导航行字号 12 px 不在字号表内，8 px 圆角在 18 px 方块上接近胶囊 |

### G. 会话信息栏（`session-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 59 | `.arkcode-agents-conversation` | `--arkcode-agents-session-rail-width` | `clamp(260px, 26vw, 336px)` | `var(--ark-agents-rail-width)`（300px） | 26vw 让正文列宽随窗口以 26% 斜率变化 |
| 60 | `.arkcode-agents-session-rail`、`.arkcode-agents-session-rail-head` | `border-left-color`、`padding`、`min-height`、`h3 font-size` | `var(--arkcode-agents-line-soft)`、`12px 12px 8px`、无、`12px` | `var(--ark-agents-border-hairline)`、`0 12px`、`var(--ark-agents-header-height)`、`var(--ark-agents-font-body)` | 与对话页头同高，右上角两条线连续 |
| 61 | `.arkcode-agents-session-rail-body`、`dl > div` | `padding`、`min-height`、`border-bottom-color` | `12px 12px 16px`、`32px`、`var(--arkcode-agents-line-soft)` | `8px 12px 12px`、`var(--ark-agents-row-table)`（30px）、`var(--ark-agents-border-hairline)` | 属性行 32 px 与 11 px 标签之间空 21 px |
| 62 | `.arkcode-agents-session-rail-body dt`、`dd` | `font-size` | `11px`、`12px` | `var(--ark-agents-font-caption)`、`var(--ark-agents-font-caption)` | 12 px 不在字号表内 |
| 63 | `.arkcode-agents-rail-toggle-group > button`、`.arkcode-agents-rail-select` | `min-height`、`border-radius`、`font-size` | `24px`、`28px`、`4px`、`11px` | `22px`、`24px`、`var(--ark-agents-radius-small)`、`var(--ark-agents-font-micro)` | 按钮与下拉高度差 4 px，行内只剩 3 px 上下边 |
| 64 | `.arkcode-agents-session-info-link`、`.arkcode-agents-session-rail-actions > button` | `margin-top`、`padding`、`min-height`、`border-color` | `12px`、`6px`、`28px`、`var(--arkcode-agents-line-soft)` | `8px`、`6px 8px`、`var(--ark-agents-row-menu)`、`var(--ark-agents-border-hairline)` | 链接码内边距 6 px 使文字比属性值左移 2 px |

### H. 设置页（`agents.css`、`settings-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 65 | `.arkcode-agents-settings-page-header`、`.arkcode-agents-settings-layout` | `min-height`、`h2 font-size`、`grid-template-columns` | `64px`、`16px`、`210px` 与 `206px` | `var(--ark-agents-header-height)`、`var(--ark-agents-font-title)`、`200px` | 与对话页头统一高，页面模式与对话框模式的导航宽度差 4 px |
| 66 | `.arkcode-agents-settings-tabs`（页面模式）、`.arkcode-agents-settings-tabs button` | `padding`、`gap`、`min-height`、`border-radius` | `24px 12px`、`4px`、`40px`、`4px` | `12px 8px`、`2px`、`32px`、`var(--ark-agents-radius-medium)` | 导航上下留白 24 px 是条目间距的 6 倍，行高高于所有列表行 |
| 67 | `.arkcode-agents-settings-tabs button.active::before`、`.arkcode-agents-settings-nav-label` | `top`、`bottom`、`border-radius`、`padding`、`font-size`、`letter-spacing` | `11px`、`11px`、`4px`、`0 8px 8px`、`11px`、`.08em` | `8px`、`8px`、`1px`、`2px 8px 6px`、`var(--ark-agents-font-micro)`、`.06em` | 2 px 宽竖条用 4 px 圆角，端点被圆角吃掉 |
| 68 | `.arkcode-agents-settings-content`（页面模式）、`.arkcode-agents-settings-section` | `padding`、`border-radius`、`margin-bottom`、`border-color` | `24px clamp(20px, 4vw, 56px) 48px`、`6px`、`24px`、`var(--arkcode-agents-line)` | `20px 24px 40px`、`var(--ark-agents-radius-large)`、`16px`、`var(--ark-agents-border-hairline)` | 4vw 让标题左边界随窗口在 25 至 56 px 之间变化，分节圆角小于卡片 |
| 69 | `.arkcode-agents-settings-section-title`、`h3`、`p` | `padding-bottom`、`border-bottom-color`、`margin-bottom`、`font-size` | `8px`、`var(--arkcode-agents-line-soft)`、`12px`、`14px` 与 `12px` | `8px`、`var(--ark-agents-border-hairline)`、`10px`、`var(--ark-agents-font-title)` 与 `var(--ark-agents-font-caption)` | 分节内分隔线与外框同强度，12 px 不在字号表内 |
| 70 | `.arkcode-agents-settings-form`、`.arkcode-agents-settings-field`、`input`、`select`、`textarea` | `gap`、`font-size`、高度、`padding`、`border-radius`、`border-color` | `12px`、`12px`、约 `36px`、`8px`、`4px`、`var(--arkcode-agents-line)` | `10px`、`var(--ark-agents-font-caption)`、`var(--ark-agents-control-default)`、`0 8px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-border-control)` | 输入框比同行按钮高 8 px，字段说明与字段值同字号 |
| 71 | `.arkcode-agents-settings-toggle-list`、`.arkcode-agents-settings-toggle-row` | `margin-top`、`border-top-color`、`min-height`、`padding`、`grid-template-columns`、`justify-items` | `6px`、`var(--arkcode-agents-line-soft)`、`56px`、`12px 0`、`180px minmax(0, 1fr)`、`start` | `8px`、`var(--ark-agents-border-hairline)`、`44px`、`8px 0`、`minmax(0, 1fr) auto`、删除 | 开关紧贴标题左边界，各行的开关横向位置不一致 |
| 72 | `.arkcode-agents-settings-toggle` | `width`、`height`、`border-radius`、`translateX` | `32px`、`18px`、`8px`、`14px` | `28px`、`16px`、`var(--ark-agents-radius-pill)`、`12px` | 开关比 24 px 控件高，8 px 圆角未到胶囊 |
| 73 | `.arkcode-agents-settings-error`、`.arkcode-agents-model-preferences-list` | `padding`、`border-color`、`border-radius`、`background` | `8px`、`var(--arkcode-agents-danger)`、`6px`、`var(--arkcode-agents-surface-2)` | `6px 8px`、`var(--ark-agents-border-danger)`、`var(--ark-agents-radius-large)`、`var(--ark-agents-surface-sunken)` | 纯 danger 边框在深色主题过亮，列表容器与卡片同级 |
| 74 | `.arkcode-agents-model-preference-row`、`.arkcode-agents-skill-row`、`.arkcode-agents-extension-row`、`.arkcode-agents-mcp-meta`、`.arkcode-agents-mcp-advanced` | `padding`、`margin`、`grid-template-columns`、`border` | `8px`、`12px 0`、`20px minmax(0, 1fr) 26px`、上下各一条 `line-soft` | `6px 8px`、`8px 0`、`18px minmax(0, 1fr) 24px`、只保留 `border-top` | 行距 12 px 比正文行距大，四列表格上下两条线叠成双线 |

### I. 记忆页与笔记本页（`pages-parity.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 75 | `.arkcode-agents-page-head` | `min-height`、`padding` | `64px`、`12px 24px` | `var(--ark-agents-header-height)`（44px）、`8px 24px` | 与其它页头的高度与留白不统一 |
| 76 | `.arkcode-agents-memory-content`、`.arkcode-agents-memory-panel` | `max-width`、`padding`、`gap`、`border-radius`、`border-color` | `980px`、`20px 24px 48px`、`16px`、`6px`、`var(--arkcode-agents-line)` | `860px`、`20px 24px 40px`、`12px`、`var(--ark-agents-radius-large)`、`var(--ark-agents-border-hairline)` | 与设置页 880 px 差 100 px，面板圆角小于内部条目 |
| 77 | `.arkcode-agents-memory-entry`、`.arkcode-agents-memory-suggestion`、`.arkcode-agents-memory-compare > article` | `border-radius`、`border-color`、`gap` | `8px`、`6px`、`8px`、`var(--arkcode-agents-line-soft)` | `var(--ark-agents-radius-large)`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-border-hairline)` | 同一页出现别的圆角取值，边框层级没有区分 |
| 78 | `.arkcode-agents-memory-badge` | `min-height`、`border-radius`、`font-size` | `20px`、`999px`、`11px` | `18px`、`var(--ark-agents-radius-small)`、`var(--ark-agents-font-micro)` | 与设置页矩形徽标风格冲突 |
| 79 | `.arkcode-agents-notebook-editor`、`> textarea` | `padding`、`border-radius`、`border-color`、`line-height`、`tab-size` | 编辑器 `12px 24px 20px`；输入框 `8px`、`4px`、`var(--arkcode-agents-line)`、`1.5`、`4` | `12px 24px 16px`；`8px`、`var(--ark-agents-radius-medium)`、`var(--ark-agents-border-control)`、`1.55`、`2` | 编辑器底边留白比顶部多 8 px，tab 宽与 Markdown 代码块不一致 |

### J. 对话框与菜单（`agents.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 80 | `.arkcode-agents-dialog`、`.arkcode-agents-settings-dialog`、`.arkcode-agents-settings-header`、`.arkcode-agents-dialog-header`、`.arkcode-agents-dialog-icon` | `padding`、`border-radius`、`box-shadow`、`border-color`、`grid-template-columns`、`gap`、`width`、`height`、`h2 font-size` | `16px`、`8px`、`0 26px 70px rgba(0,0,0,.38)`（设置对话框为 `0 30px 80px rgba(0,0,0,.45)`）、`var(--arkcode-agents-line)`、`auto minmax(0, 1fr)`、`12px`（设置对话框头为 `min-height: 56px; padding: 12px 16px`）、`32px`、`32px`、`16px` | `16px 20px`、`8px`、`var(--ark-agents-shadow-dialog)`、`var(--ark-agents-border-hairline)`、`28px minmax(0, 1fr)`、`10px`（设置对话框头改为 `min-height: var(--ark-agents-header-height); padding: 0 20px`）、`28px`、`28px`、`var(--ark-agents-font-title)` | 图标 32 px 与 16 px 标题基线错位，两种浮层的阴影与头高不一致 |
| 81 | `.arkcode-agents-dialog-actions > button` | `min-height`、`border-radius` | 继承 28 与 30 px、`4px` | `var(--ark-agents-control-large)`（32px）、`var(--ark-agents-radius-medium)` | 主操作行应比行内控件高 4 px，且各按钮等高 |
| 82 | `.arkcode-agents-model-popover`、`.arkcode-agents-model-list button` | `width`、`padding`、`gap`、`border-radius`、`box-shadow` | `380px`、`8px`、`6px`、`6px`、`0 18px 44px rgba(0,0,0,.38)` | `360px`、`6px`、`2px`、`var(--ark-agents-radius-large)`、`var(--ark-agents-shadow-popover)`；列表项 `0 8px` 与 `var(--ark-agents-radius-small)` | 弹出层圆角小于内部行，两行内容把行高推到 44 px |

### K. 终端（`agents.css`、`terminal.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 83 | `.arkcode-terminal-head`、`.arkcode-terminal-statusbar`、`.arkcode-terminal-statusbar-retry` | `min-height`、`padding`、`font-size`、`border-radius` | `28px`、`16px`、`26px`、`0 8px 0 12px`、`11px`、`22px` | `var(--ark-agents-bar-height)`（36px）、`var(--ark-agents-font-title)`、`24px`、`0 8px`、`var(--ark-agents-font-micro)`、`24px` | 16 px 标题装进 28 px 头，左右内边距 8 与 12 不对称 |
| 84 | `.arkcode-terminal-new > button`、`.arkcode-terminal-tab-open`、`.arkcode-terminal-notice` | `font-size`、`box-shadow`、`border-radius` | `12px`、`0 4px 18px rgba(0,0,0,.14)`、`6px` | `var(--ark-agents-font-body)`、`var(--ark-agents-shadow-overlay)`、`var(--ark-agents-radius-medium)` | 12 px 不在字号表内，浮层阴影与其它浮层不同级别 |

### L. 页头与空状态补充（`agents-shell.css`）

| # | 选择器 | 属性 | 当前 | 改为 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 85 | `.arkcode-agents-shell-banner` | `padding`、`font-size`、`align-items`、按钮尺寸 | `6px 12px`、`12px`、`flex-start`、`24px` | `6px 8px`、`var(--ark-agents-font-caption)`、`center`、`22px` | 按钮与单行文字顶对齐，读作悬挂 |
| 86 | `.arkcode-agents-shell-empty-mark`、`h2`、`p` | `width`、`height`、`border-radius`、`font-size` | `46px`、`46px`、`8px`、`16px` 与 `12px` | `40px`、`40px`、`var(--ark-agents-radius-large)`、`var(--ark-agents-font-title)` 与 `var(--ark-agents-font-caption)` | 空状态字号不在字号表内 |
| 87 | `.arkcode-agents-inline-error`、`.arkcode-agents-notice-row` | `padding`、`border-radius`、错误变体配色 | `6px 8px`、`6px`、只有文字色 | `6px 8px`、`var(--ark-agents-radius-medium)`、错误变体加 `border-color: var(--ark-agents-border-danger)` 与 `background: color-mix(in srgb, var(--theia-errorForeground) 8%, var(--ark-agents-surface-raised))` | 错误行与普通提示行只剩文字颜色区别 |
| 88 | `.arkcode-agents-managed-notice`、`.arkcode-agents-branch-banner`、`.arkcode-agents-rollback-bar` | `padding`、`margin` | `8px 16px`、`8px var(--arkcode-agents-content-inset)`、`margin: 8px 12px 0` 与 `padding: 8px 8px` | 三条都改为 `padding-inline: var(--ark-agents-content-gutter)`；回滚条改 `margin: 8px 0 0`、`padding-block: 8px` | 横幅不在列宽组内，宽窗口下横跨整个窗格 |

清单合计 88 条，覆盖第 1 节列出的 31 项问题。

---

## 4. 对齐规则

### 4.1 两条对齐线

[Fact] 当前实现里页头、正文与输入区各自计算宽度，内边距又各不相同，因此出现第 1.2 节列出的 4 个左边界（`agents.css` 的共用列选择器组与 `.arkcode-agents-feed-segment`、`.arkcode-agents-source-message.arkcode-agents-user-message`、`.arkcode-agents-composer`）。

新规则只保留两条对齐线。

线 A（列边界）：对话页头的标题与操作、每一行消息的容器边界、工具卡边界、用户消息卡边界、审批卡边界、提示条边界、输入区卡片边界、吸顶条边界。所有这些盒子的左右边界都等于线 A。

线 B（卡片内边距）：卡片内部的文字与控件从线 A 向内偏移 `--ark-agents-card-padx`（12 px）。单行元素（工具摘要行、列表行、菜单项）从线 A 向内偏移 `--ark-agents-row-padx`（8 px）。输入区文字与输入区工具行都落在 12 px 上，因此输入区内部左右一致。

实现方式：边距只在容器上写一次。

```css
.arkcode-agents-conversation-head-inner,
.arkcode-agents-transcript,
.arkcode-agents-composer,
.arkcode-agents-composer-disabled,
.arkcode-agents-approval-block,
.arkcode-agents-composer-questions,
.arkcode-agents-inline-error,
.arkcode-agents-notice-row,
.arkcode-agents-branch-banner,
.arkcode-agents-managed-notice,
.arkcode-agents-rollback-bar,
.arkcode-agents-subagent-list {
    width: 100%;
    max-width: none;
    margin-inline: 0;
    padding-inline: var(--ark-agents-content-gutter);
}

.arkcode-agents-transcript {
    scrollbar-gutter: stable both-edges;
}

.arkcode-agents-transcript-content {
    padding-block: var(--ark-agents-space-xl) var(--ark-agents-space-2xl);
}
```

`--ark-agents-content-gutter` 的表达式是 `max(var(--ark-agents-content-inset), calc((100% - var(--ark-agents-content-max)) / 2))`，`100%` 解析为所在容器的宽度。[Fact] 现在 `agents.css` 第 149 至 161 行的共用组用 `width: calc(100% - 2 * inset)`、`max-width: var(--arkcode-agents-content-max)`、`margin-inline: auto` 表达同一意图，组的成员有 9 个，`.arkcode-agents-branch-banner`、`.arkcode-agents-managed-notice`、`.arkcode-agents-rollback-bar` 与 `.arkcode-agents-subagent-list` 不在组内。[infer] 把列宽从“宽度派生”改为“边距派生”后，新加的横幅与卡片只要引用同一个令牌，就不会落在另一个左边界上；成员表也只需在一处维护。

`scrollbar-gutter: stable both-edges` 在滚动容器两侧同时保留滚动条槽，容器内容盒的中心不变，线 A 与页头保持一致。[Fact] `agents.css` 的 `.arkcode-agents-settings-content` 已经用了 `scrollbar-gutter: stable`，说明运行环境支持该属性。

### 4.2 宽度模式

模式类加在对话根元素 `.arkcode-agents-conversation` 上，compact、wide、full 三个模式只改变 `--ark-agents-content-max`。

| 模式 | 类名 | `--ark-agents-content-max` | 参考值来源 |
| --- | --- | --- | --- |
| compact | `arkcode-agents-width-compact` | `820px` | 现有 `--arkcode-agents-content-max`；Web 的 `.chat-width-compact` 同为 820 |
| wide（默认） | `arkcode-agents-width-wide` | `1180px` | Web 的 `.chat-width-wide` 为 1180 |
| full | `arkcode-agents-width-full` | `100%` | Web 的 `.chat-width-full` 只保留 24 px 边距；IDE 保留 `--ark-agents-content-inset` |

```css
.arkcode-agents-conversation { --ark-agents-content-max: 1180px; }
.arkcode-agents-conversation.arkcode-agents-width-compact { --ark-agents-content-max: 820px; }
.arkcode-agents-conversation.arkcode-agents-width-wide { --ark-agents-content-max: 1180px; }
.arkcode-agents-conversation.arkcode-agents-width-full { --ark-agents-content-max: 100%; }
```

`full` 模式下的边距计算为 `max(16px, calc((100% - 100%) / 2))`，括号内为 0，结果为 16 px。[Fact] 这是 CSS 对百分比边距的解析方式，百分比相对包含块的内联尺寸计算。

页头内层、正文滚动容器、输入区与吸顶条都靠 4.1 的规则自动跟随：[Fact] 页头内层、正文滚动容器、输入区与吸顶条在 DOM 中都位于 `--ark-agents-content-gutter` 生效的容器内，来源是 `conversation-view.tsx` 第 729 至 908 行的结构。

### 4.3 给定窗口宽度下的实际列宽

计算前提：侧边栏 280 px，侧边栏分隔条 4 px，对话窗格宽度 P = 窗口宽度减 284；信息栏打开时 R = 300 px，对话列宽 C = P 减 R；正文宽度 W = C 减 2 倍边距，W 就是下表后三列的数值。[Fact] 侧边栏 280 px 与分隔条 4 px 来自 `agents-shell.css` 的 `grid-template-columns: var(--arkcode-agents-sidebar-width, 280px) 4px minmax(0, 1fr)`；信息栏 300 px 是本规格新定值，替换 `session-parity.css` 的 `clamp(260px, 26vw, 336px)`。

| 窗口宽度 | 信息栏 | P | C | compact 的 W | wide 的 W | full 的 W |
| --- | --- | --- | --- | --- | --- | --- |
| 720 | 关闭（P 小于 720 自动收起） | 436 | 436 | 404 | 404 | 404 |
| 1100 | 关闭 | 816 | 816 | 784 | 784 | 784 |
| 1100 | 打开 | 816 | 516 | 484 | 484 | 484 |
| 1440 | 关闭 | 1156 | 1156 | 820 | 1124 | 1124 |
| 1440 | 打开 | 1156 | 856 | 820 | 824 | 824 |

各模式在 720 与 1100 宽度下必然重合，原因是窗格本身小于模式上限。[Fact] Web 参考的行为相同：`styles.css` 的 `.chat-width-wide` 与 `.chat-width-full` 在内容区小于 1180 px 时解析到同一个值。

各模式开始生效的窗口宽度（信息栏打开）：compact 需要 C ≥ 852，即窗口宽度 ≥ 1436；wide 需要 C ≥ 1212，即窗口宽度 ≥ 1796。[Fact] 由 P = 窗口宽度减 284 与 C = P 减 300 推出。[infer] 因此在 1440 px 屏幕上，信息栏打开时 compact 与 wide 的实际列宽只差 4 px，用户需要收起信息栏才能看出差异；这也是把信息栏改为固定 300 px 而不是 26vw 的理由，固定宽度让上表的数字在任意窗口下都成立。

窄窗口规则：对话窗格小于 720 px 时信息栏默认收起；窗口宽度小于 640 px 时各模式统一按 full 渲染，边距降到 12 px，输入区内部卡片内边距降到 8 px。[Fact] 现有的收起阈值是 `conversation-view.tsx` 第 47 行的 `narrowPaneWidth = 720`。

### 4.4 信息栏内的宽度开关

位置：`.arkcode-agents-session-rail-body` 的 `dl` 中，放在 Context 行之后、Cache retention 行之前。[infer] 这两行都在描述阅读面，相邻阅读成本低。

标记结构（与现有 Cache retention 行同构，复用 `.arkcode-agents-rail-toggle-group`）：

```tsx
<div>
    <dt>Width</dt>
    <dd className="arkcode-agents-rail-control">
        <span className="arkcode-agents-rail-toggle-group" role="group" aria-label="Conversation width">
            {(['compact', 'wide', 'full'] as const).map(width => <button
                type="button"
                className={width === chatWidth ? 'active' : ''}
                aria-pressed={width === chatWidth}
                onClick={() => selectWidth(width)}
                key={width}
            >{width === 'compact' ? 'Compact' : width === 'wide' ? 'Wide' : 'Full'}</button>)}
        </span>
    </dd>
</div>
```

尺寸与状态，全部引用第 2 节令牌：

| 项 | 值 |
| --- | --- |
| 按钮高度 | `min-height: 22px`，与条目 63 的信息栏开关按钮一致，落在 `--ark-agents-row-table`（30 px）行内 |
| 按钮水平内边距 | `0 var(--ark-agents-space-md)`（8px） |
| 按钮圆角 | `var(--ark-agents-radius-small)`（4px） |
| 按钮字号 | `var(--ark-agents-font-micro)`（10px），`text-transform: none` |
| 按钮间距 | `var(--ark-agents-space-xs)`（4px），来自 `.arkcode-agents-rail-toggle-group` 的 `gap` |
| 默认态文字色 | `var(--ark-agents-text-muted)` |
| 默认态边框 | `var(--ark-agents-border-hairline)` |
| 默认态底色 | `var(--ark-agents-surface-raised)` |
| 选中态文字色 | `var(--ark-agents-text-accent)` |
| 选中态边框 | `var(--ark-agents-border-accent)` |
| 选中态底色 | `var(--ark-agents-surface-accent-soft)` |
| 悬停态 | `color: var(--ark-agents-text-body)`、`background: var(--ark-agents-surface-hover)`、`transition: var(--ark-agents-transition-fast)` |
| 焦点态 | `outline: var(--ark-agents-focus-ring-inset)`、`outline-offset: -1px` |

标签大小写：标记里写首字母大写的 `Compact`、`Wide`、`Full`，不加 `text-transform`。[infer] 桌面端按钮文字用句首大写；同一行的 Cache retention 按钮当前写小写 `short`、`long`，本轮一并改成 `Short`、`Long`，保持同一行写法一致。

与现有行的关系：占用 `dl` 的一行，行高沿用 `--ark-agents-row-table`（30 px）；`dt` 用 `--ark-agents-font-caption`、`color: var(--ark-agents-text-muted)`；`dd` 使用 `.arkcode-agents-rail-control`（`flex-wrap: wrap; justify-content: flex-end; row-gap: 4px`）。按钮合计宽度约 150 px，在 `dd` 的 66% 上限（约 182 px）内，单行放得下。

持久化：键 `arkcode.agents.chatWidth`，通过 `readStored` 与 `writeStored` 写入 Theia 存储服务，读写位置与 `conversation-view.tsx` 第 51 行现有 `sessionRailStorageKey` 相同；默认值 `wide`，读取到未知值时回落 `wide`。[Fact] Web 侧的键是 `arkcode-chat-width`（`Chat.tsx` 第 516 行），默认值同为 `wide`（`Chat.tsx` 第 923 行的 `selectWidth` 只写本地存储）。[Fact] 两端存储不属于同一来源，IDE 走 Theia 存储服务，Web 走浏览器 localStorage，因此两边使用不同的键不构成冲突。

加载时序：模式类与信息栏开合状态都在首帧前从存储读出，避免先按 `wide` 渲染再跳到 `compact` 造成一次列宽闪动。[Fact] 现有信息栏状态是异步读取（`conversation-view.tsx` 第 235 行），初次渲染会先按默认展开。[infer] 宽度模式同步读取后再渲染，能顺带修掉信息栏开合时正文宽度的一次跳变。

### 4.5 垂直节奏

同一容器内的块间距只有一个值：消息流内部 `--ark-agents-space-md`（8 px），分节之间 `--ark-agents-space-lg`（12 px），页面分节 `--ark-agents-space-xl`（16 px）。[Fact] 当前 `agents.css` 中 `.arkcode-agents-source-message` 的 4 px、`.arkcode-agents-tool-item` 的 4 px、`.arkcode-agents-text-footer` 的 4 与 6 px、`.arkcode-agents-feed-segment.start` 的 8 px 并存。[infer] 这些值合并到 8 px 后，消息列中相邻元素的垂直间隔不再随元素类型变化。

列内元素不得同时设置 `margin-top` 与前一元素的 `margin-bottom`：对话列的容器使用 `display: flex; flex-direction: column; gap: var(--ark-agents-space-md)`，子元素的纵向 margin 归零。[Fact] 现在审批块、提示条与输入区各自带 `margin: 8px auto 0` 与 `margin: 8px auto 12px`，叠成 16 px。[infer] 改用容器 gap 后，审批块与输入区之间稳定落在 8 px。

---

## 5. 优先级

按执行顺序排列，每条给出覆盖的清单编号与完成后的可见变化。前 10 条完成时，界面已经能通过对齐、密度与边框层级的验收；后 10 条完成时，圆角、阴影与字号的规则全部就位。

| 顺序 | 动作 | 覆盖条目 | 完成后可见 |
| --- | --- | --- | --- |
| 1 | 建立令牌块并接入字号与阴影令牌 | 1、2、3 | 字号与阴影有单点来源，后续每条改动只需引用 |
| 2 | 修 `line-soft`、`muted-2`、`text-soft` 的映射 | 4 | 分隔线降到细线，正文与次级文字出现层级 |
| 3 | 对话根改成网格，信息栏成为独立列 | 7、8、60 | 页头底边与信息栏左边在右上角连续 |
| 4 | 列边距改为 `--ark-agents-content-gutter` 派生 | 9、10、39、46 | 页头、正文、输入区落在同一条左边界 |
| 5 | 去掉消息段 4 px 与用户卡 8 px 内边距 | 15、17 | 消息容器边界与页头对齐，卡内文字进到 12 px |
| 6 | 输入区去阴影、去第二层 8 px 内边距 | 38、39、40 | 输入文字与卡片内边距对齐，正文底部不再有脏边 |
| 7 | 修正回滚条、横幅、管理提示的列宽 | 88 | 宽窗口下不再出现横跨整屏的条 |
| 8 | 统一控件高度取 24、28、32 px | 36、42、48、49、50、70 | 并排按钮等高，输入区工具行等高 |
| 9 | 统一行高取 24、26、28、30 px | 27、37、51、55、62、66、71 | 侧边栏、菜单、工具卡、信息栏的行高可归纳 |
| 10 | 页头高度 64 降到 44，标题 16 降到 14 | 8、12、65、75、83 | 各类页头同一高度，标题与正文比例正常 |
| 11 | 圆角收敛到 4、6、8、999 px | 14、16、25、33、46、55、68、76、77、80、82 | 卡片、控件、徽标的圆角出现固定层级 |
| 12 | 去掉嵌套卡片的多余边框 | 30、34、68、69、77 | 审批卡与记忆页从多层边框降到单层边框 |
| 13 | 设置页开关行改为标题左、开关右 | 71、72 | 各行开关落在同一竖线上 |
| 14 | 设置页输入框高度 36 降到 28 | 70 | 表单行与按钮等高的行不再参差 |
| 15 | 会话行 32 降到 28，行距 4 降到 2 | 51、52、53 | 侧边栏一屏多显示约 3 行，分组缩进方向正确 |
| 16 | 修设置页的 content-box 与字体继承 | 5、6 | 设置页控件宽度不再溢出 |
| 17 | 信息栏宽度固定 300，属性行 32 降到 30 | 59、61、62 | 拖动窗口时正文列宽稳定 |
| 18 | 新增宽度开关并接持久化 | 59 与第 4.4 节 | 会话信息栏出现宽度开关，重启后保持 |
| 19 | 正文行距 1.5 升到 1.65，行内代码补上下内边距 | 23、25 | 长段落阅读节奏与 Web 参考一致 |
| 20 | 终端与其余字面量字号替换为令牌 | 2、83、84 | 全应用字号收口到 6 级，无 12 px 残留 |

### 验收标准

完成前 10 条后，在 720、1100、1440 px 下截取“页头加首个消息加输入区”区域，页头标题左边界、消息容器左边界、输入区卡片左边界三者的横坐标差为 0，页头高度为 44 px，输入区无 `box-shadow`。[Fact] 当前三者的横坐标差依次为 0、4、17 px，页头 64 px，输入区带 `0 14px 34px` 阴影，来源见第 1.2 与 1.5 节。

完成前 20 条后，检查以下不变量：任何文档流内元素的 `box-shadow` 为 `none`；任何浮层的 `border-radius` 为 8 px 且阴影引用第 2.7 节的阴影令牌；任何 `font-size` 只出现 10、11、13、14、20 px；任何块级内边距只出现 4、8、12、16、24、32 px；任何边框颜色只引用 `--ark-agents-border-*` 令牌。

### 实施顺序建议

先做 A 与 B（条目 1 至 14），再做 C、D、E（条目 15 至 50），然后是 F、G（条目 51 至 64），最后是 H、I、J、K、L（条目 65 至 88）。[infer] A 与 B 决定所有其它条目的坐标基准，先落地可以让后续每条改动都有可验证的左边界；H 与 I 的改动量大但影响面集中在设置类页面，放在最后不会阻塞主会话界面的验收。
