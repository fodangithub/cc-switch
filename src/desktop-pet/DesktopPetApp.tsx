import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { getNextMilestone, PetBrain, type PetVisualFrame } from "./brain";
import { formatCostUsd, formatTokensCompact, getPetTexts } from "./i18n";
import { PET_SIZE_PX, renderPetCanvas } from "./renderer";
import { enablePetTelemetry, petTelemetry } from "./telemetry";
import { loadMissWhalePack, type LoadedSpritePack } from "./sprites";
import {
  DEFAULT_DESKTOP_PET_SETTINGS,
  type DesktopPetBootstrap,
  type DesktopPetSettings,
  type HitRect,
  type PetActivityEvent,
  type PetFailoverEvent,
  type PetMotionLevel,
  type PetSize,
  type PetSettingsBroadcast,
  type PetTokenSnapshot,
  type WalkStepResult,
} from "./types";

const WINDOW_W = 440;
const WINDOW_H = 540;

const EMPTY_TOKEN_SNAPSHOT: PetTokenSnapshot = {
  dayKey: "",
  totalTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalCostUsd: 0,
  requestCount: 0,
  hourlyTokens: new Array(24).fill(0),
};

export function DesktopPetApp() {
  const [settings, setSettings] = useState<DesktopPetSettings>(
    DEFAULT_DESKTOP_PET_SETTINGS,
  );
  const [language, setLanguage] = useState<string>("zh");
  const [tokenSnapshot, setTokenSnapshot] =
    useState<PetTokenSnapshot>(EMPTY_TOKEN_SNAPSHOT);
  const [pack, setPack] = useState<LoadedSpritePack | null>(null);
  const [showSummary, setShowSummary] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [activePill, setActivePill] = useState<PetVisualFrame["pill"]>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hitboxRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const brainRef = useRef<PetBrain>(new PetBrain(DEFAULT_DESKTOP_PET_SETTINGS));
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuPos !== null;
  const lastPillKeyRef = useRef<string>("");
  const lastWalkActionRef = useRef<"none" | "token_slow" | "token_fast">(
    "none",
  );
  const walkStepInFlightRef = useRef(false);

  // Click cadence state for pat (1 click), usage toggle (double-click), poke (3+ rapid clicks)
  const clickTimestampsRef = useRef<number[]>([]);
  const singleClickTimerRef = useRef<number | null>(null);

  // Drag tracking
  const dragStateRef = useRef<{
    pointerId: number;
    startScreenX: number;
    startScreenY: number;
    lastScreenX: number;
    lastScreenY: number;
    moved: boolean;
  } | null>(null);

  const texts = useMemo(() => getPetTexts(language), [language]);
  const petSizePx = PET_SIZE_PX[settings.size] ?? PET_SIZE_PX.normal;

  // Tight interactive drag/click hitbox over Miss Whale inside the 440x540 transparent window
  const hitboxStyle = useMemo(() => {
    const dx = Math.round((WINDOW_W - petSizePx) * 0.5);
    const dy = Math.round(WINDOW_H - petSizePx - 14);
    const hb = pack?.manifest.hitbox ?? { x: 0.14, y: 0.08, w: 0.72, h: 0.86 };
    return {
      left: Math.round(dx + hb.x * petSizePx),
      top: Math.round(dy + hb.y * petSizePx),
      width: Math.round(hb.w * petSizePx),
      height: Math.round(hb.h * petSizePx),
    };
  }, [petSizePx, pack]);

  // Full visual render bounding box for Win32 SetWindowRgn so sprite effects (thought cloud,
  // pat hand, Zzz, terminal, dangling tail), floating milestone badge, and companion orbs
  // are NEVER visually clipped by SetWindowRgn!
  const spriteRegionRect = useMemo((): HitRect => {
    const dx = Math.round((WINDOW_W - petSizePx) * 0.5);
    const dy = Math.round(WINDOW_H - petSizePx - 14);
    const padX = Math.round(Math.max(30, petSizePx * 0.18));
    const padTop = Math.round(Math.max(18, petSizePx * 0.1));
    const padBottom = 14;
    const x = Math.max(0, dx - padX);
    const y = Math.max(0, dy - padTop);
    const right = Math.min(WINDOW_W, dx + petSizePx + padX);
    const bottom = Math.min(WINDOW_H, dy + petSizePx + padBottom);
    return { x, y, w: right - x, h: bottom - y };
  }, [petSizePx]);

  // Bubble vertical anchor cleanly above Miss Whale's head (with plenty of room in 470px height)
  const bubbleBottomPx = useMemo(() => petSizePx + 22, [petSizePx]);

  // Preload Miss Whale sprite sheets
  useEffect(() => {
    let alive = true;
    loadMissWhalePack()
      .then((loaded) => {
        if (alive) setPack(loaded);
      })
      .catch((err) =>
        console.error("[DesktopPet] Failed to load sprite pack:", err),
      );
    return () => {
      alive = false;
    };
  }, []);

  // Bootstrap settings, token snapshot, and Tauri event subscriptions
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const setup = async () => {
      try {
        const boot = await invoke<DesktopPetBootstrap>(
          "desktop_pet_get_bootstrap",
        );
        if (disposed) return;
        setSettings(boot.settings);
        setLanguage(boot.language);
        setTokenSnapshot(boot.tokenSnapshot);
        brainRef.current.updateSettings(boot.settings);
        brainRef.current.onTokenSnapshot(boot.tokenSnapshot);
      } catch (err) {
        console.error("[DesktopPet] Bootstrap failed:", err);
      }

      const subs = await Promise.all([
        listen<PetActivityEvent>("pet-activity", (ev) => {
          brainRef.current.onActivity(ev.payload);
        }),
        listen<PetTokenSnapshot>("pet-token-update", (ev) => {
          setTokenSnapshot(ev.payload);
          brainRef.current.onTokenSnapshot(ev.payload);
        }),
        listen<PetFailoverEvent>("pet-failover", (ev) => {
          brainRef.current.onFailover(ev.payload);
        }),
        listen<PetSettingsBroadcast>("pet-settings-changed", (ev) => {
          setSettings(ev.payload.settings);
          setLanguage(ev.payload.language);
          brainRef.current.updateSettings(ev.payload.settings);
        }),
      ]);

      if (disposed) {
        subs.forEach((off) => off());
      } else {
        unlisteners.push(...subs);
      }
    };

    void setup();

    // Sync dark/light theme changes across windows via storage event
    const onStorage = (e: StorageEvent) => {
      if (e.key === "cc-switch-theme") {
        const t = e.newValue || "system";
        const dark =
          t === "dark" ||
          (t === "system" &&
            matchMedia("(prefers-color-scheme: dark)").matches);
        document.documentElement.classList.toggle("dark", dark);
      }
    };
    window.addEventListener("storage", onStorage);

    const onKeyDown = (e: KeyboardEvent) => {
      // Ctrl+Shift+D: copy the animation timeline to the clipboard.
      // Press once to arm recording, play with the pet, press again to copy.
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        enablePetTelemetry();
        const json = JSON.stringify(petTelemetry.export(), null, 2);
        void navigator.clipboard?.writeText(json).catch(() => {});
        return;
      }
      if (e.key === "Escape") {
        setMenuPos(null);
        setShowSummary(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);

    // Losing focus mid-drag must not leave the pet stuck in the held pose.
    const onBlur = () => {
      const st = dragStateRef.current;
      if (!st?.moved) return;
      dragStateRef.current = null;
      setDragging(false);
      brainRef.current.cancelDrag(Date.now());
      invoke("desktop_pet_save_position").catch(() => {});
    };
    window.addEventListener("blur", onBlur);

    return () => {
      disposed = true;
      unlisteners.forEach((off) => off());
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
      if (singleClickTimerRef.current !== null) {
        window.clearTimeout(singleClickTimerRef.current);
      }
    };
  }, []);

  // Sync visual/interactive bounding rects to Rust SetWindowRgn for 100% transparent click-through
  // without ever clipping sprite effects, badges, companion orbs, or bubble shadows.
  const syncHitRects = useCallback(() => {
    const rects: HitRect[] = [spriteRegionRect];
    const pushEl = (el: HTMLElement | null, pad = 12) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return;
      const left = Math.max(0, r.left - pad);
      const top = Math.max(0, r.top - pad);
      const right = Math.min(WINDOW_W, r.right + pad);
      const bottom = Math.min(WINDOW_H, r.bottom + pad);
      rects.push({
        x: left,
        y: top,
        w: Math.max(1, right - left),
        h: Math.max(1, bottom - top),
      });
    };

    if (showSummary) {
      pushEl(summaryRef.current, 14);
    } else if (activePill) {
      pushEl(pillRef.current, 10);
    }
    if (menuPos) {
      pushEl(menuRef.current, 14);
    }

    if (rects.length > 0) {
      invoke("desktop_pet_set_hit_rects", { rects }).catch(() => {});
    }
  }, [spriteRegionRect, showSummary, activePill, menuPos]);

  useLayoutEffect(() => {
    syncHitRects();
    const id = window.requestAnimationFrame(syncHitRects);
    return () => window.cancelAnimationFrame(id);
  }, [syncHitRects, hitboxStyle]);

  // Re-sync hit rects & canvas DPR whenever window moves across 2K/4K displays with different DPI
  const [dpr, setDpr] = useState<number>(() =>
    Math.min(window.devicePixelRatio || 1, 3),
  );
  useEffect(() => {
    let media: MediaQueryList | null = null;
    const watchDpr = () => {
      const cur = Math.min(window.devicePixelRatio || 1, 3);
      setDpr(cur);
      syncHitRects();
      media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      media.addEventListener("change", onChange, { once: true });
    };
    const onChange = () => watchDpr();
    media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener("change", onChange, { once: true });
    return () => {
      media?.removeEventListener("change", onChange);
    };
  }, [syncHitRects]);

  // Low-CPU canvas render loop (sleep ~1.5 FPS, active clips 3–8 FPS, smooth bob when badge/orbs shown)
  useEffect(() => {
    if (!pack) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // DEV builds enable it automatically. Release builds can opt in via
    // localStorage, or just use the export shortcut below (it enables itself).
    if (
      import.meta.env.DEV ||
      window.localStorage.getItem("cc-switch-pet-telemetry") === "1"
    ) {
      enablePetTelemetry();
    }

    canvas.width = Math.round(WINDOW_W * dpr);
    canvas.height = Math.round(WINDOW_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let timerId: number | null = null;
    let lastDrawKey = "";
    let lastDrawMs = 0;
    let alive = true;

    const tickLoop = () => {
      if (!alive) return;
      const now = Date.now();
      const frame = brainRef.current.tick(now);

      const pillKey = frame.pill
        ? `${frame.pill.kind}:${frame.pill.icon}:${frame.pill.text}`
        : "";
      if (pillKey !== lastPillKeyRef.current) {
        lastPillKeyRef.current = pillKey;
        setActivePill(frame.pill);
      }

      const reaction = frame.reaction ?? null;
      const hasAnimatedOverlay =
        frame.accessory !== "none" ||
        frame.companionApps.length > 1 ||
        reaction !== null;
      // Reaction phases carry their own secondary motion and symbol pulse.
      const drawKey = [
        frame.clipId,
        frame.frameIndex,
        frame.facing,
        frame.accessory,
        frame.companionApps.join(","),
        settingsRef.current.size,
        reaction?.kind ?? "-",
        reaction?.phase ?? "-",
        reaction?.bobPx ?? 0,
        reaction?.settlePx ?? 0,
        reaction?.sparkle ? 1 : 0,
      ].join(":");
      const minOverlayInterval =
        frame.action === "sleep" ? 650 : reaction ? 50 : 120;

      if (
        drawKey !== lastDrawKey ||
        (hasAnimatedOverlay && now - lastDrawMs >= minOverlayInterval)
      ) {
        lastDrawKey = drawKey;
        lastDrawMs = now;
        const sizePx =
          PET_SIZE_PX[settingsRef.current.size] ?? PET_SIZE_PX.normal;
        renderPetCanvas(ctx, pack, frame, WINDOW_W, WINDOW_H, sizePx, now);
        petTelemetry.record("draw", {
          atMs: now,
          action: frame.action,
          clipId: frame.clipId,
          frameIndex: frame.frameIndex,
          phase: reaction?.phase ?? "none",
        });
      }

      // Real desktop movement during slow/fast token transit (pauses while dragging or menu open)
      const curWalk: "none" | "token_slow" | "token_fast" =
        frame.action === "token_slow" || frame.action === "token_fast"
          ? frame.action
          : "none";
      const prevWalk = lastWalkActionRef.current;
      lastWalkActionRef.current = curWalk;

      if (
        curWalk !== "none" &&
        !draggingRef.current &&
        !menuOpenRef.current &&
        !walkStepInFlightRef.current
      ) {
        const motionMult =
          settingsRef.current.motionLevel === "calm"
            ? 0.7
            : settingsRef.current.motionLevel === "lively"
              ? 1.25
              : 1.0;
        // Logical px per ~40ms walk tick: slow ~45 px/s, fast ~110 px/s
        const speedPxPerSec =
          (curWalk === "token_fast" ? 110 : 45) * motionMult;
        const stepPx = (speedPxPerSec * 40) / 1000;
        const dx = frame.facing === "left" ? -stepPx : stepPx;
        walkStepInFlightRef.current = true;
        invoke<WalkStepResult>("desktop_pet_walk_step", { dx })
          .then((res) => {
            if (res.hitLeft) {
              brainRef.current.turnAwayFromEdge("left");
            } else if (res.hitRight) {
              brainRef.current.turnAwayFromEdge("right");
            }
          })
          .catch(() => {})
          .finally(() => {
            walkStepInFlightRef.current = false;
          });
      } else if (curWalk === "none" && prevWalk !== "none") {
        // Persist Miss Whale's new resting spot once she finishes walking
        invoke("desktop_pet_save_position").catch(() => {});
      }

      // Adaptive tick interval keeps CPU low while sleeping and smooth 25Hz during desktop walk
      const nextMs =
        curWalk !== "none"
          ? 40
          : reaction
            ? 50
            : frame.action === "sleep" || frame.action === "doze"
              ? 160
              : frame.action === "falling_asleep"
                ? 110
                : frame.action === "idle_calm" && !hasAnimatedOverlay
                  ? 140
                  : 85;
      timerId = window.setTimeout(tickLoop, nextMs);
    };

    tickLoop();
    return () => {
      alive = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [pack, dpr]);

  const updatePetSetting = useCallback(
    async (patch: Partial<DesktopPetSettings>) => {
      const next: DesktopPetSettings = { ...settingsRef.current, ...patch };
      setSettings(next);
      brainRef.current.updateSettings(next);
      try {
        await invoke("desktop_pet_update_settings", { settings: next });
      } catch (err) {
        console.error("[DesktopPet] Failed to update settings:", err);
      }
    },
    [],
  );

  const handleOpenMain = useCallback((section: "usage" | "settings") => {
    setMenuPos(null);
    invoke("desktop_pet_open_main", { section }).catch((err) =>
      console.error("[DesktopPet] Failed to open main window:", err),
    );
  }, []);

  const handleHidePet = useCallback(() => {
    setMenuPos(null);
    invoke("desktop_pet_set_enabled", { enabled: false }).catch((err) =>
      console.error("[DesktopPet] Failed to hide pet:", err),
    );
  }, []);

  // Pointer drag + click cadence handler:
  // - Single left-click = headpat ONLY
  // - Double-click = toggle Daily Usage Summary bubble
  // - Rapid 3+ clicks within 1.2s = playful startled poke
  // - Pointer drag > 4px = pick up & move window smoothly across monitors
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    petTelemetry.record("pointer_down", { atMs: Date.now() });
    setMenuPos(null);
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
      lastScreenX: e.screenX,
      lastScreenY: e.screenY,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    const totalDx = e.screenX - st.startScreenX;
    const totalDy = e.screenY - st.startScreenY;
    if (!st.moved && Math.hypot(totalDx, totalDy) > 4) {
      st.moved = true;
      setDragging(true);
      brainRef.current.setDragging(true);
    }
    if (st.moved) {
      const dx = e.screenX - st.lastScreenX;
      const dy = e.screenY - st.lastScreenY;
      st.lastScreenX = e.screenX;
      st.lastScreenY = e.screenY;
      if (dx !== 0 || dy !== 0) {
        invoke("desktop_pet_move_by", { dx, dy }).catch(() => {});
      }
    }
  };

  const finishDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    cancelled: boolean,
  ) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture already released
    }

    if (st.moved) {
      const now = Date.now();
      setDragging(false);
      if (cancelled) {
        // Safe exit: no playful aftermath when the gesture was aborted.
        brainRef.current.cancelDrag(now);
      } else {
        brainRef.current.setDragging(false, now);
      }
      invoke("desktop_pet_save_position").catch(() => {});
      return;
    }

    if (cancelled) return;

    // Click gesture classification
    const now = Date.now();
    const recent = clickTimestampsRef.current.filter((t) => now - t <= 1200);
    recent.push(now);
    clickTimestampsRef.current = recent;

    if (singleClickTimerRef.current !== null) {
      window.clearTimeout(singleClickTimerRef.current);
      singleClickTimerRef.current = null;
    }

    if (recent.length >= 3) {
      // Rapid triple+ click -> startled poke reaction!
      brainRef.current.triggerPoke(now);
      return;
    }

    if (recent.length === 2 && recent[1] - recent[0] <= 340) {
      // Double-click -> toggle Daily Usage Summary bubble
      setShowSummary((prev) => !prev);
      return;
    }

    // Single click -> gentle headpat (immediate visual feedback)
    brainRef.current.triggerPat(now);
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 196;
    const menuH = 236;
    const x = Math.max(
      8,
      Math.min(WINDOW_W - menuW - 8, e.clientX - menuW * 0.5),
    );
    const y = Math.max(
      8,
      Math.min(WINDOW_H - menuH - 8, e.clientY - menuH * 0.65),
    );
    setMenuPos({ x, y });
  };

  // Sparkline metrics for 24-hour local buckets
  const sparkline = useMemo(() => {
    const hours =
      tokenSnapshot.hourlyTokens?.length === 24
        ? tokenSnapshot.hourlyTokens
        : new Array<number>(24).fill(0);
    const maxVal = Math.max(1, ...hours);
    const peakHour = hours.reduce(
      (best, val, idx) => (val > hours[best] ? idx : best),
      0,
    );
    const currentHour = new Date().getHours();
    return { hours, maxVal, peakHour, currentHour };
  }, [tokenSnapshot.hourlyTokens]);

  const nextMilestone = useMemo(
    () => getNextMilestone(tokenSnapshot.totalTokens),
    [tokenSnapshot.totalTokens],
  );

  const motionOptions: { value: PetMotionLevel; label: string }[] = [
    { value: "calm", label: texts.motionCalm },
    { value: "normal", label: texts.motionNormal },
    { value: "lively", label: texts.motionLively },
  ];

  const sizeOptions: { value: PetSize; label: string }[] = [
    { value: "small", label: texts.sizeSmall },
    { value: "normal", label: texts.sizeNormal },
    { value: "large", label: texts.sizeLarge },
    { value: "xlarge", label: texts.sizeXLarge },
  ];

  return (
    <div
      className="pet-stage"
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => {
        if (
          menuPos &&
          menuRef.current &&
          !menuRef.current.contains(e.target as Node)
        ) {
          setMenuPos(null);
        }
      }}
    >
      <canvas ref={canvasRef} className="pet-canvas" />

      {/* Daily Usage Summary Speech Bubble (toggled by double-click or right-click menu) */}
      {showSummary && (
        <div
          ref={summaryRef}
          className="pet-summary-bubble"
          style={{ bottom: `${bubbleBottomPx}px` }}
        >
          <div className="pet-summary-header">
            <span className="pet-summary-tokens">
              {formatTokensCompact(tokenSnapshot.totalTokens)} tokens
            </span>
            <span className="pet-summary-cost">
              {formatCostUsd(tokenSnapshot.totalCostUsd)}
            </span>
          </div>

          <div className="pet-summary-breakdown">
            <span>
              {texts.input} {formatTokensCompact(tokenSnapshot.inputTokens)}
            </span>
            <span>
              {texts.output} {formatTokensCompact(tokenSnapshot.outputTokens)}
            </span>
            <span>
              {texts.cache} {formatTokensCompact(tokenSnapshot.cacheReadTokens)}
            </span>
          </div>

          {/* 24-hour pixel bar sparkline */}
          <div className="pet-sparkline" title="00:00 – 23:00">
            {sparkline.hours.map((val, hour) => {
              const pct =
                val > 0
                  ? Math.max(12, Math.round((val / sparkline.maxVal) * 100))
                  : 8;
              const cls =
                val > 0 && hour === sparkline.peakHour
                  ? "pet-spark-bar peak"
                  : hour === sparkline.currentHour
                    ? "pet-spark-bar current"
                    : "pet-spark-bar";
              return (
                <div
                  key={hour}
                  className={cls}
                  style={{ height: `${pct}%`, opacity: val > 0 ? 1 : 0.25 }}
                />
              );
            })}
          </div>

          <div className="pet-summary-meta">
            {tokenSnapshot.topApp || tokenSnapshot.topModel ? (
              <div className="pet-summary-row">
                <span>{texts.busiest}</span>
                <span>
                  {[tokenSnapshot.topApp, tokenSnapshot.topModel]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>
            ) : (
              <div className="pet-summary-row">
                <span>{texts.noActivityYet}</span>
              </div>
            )}

            <div className="pet-summary-row">
              <span>{texts.nextMilestone}</span>
              <span>
                {nextMilestone
                  ? `${formatTokensCompact(nextMilestone.remaining)} → ${nextMilestone.label}`
                  : texts.allMilestonesDone}
              </span>
            </div>
          </div>

          <div className="pet-summary-footer">
            <button
              type="button"
              className="pet-link-btn"
              onClick={() => handleOpenMain("usage")}
            >
              {texts.openUsage}
            </button>
            <button
              type="button"
              className="pet-close-btn"
              onClick={() => setShowSummary(false)}
              aria-label="Close"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Auto-fading live tool / milestone / alert mini-pill */}
      {!showSummary && activePill && (
        <div
          ref={pillRef}
          className={`pet-pill ${activePill.kind}`}
          style={{ bottom: `${bubbleBottomPx}px` }}
        >
          <span>{activePill.icon}</span>
          <span>{activePill.text}</span>
        </div>
      )}

      {/* Interactive pet sprite hitbox */}
      <div
        ref={hitboxRef}
        className={`pet-hitbox ${dragging ? "dragging" : ""}`}
        style={hitboxStyle}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
        onContextMenu={handleContextMenu}
      />

      {/* Compact in-window right-click context menu */}
      {menuPos && (
        <div
          ref={menuRef}
          className="pet-menu"
          style={{ left: `${menuPos.x}px`, top: `${menuPos.y}px` }}
        >
          <button
            type="button"
            className="pet-menu-item"
            onClick={() => {
              setShowSummary((prev) => !prev);
              setMenuPos(null);
            }}
          >
            <span>{texts.menuToggleUsage}</span>
          </button>
          <button
            type="button"
            className="pet-menu-item"
            onClick={() => handleOpenMain("usage")}
          >
            <span>{texts.menuOpenUsage}</span>
          </button>

          <div className="pet-menu-sep" />

          <button
            type="button"
            className="pet-menu-item"
            onClick={() => {
              void updatePetSetting({ quietMode: !settings.quietMode });
              setMenuPos(null);
            }}
          >
            <span>{texts.menuQuietMode}</span>
            <span>{settings.quietMode ? "✓" : ""}</span>
          </button>

          <div className="pet-menu-seg-row">
            <span>{texts.menuMotion}</span>
            <div className="pet-menu-segs">
              {motionOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`pet-menu-seg ${settings.motionLevel === opt.value ? "active" : ""}`}
                  onClick={() =>
                    void updatePetSetting({ motionLevel: opt.value })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pet-menu-seg-row">
            <span>{texts.menuSize}</span>
            <div className="pet-menu-segs">
              {sizeOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`pet-menu-seg ${settings.size === opt.value ? "active" : ""}`}
                  onClick={() => void updatePetSetting({ size: opt.value })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pet-menu-sep" />

          <button
            type="button"
            className="pet-menu-item"
            onClick={() => handleOpenMain("settings")}
          >
            <span>{texts.menuSettings}</span>
          </button>
          <button
            type="button"
            className="pet-menu-item danger"
            onClick={handleHidePet}
          >
            <span>{texts.menuHidePet}</span>
          </button>
        </div>
      )}
    </div>
  );
}
