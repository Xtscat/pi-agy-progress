import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatFooterSegment,
  formatWorkingMessage,
  renderToolCallComponent,
  renderToolResultComponent,
  renderWidgetLines,
  truncateToWidth,
  visibleWidth,
  type ThemeLike,
} from "../src/renderer.ts";
import type { LiveStepsSnapshot } from "../src/types.ts";

const plainTheme: ThemeLike = {
  fg: (_color, text) => text,
  bold: (text) => text,
  strikethrough: (text) => text,
};

describe("renderer", () => {
  it("measures and truncates wide CJK characters and ANSI text safely", () => {
    assert.equal(visibleWidth("中文AB"), 6);
    assert.equal(visibleWidth("\x1b[32m中文\x1b[0m"), 4);
    const clipped = truncateToWidth("正在执行长任务描述", 9, "…");
    assert.ok(visibleWidth(clipped) <= 9);
    assert.ok(clipped.endsWith("…"));
  });

  it("renders widget lines with progress bar, statusMessage, and prioritizes active steps on short terminals", () => {
    const snapshot: LiveStepsSnapshot = {
      steps: [
        { title: "步骤一", status: "done" },
        { title: "步骤二", status: "done" },
        { title: "步骤三", status: "done" },
        { title: "步骤四", status: "in_progress", detail: "修改核心逻辑" },
        { title: "步骤五", status: "pending" },
        { title: "步骤六", status: "pending" },
      ],
      statusMessage: "更新状态管理",
      agentActive: true,
      pinned: false,
      forceVisible: false,
      spinnerFrame: 0,
    };

    const lines = renderWidgetLines(snapshot, plainTheme, 80, 15);
    assert.ok(lines.length <= 6);
    assert.ok(lines[0]?.includes("Steps [███░░░] 3/6 · 1 active"));
    assert.ok(lines[1]?.includes("更新状态管理"));
    assert.ok(lines.some((line) => line.includes("4. 步骤四 — 修改核心逻辑")));
  });

  it("returns empty lines when no steps exist unless forceVisible or statusMessage is set", () => {
    const emptyActive: LiveStepsSnapshot = {
      steps: [],
      agentActive: true,
      pinned: false,
      forceVisible: false,
      spinnerFrame: 1,
    };
    assert.deepEqual(renderWidgetLines(emptyActive, plainTheme, 80, 30), []);

    const readyPanel: LiveStepsSnapshot = {
      steps: [],
      agentActive: false,
      pinned: false,
      forceVisible: true,
      spinnerFrame: 0,
    };
    const readyLines = renderWidgetLines(readyPanel, plainTheme, 80, 30);
    assert.equal(readyLines.length, 2);
    assert.ok(readyLines[0]?.includes("Steps · Ready"));
    assert.ok(readyLines[1]?.includes("暂无步骤"));
  });

  it("formats working messages and footer segments from steps only", () => {
    const snapshot: LiveStepsSnapshot = {
      steps: [
        { title: "分析需求", status: "done" },
        { title: "编写代码", status: "in_progress" },
        { title: "验证测试", status: "pending" },
      ],
      statusMessage: "实现扩展入口",
      agentActive: true,
      pinned: false,
      forceVisible: false,
      spinnerFrame: 0,
    };

    assert.equal(formatWorkingMessage(snapshot), "[2/3] 实现扩展入口");
    assert.deepEqual(formatFooterSegment(snapshot), {
      text: "▶ 1/3 编写代码",
      compactText: "▶ 1/3",
    });

    const withoutStatusMsg = { ...snapshot, statusMessage: undefined };
    assert.equal(formatWorkingMessage(withoutStatusMsg), "[2/3] 编写代码");

    const idle = { ...snapshot, agentActive: false };
    assert.equal(formatWorkingMessage(idle), undefined);
  });

  it("renders compact and expanded tool call/result components", () => {
    const callLines = renderToolCallComponent(
      {
        steps: [{ title: "测试步骤", status: "in_progress" }],
        status_message: "开始验证",
      },
      plainTheme,
    ).render(80);
    assert.equal(callLines.length, 1);
    assert.ok(callLines[0]?.includes("update_steps"));
    assert.ok(callLines[0]?.includes("▶ 测试步骤"));

    const details = {
      version: 1 as const,
      steps: [
        { title: "步骤一", status: "done" as const },
        { title: "步骤二", status: "in_progress" as const },
      ],
      statusMessage: "进行中",
    };
    const collapsed = renderToolResultComponent(details, false, plainTheme).render(80);
    const expanded = renderToolResultComponent(details, true, plainTheme).render(80);
    assert.equal(collapsed.length, 1);
    assert.equal(expanded.length, 3);
  });
});
