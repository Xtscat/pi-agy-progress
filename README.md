# pi-agy-progress

面向 Pi Coding Agent 的动态任务步骤清单与执行过程实时提示插件（参考 Antigravity 交互体验设计）。

## 核心能力

- **动态可重规划步骤清单（`update_steps`）**：模型可在执行全过程中随时新增、拆分、调整顺序、跳过或修订步骤，采用全量替换语义，不局限于任务开始前的静态计划。
- **完整状态与并行步骤**：支持 `pending`、`in_progress`（允许多个步骤同时并行处于 `in_progress`）、`done`、`skipped`、`failed`，支持单步 `detail` 备注及全局即时动作提示 `status_message`。
- **稳定防闪烁的多通道实时展示**：
  - 输入框上方动态清单面板（`ctx.ui.setWidget`），含进度条 `[██░░░]`、运行态动态指示符及编号步骤；任务全部终结后保留完整清单 6 秒便于核对，随后自动关闭（通过 `/steps pin` 或 `/steps show` 打开时不会自动关闭）。
  - 运行态状态提示（`ctx.ui.setWorkingMessage`）。
  - 可选 `pi-open-tui` 底栏紧凑进度分段（通过 `pi.events` 协议自动接入，未安装时自动跳过）。
  - 紧凑的对话流工具渲染（折叠态单行摘要，按 `Ctrl+O` 展开完整清单）。
- **工具与子代理活动自动跟踪**：监听 `tool_execution_start`、`tool_execution_update` 与 `tool_execution_end`，记录运行中与近期工具轨迹。即使模型尚未调用 `update_steps`，运行期间也会平滑展示实时工具轨迹与 `pi-subagents` 子代理前台执行进度，工具间隙不闪烁卸载。
- **自包含提示词协议**：通过 `pi.registerTool` 与 `before_agent_start` 的 `event.systemPromptOptions.sections.live_steps` 注入静态规范（首轮并行建立步骤、阶段切换时正文同步播报进展），不依赖 `APPEND_SYSTEM.md`，且保持服务端 Prompt Cache 前缀稳定。
- **分支感知与会话恢复**：通过 `get_steps` 与会话树重建，支持上下文压缩与分支切换后的状态恢复。

## 安装方式

### 从 npm 安装（推荐）

```bash
pi install npm:pi-agy-progress
```

或临时试用：

```bash
pi -e npm:pi-agy-progress
```

### 从 GitHub 安装

```bash
pi install git:github.com/Xtscat/pi-agy-progress
```

### 从本地路径加载

在 `~/.pi/agent/settings.json` 的 `packages` 数组中加入本地路径（如原先安装了 `@narumitw/pi-progress`，请移除以避免同时暴露两套冲突的进度工具）：

```json
{
  "packages": [
    "/path/to/pi-agy-progress"
  ]
}
```

## 斜杠命令

- `/steps`：打开或查看当前步骤状态
- `/steps show`：打开并常驻显示步骤面板（即使当前尚无步骤也会显示待命面板，不会自动关闭）
- `/steps hide`：隐藏面板（不清除已保存的步骤）
- `/steps pin` / `/steps unpin`：固定或取消固定面板（固定后跨轮次保留且不自动关闭）
- `/steps clear`：清空当前界面的步骤与活动记录

## 运行测试

需要 Node.js 22+（支持 TypeScript 原生运行）：

```bash
npm test
```

## 许可证

[MIT](./LICENSE)
