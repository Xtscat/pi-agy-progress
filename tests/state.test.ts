import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildStepsDetails,
  isAllTerminal,
  prepareUpdateStepsArgs,
  reconstructStepsFromBranch,
  sanitizeSingleLine,
  summarizeStepCounts,
  validateUpdateStepsArgs,
} from "../src/state.ts";
import { UPDATE_STEPS_TOOL_NAME } from "../src/types.ts";

describe("state validation and reconstruction", () => {
  it("allows multiple concurrent in_progress steps and all 5 statuses", () => {
    const result = validateUpdateStepsArgs({
      steps: [
        { title: "检查目录结构", status: "done" },
        { title: "实现状态模块", status: "in_progress", detail: "编写类型校验" },
        { title: "实现渲染模块", status: "in_progress" },
        { title: "跳过旧兼容层", status: "skipped" },
        { title: "验证外部网络", status: "failed", detail: "沙箱无网络" },
        { title: "运行测试", status: "pending" },
      ],
      status_message: "并行实现核心模块",
    });

    assert.equal(result.steps.length, 6);
    assert.equal(result.statusMessage, "并行实现核心模块");
    const counts = summarizeStepCounts(result.steps);
    assert.deepEqual(counts, {
      total: 6,
      done: 1,
      inProgress: 2,
      pending: 1,
      skipped: 1,
      failed: 1,
      finished: 3,
    });
    assert.equal(isAllTerminal(result.steps), false);
  });

  it("normalizes common aliases in prepareUpdateStepsArgs", () => {
    const normalized = prepareUpdateStepsArgs({
      steps: [
        { text: "步骤一", status: "completed" },
        { step: "步骤二", status: "in-progress", reason: "进行中" },
      ],
      statusMessage: "正在处理",
    });

    assert.deepEqual(normalized, {
      steps: [
        { title: "步骤一", status: "done" },
        { title: "步骤二", status: "in_progress", detail: "进行中" },
      ],
      status_message: "正在处理",
    });
  });

  it("rejects empty titles, unknown statuses, and unsupported fields", () => {
    assert.throws(() => validateUpdateStepsArgs({ steps: [{ title: "   ", status: "pending" }] }), /non-empty/);
    assert.throws(() => validateUpdateStepsArgs({ steps: [{ title: "A", status: "unknown" }] }), /status must be one of/);
    assert.throws(() => validateUpdateStepsArgs({ steps: [], extra: true }), /unsupported field/);
  });

  it("sanitizes ANSI escape sequences and control characters", () => {
    const clean = sanitizeSingleLine("\x1b[31m警告\x1b[0m\n\t下一行\x1b]9;notify\x07");
    assert.equal(clean, "警告 下一行");
  });

  it("reconstructs the latest non-error update_steps result from branch history", () => {
    const first = buildStepsDetails([{ title: "初始步骤", status: "in_progress" }], "阶段一");
    const revised = buildStepsDetails(
      [
        { title: "初始步骤", status: "done" },
        { title: "新增步骤", status: "in_progress" },
      ],
      "阶段二",
    );

    const restored = reconstructStepsFromBranch([
      {
        type: "message",
        message: { role: "toolResult", toolName: UPDATE_STEPS_TOOL_NAME, isError: false, details: first },
      },
      {
        type: "message",
        message: { role: "toolResult", toolName: UPDATE_STEPS_TOOL_NAME, isError: false, details: revised },
      },
      {
        type: "message",
        message: { role: "toolResult", toolName: UPDATE_STEPS_TOOL_NAME, isError: true, details: first },
      },
      {
        type: "message",
        message: { role: "toolResult", toolName: "bash", isError: false, details: {} },
      },
    ]);

    assert.equal(restored.steps.length, 2);
    assert.equal(restored.steps[1]?.title, "新增步骤");
    assert.equal(restored.statusMessage, "阶段二");
  });
});
