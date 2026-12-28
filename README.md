# opencode-spark ✨

**opencode-spark** 是一个面向 **OpenCode v2**（同时支持 **TUI 终端** 与 **Desktop 桌面端**）的多功能体验增强插件。目前包含两个功能：**问题解释（Question Explanation）** 和 **会话标题智能生成（Session Title）**。

第一个功能是 **问题解释（Question Explanation）**：当 Agent 发起提问时，在问题框正上方提供一键「✨ 解释这个问题」入口，结合**当前会话上下文**，用通俗易懂的 Markdown 展开解释题目背景以及各个选项的含义、权衡与适用场景——**且不会污染主会话历史**。

## 功能亮点

- **就地展开，不打断选择**：仅在当前会话存在待回答的 `question` 问题框时，才在问题框正上方显示 `✨ 解释这个问题`（桌面端配有自定义魔法棒 SVG 图标）。点击后就地展开可滚动的 Markdown 解释面板，可以一边对照解释一边直接选答案。
- **结合上下文，不污染会话**：调用 OpenCode v2 的 `POST /api/session/:sessionID/generate` 瞬时生成接口，自动携带当前会话完整上下文，但不向会话历史写入任何额外消息，并明确禁止工具调用避免空回复。
- **一次只解释一道题**：每次只针对当前选中的一道题生成解释（题目在当前会话中的背景与意图、各选项的含义/权衡/适用场景，以及允许自定义输入时的说明），不会把表单里的其他问题一起解释。
- **多题表单可切换题目**：当一次提问包含多道题时，入口栏会显示紧凑的题目切换器 `‹ 1/3 ›` 和当前题目的简短标题（OpenCode v2 暂未向插件暴露问题框当前所在的题目页，因此由你手动选择要解释哪一题）。只有一道题时保持简洁的单行入口，不显示切换器。收起状态下切换题目只改变选择、不会请求模型；展开状态下切换会显示该题已缓存的解释，没有缓存时才为该题生成。表单变化后选中题目会重置为第 1 题。
- **按题缓存，支持重试与重新生成**：同一道题展开/收起直接复用缓存，多题表单中每道题独立缓存；生成失败不会错误缓存，可一键重试；也可以手动点击「重新生成」（只重新生成当前选中的题）。
- **长解释支持弹窗阅读**：解释内容较长时，可点击「弹窗查看」在独立大弹窗中舒适阅读；弹窗标题会显示当前题目的序号和标题，多题时也可以在弹窗里切换题目。
- **触发方式**：点击问题框上方的 `✨ 解释这个问题`（桌面端为魔法棒图标 + `解释这个问题`）即可展开或收起解释。


## 会话标题智能生成

对 OpenCode 自动生成的会话标题不满意时，点击一个图标，就会结合当前会话内容生成一个新标题并直接替换，不弹窗、不预览。插件不会自动改标题，只有点击时才会生成。

- **桌面端**：会话顶部 `session.header` 有一个魔法棒图标，悬停提示「重新生成标题」。
- **TUI**：会话侧边栏 `sidebar.content` 有一个可点击的 `✨`。
- **一键替换**：调用 `POST /api/session/:sessionID/generate` 结合会话上下文生成标题，再通过 `PATCH /api/session/:sessionID` 写入。生成过程不向会话历史写入消息，提示词明确禁止调用工具。
- **处理状态与防重复点击**：生成期间桌面端图标变成加载指示，TUI 显示 `✨ 正在生成标题…`；同一个会话在生成完成前再次点击不会重复请求。
- **失败保护**：请求失败或模型返回空内容时保留原标题，并用提示说明原因。
- **切换会话**：生成任务绑定点击时的会话，即使中途切换到别的会话，也只更新发起时的那个会话。
- **手动改名保护**：写入前会重新读取标题；如果生成期间标题被修改过（例如手动改名），就不覆盖，并提示已保留修改后的标题。检查和写入之间仍有极短的时间窗口。
- **模型选择与回退**：不再依赖会话当前保存的模型。生成标题时按顺序选择：`title` 代理配置的模型（包括旧配置 `small_model`）→ 对应服务商的小模型 → 会话模型（可用时）→ 默认模型 → 其他可用模型。会话保存的模型不可用时，会自动改用可用模型；通过 `POST /api/experimental/generate/text` 指定模型生成，并附上会话内容，不会修改会话保存的模型。某个模型调用失败或返回空内容时会尝试下一个候选模型。没有任何可用模型时，保留原标题并提示「没有可用的模型来生成标题」。如果读取模型列表失败，则退回原来的 `session.generate` 方式。
- **标题要求**：简洁说明会话主要内容，保留关键文件名、模块名等标识符；语言遵循 `language` 配置，未配置时默认简体中文（会话主要为其他语言时跟随会话语言）。模型输出会去掉引号、`标题：` 前缀和结尾句号，只取第一行，最长 100 个字符。

## 安装方式

### 方式一：通过 GitHub 安装（推荐，TUI + Desktop 同时生效）

使用 OpenCode CLI 添加：

```bash
opencode plugin add github:AiXiGua/opencode-spark
```

或者手动添加到全局或项目配置 `opencode.json` / `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:AiXiGua/opencode-spark"
  ]
}
```

> **说明**：只要在 `opencode.json(c)` 中配置一次，OpenCode 服务端加载该插件后，TUI（`./tui`）和 Desktop 桌面端（`./gui-experimental`）都会自动加载各自对应的 UI 部分。首次在桌面端启用时，应用会弹窗提示确认权限（本插件仅申请 `server-write` 用于调用 `session.generate`）。

### 方式二：仅在 TUI 中使用（连接远程 OpenCode 服务时）

如果只需要终端 TUI 且经常连接远程服务器，可以配置在 `cli.json` 中：

```json
{
  "plugins": [
    "github:AiXiGua/opencode-spark"
  ]
}
```

### 方式三：本地开发 / 调试加载

1. 克隆仓库并安装依赖：
   ```bash
   git clone https://github.com/AiXiGua/opencode-spark.git
   cd opencode-spark
   bun install
   ```
2. 在 `opencode.json(c)` 中配置本地目录路径：
   ```jsonc
   {
     "plugins": ["/path/to/opencode-spark"]
   }
   ```
3. 桌面端单独热调试 GUI 目录：
   ```bash
   opencode-desktop --plugin-dir /path/to/opencode-spark/gui --plugin-hot
   ```

## 可选配置（`options`）

```jsonc
{
  "plugins": [
    {
      "package": "github:AiXiGua/opencode-spark",
      "options": {
        "language": "简体中文"
      }
    }
  ]
}
```

- `language`（可选）：指定解释回复和生成标题的语言，默认使用简体中文（若会话主要为其他语言则跟随会话语言）。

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
   每次点击「解释这个问题」或标题图标都会调用一次 `session.generate`，其 Token 用量和费用会计入当前会话的统计中（同一问题再次展开会走缓存，不重复消耗）。

## License

Apache-2.0
