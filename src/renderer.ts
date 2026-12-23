import { isAllTerminal, sanitizeSingleLine, summarizeStepCounts } from "./state.ts";
import type { LiveStepsDetails, LiveStepsSnapshot, StepItem } from "./types.ts";

export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
  strikethrough(text: string): string;
}

export interface SimpleComponent {
  render(width: number): string[];
  invalidate(): void;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/y;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeWidth(segment: string): number {
  let width = 0;
  for (const ch of segment) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
    if (
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      cp === 0x200d
    ) {
      continue;
    }
    width = Math.max(width, isWideCodePoint(cp) ? 2 : 1);
  }
  return width;
}

export function visibleWidth(text: string): number {
  const plain = text.replace(/\x1b\[[0-9;]*m/gu, "");
  let total = 0;
  for (const seg of graphemeSegmenter.segment(plain)) {
    total += graphemeWidth(seg.segment);
  }
  return total;
}

export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  const limit = Math.max(0, Math.floor(maxWidth));
  if (limit === 0) return "";
  if (visibleWidth(text) <= limit) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  const target = Math.max(0, limit - ellipsisWidth);
  let out = "";
  let width = 0;
  let hasAnsi = false;
  let i = 0;

  while (i < text.length) {
    ANSI_SGR_RE.lastIndex = i;
    const match = ANSI_SGR_RE.exec(text);
    if (match) {
      out += match[0];
      hasAnsi = true;
      i += match[0].length;
      continue;
    }
    let nextEsc = text.indexOf("\x1b[", i);
    if (nextEsc === -1) nextEsc = text.length;
    const chunk = text.slice(i, nextEsc);
    for (const seg of graphemeSegmenter.segment(chunk)) {
      const w = graphemeWidth(seg.segment);
      if (width + w > target) {
        return `${out}${hasAnsi ? "\x1b[0m" : ""}${ellipsis}`;
      }
      out += seg.segment;
      width += w;
    }
    i = nextEsc;
  }

  return `${out}${hasAnsi ? "\x1b[0m" : ""}`;
}

export function widgetRowBudget(terminalRows?: number): number {
  const rows = typeof terminalRows === "number" && Number.isFinite(terminalRows) ? Math.floor(terminalRows) : 36;
  return Math.max(6, Math.min(14, Math.floor(rows / 3)));
}

function spinnerGlyph(frame: number): string {
  return SPINNER_FRAMES[Math.abs(Math.floor(frame)) % SPINNER_FRAMES.length]!;
}

function renderProgressBar(done: number, total: number, cells = 6): string {
  if (total <= 0) return "";
  const filled = Math.max(0, Math.min(cells, Math.round((done / total) * cells)));
  return `[${"█".repeat(filled)}${"░".repeat(cells - filled)}]`;
}

function stepIcon(step: StepItem, theme: ThemeLike, activeSpinner?: string): string {
  switch (step.status) {
    case "done":
      return theme.fg("success", "✓ ");
    case "in_progress":
      return theme.fg("accent", `${activeSpinner ?? "▶"} `);
    case "failed":
      return theme.fg("error", "✗ ");
    case "skipped":
      return theme.fg("dim", "⊘ ");
    case "pending":
      return theme.fg("dim", "○ ");
  }
}

export function renderStepLine(
  step: StepItem,
  theme: ThemeLike,
  width: number,
  index?: number,
  activeSpinner?: string,
): string {
  const title = sanitizeSingleLine(step.title) || "(untitled)";
  const detail = step.detail ? sanitizeSingleLine(step.detail) : "";
  const icon = stepIcon(step, theme, activeSpinner);
  const num = index !== undefined ? theme.fg("dim", `${index + 1}. `) : "";

  let body: string;
  switch (step.status) {
    case "done":
      body = theme.fg("muted", theme.strikethrough(title));
      break;
    case "in_progress":
      body = theme.fg("accent", theme.bold(title));
      break;
    case "failed":
      body = theme.fg("error", title);
      break;
    case "skipped":
      body = theme.fg("muted", title);
      break;
    case "pending":
      body = theme.fg("text", title);
      break;
  }

  const suffix = detail ? theme.fg("dim", ` — ${detail}`) : "";
  return truncateToWidth(`  ${icon}${num}${body}${suffix}`, width, "…");
}

function buildHeaderSummary(snapshot: LiveStepsSnapshot): string {
  const counts = summarizeStepCounts(snapshot.steps);
  if (counts.total === 0) {
    if (snapshot.agentActive) {
      return `Steps · ${spinnerGlyph(snapshot.spinnerFrame)} Running`;
    }
    if (snapshot.recentActivities.length > 0) {
      return `Steps · Recent (${snapshot.recentActivities.length})`;
    }
    return "Steps · Ready";
  }

  const bar = renderProgressBar(counts.done, counts.total);
  const parts: string[] = [`${bar} ${counts.done}/${counts.total}`];
  if (isAllTerminal(snapshot.steps)) {
    parts.push(counts.failed > 0 ? `${counts.failed} failed` : "✓ done");
  } else {
    if (counts.inProgress > 0) parts.push(`${counts.inProgress} active`);
    if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  }
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  if (snapshot.pinned) parts.push("pinned");
  return `Steps ${parts.join(" · ")}`;
}

function buildDividerLine(label: string, theme: ThemeLike, width: number): string {
  const cleanLabel = sanitizeSingleLine(label);
  const prefix = `─ ${cleanLabel} `;
  const prefixWidth = visibleWidth(prefix);
  const fillCount = Math.max(0, width - prefixWidth);
  const raw = `${prefix}${"─".repeat(fillCount)}`;
  return theme.fg("dim", truncateToWidth(raw, width, "…"));
}

function buildLiveHint(snapshot: LiveStepsSnapshot): string | undefined {
  const running = snapshot.activities;
  if (running.length > 0) {
    const latest = running[running.length - 1]!;
    const more = running.length > 1 ? ` (+${running.length - 1})` : "";
    if (snapshot.statusMessage) {
      return `${snapshot.statusMessage} · ${latest.label}${more}`;
    }
    return `${latest.label}${more}`;
  }
  if (snapshot.agentActive && snapshot.statusMessage) {
    return snapshot.statusMessage;
  }
  return undefined;
}

function stepPriority(step: StepItem): number {
  switch (step.status) {
    case "in_progress":
      return 0;
    case "failed":
      return 1;
    case "pending":
      return 2;
    case "done":
      return 3;
    case "skipped":
      return 4;
  }
}

export function renderWidgetLines(
  snapshot: LiveStepsSnapshot,
  theme: ThemeLike,
  width: number,
  terminalRows?: number,
): string[] {
  const renderWidth = Math.max(10, Math.floor(width));
  const hasSteps = snapshot.steps.length > 0;
  const hasActivities = snapshot.activities.length > 0 || snapshot.recentActivities.length > 0;
  const liveHint = buildLiveHint(snapshot);

  if (!hasSteps && !hasActivities && !liveHint && !snapshot.forceVisible) {
    return [];
  }

  const maxRows = widgetRowBudget(terminalRows);
  const lines: string[] = [buildDividerLine(buildHeaderSummary(snapshot), theme, renderWidth)];
  const activeSpinner = snapshot.agentActive ? spinnerGlyph(snapshot.spinnerFrame) : undefined;

  if (!hasSteps) {
    if (liveHint && lines.length < maxRows && snapshot.activities.length === 0) {
      lines.push(
        truncateToWidth(
          `  ${theme.fg("accent", activeSpinner ?? "▶")} ${theme.fg("accent", sanitizeSingleLine(liveHint))}`,
          renderWidth,
          "…",
        ),
      );
    }

    if (hasActivities) {
      const runningRows = snapshot.activities.map((item) =>
        truncateToWidth(
          `  ${theme.fg("accent", `${activeSpinner ?? "▶"} `)}${theme.fg("accent", theme.bold(sanitizeSingleLine(item.label)))}`,
          renderWidth,
          "…",
        ),
      );
      const thinkingRow =
        snapshot.agentActive && runningRows.length === 0
          ? [truncateToWidth(`  ${theme.fg("accent", `${activeSpinner ?? "⋯"} `)}${theme.fg("muted", "正在分析并推进下一步…")}`, renderWidth, "…")]
          : [];
      const reserved = runningRows.length + thinkingRow.length;
      const recentBudget = Math.max(0, maxRows - lines.length - reserved);
      const recentToShow = recentBudget > 0 ? snapshot.recentActivities.slice(-recentBudget) : [];
      for (const item of recentToShow) {
        const icon = item.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
        lines.push(truncateToWidth(`  ${icon}${theme.fg("muted", sanitizeSingleLine(item.label))}`, renderWidth, "…"));
      }
      lines.push(...runningRows, ...thinkingRow);
    } else if (snapshot.forceVisible && lines.length < maxRows) {
      lines.push(
        truncateToWidth(
          `  ${theme.fg("dim", "○ ")}${theme.fg("muted", "暂无步骤（执行多步骤任务时自动显示，输入 /steps hide 隐藏）")}`,
          renderWidth,
          "…",
        ),
      );
    }

    return lines.slice(0, maxRows);
  }

  if (liveHint && lines.length < maxRows) {
    const marker = snapshot.agentActive ? `${activeSpinner ?? "▶"} ` : "↳ ";
    const line = `  ${theme.fg("accent", marker)}${theme.fg("accent", sanitizeSingleLine(liveHint))}`;
    lines.push(truncateToWidth(line, renderWidth, "…"));
  }

  const availableForSteps = maxRows - lines.length;
  if (availableForSteps <= 0) {
    return lines.slice(0, maxRows);
  }

  if (snapshot.steps.length <= availableForSteps) {
    for (let i = 0; i < snapshot.steps.length; i += 1) {
      lines.push(renderStepLine(snapshot.steps[i]!, theme, renderWidth, i, activeSpinner));
    }
    return lines;
  }

  // Row-constrained terminal: preserve active/failed/pending steps in original order.
  const slots = Math.max(1, availableForSteps - 1);
  const rankedIndices = snapshot.steps
    .map((step, index) => ({ index, priority: stepPriority(step) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, slots)
    .map((item) => item.index)
    .sort((a, b) => a - b);

  for (const idx of rankedIndices) {
    lines.push(renderStepLine(snapshot.steps[idx]!, theme, renderWidth, idx, activeSpinner));
  }

  const hiddenCount = snapshot.steps.length - rankedIndices.length;
  if (hiddenCount > 0 && lines.length < maxRows) {
    lines.push(theme.fg("dim", truncateToWidth(`  … 还有 ${hiddenCount} 个步骤未展开`, renderWidth, "…")));
  }

  return lines.slice(0, maxRows);
}

export function formatWorkingMessage(snapshot: LiveStepsSnapshot): string | undefined {
  if (!snapshot.agentActive) return undefined;

  const counts = summarizeStepCounts(snapshot.steps);
  const activeSteps = snapshot.steps.filter((s) => s.status === "in_progress");
  const latestActivity = snapshot.activities.at(-1);

  let prefix = "";
  if (counts.total > 0) {
    const progressIndex = counts.done + (counts.inProgress > 0 ? 1 : 0);
    prefix = `[${Math.min(progressIndex, counts.total)}/${counts.total}]`;
  }

  const parts: string[] = [];
  if (snapshot.statusMessage) {
    parts.push(snapshot.statusMessage);
  } else if (activeSteps.length === 1) {
    parts.push(activeSteps[0]!.title);
  } else if (activeSteps.length > 1) {
    parts.push(`${activeSteps[0]!.title} (+${activeSteps.length - 1})`);
  }

  if (latestActivity) {
    parts.push(latestActivity.label);
  }

  const detail = parts.join(" · ");
  if (!prefix && !detail) return undefined;
  return sanitizeSingleLine(prefix && detail ? `${prefix} ${detail}` : prefix || detail);
}

export function formatFooterSegment(
  snapshot: LiveStepsSnapshot,
): { text: string; compactText: string } | undefined {
  if (snapshot.steps.length === 0) return undefined;
  const counts = summarizeStepCounts(snapshot.steps);
  if (isAllTerminal(snapshot.steps) && !snapshot.pinned) return undefined;

  const active = snapshot.steps.find((s) => s.status === "in_progress");
  const badge = counts.failed > 0 ? "✗" : active ? "▶" : "✓";
  const compactText = `${badge} ${counts.done}/${counts.total}`;
  const activeTitle = active ? sanitizeSingleLine(active.title) : "";
  const text = activeTitle
    ? `${compactText} ${truncateToWidth(activeTitle, 24, "…")}`
    : compactText;

  return { text, compactText };
}

export function createTextComponent(lines: readonly string[]): SimpleComponent {
  return {
    render(width: number): string[] {
      const w = Math.max(1, Math.floor(width));
      return lines.map((line) => truncateToWidth(line, w, "…"));
    },
    invalidate(): void {
      // Stateless lines; no internal cache to clear.
    },
  };
}

export function renderToolCallComponent(args: unknown, theme: ThemeLike): SimpleComponent {
  const title = theme.fg("toolTitle", theme.bold("update_steps"));
  const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const rawSteps = Array.isArray(record.steps) ? record.steps : [];
  if (rawSteps.length === 0) {
    return createTextComponent([`${title} ${theme.fg("muted", "clear")}`]);
  }
  const active = rawSteps.find(
    (s) => typeof s === "object" && s !== null && (s as Record<string, unknown>).status === "in_progress",
  ) as Record<string, unknown> | undefined;
  const activeText =
    active && typeof active.title === "string"
      ? ` · ${theme.fg("accent", `▶ ${sanitizeSingleLine(active.title)}`)}`
      : "";
  const statusMsg =
    typeof record.status_message === "string" && sanitizeSingleLine(record.status_message)
      ? ` · ${theme.fg("dim", sanitizeSingleLine(record.status_message))}`
      : "";
  return createTextComponent([
    `${title} ${theme.fg("muted", `${rawSteps.length} steps`)}${activeText}${statusMsg}`,
  ]);
}

export function renderToolResultComponent(
  details: LiveStepsDetails | undefined,
  expanded: boolean,
  theme: ThemeLike,
): SimpleComponent {
  if (!details || !Array.isArray(details.steps) || details.steps.length === 0) {
    return createTextComponent([theme.fg("muted", "Steps cleared.")]);
  }

  const counts = summarizeStepCounts(details.steps);
  const active = details.steps.filter((s) => s.status === "in_progress");
  const summaryParts = [`${counts.done}/${counts.total} done`];
  if (active.length > 0) {
    summaryParts.push(`▶ ${active[0]!.title}${active.length > 1 ? ` (+${active.length - 1})` : ""}`);
  }
  if (counts.failed > 0) summaryParts.push(`${counts.failed} failed`);
  if (details.statusMessage) summaryParts.push(details.statusMessage);

  const summaryLine = theme.fg(
    counts.failed > 0 ? "error" : isAllTerminal(details.steps) ? "success" : "muted",
    summaryParts.join(" · "),
  );

  if (!expanded) {
    return createTextComponent([summaryLine]);
  }

  const lines = [
    summaryLine,
    ...details.steps.map((step, idx) => renderStepLine(step, theme, 120, idx)),
  ];
  return createTextComponent(lines);
}
