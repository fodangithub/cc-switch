import { describe, expect, it } from "vitest";
import { DIRECT_MODE_TRANSIT_MS, PetBrain, resolveMilestoneStage } from "./brain";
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

function makeSnapshot(
  dayKey: string,
  totalTokens: number,
): PetTokenSnapshot {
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

    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "Grep" }), 1_000);
    expect(brain.tick(1_100).action).toBe("read_book");

    // Burst 4 tool calls inside the 2.5s hold window: queue keeps only newest 2 (Bash, Edit)
    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "WebSearch" }), 1_200);
    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "Agent" }), 1_300);
    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "Bash" }), 1_400);
    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "Edit" }), 1_500);

    // Still holding Grep before 1000 + 2500 = 3500
    expect(brain.tick(3_000).action).toBe("read_book");

    // At 3600ms -> pops oldest retained from bounded queue (Bash)
    expect(brain.tick(3_600).action).toBe("terminal_hack");

    // After Bash hold (3600 + 2500 = 6100) -> pops Edit
    expect(brain.tick(6_200).action).toBe("craft_edit");
  });

  it("plays finish beat frames [6, 7] when tool completes", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(makeActivity({ phase: "tool_use", toolName: "Bash" }), 1_000);
    expect(brain.tick(1_200).action).toBe("terminal_hack");

    brain.onActivity(makeActivity({ phase: "done" }), 2_000);
    const beat1 = brain.tick(2_100);
    expect(beat1.action).toBe("terminal_hack");
    expect([6, 7]).toContain(beat1.frameIndex);

    const beat2 = brain.tick(2_600);
    expect(beat2.action).toBe("terminal_hack");
    expect(beat2.frameIndex).toBe(7);

    // After 800ms finish beat -> back to idle_calm
    expect(brain.tick(3_000).action).toBe("idle_calm");
  });

  it("expires stale sessions after 45s of silence", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(makeActivity({ phase: "thinking" }), 1_000);
    expect(brain.tick(20_000).action).toBe("think_cloud");

    // After 45s silence -> session expires, transitions to idle/doze
    const after = brain.tick(47_000);
    expect(after.action).not.toBe("think_cloud");
  });

  it("transitions idle_calm (<30s) -> falling_asleep (single cycle) -> sleep (loop)", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    expect(brain.tick(5_000).action).toBe("idle_calm");
    expect(brain.tick(23_000).action).toBe("idle_calm");
    expect(["idle_calm", "idle_fish"]).toContain(brain.tick(29_500).action);

    // Passing 30s idle plays falling_asleep ONCE (8 frames at 3.6fps ~= 2222ms)
    const sleepEntryMs = 30_500;
    const fallingStart = brain.tick(sleepEntryMs);
    expect(fallingStart.action).toBe("falling_asleep");
    expect(fallingStart.clipId).toBe("falling_asleep");
    expect(fallingStart.frameIndex).toBe(0);

    const fallingMid = brain.tick(sleepEntryMs + 1_200);
    expect(fallingMid.action).toBe("falling_asleep");
    expect(fallingMid.clipId).toBe("falling_asleep");
    expect(fallingMid.frameIndex).toBeGreaterThan(0);

    // Once the single falling_asleep cycle finishes, seamlessly loops sleeping.png (frames 0..7)
    const sleeping1 = brain.tick(sleepEntryMs + 2_500);
    expect(sleeping1.action).toBe("sleep");
    expect(sleeping1.clipId).toBe("sleep");
    expect([0, 1, 2, 3, 4, 5, 6, 7]).toContain(sleeping1.frameIndex);

    // Never replays falling_asleep while remaining asleep
    const sleepingLater = brain.tick(sleepEntryMs + 120_000);
    expect(sleepingLater.action).toBe("sleep");
    expect(sleepingLater.clipId).toBe("sleep");

    // Demo sleep also plays one falling_asleep cycle, then looped sleep
    brain.onActivity(makeActivity({ phase: "demo_sleep", source: "demo" }), 200_000);
    expect(brain.tick(200_100).action).toBe("falling_asleep");
    expect(brain.tick(203_000).action).toBe("sleep");
  });

  it("switches slow/fast token transit based on TPS and motion level", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);
    brain.onActivity(makeActivity({ phase: "writing", outputTps: 28 }), 1_000);
    expect(brain.tick(1_050).action).toBe("token_slow");

    brain.onActivity(makeActivity({ phase: "writing", outputTps: 62 }), 2_000);
    expect(brain.tick(2_050).action).toBe("token_fast");

    // Lively lowers fast threshold to 35 tok/s
    brain.updateSettings({ ...DEFAULT_DESKTOP_PET_SETTINGS, motionLevel: "lively" });
    brain.onActivity(makeActivity({ phase: "writing", outputTps: 38 }), 3_000);
    expect(brain.tick(3_050).action).toBe("token_fast");
  });

  it("seeds milestones on cold start without celebrating, then celebrates only on upward crossing and resets at midnight", () => {
    const brain = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0);

    // Cold start already past 2M -> wears flower accessory, does NOT celebrate!
    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 2_500_000), 1_000);
    const f0 = brain.tick(1_100);
    expect(f0.action).toBe("idle_calm");
    expect(f0.accessory).toBe("flower");

    // Cross upward past 50M -> celebrates & equips red bow!
    brain.onTokenSnapshot(makeSnapshot("2026-12-02", 52_000_000), 5_000);
    const f1 = brain.tick(5_100);
    expect(f1.action).toBe("celebrate_milestone");
    expect(f1.accessory).toBe("bow");

    // Midnight rollover to next day with 0 tokens -> resets cleanly without celebrating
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
      makeActivity({ sessionId: "s2", appType: "codex", phase: "writing", outputTps: 40 }),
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
    // RNG returning 0.8 -> picks "right" when starting transit
    const brainRight = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0, () => 0.8);
    brainRight.onActivity(
      makeActivity({ phase: "writing", source: "session_tail", outputTps: 25 }),
      1_000,
    );
    const fStart = brainRight.tick(1_100);
    expect(fStart.action).toBe("token_slow");
    expect(fStart.facing).toBe("right");

    // Hitting right screen edge turns Miss Whale left
    brainRight.turnAwayFromEdge("right");
    expect(brainRight.tick(2_000).facing).toBe("left");

    // Hitting left screen edge turns Miss Whale right
    brainRight.turnAwayFromEdge("left");
    expect(brainRight.tick(3_000).facing).toBe("right");

    // After fixed DIRECT_MODE_TRANSIT_MS (6s), direct-mode walking ends cleanly
    expect(brainRight.tick(1_000 + DIRECT_MODE_TRANSIT_MS + 100).action).toBe(
      "idle_calm",
    );

    // RNG returning 0.2 -> picks "left" when starting transit
    const brainLeft = new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS, 0, () => 0.2);
    brainLeft.onActivity(
      makeActivity({ phase: "writing", source: "proxy", outputTps: 80 }),
      1_000,
    );
    const fProxy = brainLeft.tick(1_100);
    expect(fProxy.action).toBe("token_fast");
    expect(fProxy.facing).toBe("left");
    // Proxy transit does NOT expire at DIRECT_MODE_TRANSIT_MS (waits for stream done)
    expect(brainLeft.tick(1_000 + DIRECT_MODE_TRANSIT_MS + 500).action).toBe(
      "token_fast",
    );
  });
});
