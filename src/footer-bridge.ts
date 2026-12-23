import { FOOTER_SEGMENT_KEY } from "./types.ts";

export interface EventBusLike {
  on(event: string, handler: (data: unknown) => void): unknown;
  emit(event: string, data: unknown): void;
}

export interface FooterSegmentPayload {
  text: string;
  compactText: string;
}

/**
 * Optional bridge to `pi-open-tui` footer segments via Pi's public `pi.events` bus.
 * Safely becomes a no-op when `pi-open-tui` is not installed or inactive.
 */
export class OpenTuiFooterBridge {
  private readonly events: EventBusLike;
  private lifecycle: string | undefined;
  private lastPayload: FooterSegmentPayload | undefined;
  private active = false;

  constructor(events: EventBusLike) {
    this.events = events;
    this.events.on("open-tui:footer:state", (data) => {
      if (!this.active) return;
      if (typeof data !== "object" || data === null || !("available" in data)) return;
      const record = data as { available?: unknown; lifecycle?: unknown };
      if (record.available === true && typeof record.lifecycle === "string" && record.lifecycle.length > 0) {
        if (this.lifecycle === record.lifecycle) return;
        this.lifecycle = record.lifecycle;
        this.flush();
      } else if (record.available === false) {
        this.lifecycle = undefined;
      }
    });
  }

  start(): void {
    this.active = true;
    this.lifecycle = undefined;
    this.events.emit("open-tui:footer:query", undefined);
  }

  update(payload: FooterSegmentPayload | undefined): void {
    this.lastPayload = payload;
    this.flush();
  }

  stop(): void {
    this.active = false;
    const prev = this.lifecycle;
    this.lifecycle = undefined;
    this.lastPayload = undefined;
    if (prev !== undefined) {
      this.events.emit("open-tui:footer:remove", {
        lifecycle: prev,
        key: FOOTER_SEGMENT_KEY,
      });
    }
  }

  private flush(): void {
    if (!this.active || this.lifecycle === undefined) return;
    if (!this.lastPayload) {
      this.events.emit("open-tui:footer:remove", {
        lifecycle: this.lifecycle,
        key: FOOTER_SEGMENT_KEY,
      });
      return;
    }
    this.events.emit("open-tui:footer:set", {
      lifecycle: this.lifecycle,
      key: FOOTER_SEGMENT_KEY,
      position: { row: 1, side: "left", edge: "end" },
      text: this.lastPayload.text,
      compactText: this.lastPayload.compactText,
      order: 10,
      priority: 1,
    });
  }
}
