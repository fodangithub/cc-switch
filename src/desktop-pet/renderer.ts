import type { LoadedSpritePack } from "./sprites";
import type { MilestoneAccessory, PetReactionLayer, PetSize } from "./types";
import type { PetVisualFrame } from "./brain";

export const PET_SIZE_PX: Record<PetSize, number> = {
  small: 128,
  normal: 168,
  large: 216,
  xlarge: 280,
};

const APP_ORB_COLORS: Record<string, { fill: string; glow: string }> = {
  claude: { fill: "#F08C6C", glow: "rgba(240, 140, 108, 0.55)" },
  codex: { fill: "#34D399", glow: "rgba(52, 211, 153, 0.55)" },
  gemini: { fill: "#60A5FA", glow: "rgba(96, 165, 250, 0.55)" },
  agy: { fill: "#818CF8", glow: "rgba(129, 140, 248, 0.55)" },
  workbuddy: { fill: "#2DD4BF", glow: "rgba(45, 212, 191, 0.55)" },
  codebuddy: { fill: "#38BDF8", glow: "rgba(56, 189, 248, 0.55)" },
  opencode: { fill: "#A78BFA", glow: "rgba(167, 139, 250, 0.55)" },
  grokbuild: { fill: "#FBBF24", glow: "rgba(251, 191, 36, 0.55)" },
  default: { fill: "#38BDF8", glow: "rgba(56, 189, 248, 0.55)" },
};

/**
 * Draw crisp pixel-art Miss Whale sprite frame + floating milestone badge +
 * optional multi-session companion orbs on a DPR-aware HTML5 canvas.
 */
export function renderPetCanvas(
  ctx: CanvasRenderingContext2D,
  pack: LoadedSpritePack,
  frame: PetVisualFrame,
  canvasWidth: number,
  canvasHeight: number,
  petSizePx: number,
  nowMs: number,
): void {
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  const sheet = pack.images[frame.clipId] ?? pack.images.idle_calm;
  if (!sheet) return;

  const fw = pack.manifest.frameWidth;
  const fh = pack.manifest.frameHeight;
  const sx = frame.frameIndex * fw;

  // Secondary motion belongs to the reaction layer, not the base clip. Body,
  // badge and orbs share one anchor so the silhouette never tears apart.
  const reaction: PetReactionLayer | null = frame.reaction ?? null;
  const offsetY = reaction ? reaction.bobPx + reaction.settlePx : 0;

  // Anchor pet cleanly near the bottom-center of the canvas so bubbles float above her head
  const dx = Math.round((canvasWidth - petSizePx) * 0.5);
  const dy = Math.round(canvasHeight - petSizePx - 14) + offsetY;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  const flipHorizontally =
    (frame.action === "token_slow" || frame.action === "token_fast") &&
    frame.facing === "right";
  if (flipHorizontally) {
    ctx.save();
    ctx.translate(dx + petSizePx, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(sheet, sx, 0, fw, fh, 0, dy, petSizePx, petSizePx);
    ctx.restore();
  } else {
    ctx.drawImage(sheet, sx, 0, fw, fh, dx, dy, petSizePx, petSizePx);
  }

  // Subtle vertical bob synchronized with frame index for floating accessories/orbs
  const bob = Math.sin(nowMs / 480) * 2.2;

  // 0. Short-lived sparkles for the happy entry beat only. The upper-right
  //    corner is reserved for the token-usage gadget — never draw anything there.
  if (reaction?.sparkle) {
    drawSparkles(
      ctx,
      dx + petSizePx * 0.14,
      dy + petSizePx * 0.22,
      petSizePx / 168,
      nowMs,
    );
  }

  // 1. Floating Pixel Milestone Badge cleanly beside Miss Whale's right side
  //    (clear of her headband, visor, thought cloud, and sleep/drag poses)
  if (frame.accessory !== "none") {
    const badgeX = dx + petSizePx * 0.94;
    const badgeY = dy + petSizePx * 0.24 + bob;
    drawPixelMilestoneBadge(
      ctx,
      frame.accessory,
      badgeX,
      badgeY,
      petSizePx / 168,
    );
  }

  // 2. Multi-Session Companion Orbs (up to 3 tiny app-colored pixel orbs when > 1 session is active)
  if (frame.companionApps.length > 1) {
    drawCompanionOrbs(
      ctx,
      frame.companionApps.slice(0, 3),
      dx + petSizePx * 0.08,
      dy + petSizePx * 0.34,
      petSizePx / 168,
      nowMs,
    );
  }
}

/** Three short-lived pixel sparkles for the happy entry beat only. */
function drawSparkles(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  nowMs: number,
): void {
  const s = Math.max(2, Math.round(2.4 * scale));
  const spots = [
    { dx: 0, dy: 0, phase: 0 },
    { dx: 11 * scale, dy: -9 * scale, phase: 1.4 },
    { dx: -8 * scale, dy: 10 * scale, phase: 2.6 },
  ];
  ctx.save();
  ctx.fillStyle = "#FDE68A";
  for (const spot of spots) {
    ctx.globalAlpha =
      0.35 + 0.65 * Math.abs(Math.sin(nowMs / 260 + spot.phase));
    const cx = Math.round(x + spot.dx);
    const cy = Math.round(y + spot.dy);
    ctx.fillRect(cx - s / 2, cy - s * 1.5, s, s * 3);
    ctx.fillRect(cx - s * 1.5, cy - s / 2, s * 3, s);
  }
  ctx.restore();
}

/** Crisp 9x9 hand-authored pixel-art badge icons matching Miss Whale's dark navy outline palette. */
function drawPixelMilestoneBadge(
  ctx: CanvasRenderingContext2D,
  accessory: Exclude<MilestoneAccessory, "none">,
  cx: number,
  cy: number,
  scale: number,
): void {
  const p = Math.max(2, Math.round(2.4 * scale));
  const outline = "#1E2246";

  const patterns: Record<
    Exclude<MilestoneAccessory, "none">,
    { grid: string[]; palette: Record<string, string> }
  > = {
    star: {
      palette: {
        O: outline,
        Y: "#FACC15",
        L: "#FEF08A",
        D: "#EAB308",
      },
      grid: [
        "....O....",
        "...OYO...",
        ".OOYLYOO.",
        "OYYLYYDY.",
        ".OYYYYDO.",
        "..OYDYO..",
        ".OYO.OYO.",
        ".OO...OO.",
      ],
    },
    flower: {
      palette: {
        O: outline,
        P: "#F472B6",
        L: "#FBCFE8",
        C: "#FDE047",
      },
      grid: [
        "..OO.OO..",
        ".OPLOLPO.",
        "OPPPOPPPO",
        ".OOPCPPO.",
        "OPPCCCPPO",
        ".OPPPPDO.",
        "..OOPOO..",
        "...OOO...",
      ],
    },
    bow: {
      palette: {
        O: outline,
        R: "#F43F5E",
        L: "#FDA4AF",
        D: "#BE123C",
      },
      grid: [
        ".OO...OO.",
        "ORLO.OLRO",
        "ORROOORRO",
        ".OORDRRO.",
        "..ORORO..",
        ".ORO.ORO.",
        ".OO...OO.",
      ],
    },
    crown: {
      palette: {
        O: outline,
        G: "#F59E0B",
        L: "#FDE68A",
        J: "#38BDF8",
      },
      grid: [
        "O...O...O",
        "OG.OGO.GO",
        "OGLGLGLGO",
        "OGGGJGGGO",
        "OGGGGGGG0".replace("0", "O"),
        ".OOOOOOO.",
      ],
    },
  };

  const spec = patterns[accessory];
  const rows = spec.grid.length;
  const cols = spec.grid[0].length;
  const ox = Math.round(cx - (cols * p) / 2);
  const oy = Math.round(cy - (rows * p) / 2);

  ctx.save();
  // Subtle crisp drop shadow (no translucent circle blob behind the pixel badge)
  ctx.shadowColor = "rgba(15, 23, 42, 0.35)";
  ctx.shadowBlur = 4;
  ctx.shadowOffsetY = 1;

  for (let r = 0; r < rows; r++) {
    const row = spec.grid[r];
    for (let c = 0; c < cols; c++) {
      const ch = row[c];
      const color = spec.palette[ch];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(ox + c * p, oy + r * p, p, p);
    }
  }
  ctx.restore();
}

function drawCompanionOrbs(
  ctx: CanvasRenderingContext2D,
  apps: string[],
  baseX: number,
  baseY: number,
  scale: number,
  nowMs: number,
): void {
  const r = Math.max(4, Math.round(5.5 * scale));
  ctx.save();
  apps.forEach((app, idx) => {
    const colors = APP_ORB_COLORS[app.toLowerCase()] ?? APP_ORB_COLORS.default;
    const phase = nowMs / 550 + idx * 2.1;
    const ox = Math.round(baseX + Math.cos(phase) * 4 * scale);
    const oy = Math.round(
      baseY + idx * (16 * scale) + Math.sin(phase) * 3.5 * scale,
    );

    // Outer glow
    ctx.fillStyle = colors.glow;
    ctx.beginPath();
    ctx.arc(ox, oy, r * 1.65, 0, Math.PI * 2);
    ctx.fill();

    // Dark navy pixel border
    ctx.fillStyle = "#1E2246";
    ctx.beginPath();
    ctx.arc(ox, oy, r + 1.2, 0, Math.PI * 2);
    ctx.fill();

    // Orb body
    ctx.fillStyle = colors.fill;
    ctx.beginPath();
    ctx.arc(ox, oy, r, 0, Math.PI * 2);
    ctx.fill();

    // Crisp pixel highlight specular dot
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(
      ox - Math.round(r * 0.45),
      oy - Math.round(r * 0.45),
      Math.max(2, Math.round(2 * scale)),
      Math.max(2, Math.round(2 * scale)),
    );
  });
  ctx.restore();
}
