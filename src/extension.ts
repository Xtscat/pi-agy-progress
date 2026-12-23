import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ActivityTracker } from "./activity.ts";
import { OpenTuiFooterBridge } from "./footer-bridge.ts";
import {
  formatFooterSegment,
  formatWorkingMessage,
  renderToolCallComponent,
  renderToolResultComponent,
  renderWidgetLines,
  type ThemeLike,
} from "./renderer.ts";
import {
  buildStepsDetails,
  cloneSteps,
  GET_STEPS_SCHEMA,
  isAllTerminal,
  prepareUpdateStepsArgs,
  reconstructStepsFromBranch,
  summarizeStepCounts,
  UPDATE_STEPS_SCHEMA,
  validateUpdateStepsArgs,
  type MinimalSessionEntry,
} from "./state.ts";
import {
  GET_STEPS_TOOL_NAME,
  SYSTEM_SECTION_KEY,
  UPDATE_STEPS_TOOL_NAME,
  WIDGET_KEY,
  type LiveStepsDetails,
  type LiveStepsSnapshot,
  type StepItem,
} from "./types.ts";

export const SPINNER_INTERVAL_MS = 250;
export const COMPLETION_AUTO_HIDE_MS = 6_000;

export interface LiveStepsDependencies {
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  spinnerIntervalMs?: number;
  completionAutoHideMs?: number;
}

interface MountedWidget {
  tui?: { terminal?: { rows?: number }; requestRender?: () => void };
  invalidate?: () => void;
}

const UPDATE_STEPS_DESCRIPTION = [
  "Maintain a live, dynamically editable checklist of steps and a real-time status hint for the user.",
  "",
  "When to use:",
  "- REQUIRED for any task involving 2+ distinct phases or multiple tool calls (e.g., inspect -> read/analyze -> edit -> verify/report).",
  "- Skip only for pure Q&A (no tools) or a single trivial lookup.",
  "",
  "How to use:",
  "- Always submit the complete ordered steps array; each call replaces the previous list.",
  "- Call `update_steps` on your VERY FIRST tool turn in parallel with your first action tool call so the user immediately sees the live checklist without wasting a turn.",
  "- Re-plan freely during execution: add, split, reorder, skip, or revise steps whenever new findings change the plan. Never leave the initial list static.",
  "- Mark active steps `in_progress` (multiple concurrent `in_progress` steps are allowed for parallel work); mark others `pending`, `done`, `skipped`, or `failed`.",
  "- Pass `status_message` to show a concise 1-line description of what you are doing right now.",
  "- Every time you start a phase, finish a step, or adjust the plan, include 1-2 concise sentences of visible text (in the user's language) in the SAME assistant message explaining what was completed and what comes next.",
  "- Before your final reply, call `update_steps` once more with all steps in a terminal status (`done`, `skipped`, or `failed`). Send `steps: []` only to explicitly clear.",
].join("\n");

const UPDATE_STEPS_GUIDELINES = [
  "For any task requiring 2+ phases or multiple tool calls, you MUST call update_steps on the first tool turn in parallel with the first tool call.",
  "Update update_steps dynamically as each phase progresses or when the plan changes; freely add, split, reorder, or skip steps mid-execution.",
  "Alongside each update_steps call or phase transition, write 1-2 concise sentences of visible text in the user's language stating what was completed and what comes next.",
  "Before giving the final answer, call update_steps with every step in a terminal status (done, skipped, or failed).",
];

/**
 * Self-contained structured system prompt section injected via `before_agent_start`.
 * Static text keeps provider prompt-cache prefixes stable across turns.
 */
export const LIVE_STEPS_SYSTEM_SECTION = [
  "<live_steps>",
  "You have the `update_steps` tool to give the user live visibility into your progress during execution.",
  "",
  "Mandatory rules for multi-step or multi-tool tasks:",
  "1. Start immediately: whenever a request needs 2+ phases or multiple tool calls (e.g., explore, read code, modify files, run tests, report), call `update_steps` in your FIRST tool turn in parallel with your first tool call. Do not execute silent chains of tool calls without creating a step list.",
  "2. Narrate progress in the conversation: whenever you start work, mark a step `done`/`failed`, or change the plan, include 1-2 concise sentences of visible text (matching the user's language) in the SAME assistant message alongside your tool calls explaining what was just done and what comes next.",
  "3. Re-plan dynamically: each `update_steps` call replaces the full list. Freely add, split, reorder, skip, or revise steps mid-run whenever discoveries change the plan, and set `status_message` to the immediate action underway. Multiple steps may be `in_progress` at once for parallel work.",
  "4. Finish cleanly: before your final response, call `update_steps` once more with every step marked `done`, `skipped`, or `failed`.",
  "5. When to skip: skip `update_steps` only for pure Q&A (no tool calls) or a single trivial lookup.",
  "</live_steps>",
].join("\n");

export default function liveStepsExtension(
  pi: ExtensionAPI,
  dependencies: LiveStepsDependencies = {},
): void {
  const startInterval = dependencies.setInterval ?? globalThis.setInterval;
  const stopInterval = dependencies.clearInterval ?? globalThis.clearInterval;
  const scheduleTimeout = dependencies.setTimeout ?? globalThis.setTimeout;
  const cancelTimeout = dependencies.clearTimeout ?? globalThis.clearTimeout;
  const spinnerIntervalMs = dependencies.spinnerIntervalMs ?? SPINNER_INTERVAL_MS;
  const autoHideMs = dependencies.completionAutoHideMs ?? COMPLETION_AUTO_HIDE_MS;

  const activities = new ActivityTracker();
  const footerBridge = new OpenTuiFooterBridge(pi.events);

  let activeSession: ExtensionContext["sessionManager"] | undefined;
  let lastCtx: ExtensionContext | undefined;
  let generation = 0;

  let steps: StepItem[] = [];
  let statusMessage: string | undefined;
  let agentActive = false;
  let hidden = false;
  let forceVisible = false;
  let pinned = false;
  let spinnerFrame = 0;

  let mountedWidget: MountedWidget | undefined;
  let latestSnapshot: LiveStepsSnapshot | undefined;
  let lastWorkingMessage: string | undefined;
  let spinnerTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  let autoHideTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  const ownsSession = (ctx: ExtensionContext): boolean => ctx.sessionManager === activeSession;

  const clearAutoHide = (): void => {
    if (autoHideTimer !== undefined) {
      cancelTimeout(autoHideTimer);
      autoHideTimer = undefined;
    }
  };

  const scheduleAutoHide = (ctx: ExtensionContext): void => {
    clearAutoHide();
    if (pinned || forceVisible || agentActive || !isAllTerminal(steps) || autoHideMs <= 0) return;
    const ownerGen = generation;
    autoHideTimer = scheduleTimeout(() => {
      autoHideTimer = undefined;
      if (ownerGen !== generation || !ownsSession(ctx) || pinned || forceVisible || agentActive || !isAllTerminal(steps)) {
        return;
      }
      hidden = true;
      syncUi(ctx);
    }, autoHideMs);
    autoHideTimer.unref?.();
  };

  const stopSpinner = (): void => {
    if (spinnerTimer !== undefined) {
      stopInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
  };

  const makeSnapshot = (): LiveStepsSnapshot => ({
    steps: cloneSteps(steps),
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    activities: activities.snapshot(),
    recentActivities: activities.recentSnapshot(),
    agentActive,
    pinned,
    forceVisible,
    spinnerFrame,
  });

  const unmountWidget = (ctx: ExtensionContext | undefined): void => {
    stopSpinner();
    mountedWidget = undefined;
    latestSnapshot = undefined;
    if (ctx?.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
    }
  };

  const syncWorkingMessage = (ctx: ExtensionContext | undefined, snapshot: LiveStepsSnapshot): void => {
    if (!ctx?.hasUI) return;
    const next = formatWorkingMessage(snapshot);
    if (next === lastWorkingMessage) return;
    lastWorkingMessage = next;
    if (next === undefined) {
      ctx.ui.setWorkingMessage();
    } else {
      ctx.ui.setWorkingMessage(next);
    }
  };

  const ensureSpinnerState = (ctx: ExtensionContext | undefined): void => {
    const needsSpinner =
      agentActive &&
      mountedWidget !== undefined &&
      ctx?.hasUI === true &&
      ctx.mode === "tui" &&
      spinnerIntervalMs > 0;

    if (!needsSpinner) {
      stopSpinner();
      return;
    }

    if (spinnerTimer !== undefined) return;
    const ownerGen = generation;
    spinnerTimer = startInterval(() => {
      if (ownerGen !== generation || !agentActive || !mountedWidget) {
        stopSpinner();
        return;
      }
      spinnerFrame = (spinnerFrame + 1) % 10;
      latestSnapshot = makeSnapshot();
      mountedWidget.invalidate?.();
      mountedWidget.tui?.requestRender?.();
    }, spinnerIntervalMs);
    spinnerTimer.unref?.();
  };

  const shouldShowWidget = (snapshot: LiveStepsSnapshot): boolean => {
    if (hidden) return false;
    if (snapshot.forceVisible) return true;
    if (snapshot.steps.length > 0) return true;
    if (
      snapshot.agentActive &&
      (snapshot.activities.length > 0 || snapshot.recentActivities.length > 0 || !!snapshot.statusMessage)
    ) {
      return true;
    }
    return false;
  };

  const syncWidget = (ctx: ExtensionContext | undefined, snapshot: LiveStepsSnapshot): void => {
    if (!ctx?.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;

    if (!shouldShowWidget(snapshot)) {
      if (mountedWidget !== undefined || latestSnapshot !== undefined) {
        unmountWidget(ctx);
      }
      return;
    }

    latestSnapshot = snapshot;

    if (ctx.mode === "rpc") {
      const lines = renderWidgetLines(snapshot, ctx.ui.theme as ThemeLike, 80, 36);
      if (lines.length === 0) {
        unmountWidget(ctx);
      } else {
        ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
      }
      return;
    }

    if (mountedWidget) {
      mountedWidget.invalidate?.();
      mountedWidget.tui?.requestRender?.();
      ensureSpinnerState(ctx);
      return;
    }

    const mount: MountedWidget = {};
    mountedWidget = mount;
    const ownerGen = generation;

    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui) => {
        mount.tui = tui as MountedWidget["tui"];
        let cachedLines: string[] | undefined;
        let cachedWidth = -1;
        let cachedRows = -1;
        let cachedSnap: LiveStepsSnapshot | undefined;

        const component = {
          render(width: number): string[] {
            if (ownerGen !== generation || mountedWidget !== mount || !latestSnapshot) {
              return [];
            }
            const rows = mount.tui?.terminal?.rows ?? 36;
            if (cachedLines && cachedWidth === width && cachedRows === rows && cachedSnap === latestSnapshot) {
              return cachedLines;
            }
            cachedSnap = latestSnapshot;
            cachedWidth = width;
            cachedRows = rows;
            cachedLines = renderWidgetLines(latestSnapshot, ctx.ui.theme as ThemeLike, width, rows);
            return cachedLines;
          },
          invalidate(): void {
            cachedLines = undefined;
          },
          dispose(): void {
            cachedLines = undefined;
            if (mountedWidget === mount) {
              mountedWidget = undefined;
              stopSpinner();
            }
          },
        };
        mount.invalidate = () => component.invalidate();
        return component;
      },
      { placement: "aboveEditor" },
    );

    ensureSpinnerState(ctx);
  };

  const syncUi = (ctx?: ExtensionContext): void => {
    const target = ctx ?? lastCtx;
    if (!target || !ownsSession(target)) return;
    const snapshot = makeSnapshot();
    syncWidget(target, snapshot);
    syncWorkingMessage(target, snapshot);
    footerBridge.update(formatFooterSegment(snapshot));
  };

  const resetSessionState = (ctx?: ExtensionContext): void => {
    clearAutoHide();
    stopSpinner();
    generation += 1;
    activities.clearAll();
    footerBridge.stop();
    unmountWidget(ctx ?? lastCtx);
    if ((ctx ?? lastCtx)?.hasUI && lastWorkingMessage !== undefined) {
      (ctx ?? lastCtx)!.ui.setWorkingMessage();
    }
    lastWorkingMessage = undefined;
    steps = [];
    statusMessage = undefined;
    agentActive = false;
    hidden = false;
    forceVisible = false;
    pinned = false;
    spinnerFrame = 0;
    activeSession = undefined;
    lastCtx = undefined;
  };

  pi.registerTool({
    name: UPDATE_STEPS_TOOL_NAME,
    label: "Live Steps",
    description: UPDATE_STEPS_DESCRIPTION,
    promptSnippet:
      "Show and dynamically revise a live task checklist and current action status during multi-step work",
    promptGuidelines: UPDATE_STEPS_GUIDELINES,
    parameters: UPDATE_STEPS_SCHEMA as never,
    prepareArguments: prepareUpdateStepsArgs,
    renderCall(args, theme) {
      return renderToolCallComponent(args, theme as ThemeLike) as never;
    },
    renderResult(result, options, theme) {
      const details = (result as { details?: LiveStepsDetails }).details;
      return renderToolResultComponent(details, Boolean(options?.expanded), theme as ThemeLike) as never;
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (!ownsSession(ctx)) {
        throw new Error("Cannot update steps because the session changed.");
      }

      const validated = validateUpdateStepsArgs(params);
      clearAutoHide();
      steps = validated.steps;
      statusMessage = validated.statusMessage;

      if (steps.length === 0) {
        hidden = false;
        syncUi(ctx);
        const details = buildStepsDetails([], undefined);
        return {
          content: [{ type: "text", text: "Steps cleared." }],
          details,
        };
      }

      hidden = false;
      syncUi(ctx);

      const counts = summarizeStepCounts(steps);
      const activeTitles = steps.filter((s) => s.status === "in_progress").map((s) => s.title);
      const summaryParts = [`${counts.done}/${counts.total} done`];
      if (activeTitles.length > 0) summaryParts.push(`${activeTitles.length} in_progress`);
      if (counts.failed > 0) summaryParts.push(`${counts.failed} failed`);
      if (counts.skipped > 0) summaryParts.push(`${counts.skipped} skipped`);

      const details = buildStepsDetails(steps, statusMessage);
      return {
        content: [{ type: "text", text: `Steps updated: ${summaryParts.join(", ")}.` }],
        details,
      };
    },
  });

  pi.registerTool({
    name: GET_STEPS_TOOL_NAME,
    label: "Get Steps",
    description:
      'Read the current branch steps and status_message without modifying them. Returns JSON `{ "steps": [...], "status_message"?: "..." }`.',
    promptSnippet: "Read the current task checklist after compaction or session resume",
    promptGuidelines: [
      "Use get_steps only if the current steps are missing from context after compaction or resuming a session.",
    ],
    parameters: GET_STEPS_SCHEMA as never,
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (!ownsSession(ctx)) {
        throw new Error("Cannot read steps because the session changed.");
      }
      const saved = reconstructStepsFromBranch(ctx.sessionManager.getBranch() as MinimalSessionEntry[]);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              steps: saved.steps,
              ...(saved.statusMessage !== undefined ? { status_message: saved.statusMessage } : {}),
            }),
          },
        ],
        details: undefined,
      };
    },
  });

  pi.registerCommand("steps", {
    description: "Control the live steps progress panel (show | hide | pin | unpin | clear)",
    getArgumentCompletions(prefix) {
      const options = [
        { value: "show", label: "show", description: "Show and keep the live steps panel open" },
        { value: "hide", label: "hide", description: "Hide the panel without deleting saved steps" },
        { value: "pin", label: "pin", description: "Pin the panel across new turns" },
        { value: "unpin", label: "unpin", description: "Unpin the panel" },
        { value: "clear", label: "clear", description: "Clear current UI steps and activity" },
      ].filter((item) => item.value.startsWith(prefix.trimStart()));
      return options.length > 0 ? options : null;
    },
    handler: async (args, ctx) => {
      if (!ownsSession(ctx)) return;
      const action = args.trim().toLowerCase();

      switch (action) {
        case "": {
          if (hidden || !mountedWidget) {
            clearAutoHide();
            hidden = false;
            forceVisible = true;
            syncUi(ctx);
            return;
          }
          if (steps.length === 0) {
            ctx.ui.notify("Live steps panel is open (no steps recorded yet).", "info");
            return;
          }
          const counts = summarizeStepCounts(steps);
          ctx.ui.notify(
            `Steps: ${counts.done}/${counts.total} done, ${counts.inProgress} active, ${counts.pending} pending${pinned ? " (pinned)" : ""}.`,
            "info",
          );
          return;
        }
        case "show":
          clearAutoHide();
          hidden = false;
          forceVisible = true;
          syncUi(ctx);
          return;
        case "hide":
          clearAutoHide();
          hidden = true;
          forceVisible = false;
          syncUi(ctx);
          return;
        case "pin":
          clearAutoHide();
          pinned = true;
          hidden = false;
          forceVisible = true;
          syncUi(ctx);
          ctx.ui.notify("Live steps panel pinned.", "info");
          return;
        case "unpin":
          pinned = false;
          forceVisible = false;
          syncUi(ctx);
          scheduleAutoHide(ctx);
          ctx.ui.notify("Live steps panel unpinned.", "info");
          return;
        case "clear":
          clearAutoHide();
          steps = [];
          statusMessage = undefined;
          activities.clearAll();
          hidden = false;
          forceVisible = false;
          syncUi(ctx);
          ctx.ui.notify("Live steps cleared.", "info");
          return;
        default:
          ctx.ui.notify("Usage: /steps [show|hide|pin|unpin|clear]", "warning");
      }
    },
  });

  pi.on("before_agent_start", (event) => {
    const opts = (
      event as {
        systemPromptOptions?: {
          selectedTools?: string[];
          sections?: Record<string, string>;
        };
      }
    ).systemPromptOptions;
    if (!opts?.sections) return;
    if (Array.isArray(opts.selectedTools) && !opts.selectedTools.includes(UPDATE_STEPS_TOOL_NAME)) {
      return;
    }
    opts.sections[SYSTEM_SECTION_KEY] = LIVE_STEPS_SYSTEM_SECTION;
  });

  pi.on("session_start", (_event, ctx) => {
    resetSessionState(ctx);
    activeSession = ctx.sessionManager;
    lastCtx = ctx;
    const restored = reconstructStepsFromBranch(ctx.sessionManager.getBranch() as MinimalSessionEntry[]);
    steps = restored.steps;
    statusMessage = restored.statusMessage;
    hidden = isAllTerminal(steps);
    agentActive = !ctx.isIdle();
    if (ctx.hasUI && ctx.mode === "tui") {
      footerBridge.start();
    }
    syncUi(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!ownsSession(ctx)) return;
    clearAutoHide();
    stopSpinner();
    activities.clearAll();
    const restored = reconstructStepsFromBranch(ctx.sessionManager.getBranch() as MinimalSessionEntry[]);
    steps = restored.steps;
    statusMessage = restored.statusMessage;
    hidden = isAllTerminal(steps);
    agentActive = !ctx.isIdle();
    syncUi(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!ownsSession(ctx)) return;
    clearAutoHide();
    lastCtx = ctx;
    agentActive = true;
    activities.clearAll();
    // Clear finished steps from a previous completed turn unless pinned.
    if (!pinned && isAllTerminal(steps)) {
      steps = [];
      statusMessage = undefined;
      hidden = false;
    }
    syncUi(ctx);
  });

  pi.on("tool_execution_start", (event, ctx) => {
    if (!ownsSession(ctx)) return;
    lastCtx = ctx;
    agentActive = true;
    if (activities.start(event.toolCallId, event.toolName, event.args)) {
      syncUi(ctx);
    }
  });

  pi.on("tool_execution_update", (event, ctx) => {
    if (!ownsSession(ctx)) return;
    lastCtx = ctx;
    if (activities.update(event.toolCallId, event.toolName, event.partialResult)) {
      syncUi(ctx);
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (!ownsSession(ctx)) return;
    lastCtx = ctx;
    if (activities.end(event.toolCallId, Boolean(event.isError))) {
      syncUi(ctx);
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    if (!ownsSession(ctx)) return;
    lastCtx = ctx;
    activities.clearActive();
    syncUi(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!ownsSession(ctx)) return;
    lastCtx = ctx;
    agentActive = false;
    activities.clearActive();
    stopSpinner();
    syncUi(ctx);
    scheduleAutoHide(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (!ownsSession(ctx)) return;
    resetSessionState(ctx);
  });
}
