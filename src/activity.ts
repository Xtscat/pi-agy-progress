import { sanitizeSingleLine } from "./state.ts";
import { GET_STEPS_TOOL_NAME, UPDATE_STEPS_TOOL_NAME, type LiveActivity } from "./types.ts";

const IGNORED_TOOLS = new Set([UPDATE_STEPS_TOOL_NAME, GET_STEPS_TOOL_NAME]);
const MAX_RECENT_ACTIVITIES = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? sanitizeSingleLine(value) : "";
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function shortenPath(filePath: string): string {
  const clean = sanitizeSingleLine(filePath).replace(/\\/gu, "/");
  if (!clean) return "";
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join("/")}`;
}

export function formatToolActivity(toolName: string, args: unknown): string {
  const base = toolName.split(".").pop() ?? toolName;
  const record = isRecord(args) ? args : {};

  switch (base) {
    case "read": {
      const target = shortenPath(str(record.path) || str(record.file_path));
      return target ? `读取 ${target}` : "读取文件";
    }
    case "edit": {
      const target = shortenPath(str(record.path) || str(record.file_path));
      return target ? `编辑 ${target}` : "编辑文件";
    }
    case "write": {
      const target = shortenPath(str(record.path) || str(record.file_path));
      return target ? `写入 ${target}` : "写入文件";
    }
    case "bash":
    case "powershell": {
      const cmd = clipText(str(record.command), 48);
      return cmd ? `执行命令: ${cmd}` : "执行命令";
    }
    case "fffind":
    case "find": {
      const target = clipText(str(record.query) || str(record.pattern) || str(record.path), 40);
      return target ? `查找文件: ${target}` : "查找文件";
    }
    case "ffgrep":
    case "grep":
    case "fff-multi-grep":
    case "multi_grep": {
      const pattern = clipText(
        str(record.pattern) ||
          str(record.query) ||
          (Array.isArray(record.patterns) ? record.patterns.map((p) => str(p)).filter(Boolean).join(" | ") : ""),
        40,
      );
      return pattern ? `搜索内容: ${pattern}` : "搜索内容";
    }
    case "ls": {
      const target = shortenPath(str(record.path));
      return target ? `查看目录 ${target}` : "查看目录";
    }
    case "subagent": {
      const action = str(record.action);
      const agent = str(record.agent);
      if (action) {
        return agent ? `子代理(${agent}): ${action}` : `子代理: ${action}`;
      }
      return agent ? `子代理(${agent}): 启动执行` : "子代理: 启动执行";
    }
    default: {
      const hintKeys = ["query", "pattern", "command", "path", "file_path", "url", "task", "prompt"];
      for (const key of hintKeys) {
        const val = str(record[key]);
        if (val) {
          const formatted = key === "path" || key === "file_path" ? shortenPath(val) : clipText(val, 40);
          return `${toolName}(${formatted})`;
        }
      }
      return `调用 ${toolName}`;
    }
  }
}

/**
 * Extract live execution status from `pi-subagents` streaming `tool_execution_update` payloads.
 */
export function extractSubagentActivity(partialResult: unknown): string | undefined {
  if (!isRecord(partialResult)) return undefined;
  const details = partialResult.details;
  if (!isRecord(details)) return undefined;

  const progressList = Array.isArray(details.progress) ? details.progress : [];
  const active =
    progressList.find((item) => isRecord(item) && item.status === "running") ??
    progressList.find((item) => isRecord(item));

  if (!isRecord(active)) return undefined;

  const agent = str(active.agent) || "worker";
  const currentTool = str(active.currentTool);
  const currentToolArgs = str(active.currentToolArgs);
  const progressText = str(active.progressText);
  const turnCount = typeof active.turnCount === "number" && active.turnCount > 0 ? active.turnCount : undefined;
  const toolCount = typeof active.toolCount === "number" && active.toolCount > 0 ? active.toolCount : undefined;

  if (currentTool) {
    const argPreview = currentToolArgs ? `(${clipText(currentToolArgs, 36)})` : "";
    const meta = turnCount !== undefined ? ` · 第 ${turnCount} 轮` : "";
    return `子代理(${agent}): ${currentTool}${argPreview}${meta}`;
  }

  if (progressText) {
    return `子代理(${agent}): ${clipText(progressText, 56)}`;
  }

  if (turnCount !== undefined || toolCount !== undefined) {
    const parts: string[] = [];
    if (turnCount !== undefined) parts.push(`第 ${turnCount} 轮`);
    if (toolCount !== undefined) parts.push(`已调用 ${toolCount} 次工具`);
    return `子代理(${agent}): ${parts.join(" · ")}`;
  }

  return undefined;
}

export class ActivityTracker {
  private readonly active = new Map<string, LiveActivity>();
  private recent: LiveActivity[] = [];

  start(toolCallId: string, toolName: string, args: unknown, now = Date.now()): boolean {
    if (IGNORED_TOOLS.has(toolName)) return false;
    const isSubagent = toolName === "subagent";
    this.active.set(toolCallId, {
      toolCallId,
      toolName,
      label: formatToolActivity(toolName, args),
      startedAt: now,
      isSubagent,
    });
    return true;
  }

  update(toolCallId: string, toolName: string, partialResult: unknown): boolean {
    if (IGNORED_TOOLS.has(toolName)) return false;
    const existing = this.active.get(toolCallId);
    if (!existing) return false;
    if (toolName === "subagent") {
      const nextLabel = extractSubagentActivity(partialResult);
      if (nextLabel && nextLabel !== existing.label) {
        existing.label = nextLabel;
        return true;
      }
    }
    return false;
  }

  end(toolCallId: string, isError = false, now = Date.now()): boolean {
    const existing = this.active.get(toolCallId);
    if (!existing) return false;
    this.active.delete(toolCallId);
    this.recent.push({
      ...existing,
      endedAt: now,
      isError,
    });
    if (this.recent.length > MAX_RECENT_ACTIVITIES) {
      this.recent = this.recent.slice(-MAX_RECENT_ACTIVITIES);
    }
    return true;
  }

  clearActive(): void {
    this.active.clear();
  }

  clearAll(): void {
    this.active.clear();
    this.recent = [];
  }

  get size(): number {
    return this.active.size;
  }

  get recentCount(): number {
    return this.recent.length;
  }

  snapshot(): LiveActivity[] {
    return [...this.active.values()].map((item) => ({ ...item }));
  }

  recentSnapshot(): LiveActivity[] {
    return this.recent.map((item) => ({ ...item }));
  }
}
