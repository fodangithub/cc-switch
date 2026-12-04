export type PetSize = "small" | "normal" | "large" | "xlarge";
export type PetMotionLevel = "calm" | "normal" | "lively";
export type SessionWatcherId =
  | "claude"
  | "codex"
  | "gemini"
  | "workbuddy"
  | "agy"
  | "codebuddy";

export const ALL_SESSION_WATCHERS: readonly SessionWatcherId[] = [
  "claude",
  "codex",
  "gemini",
  "workbuddy",
  "agy",
  "codebuddy",
];

export type PetClipId =
  | "idle_calm"
  | "idle_fish"
  | "falling_asleep"
  | "sleep"
  | "token_slow"
  | "token_fast"
  | "read_book"
  | "web_computer"
  | "terminal_hack"
  | "craft_edit"
  | "think_cloud"
  | "summon_subagent"
  | "celebrate_milestone"
  | "failover_alert"
  | "patted"
  | "held_drag";

export type PetAction =
  | "web_computer"
  | "read_book"
  | "terminal_hack"
  | "craft_edit"
  | "summon_subagent"
  | "think_cloud"
  | "token_slow"
  | "token_fast"
  | "idle_calm"
  | "idle_fish"
  | "doze"
  | "falling_asleep"
  | "sleep"
  | "celebrate_milestone"
  | "failover_alert"
  | "budget_hot"
  | "patted"
  | "poked"
  | "held_drag";

export type MilestoneAccessory = "none" | "star" | "flower" | "bow" | "crown";

export interface PetPill {
  kind: "tool" | "milestone" | "alert";
  icon: string;
  text: string;
}

export interface PetReactionLayer {
  kind:
    | "drag"
    | "idle_fish"
    | "patted"
    | "poked"
    | "failover_alert"
    | "celebrate_milestone"
    | "budget_hot";
  phase: "enter" | "hold" | "exit";
  priority: number;
  intensity: number;
  emotion: "anger" | "happy" | "alert" | "calm";
  bobPx: number;
  settlePx: number;
  sparkle: boolean;
}

export interface DesktopPetPosition {
  monitorName?: string | null;
  xRatio: number;
  yRatio: number;
}

export interface DesktopPetSettings {
  enabled: boolean;
  size: PetSize;
  motionLevel: PetMotionLevel;
  skin: string;
  showToolBubbles: boolean;
  showMilestones: boolean;
  reactToTools: boolean;
  enableSessionTailer: boolean;
  sessionTailerPollMs: number;
  sessionWatchers: string[];
  customWatchDirs: string[];
  quietMode: boolean;
  dailyTokenBudget?: number | null;
  position?: DesktopPetPosition | null;
}

export interface ActiveSessionSummary {
  sessionId: string;
  appType: string;
  phase: string;
}

export interface PetActivityEvent {
  sessionId: string;
  appType: string;
  model?: string;
  phase:
    | "thinking"
    | "writing"
    | "tool_use"
    | "done"
    | "error"
    | "demo_idle_fish"
    | "demo_sleep"
    | "demo_pat"
    | "demo_celebrate";
  toolName?: string;
  source: "proxy" | "session_tail" | "demo";
  activeSessions: ActiveSessionSummary[];
  outputTps?: number;
  timestampMs: number;
}

export interface PetTokenSnapshot {
  dayKey: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalCostUsd: number;
  requestCount: number;
  hourlyTokens: number[];
  topApp?: string;
  topModel?: string;
  lastRequestTokens?: number;
  lastOutputTps?: number;
}

export interface PetFailoverEvent {
  appType: string;
  providerName?: string;
  reason: string;
}

export interface PetSettingsBroadcast {
  settings: DesktopPetSettings;
  language: string;
}

export interface PetWindowScreenInfo {
  windowWidth: number;
  windowHeight: number;
  nearTop: boolean;
  nearLeft: boolean;
  nearRight: boolean;
}

export interface DesktopPetBootstrap {
  settings: DesktopPetSettings;
  tokenSnapshot: PetTokenSnapshot;
  language: string;
  activeSessions: ActiveSessionSummary[];
  windowInfo: PetWindowScreenInfo;
}

export interface HitRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WalkStepResult {
  hitLeft: boolean;
  hitRight: boolean;
}

export interface SpriteClipMeta {
  file: string;
  fps: number;
  loopFrames: number[];
  finishFrame?: number;
  finishFrames?: number[];
  finishHoldMs?: number;
  oneShot?: boolean;
  dozeFrames?: number[];
  budgetFrames?: number[];
}

export interface PetSpriteManifest {
  id: string;
  name: string;
  avatar: string;
  frameWidth: number;
  frameHeight: number;
  framesPerStrip: number;
  hitbox: { x: number; y: number; w: number; h: number };
  clips: Record<PetClipId, SpriteClipMeta>;
}

export const DEFAULT_DESKTOP_PET_SETTINGS: DesktopPetSettings = {
  enabled: false,
  size: "normal",
  motionLevel: "normal",
  skin: "miss-whale",
  showToolBubbles: true,
  showMilestones: true,
  reactToTools: true,
  enableSessionTailer: true,
  sessionTailerPollMs: 1000,
  sessionWatchers: [...ALL_SESSION_WATCHERS],
  customWatchDirs: [],
  quietMode: false,
  dailyTokenBudget: null,
  position: null,
};
