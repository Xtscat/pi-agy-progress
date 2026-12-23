export const UPDATE_STEPS_TOOL_NAME = "update_steps";
export const GET_STEPS_TOOL_NAME = "get_steps";
export const WIDGET_KEY = "live-steps";
export const FOOTER_SEGMENT_KEY = "pi-agy-progress:summary";
export const SYSTEM_SECTION_KEY = "live_steps";
export const STEPS_DETAILS_VERSION = 1;

export const MAX_STEPS = 30;
export const MAX_TITLE_LENGTH = 200;
export const MAX_DETAIL_LENGTH = 240;
export const MAX_STATUS_MESSAGE_LENGTH = 240;

export const STEP_STATUSES = [
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed",
] as const;

export type StepStatus = (typeof STEP_STATUSES)[number];

export interface StepItem {
  title: string;
  status: StepStatus;
  detail?: string;
}

export interface LiveStepsDetails {
  version: typeof STEPS_DETAILS_VERSION;
  steps: StepItem[];
  statusMessage?: string;
}

export interface LiveActivity {
  toolCallId: string;
  toolName: string;
  label: string;
  startedAt: number;
  endedAt?: number;
  isError?: boolean;
  isSubagent?: boolean;
}

export interface LiveStepsSnapshot {
  steps: StepItem[];
  statusMessage?: string;
  activities: LiveActivity[];
  recentActivities: LiveActivity[];
  agentActive: boolean;
  pinned: boolean;
  forceVisible: boolean;
  spinnerFrame: number;
}
