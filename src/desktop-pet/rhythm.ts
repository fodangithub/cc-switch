import presetJson from "./rhythm-presets.json";
import type { PetAction, PetClipId, PetMotionLevel, PetPill } from "./types";

export type ReactionKind =
  | "drag"
  | "idle_fish"
  | "patted"
  | "poked"
  | "failover_alert"
  | "celebrate_milestone"
  | "budget_hot";

/** Three-act story: enter (frames 1-3) -> hold (4-6) -> exit (7-8). */
export type ReactionPhase = "enter" | "hold" | "exit";
export type ReactionEmotion = "anger" | "happy" | "alert" | "calm";

export interface MotionRhythmStyle {
  secondaryAmplitude: number;
  sparkle: boolean;
  intensity: number;
}

export interface RhythmPreset {
  /** Shared fps for every act of the 8-frame clips. Motion levels never change it. */
  fps: number;
  enterMs: number;
  holdMinMs: number;
  exitMs: number;
  minKeyFrameMs: number;
  pokeEnterMs: number;
  pokeHoldMs: number;
  patFps: number;
  patTailHoldMs: number;
  motion: Record<PetMotionLevel, MotionRhythmStyle>;
}

interface RhythmPresetFile {
  activePreset: string;
  presets: Record<string, RhythmPreset>;
}

const rhythmFile = presetJson as RhythmPresetFile;
export const ACTIVE_RHYTHM_PRESET: RhythmPreset =
  rhythmFile.presets[rhythmFile.activePreset] ??
  rhythmFile.presets.conservative;

/** User framing is 1-based: 1-3 enter, 4-6 loop, 7-8 leave. These are indexes. */
export const CLIP_FRAMES = {
  enter: [0, 1, 2],
  hold: [3, 4, 5],
  exit: [6, 7],
} as const;

export const ANGER_FRAMES: readonly number[] = CLIP_FRAMES.hold;

export interface ReactionFrame {
  kind: ReactionKind;
  action: PetAction;
  clipId: PetClipId;
  frameIndex: number;
  fps: number;
  phase: ReactionPhase;
  priority: number;
  intensity: number;
  emotion: ReactionEmotion;
  bobPx: number;
  settlePx: number;
  sparkle: boolean;
  pill: PetPill | null;
}

interface ReactionSegment {
  frames: readonly number[];
  fps: number;
  durationMs: number;
  loop: boolean;
}

interface ReactionPlan {
  kind: ReactionKind;
  action: PetAction;
  clipId: PetClipId;
  priority: number;
  emotion: ReactionEmotion;
  holdMinMs: number;
  intensity: number;
  secondaryAmplitude: number;
  sparkle: boolean;
  pill: PetPill | null;
  segments: Partial<Record<ReactionPhase, ReactionSegment>>;
}

interface ActiveReaction {
  plan: ReactionPlan;
  generation: number;
  phase: ReactionPhase;
  phaseStartedAtMs: number;
  phaseEndsAtMs: number;
  /** Absolute time the hold act is allowed to end. */
  holdUntilMs: number;
  dragHeld: boolean;
}

interface TriggerOptions {
  durationMs?: number;
  pill?: PetPill | null;
  /** Calm motion level: keep the semantic feedback but do not jump to a new pose. */
  quiet?: boolean;
}

export interface ReactionSnapshot {
  kind: ReactionKind;
  phase: ReactionPhase;
  priority: number;
  intensity: number;
}

const PHASE_ORDER: readonly ReactionPhase[] = ["enter", "hold", "exit"];
const PRIORITY: Record<ReactionKind, number> = {
  drag: 100,
  patted: 95,
  poked: 94,
  budget_hot: 70,
  failover_alert: 60,
  celebrate_milestone: 50,
  idle_fish: 5,
};
const EMOTION: Record<ReactionKind, ReactionEmotion> = {
  drag: "anger",
  idle_fish: "calm",
  poked: "anger",
  patted: "happy",
  celebrate_milestone: "happy",
  failover_alert: "alert",
  budget_hot: "alert",
};
const ACTION: Record<ReactionKind, PetAction> = {
  drag: "held_drag",
  idle_fish: "idle_fish",
  patted: "patted",
  poked: "poked",
  failover_alert: "failover_alert",
  celebrate_milestone: "celebrate_milestone",
  budget_hot: "budget_hot",
};
const CLIP: Record<ReactionKind, PetClipId> = {
  drag: "held_drag",
  idle_fish: "idle_fish",
  poked: "held_drag",
  patted: "patted",
  failover_alert: "failover_alert",
  celebrate_milestone: "celebrate_milestone",
  budget_hot: "failover_alert",
};

const clamp = (value: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, value));

function phasesOf(plan: ReactionPlan): ReactionPhase[] {
  return PHASE_ORDER.filter(
    (phase) => (plan.segments[phase]?.durationMs ?? 0) > 0,
  );
}

function makeSegment(
  frames: readonly number[],
  fps: number,
  minDurationMs: number,
  loop = false,
): ReactionSegment {
  const frameMs = 1000 / Math.max(0.5, fps);
  return {
    frames,
    fps: Math.max(0.5, fps),
    durationMs: Math.max(minDurationMs, frames.length * frameMs),
    loop,
  };
}

/** Deterministic bounded intensity; AI may propose presets, but cannot exceed these bounds. */
export function boundedIntensity(
  level: PetMotionLevel,
  repeatedRecentCount: number,
): number {
  const base = ACTIVE_RHYTHM_PRESET.motion[level]?.intensity ?? 1;
  const fatigue = Math.max(0.55, 1 - repeatedRecentCount * 0.18);
  return clamp(base * fatigue, 0.5, 1.3);
}

/**
 * One reaction at a time, played as a three-act 8-frame story.
 *
 * - enter: frames 1-3 (indexes 0-2), one-shot.
 * - hold:  frames 4-6 (indexes 3-5), looping. While dragging it loops forever;
 *   releasing re-starts the minimum hold clock so the anger stays readable.
 * - exit:  frames 7-8 (indexes 6-7), one-shot, then back to the base layer.
 *
 * A short drag released during `enter` never reaches the anger act and goes
 * straight back to normal without playing the exit frames.
 */
export class ReactionDirector {
  private active: ActiveReaction | null = null;
  private generation = 0;
  private recent = new Map<ReactionKind, number[]>();

  public getActivePriority(nowMs = Date.now()): number {
    this.pruneRecent(nowMs);
    return this.active?.plan.priority ?? 0;
  }

  public snapshot(): ReactionSnapshot | null {
    const active = this.active;
    if (!active) return null;
    return {
      kind: active.plan.kind,
      phase: active.phase,
      priority: active.plan.priority,
      intensity: active.plan.intensity,
    };
  }

  /** Discard every pending beat (demo sleep, settings reset, window blur). */
  public clear(): void {
    this.active = null;
  }

  /** Low-priority background acts are dropped without playing their exit. */
  public clearKind(kind: ReactionKind): void {
    if (this.active?.plan.kind === kind) this.active = null;
  }

  public beginDrag(nowMs: number, level: PetMotionLevel): void {
    this.pruneRecent(nowMs);
    if (this.active?.plan.kind === "drag" && this.active.dragHeld) {
      return;
    }
    // Direct user input invalidates older reactions, including idle_fish.
    // Nothing may resurface with leftover milliseconds after release.
    this.active = null;
    const plan = this.makePlan("drag", level);
    this.active = this.createActive(plan, nowMs, true);
    this.remember("drag", nowMs);
  }

  public endDrag(nowMs: number, reason: "release" | "cancel"): void {
    const active = this.active;
    if (!active || active.plan.kind !== "drag") return;
    active.dragHeld = false;

    if (reason === "cancel" || active.phase === "enter") {
      // Cancelled input, or a short drag that never reached the anger act:
      // go straight back to normal without the 7-8 exit.
      this.active = null;
      return;
    }
    if (active.phase === "hold") {
      // Re-start the readable hold from the release, not from hold entry.
      active.holdUntilMs = nowMs + active.plan.holdMinMs;
      active.phaseEndsAtMs = active.holdUntilMs;
    }
  }

  public trigger(
    kind: Exclude<ReactionKind, "drag">,
    nowMs: number,
    level: PetMotionLevel,
    options: TriggerOptions = {},
  ): boolean {
    this.pruneRecent(nowMs);
    const active = this.active;
    if (active?.dragHeld) return false;

    const priority = PRIORITY[kind];
    if (active && active.plan.kind === kind && active.phase !== "exit") {
      // Same-kind bursts extend the hold instead of restarting frame 1.
      // The enter act is never extended: that would delay the emotion itself.
      if (active.phase === "hold") {
        active.holdUntilMs = Math.max(active.holdUntilMs, nowMs + 180);
        active.phaseEndsAtMs = active.holdUntilMs;
      }
      this.remember(kind, nowMs);
      return true;
    }
    if (active && active.plan.priority >= priority) return false;

    const plan = this.makePlan(kind, level, options);
    this.active = this.createActive(plan, nowMs, false);
    this.remember(kind, nowMs);
    return true;
  }

  public resolve(nowMs: number): ReactionFrame | null {
    const active = this.active;
    if (!active) return null;
    this.advance(active, nowMs);
    const current = this.active;
    if (!current) return null;

    const segment = current.plan.segments[current.phase];
    if (!segment) {
      this.active = null;
      return null;
    }
    const elapsed = Math.max(0, nowMs - current.phaseStartedAtMs);
    const step = Math.floor((elapsed / 1000) * segment.fps);
    const frameIndex = segment.loop
      ? segment.frames[step % segment.frames.length]
      : segment.frames[Math.min(step, segment.frames.length - 1)];
    const bob = Math.sin(elapsed / 180) * current.plan.secondaryAmplitude;
    const progress = clamp(elapsed / Math.max(1, segment.durationMs), 0, 1);
    const settle =
      current.phase === "exit" ? Math.sin(progress * Math.PI) * 3 : 0;
    const sparkle =
      current.plan.sparkle &&
      current.phase === "enter" &&
      current.plan.intensity > 0.6;

    return {
      kind: current.plan.kind,
      action: current.plan.action,
      clipId: current.plan.clipId,
      frameIndex,
      fps: segment.fps,
      phase: current.phase,
      priority: current.plan.priority,
      intensity: current.plan.intensity,
      emotion: current.plan.emotion,
      bobPx: Math.round(bob * current.plan.intensity),
      settlePx: Math.round(settle * current.plan.intensity),
      sparkle,
      pill: current.plan.pill,
    };
  }

  private makePlan(
    kind: ReactionKind,
    level: PetMotionLevel,
    options: TriggerOptions = {},
  ): ReactionPlan {
    const p = ACTIVE_RHYTHM_PRESET;
    const style = p.motion[level] ?? p.motion.normal;
    const recent = this.recent.get(kind)?.length ?? 0;
    const quiet = options.quiet === true;
    const intensity = quiet ? 0 : boundedIntensity(level, recent);
    const segments: ReactionPlan["segments"] = {};
    const threeAct =
      kind === "drag" || kind === "idle_fish" || kind === "poked";

    if (quiet) {
      // Semantic feedback stays readable, but the body keeps its idle pose.
      segments.enter = makeSegment([0], 3, options.durationMs ?? 1400);
    } else if (threeAct) {
      const enterMs = kind === "poked" ? p.pokeEnterMs : p.enterMs;
      const holdMs = kind === "poked" ? p.pokeHoldMs : p.holdMinMs;
      segments.enter = makeSegment(CLIP_FRAMES.enter, p.fps, enterMs);
      segments.hold = makeSegment(CLIP_FRAMES.hold, p.fps, holdMs, true);
      segments.exit = makeSegment(CLIP_FRAMES.exit, p.fps, p.exitMs);
    } else if (kind === "patted") {
      segments.enter = makeSegment(
        [0, 1, 2, 3, 4, 5, 6, 7],
        p.patFps,
        p.patTailHoldMs,
      );
      segments.exit = makeSegment([7], p.patFps, p.minKeyFrameMs);
    } else if (kind === "failover_alert") {
      segments.enter = makeSegment(
        [0, 1, 2, 3, 4, 5, 6, 7],
        p.fps,
        options.durationMs ?? 1400,
      );
      segments.exit = makeSegment([7], p.fps, p.minKeyFrameMs);
    } else if (kind === "celebrate_milestone") {
      segments.enter = makeSegment(
        [0, 1, 2, 3, 4, 5, 6, 7],
        p.fps,
        options.durationMs ?? 1200,
      );
      segments.exit = makeSegment([7], p.fps, p.minKeyFrameMs);
    } else {
      segments.enter = makeSegment(
        [2, 3, 4, 5],
        p.fps,
        options.durationMs ?? 2400,
      );
      segments.exit = makeSegment([5], p.fps, p.minKeyFrameMs);
    }

    return {
      kind,
      action: quiet ? "idle_calm" : ACTION[kind],
      clipId: quiet ? "idle_calm" : CLIP[kind],
      priority: PRIORITY[kind],
      emotion: EMOTION[kind],
      holdMinMs: kind === "poked" ? p.pokeHoldMs : p.holdMinMs,
      intensity,
      secondaryAmplitude: quiet ? 0 : style.secondaryAmplitude,
      sparkle:
        !quiet &&
        style.sparkle &&
        (kind === "patted" || kind === "celebrate_milestone"),
      pill: options.pill ?? null,
      segments,
    };
  }

  private createActive(
    plan: ReactionPlan,
    nowMs: number,
    dragHeld: boolean,
  ): ActiveReaction {
    const phase = phasesOf(plan)[0] ?? "enter";
    const active: ActiveReaction = {
      plan,
      generation: ++this.generation,
      phase,
      phaseStartedAtMs: nowMs,
      phaseEndsAtMs: nowMs,
      holdUntilMs: nowMs,
      dragHeld,
    };
    this.setPhase(active, phase, nowMs);
    return active;
  }

  private setPhase(
    active: ActiveReaction,
    phase: ReactionPhase,
    nowMs: number,
  ): void {
    const segment = active.plan.segments[phase];
    if (!segment) return;
    active.phase = phase;
    active.phaseStartedAtMs = nowMs;
    active.phaseEndsAtMs = nowMs + segment.durationMs;
    if (phase === "hold") {
      active.holdUntilMs = Math.max(
        active.holdUntilMs,
        nowMs + active.plan.holdMinMs,
      );
      active.phaseEndsAtMs = active.holdUntilMs;
      if (active.dragHeld) active.phaseEndsAtMs = Infinity;
    }
  }

  private advance(active: ActiveReaction, nowMs: number): void {
    const order = phasesOf(active.plan);
    let guard = 0;
    while (nowMs >= active.phaseEndsAtMs && guard < 8) {
      guard += 1;
      if (active.phase === "hold") {
        if (active.dragHeld) {
          active.phaseEndsAtMs = Infinity;
          return;
        }
        if (nowMs < active.holdUntilMs) {
          active.phaseEndsAtMs = active.holdUntilMs;
          return;
        }
      }
      const index = order.indexOf(active.phase);
      const next = order[index + 1];
      if (!next) {
        if (this.active?.generation === active.generation) this.active = null;
        return;
      }
      this.setPhase(active, next, active.phaseEndsAtMs);
    }
    if (active.phase === "hold" && active.dragHeld) {
      active.phaseEndsAtMs = Infinity;
    }
  }

  private remember(kind: ReactionKind, nowMs: number): void {
    const list = this.recent.get(kind) ?? [];
    list.push(nowMs);
    this.recent.set(kind, list);
  }

  private pruneRecent(nowMs: number): void {
    for (const [kind, list] of this.recent) {
      const recent = list.filter((at) => nowMs - at <= 8000);
      if (recent.length) this.recent.set(kind, recent);
      else this.recent.delete(kind);
    }
  }
}
