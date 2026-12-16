# 主题与调色板映射

本文说明 Ark Code 的颜色分层、主题到调色板的解析顺序，以及为第三方主题指定 Ark 调色板的配置方法。

## 适用范围

本指南适用于 Ark Code IDE 与随服务一起发布的 Web UI。

Ark Code 的颜色分两层：调色板负责颜色数据与 Agents 界面，工作台主题由调色板颜色生成，负责编辑器、侧栏、状态栏与其余工作台部件。

IDE 支持自定义调色盘、主题映射偏好与 Theme Designer。Web UI 使用同一组调色板与五个固定主题，不提供主题映射偏好与 Theme Designer。

## 颜色分层

### 调色板

调色板数据只有一处来源：`packages/palette/src/index.ts`。

| 调色板 id | 名称 | 分组 | 说明 |
| --- | --- | --- | --- |
| `ark-dark` | Ark Dark | dark | Neutral charcoal with mint accents |
| `graphite` | Graphite | dark | Soft gray with amber accents |
| `midnight` | Midnight | dark | Deep navy with blue accents |
| `paper` | Paper | light | Warm paper with forest accents |
| `snow` | Snow | light | Cool white with indigo accents |

每套调色板包含 `PALETTE_ROLES` 列出的全部颜色角色，角色清单见本文末节。

### 调色板决定的范围

- Agents app 的全部界面：会话区、会话列表、输入区、设置页与对话框。
- app 条在 Agents app 激活时的底色。
- Agents app 的强调色：按钮、选中行、焦点标记、运行卡片与工具卡片的描边。
- IDE 工作台主题的颜色。`packages/ide-themes/src/browser/themes.ts` 从调色板颜色生成工作台颜色键与语法颜色，因此修改调色盘或自定义调色盘时，编辑器、侧栏、活动栏、状态栏与 Terminal 颜色一并改变。

### 工作台主题决定的范围

- 工作台颜色键的映射方式与语法颜色的对比度修正。
- Terminal app 的 shell 读取 `--theia-*` 变量。

理由：Agents 界面需要的角色（运行卡片、工具卡片、用户气泡、强调色配对）在 VS Code 颜色键里没有对应项，因此由调色板提供这些角色，再由工作台主题把调色板颜色映射到 VS Code 颜色键，使 IDE 与 Web 显示同一套颜色。

### 选择结果的落点

普通主题解析得到调色板 id 后，调色板 id 写入文档根元素的 `data-arkcode-palette` 属性，`packages/agents/src/ui/style/palette.generated.css` 依据该属性声明 `--arkcode-agents-*` 变量。
自定义调色盘主题由 `PaletteAttributeContribution` 复用基础调色板的变量，并在根元素写入内联变量。

Web UI 依据文档根元素的 `data-theme` 属性声明同一组角色，变量名去掉前缀。

## 解析顺序

主题到调色板的解析按以下顺序进行，命中的第一项生效：

1. 主题是自定义调色盘主题（id 以 `arkcode-custom-` 开头）时，使用该调色盘的基础调色板与自定义颜色。
2. 主题 id 等于调色板 id 时，使用该调色板。Ark Code 自带的主题属于这一种。
3. 偏好 `arkcode.theme.palettes` 中存在以主题 id 为键的条目时，使用该条目的调色板 id。
4. 同一偏好中存在以主题 label 为键的条目时，使用该条目的调色板 id。
5. 以上都没有命中时，按主题类型取默认值：`dark` 与 `hc` 类型使用 `ark-dark`，`light` 与 `hcLight` 类型使用 `snow`。

偏好条目的值必须是调色板 id，脚本忽略其他值。

修改该偏好后界面立即重绘，不需要重启 IDE。

## 为第三方主题指定调色板

第三方主题的 VS Code 颜色键只描述编辑器与工作台。让 Agents 界面跟随该主题的色调，需要在用户设置的 `arkcode.theme.palettes` 里增加一条映射。

已安装 IDE 的用户设置文件位于 Theia 配置目录，`arkcode-ide` 默认将配置目录设为 `<ARKCODE_HOME>/theia`，因此设置文件位置为：

- Linux 与 macOS：`~/.arkcode/theia/settings.json`
- Windows：`%USERPROFILE%\.arkcode\theia\settings.json`

源码检出使用开发启动器启动时，设置文件位于该实例使用的 Theia 配置目录，可以通过 `THEIA_CONFIG_DIR` 查看与覆盖。

示例，映射 Theia 自带的两套主题：

```json
{
  "arkcode.theme.palettes": {
    "Dark Modern": "graphite",
    "Default Light Modern": "paper"
  }
}
```

键可以使用主题 label 或主题 id：第一行用的是 `Dark Modern`，它是主题 id 为 `Default Dark Modern` 的显示名称；第二行用的是主题 id `Default Light Modern`。同一偏好里两种写法都可以混用，先查 id 再查 label。

值必须是 `ark-dark`、`graphite`、`midnight`、`paper`、`snow` 之一。

没有映射的第三方主题按主题类型使用 `ark-dark` 或 `snow`，Agents 界面因此仍有完整的角色配色。

### 查找主题的 id 与 label

1. 在命令面板执行 `Preferences: Color Theme`，列表里当前主题的名称就是 label。
2. 当前主题的 id 保存在用户设置的 `workbench.colorTheme` 字段。

Ark Code 自带主题的 id 等于调色板 id，不需要配置映射：

| 主题 label | 主题 id 与调色板 id |
| --- | --- |
| Ark Dark | `ark-dark` |
| Graphite | `graphite` |
| Midnight | `midnight` |
| Paper | `paper` |
| Snow | `snow` |

### 交给 AI 助手时的说明

告诉 AI 助手当前主题的 label 与目标调色板 id，AI 助手只需在 `arkcode.theme.palettes` 里增加一条映射。这一步改的是用户设置文件，不涉及代码与构建。

## 主题设计工具

Ark 菜单的 `Theme Designer...` 打开浮动的主题设计窗口。窗口不阻挡工作台，打开期间可以继续操作 IDE；拖动标题栏移动窗口，拖动右下角调整大小，关闭后重新打开会恢复上次的位置与大小。

窗口顶部的「Theme palette」列出全部自定义调色盘，可以新增、重命名、切换和删除：

- `New palette`：基于当前选中的基础调色盘新建一套自定义调色盘，并立即切换过去。
- `Name`：修改当前调色盘的显示名称。
- `Delete`：删除当前调色盘；如果删除的是正在使用的主题，界面自动切换到下一套自定义调色盘，没有剩余时切换到该调色盘的基础调色盘。

每套自定义调色盘分两部分编辑：

1. 选择基础调色盘：列出 `Ark Dark`、`Graphite`、`Midnight`、`Paper`、`Snow`。选择某一套会把全部 UI 元素颜色重置为该调色盘的颜色。
2. 指定 UI 元素颜色：按 `Surfaces & borders`、`Text`、`Accent`、`Status` 与 `Agents conversation cards` 分组列出 30 个颜色角色。每个角色显示名称、对应的 CSS 变量名（如 `--arkcode-agents-bg`）与具体位置说明，颜色可以用取色器或十六进制文字修改，也可以单独 `Reset` 回基础色。

改动在拖动取色器或输入颜色时立即生效，不需要刷新：工具会为当前调色盘注册并激活一个工作台主题，工作台部件、编辑器语法色、Agents 界面与 app 条同时重绘。每套自定义调色盘都是 `Preferences: Color Theme` 里独立的一项，可以用它的名称重新选择。

自定义调色盘自动保存到用户设置的 `arkcode.theme.customPalettes`，每项包含 `id`、名称 `name`、基础调色盘 `base` 与全部角色的颜色 `colors`；主题 id 以 `arkcode-custom-` 开头，`workbench.colorTheme` 保存当前选中的主题 id。重启 IDE 后所有自定义调色盘仍然存在，并恢复上次选中的一套与它的颜色。

## 新增调色板或修改颜色

调色板颜色数据只有 `packages/palette/src/index.ts` 一处来源。调色板名称、分组、说明与主题名称还出现在 `packages/agents-web/src/theme.ts` 与 `packages/ide-themes/src/browser/palette-role-info.ts` 中，新增或重命名调色板时同步修改这些位置。

1. 修改已有颜色：在 `palettes` 里找到对应的调色板，改 `colors` 里的角色值。
2. 新增调色板：在 `PALETTE_IDS` 里加入 id，并在 `palettes` 里补齐该 id 的全部角色；`Record<PaletteId, Palette>` 类型要求补齐。
3. 运行 `npm run build:palette`：构建 `@arkcode/palette`，随后由 `scripts/generate-palette-css.mjs` 写出生成文件。
4. 运行 `npm run palette:check`：比较磁盘上的生成文件与调色板数据，不一致时以非零码退出。

新增调色板后，还需要在 Web 的主题列表 `packages/agents-web/src/theme.ts` 里加入一项，包含 id、name、group 与 description，预览色由 `palettes[id].colors` 自动取得。IDE 的主题列表由 `PALETTE_IDS` 派生，不需要手工添加。

### 生成文件与归属

| 文件 | 生成者 | 消费方 |
| --- | --- | --- |
| `packages/agents/src/ui/style/palette.generated.css` | `scripts/generate-palette-css.mjs` | `packages/agents/src/ui/style/agents.css`，通过 `@import` 引入 |
| `packages/agents-web/src/palette.generated.css` | `scripts/generate-palette-css.mjs` | `packages/agents-web/src/styles.css`，通过 `@import` 引入 |

`scripts/generate-palette-css.mjs` 生成上述文件。手工修改的内容会在下一次 `npm run build:palette` 时被覆盖，`npm run palette:check` 会报告不一致。

Web 生成文件的第一行是生成脚本的注释，第一条 CSS 规则是 `:root:not([data-theme])`，它在 `packages/agents-web/src/theme.ts` 写入 `data-theme` 之前提供首次绘制的颜色。

`npm run build` 先执行 `build:palette`，再构建 `@arkcode/agents` 与 `@arkcode/agents-web`。

## 角色清单

CSS 变量名是角色名的 kebab 形式：Web 使用 `--bg` 与 `--surface-2`，Agents 界面使用 `--arkcode-agents-bg` 与 `--arkcode-agents-surface-2`。

| 分组 | 角色 |
| --- | --- |
| 界面底色与描边 | `bg`、`sidebar`、`surface`、`surface-2`、`surface-3`、`hover`、`line`、`line-soft`、`input` |
| 文字 | `text`、`text-soft`、`muted`、`muted-2` |
| 强调色 | `accent`、`accent-ink`、`accent-soft` |
| 状态 | `danger`、`warning`、`info`、`saved`、`session-ready` |
| Agents 专属面 | `run-surface`、`run-surface-open`、`run-line`、`tool-surface`、`tool-surface-open`、`tool-line`、`user-card`、`user-card-line`、`user-accent` |
