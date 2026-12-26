# opencode-explain-question

一个面向 **OpenCode v2**（同时支持 **TUI 终端** 与 **Desktop 桌面端**）的插件：当 Agent 发起提问时，在问题框正上方提供一键「✨ 解释这个问题」入口，结合**当前会话上下文**，用通俗易懂的 Markdown 展开解释题目背景以及各个选项的含义、权衡与适用场景——**且不会污染主会话历史**。

## 功能亮点

- **就地展开，不打断选择**：仅在当前会话存在待回答的 `question` 问题框时，才在问题框正上方显示 `✨ 解释这个问题`（桌面端配有自定义魔法棒 SVG 图标）。点击后就地展开可滚动的 Markdown 解释面板，可以一边对照解释一边直接选答案。
- **结合上下文，不污染会话**：调用 OpenCode v2 的 `POST /api/session/:sessionID/generate` 瞬时生成接口，自动携带当前会话完整上下文，但不向会话历史写入任何额外消息，并明确禁止工具调用避免空回复。
- **按问题缓存，支持重试与重新生成**：同一道题展开/收起直接复用缓存；生成失败不会错误缓存，可一键重试；也可以手动点击「重新生成」。
- **长解释支持弹窗阅读**：解释内容较长时，可点击「弹窗查看」在独立大弹窗中舒适阅读。
- **多种触发方式**：
  - 点击问题框上方的 `✨ 解释这个问题` / 魔法棒按钮
  - 快捷键 `Alt+Q`（可在插件 options 中通过 `keybind` 自定义）
  - 命令面板搜索「解释当前问题」或输入斜杠命令 `/explain`

## 安装方式

### 方式一：通过 GitHub 安装（推荐，TUI + Desktop 同时生效）

使用 OpenCode CLI 添加：

```bash
opencode plugin add github:AiXiGua/opencode-explain-question
```

或者手动添加到全局或项目配置 `opencode.json` / `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:AiXiGua/opencode-explain-question"
  ]
}
```

> **说明**：只要在 `opencode.json(c)` 中配置一次，OpenCode 服务端加载该插件后，TUI（`./tui`）和 Desktop 桌面端（`./gui-experimental`）都会自动加载各自对应的 UI 部分。首次在桌面端启用时，应用会弹窗提示确认权限（本插件仅申请 `server-write` 用于调用 `session.generate`）。

### 方式二：仅在 TUI 中使用（连接远程 OpenCode 服务时）

如果只需要终端 TUI 且经常连接远程服务器，可以配置在 `cli.json` 中：

```json
{
  "plugins": [
    "github:AiXiGua/opencode-explain-question"
  ]
}
```

### 方式三：本地开发 / 调试加载

1. 克隆仓库并安装依赖：
   ```bash
   git clone https://github.com/AiXiGua/opencode-explain-question.git
   cd opencode-explain-question
   bun install
   ```
2. 在 `opencode.json(c)` 中配置本地目录路径：
   ```jsonc
   {
     "plugins": ["/path/to/opencode-explain-question"]
   }
   ```
3. 桌面端单独热调试 GUI 目录：
   ```bash
   opencode-desktop --plugin-dir /path/to/opencode-explain-question/gui --plugin-hot
   ```

## 可选配置（`options`）

```jsonc
{
  "plugins": [
    {
      "package": "github:AiXiGua/opencode-explain-question",
      "options": {
        "language": "简体中文",
        "keybind": "alt+q"
      }
    }
  ]
}
```

- `language`（可选）：指定解释回复的语言，默认使用简体中文（若会话主要为其他语言则跟随会话语言）。
- `keybind`（可选，TUI）：自定义触发快捷键，默认为 `alt+q`。

## 开发与测试

```bash
bun install
bun run typecheck   # 同时校验 TUI (src/) 与 Desktop GUI (gui/) 类型
bun test            # 运行全部单元测试
```

## 已知说明与限制

1. **为什么图标在问题框正上方，而不是问题标题行内部？**
   OpenCode v2 目前的插件插槽体系（TUI 的 `SlotMap` 和桌面端的 `SlotName`）尚未在问题框标题行内部开放插槽。最贴近且最稳定的官方插槽是问题框正上方的 `session.composer.top`（TUI）与 `composer.before`（Desktop）。
2. **桌面端 GUI 插件接口为实验性（`./gui-experimental`）**
   当前面向 OpenCode v2.6.7 / contract `1.22`，后续若 OpenCode 桌面端契约升级，可能需要同步跟进。
3. **网页版暂不支持**
   OpenCode 网页版（wasm32 构建）目前不支持加载第三方 GUI 插件目录。
4. **Token 消耗**
   每次点击「解释这个问题」都会调用一次 `session.generate`，其 Token 用量和费用会计入当前会话的统计中（同一问题再次展开会走缓存，不重复消耗）。

## License

Apache-2.0
