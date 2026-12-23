import {
  MAX_DETAIL_LENGTH,
  MAX_STATUS_MESSAGE_LENGTH,
  MAX_STEPS,
  MAX_TITLE_LENGTH,
  STEP_STATUSES,
  STEPS_DETAILS_VERSION,
  UPDATE_STEPS_TOOL_NAME,
  type LiveStepsDetails,
  type StepItem,
  type StepStatus,
} from "./types.ts";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Strip ANSI escape sequences, C0/C1 control characters, and bidi overrides,
 * then normalize whitespace to single spaces.
 */
export function sanitizeSingleLine(value: string): string {
  return value
    // OSC sequences (BEL or ST terminated)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "")
    // CSI sequences
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    // Other ESC sequences
    .replace(/\x1b[@-Z\\-_]/gu, "")
    // Bidi control characters
    .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu, "")
    // C0/C1 control chars (replace newlines/tabs with space first)
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/[\x00-\x1F\x7F-\x9F]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

export function graphemeLength(value: string): number {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(value)) count += 1;
  return count;
}

export const UPDATE_STEPS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["steps"],
  properties: {
    steps: {
      type: "array",
      maxItems: MAX_STEPS,
      description:
        "The complete ordered list of steps (replaces any previous list). Re-plan, split, add, reorder, or remove steps freely as work evolves. Send an empty array [] to clear.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "status"],
        properties: {
          title: {
            type: "string",
            minLength: 1,
            description: "Concise imperative step title (2-12 words or short Chinese phrase).",
          },
          status: {
            type: "string",
            enum: [...STEP_STATUSES],
            description:
              "Current status of the step: pending, in_progress (multiple allowed when running in parallel), done, skipped, or failed.",
          },
          detail: {
            type: "string",
            description:
              "Optional brief note on current progress, blocker, or outcome for this step.",
          },
        },
      },
    },
    status_message: {
      type: "string",
      description:
        "Optional short 1-line live status describing what you are doing right now (shown in the live progress bar and working indicator).",
    },
  },
} as const;

export const GET_STEPS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStatusAlias(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const lower = raw.trim().toLowerCase();
  if (lower === "completed" || lower === "complete") return "done";
  if (lower === "in-progress" || lower === "running" || lower === "active") return "in_progress";
  if (lower === "todo" || lower === "queued") return "pending";
  if (lower === "error") return "failed";
  return lower;
}

/**
 * Normalize minor model schema habits (e.g. `text` instead of `title`,
 * `completed` instead of `done`, `statusMessage` instead of `status_message`)
 * before strict validation.
 */
export function prepareUpdateStepsArgs(value: unknown): {
  steps: StepItem[];
  status_message?: string;
} {
  if (!isRecord(value)) return validateAndReturnRaw(value);

  const normalizedTop: Record<string, unknown> = { ...value };
  if (normalizedTop.status_message === undefined && typeof normalizedTop.statusMessage === "string") {
    normalizedTop.status_message = normalizedTop.statusMessage;
    delete normalizedTop.statusMessage;
  }

  if (Array.isArray(normalizedTop.steps)) {
    normalizedTop.steps = normalizedTop.steps.map((entry) => {
      if (!isRecord(entry)) return entry;
      const item: Record<string, unknown> = { ...entry };
      if (item.title === undefined && typeof item.text === "string") {
        item.title = item.text;
        delete item.text;
      }
      if (item.title === undefined && typeof item.step === "string") {
        item.title = item.step;
        delete item.step;
      }
      if (item.detail === undefined && typeof item.reason === "string") {
        item.detail = item.reason;
        delete item.reason;
      }
      item.status = normalizeStatusAlias(item.status);
      if (typeof item.detail === "string" && item.detail.trim() === "") {
        delete item.detail;
      }
      return item;
    });
  }

  if (typeof normalizedTop.status_message === "string" && normalizedTop.status_message.trim() === "") {
    delete normalizedTop.status_message;
  }

  return validateAndReturnRaw(normalizedTop);
}

function validateAndReturnRaw(value: unknown): {
  steps: StepItem[];
  status_message?: string;
} {
  const validated = validateUpdateStepsArgs(value);
  return {
    steps: validated.steps,
    ...(validated.statusMessage !== undefined ? { status_message: validated.statusMessage } : {}),
  };
}

export function validateUpdateStepsArgs(value: unknown): {
  steps: StepItem[];
  statusMessage?: string;
} {
  if (!isRecord(value)) {
    throw new Error("Invalid update_steps input: expected an object with a steps array.");
  }
  const allowedTopKeys = new Set(["steps", "status_message"]);
  for (const key of Object.keys(value)) {
    if (!allowedTopKeys.has(key)) {
      throw new Error(`Invalid update_steps input: unsupported field "${key}".`);
    }
  }
  if (!Array.isArray(value.steps)) {
    throw new Error("Invalid update_steps input: steps must be an array.");
  }
  if (value.steps.length > MAX_STEPS) {
    throw new Error(`Invalid update_steps input: at most ${MAX_STEPS} steps are allowed (got ${value.steps.length}).`);
  }

  let statusMessage: string | undefined;
  if (value.status_message !== undefined) {
    if (typeof value.status_message !== "string") {
      throw new Error("Invalid update_steps input: status_message must be a string.");
    }
    const cleanMsg = sanitizeSingleLine(value.status_message);
    if (cleanMsg.length > 0) {
      if (graphemeLength(cleanMsg) > MAX_STATUS_MESSAGE_LENGTH) {
        throw new Error(
          `Invalid update_steps input: status_message exceeds ${MAX_STATUS_MESSAGE_LENGTH} characters.`,
        );
      }
      statusMessage = cleanMsg;
    }
  }

  const allowedStepKeys = new Set(["title", "status", "detail"]);
  const steps: StepItem[] = [];
  for (let i = 0; i < value.steps.length; i += 1) {
    const entry = value.steps[i];
    const index = i + 1;
    if (!isRecord(entry)) {
      throw new Error(`Invalid update_steps input: step ${index} must be an object.`);
    }
    for (const key of Object.keys(entry)) {
      if (!allowedStepKeys.has(key)) {
        throw new Error(`Invalid update_steps input: step ${index} has unsupported field "${key}".`);
      }
    }
    if (typeof entry.title !== "string") {
      throw new Error(`Invalid update_steps input: step ${index} title must be a string.`);
    }
    const title = sanitizeSingleLine(entry.title);
    if (title.length === 0) {
      throw new Error(`Invalid update_steps input: step ${index} title must be non-empty.`);
    }
    if (graphemeLength(title) > MAX_TITLE_LENGTH) {
      throw new Error(`Invalid update_steps input: step ${index} title exceeds ${MAX_TITLE_LENGTH} characters.`);
    }
    if (typeof entry.status !== "string" || !STEP_STATUSES.includes(entry.status as StepStatus)) {
      throw new Error(
        `Invalid update_steps input: step ${index} status must be one of ${STEP_STATUSES.join(", ")}.`,
      );
    }

    let detail: string | undefined;
    if (entry.detail !== undefined) {
      if (typeof entry.detail !== "string") {
        throw new Error(`Invalid update_steps input: step ${index} detail must be a string.`);
      }
      const cleanDetail = sanitizeSingleLine(entry.detail);
      if (cleanDetail.length > 0) {
        if (graphemeLength(cleanDetail) > MAX_DETAIL_LENGTH) {
          throw new Error(`Invalid update_steps input: step ${index} detail exceeds ${MAX_DETAIL_LENGTH} characters.`);
        }
        detail = cleanDetail;
      }
    }

    steps.push({
      title,
      status: entry.status as StepStatus,
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  return { steps, statusMessage };
}

export function cloneSteps(steps: readonly StepItem[]): StepItem[] {
  return steps.map((step) => ({
    title: step.title,
    status: step.status,
    ...(step.detail !== undefined ? { detail: step.detail } : {}),
  }));
}

export interface StepCounts {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
  finished: number;
}

export function summarizeStepCounts(steps: readonly StepItem[]): StepCounts {
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;
  for (const step of steps) {
    switch (step.status) {
      case "done":
        done += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "pending":
        pending += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }
  return {
    total: steps.length,
    done,
    inProgress,
    pending,
    skipped,
    failed,
    finished: done + skipped + failed,
  };
}

export function isAllTerminal(steps: readonly StepItem[]): boolean {
  return steps.length > 0 && steps.every((s) => s.status === "done" || s.status === "skipped" || s.status === "failed");
}

export interface ReconstructedState {
  steps: StepItem[];
  statusMessage?: string;
}

export function decodePersistedDetails(toolName: string, details: unknown): ReconstructedState | undefined {
  if (toolName !== UPDATE_STEPS_TOOL_NAME) return undefined;
  if (!isRecord(details) || details.version !== STEPS_DETAILS_VERSION) return undefined;
  try {
    const validated = validateUpdateStepsArgs({
      steps: details.steps,
      ...(typeof details.statusMessage === "string" ? { status_message: details.statusMessage } : {}),
    });
    return {
      steps: validated.steps,
      statusMessage: validated.statusMessage,
    };
  } catch {
    return undefined;
  }
}

export interface MinimalSessionEntry {
  type?: string;
  message?: {
    role?: string;
    isError?: boolean;
    toolName?: string;
    details?: unknown;
  };
}

export function reconstructStepsFromBranch(entries: readonly MinimalSessionEntry[]): ReconstructedState {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    if (msg.role !== "toolResult" || msg.isError) continue;
    if (typeof msg.toolName !== "string") continue;
    const decoded = decodePersistedDetails(msg.toolName, msg.details);
    if (decoded !== undefined) return decoded;
  }
  return { steps: [] };
}

export function buildStepsDetails(steps: readonly StepItem[], statusMessage?: string): LiveStepsDetails {
  return {
    version: STEPS_DETAILS_VERSION,
    steps: cloneSteps(steps),
    ...(statusMessage !== undefined ? { statusMessage } : {}),
  };
}
