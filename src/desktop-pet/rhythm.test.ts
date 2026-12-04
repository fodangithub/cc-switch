import { describe, expect, it } from "vitest";
import {
  ACTIVE_RHYTHM_PRESET,
  ANGER_FRAMES,
  boundedIntensity,
  CLIP_FRAMES,
  ReactionDirector,
} from "./rhythm";

const T0 = 10_000;
const ENTER = ACTIVE_RHYTHM_PRESET.enterMs;
const HOLD = ACTIVE_RHYTHM_PRESET.holdMinMs;
const EXIT = ACTIVE_RHYTHM_PRESET.exitMs;

describe("three-act 8-frame story", () => {
  it("maps 1-based frames 1-3 / 4-6 / 7-8 to indexes", () => {
    expect([...CLIP_FRAMES.enter]).toEqual([0, 1, 2]);
    expect([...CLIP_FRAMES.hold]).toEqual([3, 4, 5]);
    expect([...CLIP_FRAMES.exit]).toEqual([6, 7]);
    expect([...ANGER_FRAMES]).toEqual([3, 4, 5]);
  });

  it("plays frames 1-3 once during the enter act", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    const seen: number[] = [];
    for (let t = T0; t < T0 + ENTER; t += 50) {
      const frame = director.resolve(t);
      expect(frame?.phase).toBe("enter");
      if (frame) seen.push(frame.frameIndex);
    }
    expect(seen.every((i) => i >= 0 && i <= 2)).toBe(true);
    expect(seen).toContain(0);
    expect(seen).toContain(1);
    expect(seen).toContain(2);
  });

  it("loops frames 4-6 indefinitely while still held", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + ENTER);
    const frames: number[] = [];
    for (let t = T0 + ENTER; t <= T0 + ENTER + 3_000; t += 250) {
      const frame = director.resolve(t);
      expect(frame?.phase).toBe("hold");
      if (frame) frames.push(frame.frameIndex);
    }
    expect(new Set(frames).size).toBe(3);
    expect(frames.every((i) => ANGER_FRAMES.includes(i))).toBe(true);
  });

  it("a short drag released during enter goes straight back to normal", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + 100);
    director.endDrag(T0 + 100, "release");
    expect(director.resolve(T0 + 150)).toBeNull();
    expect(director.snapshot()).toBeNull();
  });

  it("re-starts the hold clock on release, then plays the 7-8 exit", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + 5_000);
    expect(director.resolve(T0 + 5_000)?.phase).toBe("hold");

    director.endDrag(T0 + 5_000, "release");
    const stillAngry = director.resolve(T0 + 5_000 + HOLD - 10);
    expect(stillAngry?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(stillAngry?.frameIndex);

    const exit = director.resolve(T0 + 5_000 + HOLD);
    expect(exit?.phase).toBe("exit");
    expect([6, 7]).toContain(exit?.frameIndex);
    expect(director.resolve(T0 + 5_000 + HOLD + EXIT)).toBeNull();
  });

  it("cancel drops the reaction immediately without the exit act", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + ENTER);
    director.endDrag(T0 + ENTER + 50, "cancel");
    expect(director.resolve(T0 + ENTER + 50)).toBeNull();
  });

  it("idle_fish plays all three acts on its own clock", () => {
    const director = new ReactionDirector();
    expect(director.trigger("idle_fish", T0, "normal")).toBe(true);
    expect(director.resolve(T0)?.action).toBe("idle_fish");
    expect(director.resolve(T0)?.phase).toBe("enter");
    const hold = director.resolve(T0 + ENTER + 10);
    expect(hold?.phase).toBe("hold");
    expect([...CLIP_FRAMES.hold]).toContain(hold?.frameIndex);
    const exit = director.resolve(T0 + ENTER + HOLD);
    expect(exit?.phase).toBe("exit");
    expect([6, 7]).toContain(exit?.frameIndex);
    expect(director.resolve(T0 + ENTER + HOLD + EXIT)).toBeNull();
  });

  it("never emits an angerMark layer", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + ENTER);
    const frame = director.resolve(T0 + ENTER + 300);
    expect(frame).toBeTruthy();
    expect("angerMark" in (frame ?? {})).toBe(false);
  });
});

describe("interruption policy", () => {
  it("rejects background events during a held drag so nothing resurfaces", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    expect(director.trigger("failover_alert", T0 + 100, "normal")).toBe(false);
    expect(director.trigger("celebrate_milestone", T0 + 150, "normal")).toBe(
      false,
    );
    director.resolve(T0 + ENTER);
    director.endDrag(T0 + ENTER, "release");
    expect(director.resolve(T0 + ENTER + 50)?.kind).toBe("drag");
    expect(director.snapshot()?.kind).toBe("drag");
  });

  it("lets a higher-priority user poke replace a lower-priority alert", () => {
    const director = new ReactionDirector();
    expect(director.trigger("failover_alert", T0, "normal")).toBe(true);
    expect(director.trigger("poked", T0 + 20, "normal")).toBe(true);
    expect(director.snapshot()?.kind).toBe("poked");
  });

  it("a low-priority idle_fish cannot replace a drag", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    expect(director.trigger("idle_fish", T0 + 100, "normal")).toBe(false);
    expect(director.snapshot()?.kind).toBe("drag");
  });

  it("extends same-kind bursts without restarting frame 1", () => {
    const director = new ReactionDirector();
    director.trigger("poked", T0, "normal");
    director.resolve(T0 + ENTER);
    const before = director.resolve(T0 + ENTER + 250);
    expect(director.trigger("poked", T0 + ENTER + 250, "normal")).toBe(true);
    const after = director.resolve(T0 + ENTER + 260);
    expect(before?.phase).toBe("hold");
    expect(after?.phase).toBe("hold");
    expect(ANGER_FRAMES).toContain(after?.frameIndex);
  });

  it("repeats of the same alert never restart the entry frame", () => {
    const director = new ReactionDirector();
    expect(director.trigger("failover_alert", T0, "normal")).toBe(true);
    director.resolve(T0 + 500);
    expect(director.trigger("failover_alert", T0 + 500, "normal")).toBe(true);
    const frame = director.resolve(T0 + 520);
    expect(frame?.kind).toBe("failover_alert");
    expect(frame?.frameIndex).toBeGreaterThan(0);
  });

  it("clearKind drops only the named low-priority act", () => {
    const director = new ReactionDirector();
    director.trigger("idle_fish", T0, "normal");
    director.clearKind("drag");
    expect(director.snapshot()?.kind).toBe("idle_fish");
    director.clearKind("idle_fish");
    expect(director.snapshot()).toBeNull();
  });

  it("clear() discards every pending beat", () => {
    const director = new ReactionDirector();
    director.beginDrag(T0, "normal");
    director.resolve(T0 + ENTER);
    director.clear();
    expect(director.resolve(T0 + ENTER + 100)).toBeNull();
    expect(director.getActivePriority(T0 + ENTER + 100)).toBe(0);
  });
});

describe("presets and motion levels", () => {
  it("4 FPS keeps every frame window above the render tick", () => {
    expect(ACTIVE_RHYTHM_PRESET.fps).toBe(4);
    expect(1000 / ACTIVE_RHYTHM_PRESET.fps).toBeGreaterThanOrEqual(85);
    expect(ACTIVE_RHYTHM_PRESET.minKeyFrameMs).toBeGreaterThanOrEqual(85);
    expect(ACTIVE_RHYTHM_PRESET.enterMs).toBe(750);
    expect(ACTIVE_RHYTHM_PRESET.holdMinMs).toBe(1500);
    expect(ACTIVE_RHYTHM_PRESET.exitMs).toBe(500);
  });

  it("bounds intensity by motion level and recent repetition", () => {
    expect(boundedIntensity("calm", 0)).toBeGreaterThanOrEqual(0.5);
    expect(boundedIntensity("lively", 0)).toBeGreaterThan(
      boundedIntensity("calm", 0),
    );
    expect(boundedIntensity("lively", 20)).toBeLessThan(
      boundedIntensity("lively", 0),
    );
    expect(boundedIntensity("lively", 20)).toBeGreaterThanOrEqual(0.5);
    expect(boundedIntensity("lively", 0)).toBeLessThanOrEqual(1.3);
  });

  it("shares frame timing across motion levels, changing only intensity", () => {
    const calm = new ReactionDirector();
    const lively = new ReactionDirector();
    calm.beginDrag(T0, "calm");
    lively.beginDrag(T0, "lively");
    calm.resolve(T0 + ENTER);
    lively.resolve(T0 + ENTER);
    const a = calm.resolve(T0 + ENTER + 300);
    const b = lively.resolve(T0 + ENTER + 300);
    expect(a?.frameIndex).toBe(b?.frameIndex);
    expect(a?.phase).toBe(b?.phase);
    expect(b?.intensity ?? 0).toBeGreaterThan(a?.intensity ?? 0);
  });
});
