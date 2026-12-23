import { describe, it } from "node:test";
import assert from "node:assert/strict";
import liveStepsExtension, { LIVE_STEPS_SYSTEM_SECTION } from "../src/extension.ts";
import {
  FOOTER_SEGMENT_KEY,
  GET_STEPS_TOOL_NAME,
  SYSTEM_SECTION_KEY,
  UPDATE_STEPS_TOOL_NAME,
  WIDGET_KEY,
} from "../src/types.ts";

function createHarness() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const busEmitted: Array<{ event: string; data: unknown }> = [];

  const pi: any = {
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, cmd: any) {
      commands.set(name, cmd);
    },
    on(event: string, handler: (...args: any[]) => any) {
      const list = eventHandlers.get(event) ?? [];
      list.push(handler);
      eventHandlers.set(event, list);
    },
    events: {
      on(event: string, handler: (data: unknown) => void) {
        const list = busListeners.get(event) ?? [];
        list.push(handler);
        busListeners.set(event, list);
      },
      emit(event: string, data: unknown) {
        busEmitted.push({ event, data });
        for (const fn of busListeners.get(event) ?? []) {
          fn(data);
        }
      },
    },
  };

  let mountedWidgetFactory: any;
  let mountedWidgetComponent: any;
  let renderRequests = 0;
  let widgetMountCount = 0;
  let widgetUnmountCount = 0;
  const workingMessages: Array<string | undefined> = [];
  const notifications: Array<{ msg: string; level: string }> = [];
  const branchEntries: any[] = [];
  let idle = true;

  const sessionManager = {
    getBranch: () => branchEntries,
  };

  const ctx: any = {
    hasUI: true,
    mode: "tui",
    sessionManager,
    isIdle: () => idle,
    ui: {
      theme: {
        fg: (_c: string, t: string) => t,
        bold: (t: string) => t,
        strikethrough: (t: string) => t,
      },
      setWidget(key: string, value: any) {
        assert.equal(key, WIDGET_KEY);
        if (value === undefined) {
          widgetUnmountCount += 1;
          mountedWidgetComponent?.dispose?.();
          mountedWidgetFactory = undefined;
          mountedWidgetComponent = undefined;
          return;
        }
        widgetMountCount += 1;
        mountedWidgetFactory = value;
        mountedWidgetComponent = value({
          terminal: { rows: 36 },
          requestRender: () => {
            renderRequests += 1;
          },
        });
      },
      setWorkingMessage(msg?: string) {
        workingMessages.push(msg);
      },
      notify(msg: string, level: string) {
        notifications.push({ msg, level });
      },
    },
  };

  const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  liveStepsExtension(pi, {
    setInterval: ((fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      intervals.push(entry);
      return entry as any;
    }) as any,
    clearInterval: ((handle: any) => {
      if (handle) handle.cleared = true;
    }) as any,
    setTimeout: ((fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      timeouts.push(entry);
      return entry as any;
    }) as any,
    clearTimeout: ((handle: any) => {
      if (handle) handle.cleared = true;
    }) as any,
    spinnerIntervalMs: 250,
    completionAutoHideMs: 6000,
  });

  const emitEvent = async (name: string, payload: any = {}) => {
    for (const fn of eventHandlers.get(name) ?? []) {
      await fn(payload, ctx);
    }
  };

  return {
    tools,
    commands,
    busEmitted,
    ctx,
    pi,
    branchEntries,
    workingMessages,
    notifications,
    intervals,
    timeouts,
    emitEvent,
    setIdle: (v: boolean) => {
      idle = v;
    },
    getWidgetLines: () => mountedWidgetComponent?.render(80) ?? [],
    getRenderRequests: () => renderRequests,
    getMountCounts: () => ({ mounts: widgetMountCount, unmounts: widgetUnmountCount }),
    isWidgetMounted: () => mountedWidgetFactory !== undefined,
  };
}

describe("liveStepsExtension end-to-end", () => {
  it("injects dedicated <live_steps> system prompt section via before_agent_start", async () => {
    const h = createHarness();
    const eventWithTool = {
      systemPromptOptions: {
        selectedTools: ["read", "bash", UPDATE_STEPS_TOOL_NAME],
        sections: {} as Record<string, string>,
      },
    };
    await h.emitEvent("before_agent_start", eventWithTool);
    assert.equal(eventWithTool.systemPromptOptions.sections[SYSTEM_SECTION_KEY], LIVE_STEPS_SYSTEM_SECTION);

    const eventWithoutTool = {
      systemPromptOptions: {
        selectedTools: ["read", "bash"],
        sections: {} as Record<string, string>,
      },
    };
    await h.emitEvent("before_agent_start", eventWithoutTool);
    assert.equal(eventWithoutTool.systemPromptOptions.sections[SYSTEM_SECTION_KEY], undefined);
  });

  it("keeps fallback activity panel steady without flickering between tool calls", async () => {
    const h = createHarness();
    await h.emitEvent("session_start");
    h.setIdle(false);
    await h.emitEvent("agent_start");

    await h.emitEvent("tool_execution_start", {
      toolCallId: "t1",
      toolName: "read",
      args: { path: "src/extension.ts" },
    });
    assert.equal(h.isWidgetMounted(), true);
    assert.equal(h.getMountCounts().mounts, 1);

    // Tool completes: panel MUST remain mounted instead of unmounting/flashing
    await h.emitEvent("tool_execution_end", { toolCallId: "t1", toolName: "read", isError: false });
    assert.equal(h.isWidgetMounted(), true);
    assert.equal(h.getMountCounts().unmounts, 1); // only the initial session_start reset
    assert.ok(h.getWidgetLines().some((l: string) => l.includes("✓ 读取 src/extension.ts")));
    assert.ok(h.getWidgetLines().some((l: string) => l.includes("正在分析并推进下一步")));

    // Settling without explicit steps or forceVisible unmounts cleanly and stops spinner
    h.setIdle(true);
    await h.emitEvent("agent_settled", { aborted: false });
    assert.equal(h.isWidgetMounted(), false);
    assert.equal(h.intervals.every((t) => t.cleared), true);
  });

  it("supports dynamic replanning, live subagent activity, and keeps finished steps visible until next task", async () => {
    const h = createHarness();
    await h.emitEvent("session_start");
    h.pi.events.emit("open-tui:footer:state", { available: true, lifecycle: "lc-1" });

    h.setIdle(false);
    await h.emitEvent("agent_start");

    const updateTool = h.tools.get(UPDATE_STEPS_TOOL_NAME);
    const r1 = await updateTool.execute(
      "tc1",
      {
        steps: [
          { title: "检查目录", status: "in_progress" },
          { title: "编写插件", status: "pending" },
        ],
        status_message: "扫描插件配置",
      },
      undefined,
      undefined,
      h.ctx,
    );
    h.branchEntries.push({
      type: "message",
      message: { role: "toolResult", toolName: UPDATE_STEPS_TOOL_NAME, isError: false, details: r1.details },
    });

    assert.equal(h.isWidgetMounted(), true);
    assert.equal(h.workingMessages.at(-1), "[1/2] 扫描插件配置");

    // Subagent streaming update
    await h.emitEvent("tool_execution_start", {
      toolCallId: "sub1",
      toolName: "subagent",
      args: { agent: "worker" },
    });
    await h.emitEvent("tool_execution_update", {
      toolCallId: "sub1",
      toolName: "subagent",
      partialResult: {
        details: {
          progress: [{ agent: "worker", status: "running", currentTool: "read", currentToolArgs: "settings.json", turnCount: 2 }],
        },
      },
    });
    assert.equal(h.workingMessages.at(-1), "[1/2] 扫描插件配置 · 子代理(worker): read(settings.json) · 第 2 轮");
    await h.emitEvent("tool_execution_end", { toolCallId: "sub1", toolName: "subagent" });

    // Dynamic replanning mid-execution with 2 concurrent in_progress steps
    const r2 = await updateTool.execute(
      "tc2",
      {
        steps: [
          { title: "检查目录", status: "done" },
          { title: "实现核心逻辑", status: "in_progress" },
          { title: "补充单元测试", status: "in_progress" },
        ],
        status_message: "并行开发与测试",
      },
      undefined,
      undefined,
      h.ctx,
    );
    h.branchEntries.push({
      type: "message",
      message: { role: "toolResult", toolName: UPDATE_STEPS_TOOL_NAME, isError: false, details: r2.details },
    });

    assert.ok(h.getWidgetLines().some((l: string) => l.includes("Steps [██░░░░] 1/3 · 2 active")));
    assert.ok(
      h.busEmitted.some(
        (e) =>
          e.event === "open-tui:footer:set" &&
          (e.data as any).key === FOOTER_SEGMENT_KEY &&
          (e.data as any).lifecycle === "lc-1",
      ),
    );

    const getTool = h.tools.get(GET_STEPS_TOOL_NAME);
    const recovered = await getTool.execute("tc3", {}, undefined, undefined, h.ctx);
    assert.equal(JSON.parse(recovered.content[0].text).steps.length, 3);

    // Finish all steps and settle -> checklist stays rendered during grace period, then auto-hides after 6s
    await updateTool.execute(
      "tc4",
      {
        steps: [
          { title: "检查目录", status: "done" },
          { title: "实现核心逻辑", status: "done" },
          { title: "补充单元测试", status: "done" },
        ],
      },
      undefined,
      undefined,
      h.ctx,
    );
    h.setIdle(true);
    await h.emitEvent("agent_settled", { aborted: false });
    assert.equal(h.workingMessages.at(-1), undefined);
    assert.equal(h.isWidgetMounted(), true);
    assert.ok(h.getWidgetLines().some((l: string) => l.includes("✓ 3. 补充单元测试")));

    const hideTimer = h.timeouts.filter((t) => !t.cleared).at(-1);
    assert.ok(hideTimer);
    assert.equal(hideTimer.ms, 6000);
    hideTimer.fn();
    assert.equal(h.isWidgetMounted(), false);

    // Next new agent_start clears stale terminal steps unless pinned
    h.setIdle(false);
    await h.emitEvent("agent_start");
    assert.equal(h.isWidgetMounted(), false);
  });

  it("/steps show opens a persistent panel even when no steps exist yet and does not auto-hide", async () => {
    const h = createHarness();
    await h.emitEvent("session_start");
    const stepsCmd = h.commands.get("steps");
    const updateTool = h.tools.get(UPDATE_STEPS_TOOL_NAME);

    assert.equal(h.isWidgetMounted(), false);
    await stepsCmd.handler("show", h.ctx);
    assert.equal(h.isWidgetMounted(), true);
    assert.ok(h.getWidgetLines().some((l: string) => l.includes("Steps · Ready")));

    // Completing steps while manually opened via /steps show must not auto-hide
    await updateTool.execute("tc1", { steps: [{ title: "任务 A", status: "done" }] }, undefined, undefined, h.ctx);
    await h.emitEvent("agent_settled", { aborted: false });
    assert.equal(h.timeouts.filter((t) => !t.cleared).length, 0);
    assert.equal(h.isWidgetMounted(), true);

    await stepsCmd.handler("hide", h.ctx);
    assert.equal(h.isWidgetMounted(), false);

    await stepsCmd.handler("pin", h.ctx);
    assert.equal(h.isWidgetMounted(), true);

    await stepsCmd.handler("clear", h.ctx);
    assert.equal(h.isWidgetMounted(), false);

    await h.emitEvent("session_shutdown");
  });
});
