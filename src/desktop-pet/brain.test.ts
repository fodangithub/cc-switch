import { describe, expect, it } from "vitest";
import {
  DIRECT_MODE_TRANSIT_MS,
  PetBrain,
  resolveMilestoneStage,
} from "./brain";
import { ACTIVE_RHYTHM_PRESET, ANGER_FRAMES, CLIP_FRAMES } from "./rhythm";
import { enablePetTelemetry, petTelemetry } from "./telemetry";
import {
  DEFAULT_DESKTOP_PET_SETTINGS,
  type PetActivityEvent,
  type PetTokenSnapshot,
} from "./types";

function makeActivity(
  partial: Partial<PetActivityEvent> & Pick<PetActivityEvent, "phase">,
): PetActivityEvent {
  return {
    sessionId: "s1",
    appType: "claude",
    source: "proxy",
    activeSessions: [],
    timestampMs: 1_000,
    ...partial,
  };
}

function makeSnapshot(dayKey: string, totalTokens: number): PetTokenSnapshot {
  return {
    dayKey,
    totalTokens,
    inputTokens: Math.floor(totalTokens * 0.6),
    outputTokens: Math.floor(totalTokens * 0.4),
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalCostUsd: 0.5,
    requestCount: 1,
    hourlyTokens: new Array(24).fill(0),
  };
}

describe("PetBrain state machine", () => {
  it("enforces minimum hold duration and drops excess burst queue keeping newest 2", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);

    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Grep" }),
      1_000,
    );
    expect(brain.tick(1_100).action).toBe("read_book");

    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "WebSearch" }),
      1_200,
    );
    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Agent" }),
      1_300,
    );
    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Bash" }),
      1_400,
    );
    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Edit" }),
      1_500,
    );

    expect(brain.tick(3_000).action).toBe("read_book");
    expect(brain.tick(3_600).action).toBe("terminal_hack");
    expect(brain.tick(6_200).action).toBe("craft_edit");
  });

  it("plays finish beat frames [6, 7] when tool completes", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Bash" }),
      1_000,
    );
    expect(brain.tick(1_200).action).toBe("terminal_hack");

    brain.onActivity(makeActivity({ phase: "done" }), 2_000);
    const beat1 = brain.tick(2_100);
    expect(beat1.action).toBe("terminal_hack");
    expect([6, 7]).toContain(beat1.frameIndex);

    const beat2 = brain.tick(2_600);
    expect(beat2.frameIndex).toBe(7);
    expect(brain.tick(3_000).action).toBe("idle_calm");
  });

  it("expires stale sessions after 45s of silence", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(makeActivity({ phase: "thinking" }), 1_000);
    expect(brain.tick(20_000).action).toBe("think_cloud");
    expect(brain.tick(47_000).action).not.toBe("think_cloud");
  });

  it("transitions idle_calm (<30s) -> falling_asleep (single cycle) -> sleep (loop)", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    expect(brain.tick(5_000).action).toBe("idle_calm");
    expect(brain.tick(23_000).action).toBe("idle_calm");
    expect(["idle_calm", "idle_fish"]).toContain(brain.tick(29_500).action);

    const sleepEntryMs = 30_500;
    const fallingStart = brain.tick(sleepEntryMs);
    expect(fallingStart.action).toBe("falling_asleep");
    expect(fallingStart.clipId).toBe("falling_asleep");
    expect(fallingStart.frameIndex).toBe(0);

    const fallingMid = brain.tick(sleepEntryMs + 1_200);
    expect(fallingMid.action).toBe("falling_asleep");
    expect(fallingMid.frameIndex).toBeGreaterThan(0);

    const sleeping1 = brain.tick(sleepEntryMs + 2_500);
    expect(sleeping1.action).toBe("sleep");
    expect([0, 1, 2, 3, 4, 5, 6, 7]).toContain(sleeping1.frameIndex);

    const sleepingLater = brain.tick(sleepEntryMs + 120_000);
    expect(sleepingLater.action).toBe("sleep");

    brain.onActivity(
      makeActivity({ phase: "demo_sleep", source: "demo" }),
      200_000,
    );
    expect(brain.tick(200_100).action).toBe("falling_asleep");
    expect(brain.tick(203_000).action).toBe("sleep");
  });

  it("switches slow/fast token transit based on TPS and motion level", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(makeActivity({ phase: "writing", outputTps: 28 }), 1_000);
    expect(brain.tick(1_050).action).toBe("token_slow");

    brain.onActivity(makeActivity({ phase: "writing", outputTps: 62 }), 2_000);
    expect(brain.tick(2_050).action).toBe("token_fast");

    brain.updateSettings({
      ...DEFAULT_DESKTOP_PET_SETTINGS,
      motionLevel: "lively",
    });
    brain.onActivity(makeActivity({ phase: "writing", outputTps: 38 }), 3_000);
    expect(brain.tick(3_050).action).toBe("token_fast");
  });

  it("seeds milestones on cold start without celebrating, then celebrates only on upward crossing and resets at midnight", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);

    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 2_500_000), 1_000);
    const f0 = brain.tick(1_100);
    expect(f0.action).toBe("idle_calm");
    expect(f0.accessory).toBe("flower");

    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 52_000_000), 5_000);
    const f1 = brain.tick(5_100);
    expect(f1.action).toBe("celebrate_milestone");
    expect(f1.accessory).toBe("bow");

    brain.onTokenSnapshot(makeSnapshot("2026-12-03", 0), 10_000);
    const f2 = brain.tick(10_100);
    expect(f2.accessory).toBe("none");
    expect(f2.action).toBe("idle_calm");
  });

  it("tracks multi-session companion orbs when >1 session is active", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(
      makeActivity({ sessionId: "s1", appType: "claude", phase: "thinking" }),
      1_000,
    );
    expect(brain.tick(1_100).companionApps).toEqual([]);

    brain.onActivity(
      makeActivity({
        sessionId: "s2",
        appType: "codex",
        phase: "writing",
        outputTps: 40,
      }),
      1_200,
    );
    const frame = brain.tick(1_300);
    expect(frame.companionApps.length).toBe(2);
    expect(frame.companionApps).toContain("claude");
    expect(frame.companionApps).toContain("codex");
  });

  it("resolves milestone stages accurately", () => {
    expect(resolveMilestoneStage(0).accessory).toBe("none");
    expect(resolveMilestoneStage(100_000).accessory).toBe("star");
    expect(resolveMilestoneStage(2_000_000).accessory).toBe("flower");
    expect(resolveMilestoneStage(50_000_000).accessory).toBe("bow");
    expect(resolveMilestoneStage(1_000_000_000).accessory).toBe("crown");
  });

  it("picks random initial walk direction, turns away from screen edges, and expires direct-mode transit after fixed period", () => {
    const brainRight = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0, () => 0.8);
    brainRight.onActivity(
      makeActivity({ phase: "writing", source: "session_tail", outputTps: 25 }),
      1_000,
    );
    const fStart = brainRight.tick(1_100);
    expect(fStart.action).toBe("token_slow");
    expect(fStart.facing).toBe("right");

    brainRight.turnAwayFromEdge("right");
    expect(brainRight.tick(2_000).facing).toBe("left");
    brainRight.turnAwayFromEdge("left");
    expect(brainRight.tick(3_000).facing).toBe("right");

    expect(brainRight.tick(1_000 + DIRECT_MODE_TRANSIT_MS + 100).action).toBe(
      "idle_calm",
    );

    const brainLeft = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0, () => 0.2);
    brainLeft.onActivity(
      makeActivity({ phase: "writing", source: "proxy", outputTps: 80 }),
      1_000,
    );
    const fProxy = brainLeft.tick(1_100);
    expect(fProxy.action).toBe("token_fast");
    expect(fProxy.facing).toBe("left");
    expect(brainLeft.tick(1_000 + DIRECT_MODE_TRANSIT_MS + 500).action).toBe(
      "token_fast",
    );
  });
});

const T0 = 10_000;
const ENTER = ACTIVE_RHYTHM_PRESET.enterMs;
const HOLD = ACTIVE_RHYTHM_PRESET.holdMinMs;
const EXIT = ACTIVE_RHYTHM_PRESET.exitMs;

describe("PetBrain three-act reactions (1-based frames)", () => {
  it("plays frames 1-3 on pickup, then loops 4-6 while still held", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);

    const first = brain.tick(T0);
    expect(first.action).toBe("held_drag");
    expect(first.reaction?.phase).toBe("enter");
    expect(first.frameIndex).toBe(0);

    const enterFrames: number[] = [];
    for (let t = T0; t < T0 + ENTER; t += 100) {
      enterFrames.push(brain.tick(t).frameIndex);
    }
    expect(enterFrames.every((i) => i >= 0 && i <= 2)).toBe(true);
    expect(enterFrames).toContain(1);
    expect(enterFrames).toContain(2);

    const held = brain.tick(T0 + ENTER);
    expect(held.reaction?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(held.frameIndex);
    const longHeld = brain.tick(T0 + 5_000);
    expect(longHeld.reaction?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(longHeld.frameIndex);
  });

  it("a short drag released during enter goes straight back to normal without 7-8", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.tick(T0 + 100);
    brain.setDragging(false, T0 + 100);
    const frame = brain.tick(T0 + 100);
    expect(frame.reaction).toBeNull();
    expect(frame.action).toBe("idle_calm");
    expect(frame.frameIndex).not.toBe(6);
  });

  it("release re-starts the hold clock, then plays the 7-8 exit", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.tick(T0 + 5_000);
    brain.setDragging(false, T0 + 5_000);

    const stillAngry = brain.tick(T0 + 5_000 + HOLD - 50);
    expect(stillAngry.reaction?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(stillAngry.frameIndex);

    const exiting = brain.tick(T0 + 5_000 + HOLD);
    expect(exiting.reaction?.phase).toBe("exit");
    expect([6, 7]).toContain(exiting.frameIndex);

    const settled = brain.tick(T0 + 5_000 + HOLD + EXIT + 10);
    expect(settled.reaction).toBeNull();
    expect(settled.action).toBe("idle_calm");
  });

  it("does not fall asleep after a long drag and never gets stuck in the held pose", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.setDragging(true, 0);
    brain.tick(0);
    expect(brain.tick(30_000).action).toBe("held_drag");

    brain.setDragging(false, 30_000);
    expect(brain.tick(30_100).action).toBe("held_drag");
    expect(brain.tick(30_000 + HOLD + EXIT + 100).action).toBe("idle_calm");
  });

  it("drops background events during a drag instead of reviving them after release", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Grep" }),
      T0 + 100,
    );
    brain.onFailover({ appType: "claude", reason: "rate_limit" }, T0 + 150);
    brain.tick(T0 + ENTER);

    brain.setDragging(false, T0 + ENTER);
    const released = brain.tick(T0 + ENTER + 50);
    expect(released.reaction?.kind).toBe("drag");
    expect(released.pill).toBeNull();
    expect(brain.tick(T0 + ENTER + HOLD + EXIT + 100).action).toBe("read_book");
  });

  it("pointercancel goes straight back to normal with no exit act", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.tick(T0 + ENTER);
    brain.cancelDrag(T0 + ENTER + 50);
    const frame = brain.tick(T0 + ENTER + 50);
    expect(frame.reaction).toBeNull();
    expect(frame.action).toBe("idle_calm");
  });

  it("poked uses the same three acts", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.triggerPoke(T0);
    const first = brain.tick(T0);
    expect(first.action).toBe("poked");
    expect(first.clipId).toBe("held_drag");
    expect(first.reaction?.kind).toBe("poked");
    expect(first.reaction?.phase).toBe("enter");
    const hold = brain.tick(T0 + ENTER + 50);
    expect(hold.reaction?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(hold.frameIndex);
  });

  it("plays idle_fish as three acts and drops it instantly when work appears", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.onActivity(
      makeActivity({ phase: "demo_idle_fish", source: "demo" }),
      T0,
    );
    const enter = brain.tick(T0);
    expect(enter.action).toBe("idle_fish");
    expect(enter.clipId).toBe("idle_fish");
    expect(enter.reaction?.phase).toBe("enter");
    expect(enter.frameIndex).toBe(0);

    const hold = brain.tick(T0 + ENTER + 50);
    expect(hold.reaction?.phase).toBe("hold");
    expect([...CLIP_FRAMES.hold]).toContain(hold.frameIndex);

    brain.onActivity(
      makeActivity({ phase: "tool_use", toolName: "Grep" }),
      T0 + 900,
    );
    const covered = brain.tick(T0 + 950);
    expect(covered.action).toBe("read_book");
    expect(covered.reaction).toBeNull();
  });

  it("keeps the last pat frame visible instead of letting the tick swallow it", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.triggerPat(T0);
    expect(brain.tick(T0 + 1_500).frameIndex).toBe(7);
    expect(brain.tick(T0 + 1_700).frameIndex).toBe(7);
  });

  it("Calm celebrates without leaving the idle pose but keeps the semantic pill", () => {
    const brain = new PetBrain(
      { ...DEFAULT_DESKTOP_PET_SETTINGS, motionLevel: "calm" },
      T0,
    );
    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 0), T0);
    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 150_000), T0 + 100);
    const frame = brain.tick(T0 + 200);
    expect(frame.action).toBe("idle_calm");
    expect(frame.pill?.kind).toBe("milestone");
    expect(frame.reaction?.intensity).toBe(0);
  });

  it("shares the frame timeline across motion levels, changing only intensity", () => {
    const calm = new PetBrain(
      { ...DEFAULT_DESKTOP_PET_SETTINGS, motionLevel: "calm" },
      T0,
    );
    const lively = new PetBrain(
      { ...DEFAULT_DESKTOP_PET_SETTINGS, motionLevel: "lively" },
      T0,
    );
    calm.setDragging(true, T0);
    lively.setDragging(true, T0);
    calm.tick(T0 + ENTER);
    lively.tick(T0 + ENTER);
    const a = calm.tick(T0 + ENTER + 300);
    const b = lively.tick(T0 + ENTER + 300);
    expect(a.frameIndex).toBe(b.frameIndex);
    expect(a.reaction?.phase).toBe(b.reaction?.phase);
    expect(b.reaction?.intensity ?? 0).toBeGreaterThan(
      a.reaction?.intensity ?? 0,
    );
  });

  it("never exposes an angerMark layer near the token gadget", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.tick(T0 + ENTER);
    const layer = brain.tick(T0 + ENTER + 300).reaction;
    expect(layer).toBeTruthy();
    expect("angerMark" in (layer ?? {})).toBe(false);
  });

  it("exports an edge-triggered telemetry timeline for one gesture", () => {
    enablePetTelemetry();
    petTelemetry.clear();
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, T0);
    brain.setDragging(true, T0);
    brain.tick(T0);
    brain.setDragging(false, T0 + 60);
    brain.tick(T0 + 60);
    brain.tick(T0 + 200);

    const events = petTelemetry.export();
    const types = new Set(events.map((event) => event.type));
    expect(types.has("drag_threshold")).toBe(true);
    expect(types.has("pointer_up")).toBe(true);
    expect(types.has("state")).toBe(true);
    expect(types.has("visible_frame")).toBe(true);
    expect(events.every((event) => typeof event.atMs === "number")).toBe(true);
    expect(petTelemetry.export().length).toBe(events.length);
  });
});
