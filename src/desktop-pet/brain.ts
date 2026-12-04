import { classifyTool, formatToolPillLabel, getActionIcon } from "./toolMap";
import manifestJson from "@/assets/desktop-pet/miss-whale/manifest.json";
import { ReactionDirector } from "./rhythm";
import { petTelemetry } from "./telemetry";
import type {
  ActiveSessionSummary,
  DesktopPetSettings,
  MilestoneAccessory,
  PetAction,
  PetActivityEvent,
  PetClipId,
  PetFailoverEvent,
  PetMotionLevel,
  PetPill,
  PetReactionLayer,
  PetSpriteManifest,
  PetTokenSnapshot,
} from "./types";

const ACTIVE_MANIFEST = manifestJson as PetSpriteManifest;

function clipMeta(action: PetAction) {
  return ACTIVE_MANIFEST.clips[clipForAction(action)];
}

function loopFramesForAction(action: PetAction): number[] {
  const meta = clipMeta(action);
  if (action === "doze") {
    return meta?.dozeFrames ?? [0, 1];
  }
  if (action === "budget_hot") {
    return meta?.budgetFrames ?? [1, 2];
  }
  if (meta?.loopFrames?.length) {
    return meta.loopFrames;
  }
  return [0, 1, 2, 3];
}

function finishFramesForAction(action: PetAction): number[] | null {
  const meta = clipMeta(action);
  if (meta?.finishFrames?.length) return meta.finishFrames;
  if (typeof meta?.finishFrame === "number") return [meta.finishFrame];
  return null;
}

export interface MilestoneStage {
  stage: number;
  threshold: number;
  label: string;
  accessory: MilestoneAccessory;
  major: boolean;
}

export const MILESTONE_STAGES: readonly MilestoneStage[] = [
  { stage: 0, threshold: 0, label: "0", accessory: "none", major: false },
  {
    stage: 1,
    threshold: 100_000,
    label: "100K",
    accessory: "star",
    major: true,
  },
  {
    stage: 2,
    threshold: 500_000,
    label: "500K",
    accessory: "star",
    major: false,
  },
  {
    stage: 3,
    threshold: 2_000_000,
    label: "2M",
    accessory: "flower",
    major: true,
  },
  {
    stage: 4,
    threshold: 10_000_000,
    label: "10M",
    accessory: "flower",
    major: false,
  },
  {
    stage: 5,
    threshold: 50_000_000,
    label: "50M",
    accessory: "bow",
    major: true,
  },
  {
    stage: 6,
    threshold: 200_000_000,
    label: "200M",
    accessory: "bow",
    major: false,
  },
  {
    stage: 7,
    threshold: 1_000_000_000,
    label: "1B",
    accessory: "crown",
    major: true,
  },
];

export function resolveMilestoneStage(totalTokens: number): MilestoneStage {
  let matched = MILESTONE_STAGES[0];
  for (const s of MILESTONE_STAGES) {
    if (totalTokens >= s.threshold) {
      matched = s;
    } else {
      break;
    }
  }
  return matched;
}

export function getNextMilestone(
  totalTokens: number,
): { remaining: number; label: string; progress: number } | null {
  const current = resolveMilestoneStage(totalTokens);
  const next = MILESTONE_STAGES[current.stage + 1];
  if (!next) return null;
  const span = Math.max(1, next.threshold - current.threshold);
  const progress = Math.min(
    1,
    Math.max(0, (totalTokens - current.threshold) / span),
  );
  return {
    remaining: Math.max(0, next.threshold - totalTokens),
    label: next.label,
    progress,
  };
}

export interface PetVisualFrame {
  action: PetAction;
  clipId: PetClipId;
  frameIndex: number;
  fps: number;
  /** Horizontal facing direction during walking/running transit ("left" = native sprite facing). */
  facing: "left" | "right";
  accessory: MilestoneAccessory;
  /** Companion orb app types (up to 3) when > 1 session is active concurrently. */
  companionApps: string[];
  /** Auto-fading pill (tool name, milestone toast, failover/budget alert). */
  pill: PetPill | null;
  /**
   * Optional reaction layer. The base clip keeps advancing underneath, so the
   * animation phase is never reset when an emotion finishes.
   */
  reaction?: PetReactionLayer | null;
}

interface SessionState {
  sessionId: string;
  appType: string;
  action: PetAction;
  toolName?: string;
  outputTps?: number;
  updatedAtMs: number;
  /** Fixed auto-expiration for direct-mode / demo transit so walking lasts a clean bounded period. */
  expiresAtMs?: number;
}

interface QueuedToolAction {
  action: PetAction;
  toolName: string;
  appType: string;
  sessionId: string;
  enqueuedAtMs: number;
}

interface FinishBeat {
  action: PetAction;
  clipId: PetClipId;
  frames: number[];
  startedAtMs: number;
  expiresAtMs: number;
  toolName?: string;
}

const STALE_SESSION_MS = 45_000;
/** Direct-mode (session tailer) and sandbox transit walks for a fixed 6-second stroll. */
export const DIRECT_MODE_TRANSIT_MS = 6_000;
const SLEEP_AFTER_MS = 30_000;
const IDLE_FISH_INTERVAL_MS = 24_000;
const MAX_QUEUED_TOOLS = 2;

const TOOL_ACTIONS = new Set<PetAction>([
  "web_computer",
  "read_book",
  "terminal_hack",
  "craft_edit",
  "summon_subagent",
]);

function actionPriority(action: PetAction): number {
  if (TOOL_ACTIONS.has(action)) return 3;
  if (action === "token_fast" || action === "token_slow") return 2;
  if (action === "think_cloud") return 1;
  return 0;
}

function minHoldMsForMotion(level: PetMotionLevel): number {
  switch (level) {
    case "calm":
      return 3200;
    case "lively":
      return 1900;
    default:
      return 2500;
  }
}

function fastTpsThreshold(level: PetMotionLevel): number {
  switch (level) {
    case "calm":
      return 65;
    case "lively":
      return 35;
    default:
      return 50;
  }
}

export function fpsMultiplierForMotion(level: PetMotionLevel): number {
  switch (level) {
    case "calm":
      return 0.7;
    case "lively":
      return 1.25;
    default:
      return 1.0;
  }
}

function clipForAction(action: PetAction): PetClipId {
  switch (action) {
    case "doze":
    case "falling_asleep":
      return "falling_asleep";
    case "sleep":
      return "sleep";
    case "budget_hot":
      return "failover_alert";
    case "poked":
      return "held_drag";
    default:
      return action;
  }
}

function finishHoldMsForAction(action: PetAction): number | null {
  switch (action) {
    case "read_book":
    case "web_computer":
    case "craft_edit":
      return 700;
    case "terminal_hack":
      return 800;
    case "think_cloud":
      return 600;
    default:
      return null;
  }
}

function baseFpsForAction(action: PetAction): number {
  const meta = clipMeta(action);
  if (meta && typeof meta.fps === "number" && meta.fps > 0) {
    return meta.fps;
  }
  switch (action) {
    case "idle_calm":
      return 2.8;
    case "idle_fish":
      return 4.0;
    case "doze":
      return 2.0;
    case "falling_asleep":
      return 3.6;
    case "sleep":
      return 3.0;
    case "token_slow":
      return 4.5;
    case "token_fast":
      return 7.0;
    case "read_book":
    case "web_computer":
    case "craft_edit":
    case "failover_alert":
    case "budget_hot":
      return 4.5;
    case "terminal_hack":
    case "celebrate_milestone":
    case "held_drag":
      return 5.5;
    case "think_cloud":
      return 3.0;
    case "summon_subagent":
    case "patted":
      return 5.0;
    case "poked":
      return 4.0;
  }
}

/**
 * Pure deterministic Desktop Pet state machine.
 * Handles tool priority, 2.5s minimum hold, bounded burst queue (max 2),
 * frame [3] finish beats, stale session expiry (45s), idle -> fish -> doze -> sleep,
 * TPS-driven slow/fast transit, milestone cold-start guard & midnight rollover,
 * daily token budget alert, and interactive drag/pat/poke states.
 */
export class PetBrain {
  private settings: DesktopPetSettings;
  private sessions = new Map<string, SessionState>();
  private externalActiveSessions: ActiveSessionSummary[] = [];

  private activeTool: {
    action: PetAction;
    toolName: string;
    startedAtMs: number;
    holdUntilMs: number;
    sessionId: string;
  } | null = null;
  private toolQueue: QueuedToolAction[] = [];

  private activeThinkingStartedAtMs: number | null = null;
  private finishBeat: FinishBeat | null = null;
  private readonly director = new ReactionDirector();
  private lastTelemetryKey = "";

  private lastActivityAtMs: number;
  private nextIdleFishAtMs: number;
  private forcedSleepUntilMs: number | null = null;
  private sleepTransitionStartedAtMs: number | null = null;

  private tokenDayKey: string | null = null;
  private lastKnownTokens: number | null = null;
  private currentStage = 0;
  private budgetAlertDayKey: string | null = null;

  private activeActionStartedAtMs: number;
  private lastReportedAction: PetAction = "idle_calm";
  private walkDirection: "left" | "right" = "left";
  private wasInTransit = false;
  private rng: () => number;

  constructor(
    settings: DesktopPetSettings,
    nowMs = Date.now(),
    rng: () => number = Math.random,
  ) {
    this.settings = { ...settings };
    this.lastActivityAtMs = nowMs;
    this.activeActionStartedAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
    this.rng = rng;
  }

  /** Flip Miss Whale's walking direction when she reaches the left or right edge of the screen. */
  public turnAwayFromEdge(edge: "left" | "right"): void {
    this.walkDirection = edge === "left" ? "right" : "left";
  }

  public getWalkDirection(): "left" | "right" {
    return this.walkDirection;
  }

  public updateSettings(settings: DesktopPetSettings): void {
    this.settings = { ...settings };
  }

  public setDragging(dragging: boolean, nowMs = Date.now()): void {
    if (dragging) {
      this.forcedSleepUntilMs = null;
      this.sleepTransitionStartedAtMs = null;
      this.lastActivityAtMs = nowMs;
      this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
      this.director.clearKind("idle_fish");
      // Direct user input invalidates any older, lower-priority beat. It must
      // never resurface with only its leftover milliseconds after release.
      this.director.beginDrag(nowMs, this.settings.motionLevel);
      petTelemetry.record("drag_threshold", {
        atMs: nowMs,
        motionLevel: this.settings.motionLevel,
      });
      return;
    }

    // P0-7: releasing is an activity too. Without this, a >24s drag falls
    // straight into idle_fish / doze / sleep on the very next tick.
    this.lastActivityAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
    this.director.endDrag(nowMs, "release");
    petTelemetry.record("pointer_up", { atMs: nowMs, reason: "release" });
  }

  /** pointercancel / window blur: end the input and go straight back to normal. */
  public cancelDrag(nowMs = Date.now()): void {
    this.lastActivityAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
    this.director.endDrag(nowMs, "cancel");
    petTelemetry.record("pointer_up", { atMs: nowMs, reason: "cancel" });
  }

  public triggerPat(nowMs = Date.now()): void {
    this.forcedSleepUntilMs = null;
    this.sleepTransitionStartedAtMs = null;
    this.lastActivityAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
    this.director.trigger("patted", nowMs, this.settings.motionLevel);
    petTelemetry.record("reaction", { atMs: nowMs, kind: "patted" });
  }

  public triggerPoke(nowMs = Date.now()): void {
    this.forcedSleepUntilMs = null;
    this.sleepTransitionStartedAtMs = null;
    this.lastActivityAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
    this.director.trigger("poked", nowMs, this.settings.motionLevel);
    petTelemetry.record("reaction", { atMs: nowMs, kind: "poked" });
  }

  public onFailover(event: PetFailoverEvent, nowMs = Date.now()): void {
    this.forcedSleepUntilMs = null;
    this.sleepTransitionStartedAtMs = null;
    this.lastActivityAtMs = nowMs;
    const text =
      event.reason === "rate_limit"
        ? "429 Rate limit"
        : event.providerName
          ? `Failover → ${event.providerName}`
          : "Failover!";
    const pill: PetPill | null = this.settings.quietMode
      ? null
      : { kind: "alert", icon: "💧", text };
    this.director.trigger("failover_alert", nowMs, this.settings.motionLevel, {
      durationMs: 1400,
      pill,
    });
    petTelemetry.record("reaction", { atMs: nowMs, kind: "failover_alert" });
  }

  public onTokenSnapshot(snapshot: PetTokenSnapshot, nowMs = Date.now()): void {
    const newStage = resolveMilestoneStage(snapshot.totalTokens);

    // Cold-start seeding: record current tokens/stage WITHOUT celebrating already-passed milestones
    if (this.tokenDayKey === null || this.lastKnownTokens === null) {
      this.tokenDayKey = snapshot.dayKey;
      this.lastKnownTokens = snapshot.totalTokens;
      this.currentStage = newStage.stage;
      return;
    }

    // Midnight rollover: cleanly reset stage & budget alert for the new local day
    if (snapshot.dayKey !== this.tokenDayKey) {
      this.tokenDayKey = snapshot.dayKey;
      this.lastKnownTokens = snapshot.totalTokens;
      this.currentStage = newStage.stage;
      this.budgetAlertDayKey = null;
      return;
    }

    const prevStage = this.currentStage;
    this.lastKnownTokens = snapshot.totalTokens;
    this.currentStage = newStage.stage;

    // Celebrate ONLY when crossing upward into a higher milestone while running
    if (this.settings.showMilestones && newStage.stage > prevStage) {
      this.lastActivityAtMs = nowMs;
      const isCalm = this.settings.motionLevel === "calm";
      const pill: PetPill | null = this.settings.quietMode
        ? null
        : {
            kind: "milestone",
            icon: "🎉",
            text: `${newStage.label} tokens today!`,
          };
      if (pill || !isCalm) {
        this.director.trigger(
          "celebrate_milestone",
          nowMs,
          this.settings.motionLevel,
          {
            durationMs: isCalm ? 1400 : newStage.major ? 2200 : 1200,
            pill,
            quiet: isCalm,
          },
        );
      }
      petTelemetry.record("reaction", {
        atMs: nowMs,
        kind: "celebrate_milestone",
      });
    }

    // Optional daily token budget alert (fires at most once per day)
    const budget = this.settings.dailyTokenBudget;
    if (
      budget &&
      budget > 0 &&
      snapshot.totalTokens >= budget &&
      this.budgetAlertDayKey !== snapshot.dayKey
    ) {
      this.budgetAlertDayKey = snapshot.dayKey;
      this.director.trigger("budget_hot", nowMs, this.settings.motionLevel, {
        durationMs: 2400,
        pill: this.settings.quietMode
          ? null
          : { kind: "alert", icon: "💧", text: "Daily token budget reached" },
      });
      petTelemetry.record("reaction", { atMs: nowMs, kind: "budget_hot" });
    }
  }

  public onActivity(event: PetActivityEvent, nowMs = Date.now()): void {
    const isDemo = event.source === "demo";
    if (!this.settings.reactToTools && !isDemo) {
      return;
    }

    // Demo-only special triggers from Settings Sandbox
    if (event.phase === "demo_idle_fish") {
      this.forcedSleepUntilMs = null;
      this.sleepTransitionStartedAtMs = null;
      this.sessions.clear();
      this.activeTool = null;
      this.toolQueue = [];
      this.director.clear();
      this.director.trigger("idle_fish", nowMs, this.settings.motionLevel);
      this.lastActivityAtMs = nowMs;
      return;
    }
    if (event.phase === "demo_sleep") {
      this.sessions.clear();
      this.activeTool = null;
      this.toolQueue = [];
      this.director.clear();
      this.forcedSleepUntilMs = nowMs + 10_000;
      this.sleepTransitionStartedAtMs = nowMs;
      this.lastActivityAtMs = nowMs - SLEEP_AFTER_MS - 1_000;
      return;
    }
    if (event.phase === "demo_pat") {
      this.triggerPat(nowMs);
      return;
    }
    if (event.phase === "demo_celebrate") {
      this.forcedSleepUntilMs = null;
      this.sleepTransitionStartedAtMs = null;
      this.lastActivityAtMs = nowMs;
      this.director.trigger(
        "celebrate_milestone",
        nowMs,
        this.settings.motionLevel,
        {
          durationMs: 2200,
          pill: this.settings.quietMode
            ? null
            : {
                kind: "milestone",
                icon: "🎉",
                text: "Milestone Unlocked!",
              },
        },
      );
      return;
    }

    this.forcedSleepUntilMs = null;
    this.sleepTransitionStartedAtMs = null;
    this.director.clearKind("idle_fish");
    this.lastActivityAtMs = nowMs;
    this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;

    if (event.activeSessions) {
      this.externalActiveSessions = event.activeSessions;
    }

    const key = `${event.appType}:${event.sessionId}`;

    if (event.phase === "done" || event.phase === "error") {
      const prev = this.sessions.get(key);
      this.sessions.delete(key);

      // If this session was driving the active tool, emit its crisp finish beat!
      if (this.activeTool && this.activeTool.sessionId === key) {
        const hold = finishHoldMsForAction(this.activeTool.action);
        const fFrames = finishFramesForAction(this.activeTool.action);
        if (hold && fFrames) {
          this.finishBeat = {
            action: this.activeTool.action,
            clipId: clipForAction(this.activeTool.action),
            frames: fFrames,
            startedAtMs: nowMs,
            expiresAtMs: nowMs + hold,
            toolName: this.activeTool.toolName,
          };
        }
        this.activeTool = null;
      } else if (prev?.action === "think_cloud") {
        // Eureka lightbulb flash!
        this.finishBeat = {
          action: "think_cloud",
          clipId: "think_cloud",
          frames: finishFramesForAction("think_cloud") ?? [3],
          startedAtMs: nowMs,
          expiresAtMs: nowMs + 600,
        };
      }
      return;
    }

    if (event.phase === "tool_use") {
      const toolName = event.toolName || "Tool";
      const mapped = classifyTool(toolName);

      // Transitioning out of thinking -> flash eureka lightbulb briefly if no active tool yet
      if (this.activeThinkingStartedAtMs !== null && !this.activeTool) {
        this.activeThinkingStartedAtMs = null;
      }

      this.sessions.set(key, {
        sessionId: event.sessionId,
        appType: event.appType,
        action: mapped,
        toolName,
        outputTps: event.outputTps,
        updatedAtMs: nowMs,
      });

      const minHold = minHoldMsForMotion(this.settings.motionLevel);
      if (!this.activeTool || isDemo) {
        this.activeTool = {
          action: mapped,
          toolName,
          startedAtMs: nowMs,
          holdUntilMs: nowMs + minHold,
          sessionId: key,
        };
        if (isDemo) {
          this.toolQueue = [];
        }
      } else if (nowMs >= this.activeTool.holdUntilMs) {
        // Hold expired -> play finish beat for old tool if different, then switch
        this.activeTool = {
          action: mapped,
          toolName,
          startedAtMs: nowMs,
          holdUntilMs: nowMs + minHold,
          sessionId: key,
        };
      } else {
        // Still within minimum hold -> enqueue (bounded to MAX_QUEUED_TOOLS = 2, dropping oldest)
        this.toolQueue.push({
          action: mapped,
          toolName,
          appType: event.appType,
          sessionId: key,
          enqueuedAtMs: nowMs,
        });
        while (this.toolQueue.length > MAX_QUEUED_TOOLS) {
          this.toolQueue.shift();
        }
      }
      return;
    }

    if (event.phase === "thinking") {
      this.activeThinkingStartedAtMs = nowMs;
      this.sessions.set(key, {
        sessionId: event.sessionId,
        appType: event.appType,
        action: "think_cloud",
        updatedAtMs: nowMs,
      });
      if (isDemo) {
        this.activeTool = null;
        this.toolQueue = [];
      }
      return;
    }

    if (event.phase === "writing") {
      const tps = event.outputTps ?? 0;
      const threshold = fastTpsThreshold(this.settings.motionLevel);
      const action: PetAction = tps >= threshold ? "token_fast" : "token_slow";

      // If transitioning out of thinking -> flash eureka lightbulb!
      if (
        this.sessions.get(key)?.action === "think_cloud" &&
        !this.activeTool
      ) {
        this.finishBeat = {
          action: "think_cloud",
          clipId: "think_cloud",
          frames: finishFramesForAction("think_cloud") ?? [3],
          startedAtMs: nowMs,
          expiresAtMs: nowMs + 600,
        };
      }
      this.activeThinkingStartedAtMs = null;

      // In direct-mode (session_tail) or sandbox demo, give transit a fixed walking period
      // instead of staying active until the 45s stale timeout.
      const expiresAtMs =
        event.source === "session_tail" || isDemo
          ? nowMs + DIRECT_MODE_TRANSIT_MS
          : undefined;

      this.sessions.set(key, {
        sessionId: event.sessionId,
        appType: event.appType,
        action,
        outputTps: event.outputTps,
        updatedAtMs: nowMs,
        expiresAtMs,
      });
      if (isDemo) {
        this.activeTool = null;
        this.toolQueue = [];
      }
    }
  }

  /** Advance timers & compute the exact visual frame to render at `nowMs`. */
  public tick(nowMs = Date.now()): PetVisualFrame {
    // 1. Prune stale sessions (> 45s silence) and expired fixed-duration direct-mode transits
    for (const [key, sess] of this.sessions.entries()) {
      const expired =
        sess.expiresAtMs !== undefined && nowMs >= sess.expiresAtMs;
      if (expired || nowMs - sess.updatedAtMs > STALE_SESSION_MS) {
        this.sessions.delete(key);
        if (this.activeTool && this.activeTool.sessionId === key) {
          this.activeTool = null;
        }
      }
    }

    // Also auto-release activeTool once its hold expires and its session is no longer in a tool phase
    if (this.activeTool && nowMs >= this.activeTool.holdUntilMs) {
      if (this.toolQueue.length > 0) {
        const next = this.toolQueue.shift()!;
        const minHold = minHoldMsForMotion(this.settings.motionLevel);
        this.activeTool = {
          action: next.action,
          toolName: next.toolName,
          startedAtMs: nowMs,
          holdUntilMs: nowMs + minHold,
          sessionId: next.sessionId,
        };
      } else {
        const owner = this.sessions.get(this.activeTool.sessionId);
        // For demo tool triggers or completed tools, transition cleanly through finish beat
        if (
          !owner ||
          !TOOL_ACTIONS.has(owner.action) ||
          nowMs - owner.updatedAtMs > 5_000
        ) {
          const hold = finishHoldMsForAction(this.activeTool.action);
          const fFrames = finishFramesForAction(this.activeTool.action);
          if (hold && fFrames) {
            this.finishBeat = {
              action: this.activeTool.action,
              clipId: clipForAction(this.activeTool.action),
              frames: fFrames,
              startedAtMs: nowMs,
              expiresAtMs: nowMs + hold,
              toolName: this.activeTool.toolName,
            };
          }
          if (owner && nowMs - owner.updatedAtMs > 5_000) {
            this.sessions.delete(this.activeTool.sessionId);
          }
          this.activeTool = null;
        }
      }
    }

    // Expire finish beat. Reactions own their lifecycle inside the director.
    if (this.finishBeat && nowMs >= this.finishBeat.expiresAtMs) {
      this.finishBeat = null;
    }
    if (this.forcedSleepUntilMs !== null && nowMs >= this.forcedSleepUntilMs) {
      this.forcedSleepUntilMs = null;
      this.sleepTransitionStartedAtMs = null;
      this.lastActivityAtMs = nowMs;
    }

    // Periodic three-act idle_fish (frames 1-3 / 4-6 / 7-8). It is the
    // lowest-priority reaction and is dropped without its exit as soon as
    // real work or a gesture takes over the base layer.
    if (
      this.settings.motionLevel !== "calm" &&
      this.forcedSleepUntilMs === null &&
      nowMs - this.lastActivityAtMs < SLEEP_AFTER_MS &&
      nowMs >= this.nextIdleFishAtMs
    ) {
      this.nextIdleFishAtMs = nowMs + IDLE_FISH_INTERVAL_MS;
      this.director.trigger("idle_fish", nowMs, this.settings.motionLevel);
    }

    const accessory: MilestoneAccessory = this.settings.showMilestones
      ? (MILESTONE_STAGES[this.currentStage]?.accessory ?? "none")
      : "none";

    // Collect concurrent active sessions for floating companion orbs (> 1 active session)
    const companionApps = this.computeCompanionApps();
    const mult = fpsMultiplierForMotion(this.settings.motionLevel);

    // 2. Base layer keeps its clip phase advancing even while an emotion is on
    //    top. Returning from a reaction therefore never resets the work pose.
    const base = this.computeBaseFrame(nowMs, accessory, companionApps, mult);

    // 3. Reaction layer: three-act stories (enter / hold / exit) with one
    //    explicit priority source. idle_fish is dropped instantly when the
    //    base layer is no longer plain idle — it never plays its 7-8 exit.
    let reaction = this.director.resolve(nowMs);
    if (reaction?.kind === "idle_fish" && base.action !== "idle_calm") {
      this.director.clearKind("idle_fish");
      reaction = null;
    }
    const frame: PetVisualFrame = reaction
      ? {
          action: reaction.action,
          clipId: reaction.clipId,
          frameIndex: reaction.frameIndex,
          fps: reaction.fps,
          facing: "left",
          accessory,
          companionApps,
          pill: reaction.pill,
          reaction: {
            kind: reaction.kind,
            phase: reaction.phase,
            priority: reaction.priority,
            intensity: reaction.intensity,
            emotion: reaction.emotion,
            bobPx: reaction.bobPx,
            settlePx: reaction.settlePx,
            sparkle: reaction.sparkle,
          },
        }
      : { ...base, reaction: null };

    this.recordTelemetry(frame, base, nowMs);
    return frame;
  }

  /** Work / transit / idle layer, independent of the reaction overlay. */
  private computeBaseFrame(
    nowMs: number,
    accessory: MilestoneAccessory,
    companionApps: string[],
    mult: number,
  ): PetVisualFrame {
    // 4. Finish beat (crisp completion/eureka frames!)
    if (this.finishBeat) {
      this.wasInTransit = false;
      const pill =
        this.finishBeat.toolName &&
        this.settings.showToolBubbles &&
        !this.settings.quietMode
          ? {
              kind: "tool" as const,
              icon: getActionIcon(this.finishBeat.action),
              text: formatToolPillLabel(this.finishBeat.toolName),
            }
          : null;
      const beatDuration = Math.max(
        1,
        this.finishBeat.expiresAtMs - this.finishBeat.startedAtMs,
      );
      const beatProgress = Math.min(
        0.999,
        Math.max(0, (nowMs - this.finishBeat.startedAtMs) / beatDuration),
      );
      const frameIndex =
        this.finishBeat.frames[
          Math.floor(beatProgress * this.finishBeat.frames.length)
        ];
      return {
        action: this.finishBeat.action,
        clipId: this.finishBeat.clipId,
        frameIndex,
        fps: 4,
        facing: "left",
        accessory,
        companionApps,
        pill,
      };
    }

    // 5. Active tool animation
    if (this.activeTool) {
      const act = this.activeTool.action;
      const frames = loopFramesForAction(act);
      const pill =
        this.settings.showToolBubbles && !this.settings.quietMode
          ? {
              kind: "tool" as const,
              icon: getActionIcon(act),
              text: formatToolPillLabel(this.activeTool.toolName),
            }
          : null;
      return this.buildFrame(
        act,
        frames,
        baseFpsForAction(act) * mult,
        nowMs,
        accessory,
        companionApps,
        pill,
        this.activeTool.startedAtMs,
      );
    }

    // 6. Highest-priority active session (token_fast/slow > think_cloud)
    const best = this.pickHighestPrioritySession();
    if (best) {
      const act = best.action;
      const frames = loopFramesForAction(act);
      const pill =
        best.toolName &&
        this.settings.showToolBubbles &&
        !this.settings.quietMode
          ? {
              kind: "tool" as const,
              icon: getActionIcon(act),
              text: formatToolPillLabel(best.toolName),
            }
          : null;
      return this.buildFrame(
        act,
        frames,
        baseFpsForAction(act) * mult,
        nowMs,
        accessory,
        companionApps,
        pill,
      );
    }

    // 7. Idle progression: idle_calm (<30s, with periodic idle_fish) -> falling_asleep (one-shot at >=30s) -> sleep (loop)
    const idleForMs = Math.max(0, nowMs - this.lastActivityAtMs);
    if (this.forcedSleepUntilMs !== null || idleForMs >= SLEEP_AFTER_MS) {
      if (this.sleepTransitionStartedAtMs === null) {
        this.sleepTransitionStartedAtMs = nowMs;
      }
      const fallingFrames = loopFramesForAction("falling_asleep");
      const fallingFps = Math.max(
        0.5,
        baseFpsForAction("falling_asleep") * mult,
      );
      const fallingDurationMs = (fallingFrames.length / fallingFps) * 1000;
      const sleepElapsed = Math.max(0, nowMs - this.sleepTransitionStartedAtMs);
      if (sleepElapsed < fallingDurationMs) {
        this.wasInTransit = false;
        const idx = Math.min(
          fallingFrames.length - 1,
          Math.floor((sleepElapsed / 1000) * fallingFps),
        );
        return {
          action: "falling_asleep",
          clipId: "falling_asleep",
          frameIndex: fallingFrames[idx],
          fps: fallingFps,
          facing: "left",
          accessory,
          companionApps,
          pill: null,
        };
      }
      return this.buildFrame(
        "sleep",
        loopFramesForAction("sleep"),
        baseFpsForAction("sleep") * mult,
        nowMs,
        accessory,
        companionApps,
        null,
        this.sleepTransitionStartedAtMs + fallingDurationMs,
      );
    }

    this.sleepTransitionStartedAtMs = null;
    // idle_fish is now a three-act reaction owned by the director, not a
    // base-layer clip. Plain idle is the only thing left to draw here.
    return this.buildFrame(
      "idle_calm",
      loopFramesForAction("idle_calm"),
      baseFpsForAction("idle_calm") * mult,
      nowMs,
      accessory,
      companionApps,
      null,
    );
  }

  /**
   * Edge-triggered telemetry: one state record and one visible-frame record per
   * change, never per tick. P2 offline tooling can replay a whole gesture from
   * the export without flooding the production console.
   */
  private recordTelemetry(
    frame: PetVisualFrame,
    base: PetVisualFrame,
    nowMs: number,
  ): void {
    const layer = frame.reaction;
    const key = [
      frame.action,
      frame.clipId,
      frame.frameIndex,
      layer?.kind ?? "-",
      layer?.phase ?? "-",
      base.action,
      base.frameIndex,
    ].join(":");
    if (key === this.lastTelemetryKey) return;
    this.lastTelemetryKey = key;

    const snapshot = this.director.snapshot();
    petTelemetry.record("state", {
      atMs: nowMs,
      action: frame.action,
      baseAction: base.action,
      reaction: snapshot?.kind ?? null,
      phase: snapshot?.phase ?? null,
      priority: snapshot?.priority ?? 0,
      intensity: snapshot?.intensity ?? 0,
    });
    petTelemetry.record("visible_frame", {
      atMs: nowMs,
      clipId: frame.clipId,
      frameIndex: frame.frameIndex,
      fps: frame.fps,
      phase: snapshot?.phase ?? "none",
    });
  }

  private pickHighestPrioritySession(): SessionState | null {
    let best: SessionState | null = null;
    for (const s of this.sessions.values()) {
      if (!best) {
        best = s;
        continue;
      }
      const pNew = actionPriority(s.action);
      const pCur = actionPriority(best.action);
      if (pNew > pCur || (pNew === pCur && s.updatedAtMs > best.updatedAtMs)) {
        best = s;
      }
    }
    return best;
  }

  private computeCompanionApps(): string[] {
    const apps: string[] = [];
    if (this.sessions.size > 1) {
      for (const s of this.sessions.values()) {
        apps.push(s.appType);
        if (apps.length >= 3) break;
      }
      return apps;
    }
    if (this.externalActiveSessions.length > 1) {
      for (const s of this.externalActiveSessions) {
        apps.push(s.appType);
        if (apps.length >= 3) break;
      }
    }
    return apps;
  }

  private buildFrame(
    action: PetAction,
    frames: number[],
    fps: number,
    nowMs: number,
    accessory: MilestoneAccessory,
    companionApps: string[],
    pill: PetVisualFrame["pill"],
    originMs?: number,
  ): PetVisualFrame {
    const inTransit = action === "token_slow" || action === "token_fast";
    if (inTransit && !this.wasInTransit) {
      // Decide walking direction randomly when Miss Whale begins to walk/run
      this.walkDirection = this.rng() < 0.5 ? "left" : "right";
    }
    this.wasInTransit = inTransit;

    if (action !== this.lastReportedAction) {
      this.lastReportedAction = action;
      this.activeActionStartedAtMs = originMs ?? nowMs;
    }
    const start = originMs ?? this.activeActionStartedAtMs;
    const elapsed = Math.max(0, nowMs - start);
    const step = Math.floor((elapsed / 1000) * Math.max(0.5, fps));
    const frameIndex = frames[step % frames.length];
    return {
      action,
      clipId: clipForAction(action),
      frameIndex,
      fps,
      facing: inTransit ? this.walkDirection : "left",
      accessory,
      companionApps,
      pill,
    };
  }
}
