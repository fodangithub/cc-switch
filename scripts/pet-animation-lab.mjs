#!/usr/bin/env node
/**
 * Offline animation-rhythm lab for the desktop pet.
 *
 * This tool NEVER runs inside the pet window and NEVER decides runtime state.
 * It only (a) diagnoses an exported dev telemetry timeline, (b) validates
 * human/AI-proposed rhythm presets against hard boundaries, and (c) prints the
 * structured review rubric. Anything accepted here must still be reviewed by a
 * person and then committed as a deterministic preset.
 *
 * Usage:
 *   node scripts/pet-animation-lab.mjs analyze <telemetry.json|"-">
 *   node scripts/pet-animation-lab.mjs candidates [--propose proposed.json]
 *   node scripts/pet-animation-lab.mjs demo > telemetry.json
 *   node scripts/pet-animation-lab.mjs review
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PRESET_PATH = resolve("src/desktop-pet/rhythm-presets.json");
const RENDER_TICK_MS = 85;
const ANGER_FRAMES = [3, 4, 5];
const MIN_STATE_MS = 200;

function loadJson(input, label) {
  const text =
    input === "-"
      ? readFileSync(0, "utf8")
      : readFileSync(resolve(input), "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function activePreset() {
  const file = loadJson(PRESET_PATH, "rhythm-presets.json");
  return {
    name: file.activePreset,
    preset: file.presets[file.activePreset] ?? file.presets.conservative,
    all: file.presets,
  };
}

function normalizeEvents(raw) {
  const list = Array.isArray(raw) ? raw : (raw?.events ?? []);
  if (!Array.isArray(list)) {
    throw new Error("telemetry must be an array or an object with events[]");
  }
  return list
    .filter(
      (e) => e && typeof e.atMs === "number" && typeof e.type === "string",
    )
    .map((e) => ({ atMs: e.atMs, type: e.type, data: e.data ?? {} }))
    .sort((a, b) => a.atMs - b.atMs);
}

// ---------------------------------------------------------------- analyze ---

function analyze(events) {
  const { name, preset } = activePreset();
  const findings = [];
  const add = (severity, message, atMs = null) =>
    findings.push({ severity, message, atMs });

  const states = events.filter((e) => e.type === "state");
  const draws = events.filter((e) => e.type === "draw");
  const ups = events.filter((e) => e.type === "pointer_up");
  const down = events.filter((e) => e.type === "drag_threshold");

  // 1. Non-designed sub-200ms state flashes.
  const segments = [];
  for (let i = 0; i < states.length; i++) {
    const cur = states[i];
    const next = states[i + 1];
    const until = next ? next.atMs : cur.atMs;
    const phase = cur.data.phase ?? "none";
    const reaction = cur.data.reaction ?? null;
    segments.push({
      atMs: cur.atMs,
      durationMs: until - cur.atMs,
      reaction,
      phase,
      action: cur.data.action,
    });
  }
  const flashes = segments.filter(
    (s) =>
      s.durationMs > 0 &&
      s.durationMs < MIN_STATE_MS &&
      s.reaction &&
      s.phase !== "enter",
  );
  if (flashes.length) {
    add(
      "error",
      `${flashes.length} reaction segment(s) shorter than ${MIN_STATE_MS}ms: ` +
        flashes
          .slice(0, 4)
          .map((s) => `${s.reaction}/${s.phase}@${s.atMs}=${s.durationMs}ms`)
          .join(", "),
      flashes[0].atMs,
    );
  }

  // 2. Continuous anger readability per contiguous hold run.
  const angerRuns = [];
  let run = null;
  for (const e of events.filter((e) => e.type === "visible_frame")) {
    const isAnger =
      e.data.phase === "hold" && ANGER_FRAMES.includes(e.data.frameIndex);
    if (isAnger) {
      if (!run) run = { from: e.atMs, to: e.atMs, frames: 0 };
      run.to = e.atMs;
      run.frames += 1;
    } else if (run) {
      angerRuns.push(run);
      run = null;
    }
  }
  if (run) angerRuns.push(run);
  const shortAnger = angerRuns.filter(
    (r) => r.to - r.from < preset.holdMinMs - RENDER_TICK_MS,
  );
  if (shortAnger.length) {
    add(
      "error",
      `${shortAnger.length} anger run(s) below the ${preset.holdMinMs}ms minimum: ` +
        shortAnger.map((r) => `${r.to - r.from}ms@${r.from}`).join(", "),
      shortAnger[0].from,
    );
  }

  // 3. A release that reached the anger act must be followed by a 7-8 exit.
  for (const up of ups.filter((e) => e.data.reason === "release")) {
    const prior = [...states].reverse().find((s) => s.atMs <= up.atMs);
    if (prior?.data.phase === "enter") continue; // short drag: no exit expected
    const exited = states.some(
      (s) =>
        s.atMs >= up.atMs &&
        s.atMs <= up.atMs + preset.holdMinMs + preset.exitMs + 200 &&
        s.data.phase === "exit",
    );
    if (!exited) {
      add("error", `release at ${up.atMs} has no exit phase`, up.atMs);
    }
  }

  // 4. Cancelled gestures must drop every reaction immediately.
  for (const up of ups.filter((e) => e.data.reason === "cancel")) {
    const lingering = states.some(
      (s) => s.atMs >= up.atMs && s.atMs <= up.atMs + 2_000 && s.data.reaction,
    );
    if (lingering) {
      add("error", `cancel at ${up.atMs} left a reaction running`, up.atMs);
    }
  }

  // 5. Stale lower-priority reaction resurfacing after release.
  for (const up of ups.filter((e) => e.data.reason === "release")) {
    const intruder = states.find(
      (s) =>
        s.atMs > up.atMs &&
        s.atMs <= up.atMs + 2_000 &&
        s.data.reaction &&
        s.data.reaction !== "drag" &&
        (s.data.priority ?? 0) < 100,
    );
    if (intruder) {
      add(
        "error",
        `lower-priority "${intruder.data.reaction}" resurfaced after release at ${up.atMs}`,
        intruder.atMs,
      );
    }
  }

  // 6. Key-frame windows shorter than one render tick.
  const windows = new Map();
  for (const e of events.filter((e) => e.type === "visible_frame")) {
    const key = `${e.data.clipId}:${e.data.frameIndex}:${e.data.phase ?? "none"}`;
    const w = windows.get(key) ?? { from: e.atMs, to: e.atMs };
    w.to = Math.max(w.to, e.atMs);
    windows.set(key, w);
  }
  const tooShort = [...windows.entries()].filter(
    ([, w]) => w.to - w.from > 0 && w.to - w.from < RENDER_TICK_MS,
  );
  if (tooShort.length) {
    add(
      "warn",
      `${tooShort.length} frame window(s) below the ${RENDER_TICK_MS}ms render tick`,
    );
  }

  // 7. Input-to-first-draw latency (P95 target <= 100ms).
  const latencies = down
    .map((d) => {
      const first = draws.find((x) => x.atMs >= d.atMs);
      return first ? first.atMs - d.atMs : null;
    })
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  const p95 = latencies.length
    ? latencies[
        Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)
      ]
    : null;
  if (p95 !== null && p95 > 100) {
    add("warn", `drag-to-first-draw P95 is ${p95}ms (target <= 100ms)`);
  }

  // 8. Draw density: reactions may run at 20Hz briefly, but must not turn
  //    into a permanent high-FPS loop and idle must stay low-CPU.
  const reacting = events.filter((e) => e.type === "state" && e.data.reaction);
  const reactionFrom = reacting[0]?.atMs;
  const reactionTo = reacting[reacting.length - 1]?.atMs;
  const reactionWindowSec =
    reactionFrom !== undefined && reactionTo !== undefined
      ? Math.max(0.05, (reactionTo - reactionFrom) / 1000)
      : null;
  const reactionDraws = draws.filter(
    (d) =>
      d.data.phase &&
      d.data.phase !== "none" &&
      reactionFrom !== undefined &&
      reactionTo !== undefined &&
      d.atMs >= reactionFrom &&
      d.atMs <= reactionTo,
  );
  const reactionDrawRate =
    reactionWindowSec !== null
      ? Number((reactionDraws.length / reactionWindowSec).toFixed(1))
      : null;
  const totalWindowSec = events.length
    ? Math.max(0.05, (events[events.length - 1].atMs - events[0].atMs) / 1000)
    : null;
  const idleDrawRate =
    totalWindowSec !== null && reactionWindowSec !== null
      ? Number(
          (
            (draws.length - reactionDraws.length) /
            Math.max(0.05, totalWindowSec - reactionWindowSec)
          ).toFixed(1),
        )
      : null;
  if (reactionDrawRate !== null && reactionDrawRate > 25) {
    add(
      "warn",
      `reaction draw rate ${reactionDrawRate}/s exceeds the 25/s ceiling`,
    );
  }
  if (idleDrawRate !== null && idleDrawRate > 12) {
    add("warn", `idle draw rate ${idleDrawRate}/s is not low-CPU`);
  }

  const errors = findings.filter((f) => f.severity === "error");
  return {
    preset: name,
    holdMinMs: preset.holdMinMs,
    events: events.length,
    metrics: {
      gestures: down.length,
      releases: ups.length,
      angerRuns: angerRuns.map((r) => ({
        atMs: r.from,
        visibleMs: r.to - r.from,
        frames: r.frames,
      })),
      dragToFirstDrawP95Ms: p95,
      reactionDrawRatePerSec: reactionDrawRate,
      idleDrawRatePerSec: idleDrawRate,
      stateFlashesUnder200Ms: flashes.length,
    },
    findings,
    ok: errors.length === 0,
  };
}

function printReport(report) {
  console.log(`Preset: ${report.preset}  |  events: ${report.events}`);
  console.log(`Hold minimum after release: ${report.holdMinMs}ms`);
  console.log("Metrics:");
  for (const [key, value] of Object.entries(report.metrics)) {
    console.log(`  ${key}: ${JSON.stringify(value)}`);
  }
  console.log("Findings:");
  if (report.findings.length === 0) console.log("  none");
  for (const f of report.findings) {
    console.log(
      `  [${f.severity}] ${f.message}${f.atMs ? ` (t=${f.atMs})` : ""}`,
    );
  }
  console.log(`Result: ${report.ok ? "PASS" : "FAIL"}`);
  process.exitCode = report.ok ? 0 : 1;
}

// ------------------------------------------------------------- candidates ---

/** Hard boundaries. AI may propose anything, but only these values can ship. */
const BOUNDS = {
  fps: [4, 6],
  enterMs: [400, 900],
  holdMinMs: [900, 1800],
  exitMs: [300, 600],
  minKeyFrameMs: [RENDER_TICK_MS, 240],
  pokeEnterMs: [80, 400],
  pokeHoldMs: [600, 1200],
  patFps: [4, 6],
  patTailHoldMs: [160, 400],
};

function validateCandidate(name, candidate) {
  const issues = [];
  for (const [key, [lo, hi]] of Object.entries(BOUNDS)) {
    const value = candidate[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push(`${key}: missing or not a number`);
    } else if (value < lo || value > hi) {
      issues.push(`${key}=${value} outside [${lo}, ${hi}]`);
    }
  }
  const motion = candidate.motion ?? {};
  for (const level of ["calm", "normal", "lively"]) {
    const style = motion[level];
    if (!style) {
      issues.push(`motion.${level}: missing`);
      continue;
    }
    if (style.intensity < 0.5 || style.intensity > 1.3) {
      issues.push(
        `motion.${level}.intensity=${style.intensity} outside [0.5, 1.3]`,
      );
    }
    if (style.secondaryAmplitude < 0 || style.secondaryAmplitude > 2) {
      issues.push(`motion.${level}.secondaryAmplitude out of range`);
    }
    if (typeof style.sparkle !== "boolean") {
      issues.push(`motion.${level}.sparkle must be a boolean`);
    }
  }
  if (candidate.holdMinMs < candidate.pokeHoldMs) {
    issues.push(
      "holdMinMs must be >= pokeHoldMs (drag is the stronger emotion)",
    );
  }
  const totalMs = candidate.enterMs + candidate.holdMinMs + candidate.exitMs;
  return {
    name,
    accepted: issues.length === 0,
    estimatedReactionMs: totalMs,
    issues,
  };
}

function generateCandidates() {
  const { all } = activePreset();
  const base = all.conservative;
  const variants = {
    "A-conservative": { ...base },
    "B-expressive": { ...all.expressive },
    "C-quicker-exit": {
      ...all.expressive,
      exitMs: 350,
      holdMinMs: 1200,
    },
    "D-stronger-hold": {
      ...all.expressive,
      holdMinMs: 1800,
      exitMs: 500,
    },
  };
  return Object.entries(variants).map(([name, preset]) =>
    validateCandidate(name, preset),
  );
}

function printCandidates(results) {
  console.log("Hard boundaries (runtime rules, not AI decisions):");
  for (const [key, [lo, hi]] of Object.entries(BOUNDS)) {
    console.log(`  ${key}: ${lo}..${hi}`);
  }
  console.log("\nCandidate review:");
  for (const r of results) {
    console.log(
      `  ${r.accepted ? "ACCEPT" : "REJECT"}  ${r.name.padEnd(22)} ` +
        `total=${String(r.estimatedReactionMs).padStart(5)}ms` +
        (r.issues.length
          ? `\n         - ${r.issues.join("\n         - ")}`
          : ""),
    );
  }
  const rejected = results.filter((r) => !r.accepted);
  process.exitCode = rejected.length ? 1 : 0;
}

// -------------------------------------------------------------- demo/review ---

function demo() {
  const t0 = 10_000;
  const events = [];
  const push = (atMs, type, data) => events.push({ atMs, type, data });
  const state = (atMs, phase, reaction = "drag") =>
    push(atMs, "state", {
      action: reaction ? "held_drag" : "idle_calm",
      baseAction: "idle_calm",
      reaction,
      phase,
      priority: reaction ? 100 : 0,
      intensity: reaction ? 1 : 0,
    });

  push(t0, "pointer_down", {});
  push(t0 + 8, "drag_threshold", { motionLevel: "normal" });
  state(t0 + 12, "enter");
  for (const [offset, frameIndex] of [
    [12, 0],
    [260, 1],
    [510, 2],
  ]) {
    push(t0 + offset, "visible_frame", {
      clipId: "held_drag",
      frameIndex,
      fps: 4,
      phase: "enter",
    });
    push(t0 + offset, "draw", {
      action: "held_drag",
      clipId: "held_drag",
      frameIndex,
      phase: "enter",
    });
  }

  // Enter act finished while still held -> anger act loops frames 4-6.
  state(t0 + 760, "hold");
  push(t0 + 800, "pointer_up", { reason: "release" });
  for (let t = t0 + 760; t <= t0 + 2_250; t += 50) {
    const frameIndex = ANGER_FRAMES[Math.floor((t - t0 - 760) / 250) % 3];
    push(t, "visible_frame", {
      clipId: "held_drag",
      frameIndex,
      fps: 4,
      phase: "hold",
    });
    push(t, "draw", {
      action: "held_drag",
      clipId: "held_drag",
      frameIndex,
      phase: "hold",
    });
  }

  // Release re-started the 1500ms hold; the 7-8 exit follows it.
  state(t0 + 2_300, "exit");
  for (const [offset, frameIndex] of [
    [2_300, 6],
    [2_550, 7],
  ]) {
    push(t0 + offset, "visible_frame", {
      clipId: "held_drag",
      frameIndex,
      fps: 4,
      phase: "exit",
    });
    push(t0 + offset, "draw", {
      action: "held_drag",
      clipId: "held_drag",
      frameIndex,
      phase: "exit",
    });
  }
  state(t0 + 2_800, "none", null);
  console.log(JSON.stringify(events, null, 2));
}

const RUBRIC = [
  [
    "节奏",
    "是否看得见 1-3 进入、4-6 循环、7-8 回退三段，且不靠整体提速制造活泼",
  ],
  ["情绪识别", "不看代码也能说出它生气了；4-6 连续可读时长达到所选预设下限"],
  ["过渡", "进入生气后松手一定经过 7-8 回退；像素帧不做默认半透明交叉淡化"],
  ["反馈同步", "身体回弹与情绪顶点同拍；右上角 token 用量 gadget 不被遮挡"],
  ["角色一致性", "三档帧序列与时长一致，只改次级运动幅度"],
  ["打扰感", "连续触发会降强；短拖不演回退，长拖不会显得拖沓"],
];

function review() {
  console.log("桌宠动画评审表（7 分量表，分开评分，不合并成总分）");
  for (const [name, question] of RUBRIC) {
    console.log(`  ${name.padEnd(8)} □1 □2 □3 □4 □5 □6 □7   ${question}`);
  }
  console.log("\n必答反噬项：太慢 / 太凶 / 太吵 / 反应迟钝");
}

// ------------------------------------------------------------------- main ---

function main() {
  const [command, ...args] = process.argv.slice(2);
  try {
    switch (command) {
      case "analyze": {
        if (!args[0]) throw new Error("usage: analyze <telemetry.json|->");
        printReport(analyze(normalizeEvents(loadJson(args[0], "telemetry"))));
        break;
      }
      case "candidates": {
        const idx = args.indexOf("--propose");
        if (idx >= 0) {
          if (!args[idx + 1]) throw new Error("--propose needs a JSON file");
          const proposed = loadJson(args[idx + 1], "proposed presets");
          const list = Array.isArray(proposed)
            ? proposed
            : Object.entries(proposed).map(([name, preset]) => ({
                name,
                ...preset,
              }));
          printCandidates(
            list.map((c, i) =>
              validateCandidate(c.name ?? `proposed-${i + 1}`, c),
            ),
          );
        } else {
          printCandidates(generateCandidates());
        }
        break;
      }
      case "demo":
        demo();
        break;
      case "review":
        review();
        break;
      default:
        console.log(
          "usage: node scripts/pet-animation-lab.mjs <analyze|candidates|demo|review> [args]",
        );
        process.exitCode = 1;
    }
  } catch (error) {
    console.error(`[pet-animation-lab] ${error.message}`);
    process.exitCode = 1;
  }
}

main();
