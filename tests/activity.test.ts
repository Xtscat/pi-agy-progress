import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActivityTracker, extractSubagentActivity, formatToolActivity } from "../src/activity.ts";

describe("tool and subagent activity tracking", () => {
  it("formats built-in tool activities concisely", () => {
    assert.equal(formatToolActivity("read", { path: "/home/xt/.pi/agent/settings.json" }), "读取 …/agent/settings.json");
    assert.equal(formatToolActivity("edit", { path: "src/extension.ts" }), "编辑 src/extension.ts");
    assert.equal(formatToolActivity("bash", { command: "npm test" }), "执行命令: npm test");
    assert.equal(formatToolActivity("ffgrep", { pattern: "update_progress" }), "搜索内容: update_progress");
    assert.equal(formatToolActivity("subagent", { agent: "worker" }), "子代理(worker): 启动执行");
  });

  it("extracts live subagent progress from pi-subagents partialResult", () => {
    const labelWithTool = extractSubagentActivity({
      details: {
        progress: [
          {
            agent: "worker",
            status: "running",
            currentTool: "read",
            currentToolArgs: "/home/xt/.pi/agent/settings.json",
            turnCount: 3,
            toolCount: 5,
          },
        ],
      },
    });
    assert.equal(labelWithTool, "子代理(worker): read(/home/xt/.pi/agent/settings.json) · 第 3 轮");

    const labelWithProgressText = extractSubagentActivity({
      details: {
        progress: [
          {
            agent: "researcher",
            status: "running",
            progressText: "正在汇总模块依赖关系",
          },
        ],
      },
    });
    assert.equal(labelWithProgressText, "子代理(researcher): 正在汇总模块依赖关系");
  });

  it("ignores update_steps/get_steps and retains recent completed activities", () => {
    const tracker = new ActivityTracker();
    assert.equal(tracker.start("c0", "update_steps", { steps: [] }), false);
    assert.equal(tracker.start("c1", "subagent", { agent: "worker" }), true);
    assert.equal(tracker.size, 1);

    const changed = tracker.update("c1", "subagent", {
      details: {
        progress: [{ agent: "worker", status: "running", currentTool: "bash", currentToolArgs: "npm test", turnCount: 2 }],
      },
    });
    assert.equal(changed, true);
    assert.equal(tracker.snapshot()[0]?.label, "子代理(worker): bash(npm test) · 第 2 轮");

    assert.equal(tracker.end("c1", false), true);
    assert.equal(tracker.size, 0);
    assert.equal(tracker.recentCount, 1);
    assert.equal(tracker.recentSnapshot()[0]?.label, "子代理(worker): bash(npm test) · 第 2 轮");
  });
});
