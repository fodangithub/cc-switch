/**
 * In-memory ring buffer for reproducing animation rhythm problems.
 * Never writes to console, disk or network. Recording is enabled in DEV
 * builds, via the `cc-switch-pet-telemetry` localStorage flag, or by the
 * Ctrl+Shift+D export shortcut in the pet window.
 */
export type PetTelemetryType =
  | "pointer_down"
  | "drag_threshold"
  | "pointer_up"
  | "state"
  | "reaction"
  | "visible_frame"
  | "draw";

export interface PetTelemetryEvent {
  atMs: number;
  type: PetTelemetryType;
  data: Record<string, unknown>;
}

const MAX_EVENTS = 1000;
const events: PetTelemetryEvent[] = [];
let enabled = false;

declare global {
  interface Window {
    __petTelemetry?: {
      export: () => PetTelemetryEvent[];
      exportJson: () => string;
      clear: () => void;
    };
  }
}

/** Attach an export helper to the dev window. No console output is produced. */
export function enablePetTelemetry(): void {
  enabled = true;
  if (typeof window === "undefined") return;
  window.__petTelemetry = {
    export: () => events.map((event) => ({ ...event })),
    exportJson: () => JSON.stringify(events, null, 2),
    clear: () => events.splice(0, events.length),
  };
}

export const petTelemetry = {
  record(type: PetTelemetryType, data: Record<string, unknown> = {}): void {
    if (!enabled) return;
    const supplied = typeof data.atMs === "number" ? data.atMs : Date.now();
    events.push({ atMs: supplied, type, data });
    if (events.length > MAX_EVENTS) events.shift();
  },
  export(): PetTelemetryEvent[] {
    return events.map((event) => ({ ...event }));
  },
  clear(): void {
    events.splice(0, events.length);
  },
};
