#!/usr/bin/env python3
"""
Preprocess Miss Whale pixel-art sprite sheets (both 4-frame 4x1 and 8-frame 4x2 grids)
into optimized, transparent, baseline-aligned PNG strips (1024x256 or 2048x256) + manifest.json.

Usage:
  python scripts/process-pet-sprites.py --input F:\\tmp\\ds-miss-whale --input-8f F:\\tmp\\ds-miss-whale-8f
"""

from __future__ import annotations

import argparse
import json
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy import ndimage

FRAME_SIZE = 384
MARGIN_PX = 8

# Clip definitions supporting both 4-frame and 8-frame manifests seamlessly
CLIPS: list[dict[str, Any]] = [
    {
        "id": "idle_calm",
        "stem": "stand-idle",
        "output": "stand-idle.png",
        "fps4": 2.8,
        "fps8": 5.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "feet",
    },
    {
        "id": "idle_fish",
        "stem": "idle",
        "output": "idle.png",
        "fps4": 4.0,
        "fps8": 7.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "oneShot": True,
        "align": "feet",
    },
    {
        "id": "falling_asleep",
        "stem": "falling-asleep",
        "output": "falling-asleep.png",
        "fps4": 2.2,
        "fps8": 3.6,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "doze4": [0, 1],
        "doze8": [0, 1, 2, 3],
        "oneShot": True,
        "align": "head",
    },
    {
        "id": "sleep",
        "stem": "sleeping",
        "output": "sleeping.png",
        "fps4": 1.8,
        "fps8": 3.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "head",
    },
    {
        "id": "token_slow",
        "stem": "slow-token-transit",
        "output": "slow-token-transit.png",
        "fps4": 4.5,
        "fps8": 8.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "feet",
    },
    {
        "id": "token_fast",
        "stem": "fast-token-transit",
        "output": "fast-token-transit.png",
        "fps4": 7.0,
        "fps8": 11.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "feet",
    },
    {
        "id": "read_book",
        "stem": "grep",
        "output": "grep.png",
        "fps4": 4.5,
        "fps8": 7.5,
        "loop4": [0, 1, 2],
        "loop8": [0, 1, 2, 3, 4, 5],
        "finish4": [3],
        "finish8": [6, 7],
        "finishHoldMs": 700,
        "align": "feet",
    },
    {
        "id": "web_computer",
        "stem": "web-search",
        "output": "web-search.png",
        "fps4": 4.5,
        "fps8": 7.5,
        "loop4": [0, 1, 2],
        "loop8": [0, 1, 2, 3, 4, 5],
        "finish4": [3],
        "finish8": [6, 7],
        "finishHoldMs": 700,
        "align": "feet",
    },
    {
        "id": "terminal_hack",
        "stem": "bash-terminal",
        "output": "bash-terminal.png",
        "fps4": 5.5,
        "fps8": 8.5,
        "loop4": [0, 1, 2],
        "loop8": [0, 1, 2, 3, 4, 5],
        "finish4": [3],
        "finish8": [6, 7],
        "finishHoldMs": 800,
        "align": "feet",
    },
    {
        "id": "craft_edit",
        "stem": "edit-write",
        "output": "edit-write.png",
        "fps4": 4.5,
        "fps8": 7.5,
        "loop4": [0, 1, 2],
        "loop8": [0, 1, 2, 3, 4, 5],
        "finish4": [3],
        "finish8": [6, 7],
        "finishHoldMs": 700,
        "align": "feet",
    },
    {
        "id": "think_cloud",
        "stem": "think",
        "output": "think.png",
        "fps4": 3.0,
        "fps8": 5.5,
        "loop4": [0, 1, 2],
        "loop8": [0, 1, 2, 3, 4, 5],
        "finish4": [3],
        "finish8": [6, 7],
        "finishHoldMs": 650,
        "align": "feet",
        "preserveWhiteCavities": True,
    },
    {
        "id": "summon_subagent",
        "stem": "subagent",
        "output": "subagent.png",
        "fps4": 5.0,
        "fps8": 8.5,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "feet",
        "cleanRibbonCavities": True,
    },
    {
        "id": "celebrate_milestone",
        "stem": "milestone-celebrate",
        "output": "milestone-celebrate.png",
        "fps4": 5.5,
        "fps8": 9.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "oneShot": True,
        "align": "feet_preserve_jump",
    },
    {
        "id": "failover_alert",
        "stem": "error-failover",
        "output": "error-failover.png",
        "fps4": 4.5,
        "fps8": 7.5,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "budget4": [1, 2],
        "budget8": [2, 3, 4, 5],
        "oneShot": True,
        "align": "feet_preserve_jump",
    },
    {
        "id": "patted",
        "stem": "pat-happy",
        "output": "pat-happy.png",
        "fps4": 5.0,
        "fps8": 8.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "oneShot": True,
        "align": "feet",
    },
    {
        "id": "held_drag",
        "stem": "drag-held",
        "output": "drag-held.png",
        "fps4": 5.5,
        "fps8": 9.0,
        "loop4": [0, 1, 2, 3],
        "loop8": [0, 1, 2, 3, 4, 5, 6, 7],
        "align": "head",
    },
]


def compute_exterior_bg(rgb: np.ndarray) -> np.ndarray:
    h, w, _ = rgb.shape
    r = rgb[:, :, 0].astype(np.int16)
    g = rgb[:, :, 1].astype(np.int16)
    b = rgb[:, :, 2].astype(np.int16)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    chroma = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    bg_cand = (lum >= 242) & (chroma <= 18)

    lbl, n = ndimage.label(bg_cand)
    border_labels = set(
        np.unique(
            np.concatenate([lbl[0, :], lbl[-1, :], lbl[:, 0], lbl[:, -1]])
        ).tolist()
    ) - {0}

    # Also treat huge sealed inter-sprite pure-white pockets (e.g. tightly packed 4x2 sheets
    # where adjacent sprites' hair/tails bridge across a gap) as exterior background.
    min_sealed_gap_area = max(8000, int(h * w * 0.01))
    slices = ndimage.find_objects(lbl)
    for idx in range(1, n + 1):
        if idx in border_labels:
            continue
        sl = slices[idx - 1]
        if sl is None:
            continue
        sub = lbl[sl] == idx
        if int(sub.sum()) >= min_sealed_gap_area:
            if float(lum[sl][sub].mean()) >= 253.0 and float(chroma[sl][sub].mean()) <= 1.5:
                border_labels.add(idx)

    return np.isin(lbl, list(border_labels))


def clean_trapped_white_cavities(
    rgb: np.ndarray,
    ext_bg: np.ndarray,
    body_boxes: list[tuple[int, int, int, int]],
    *,
    preserve_white_cavities: bool = False,
    clean_ribbon_cavities: bool = False,
) -> np.ndarray:
    if preserve_white_cavities:
        return ext_bg

    r = rgb[:, :, 0].astype(np.int16)
    g = rgb[:, :, 1].astype(np.int16)
    b = rgb[:, :, 2].astype(np.int16)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    chroma = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)

    pure_white = (lum >= 248) & (chroma <= 8) & (~ext_bg)
    lbl, n = ndimage.label(pure_white)
    if n == 0:
        return ext_bg

    h, w, _ = rgb.shape
    area_scale = max(1.0, (h * w) / (1376.0 * 768.0))
    min_area = int(round(120 * area_scale))
    max_area = int(round(20000 * area_scale))
    ribbon_min_area = int(round(1000 * area_scale))

    extra_bg = np.zeros_like(ext_bg)
    slices = ndimage.find_objects(lbl)
    for idx, sl in enumerate(slices, start=1):
        if sl is None:
            continue
        ys, xs = sl
        sub_mask = lbl[sl] == idx
        area = int(sub_mask.sum())
        if area < min_area or area > max_area:
            continue
        cy = (ys.start + ys.stop) * 0.5
        cx = (xs.start + xs.stop) * 0.5

        containing_box = None
        for bx0, by0, bx1, by1 in body_boxes:
            if bx0 <= cx <= bx1 and by0 <= cy <= by1:
                containing_box = (bx0, by0, bx1, by1)
                break
        if containing_box is None:
            continue

        bx0, by0, bx1, by1 = containing_box
        bw = max(1, bx1 - bx0)
        bh = max(1, by1 - by0)
        rel_x = (cx - bx0) / bw
        rel_y = (cy - by0) / bh

        if clean_ribbon_cavities:
            # Enclosed white background inside orbiting magic ribbons (never apron or tiny headband frills)
            if area >= ribbon_min_area and rel_y < 0.65:
                mean_lum = float(lum[sl][sub_mask].mean())
                mean_chroma = float(chroma[sl][sub_mask].mean())
                if mean_lum >= 252.0 and mean_chroma <= 3.0:
                    extra_bg[sl] |= sub_mask
                    continue

        in_headband_face = (0.08 <= rel_y <= 0.52) and (0.20 <= rel_x <= 0.80)
        in_torso_skirt_socks = (0.48 <= rel_y <= 0.99) and (0.18 <= rel_x <= 0.72)
        if in_headband_face or in_torso_skirt_socks:
            continue

        mean_lum = float(lum[sl][sub_mask].mean())
        mean_chroma = float(chroma[sl][sub_mask].mean())
        if mean_lum >= 253.0 and mean_chroma <= 2.5:
            extra_bg[sl] |= sub_mask

    return ext_bg | extra_bg


def build_rgba_with_defringe(rgb: np.ndarray, ext_bg: np.ndarray) -> np.ndarray:
    h, w, _ = rgb.shape
    rf = rgb[:, :, 0].astype(np.float32)
    gf = rgb[:, :, 1].astype(np.float32)
    bf = rgb[:, :, 2].astype(np.float32)
    lum = 0.299 * rf + 0.587 * gf + 0.114 * bf
    min_c = np.minimum(np.minimum(rf, gf), bf)
    max_c = np.maximum(np.maximum(rf, gf), bf)
    chroma = max_c - min_c

    alpha = np.where(ext_bg, 0.0, 1.0).astype(np.float32)
    out_r = rf.copy()
    out_g = gf.copy()
    out_b = bf.copy()

    # Exterior cool/green pastel glow un-blending (excludes warm peach skin tones)
    cool_or_green_glow = (gf >= rf + 6.0) | (bf >= rf - 4.0)
    light_colored = (~ext_bg) & (lum >= 198.0) & (chroma >= 16.0) & cool_or_green_glow
    seed = ndimage.binary_dilation(ext_bg, iterations=2) & light_colored
    if np.any(seed):
        glow_mask = ndimage.binary_propagation(seed, mask=light_colored)
        a_glow = np.clip(((255.0 - min_c) / 255.0) * 1.45, 0.0, 1.0)
        a_glow = np.where(lum < 195.0, np.maximum(a_glow, 0.85), a_glow)
        inv = 1.0 - a_glow
        safe_a = np.maximum(a_glow, 0.04)
        ur = np.clip((rf - 255.0 * inv) / safe_a, 0.0, 255.0)
        ug = np.clip((gf - 255.0 * inv) / safe_a, 0.0, 255.0)
        ub = np.clip((bf - 255.0 * inv) / safe_a, 0.0, 255.0)
        alpha = np.where(glow_mask, a_glow, alpha)
        out_r = np.where(glow_mask, ur, out_r)
        out_g = np.where(glow_mask, ug, out_g)
        out_b = np.where(glow_mask, ub, out_b)

    border1 = ndimage.binary_dilation(ext_bg, iterations=1) & (~ext_bg)
    border2 = ndimage.binary_dilation(ext_bg, iterations=2) & (~ext_bg) & (~border1)
    dark_outline = (~ext_bg) & (lum < 95.0)
    near_dark = ndimage.binary_dilation(dark_outline, iterations=2)

    fringe1 = border1 & (chroma < 22.0) & (lum > 145.0) & near_dark
    fringe2 = border2 & (chroma < 18.0) & (lum > 205.0) & near_dark
    fringe = fringe1 | fringe2

    if np.any(fringe):
        a_fringe = np.clip((242.0 - lum) / (242.0 - 115.0), 0.0, 1.0)
        a_fringe = np.where(lum >= 225.0, 0.0, a_fringe)
        safe_a = np.maximum(a_fringe, 0.08)
        inv = 1.0 - a_fringe
        dr = np.clip((rf - 255.0 * inv) / safe_a, 18.0, 255.0)
        dg = np.clip((gf - 255.0 * inv) / safe_a, 20.0, 255.0)
        db = np.clip((bf - 255.0 * inv) / safe_a, 45.0, 255.0)
        alpha = np.where(fringe, np.minimum(alpha, a_fringe), alpha)
        out_r = np.where(fringe, dr, out_r)
        out_g = np.where(fringe, dg, out_g)
        out_b = np.where(fringe, db, out_b)

    soft_edge = border1 & (lum > 232.0) & (chroma < 16.0)
    alpha = np.where(
        soft_edge, np.minimum(alpha, np.clip((246.0 - lum) / 24.0, 0.0, 1.0)), alpha
    )

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[:, :, 0] = np.clip(np.round(out_r), 0, 255).astype(np.uint8)
    rgba[:, :, 1] = np.clip(np.round(out_g), 0, 255).astype(np.uint8)
    rgba[:, :, 2] = np.clip(np.round(out_b), 0, 255).astype(np.uint8)
    rgba[:, :, 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    return rgba


def watershed_split_component(
    comp_mask: np.ndarray, core_masks: dict[int, np.ndarray]
) -> np.ndarray:
    ys, xs = np.where(comp_mask)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1

    sub = comp_mask[y0:y1, x0:x1]
    sh, sw = sub.shape
    sub2 = sub[::2, ::2]
    h2, w2 = sub2.shape
    edt2 = ndimage.distance_transform_edt(sub2)
    max_edt = float(edt2.max())
    max_bucket = max(1, int(np.ceil(max_edt * 2.0)))
    pri = np.clip(np.round(edt2 * 2.0).astype(np.int32), 0, max_bucket)

    labels2 = np.zeros((h2, w2), dtype=np.int16)
    buckets: list[deque[tuple[int, int]]] = [deque() for _ in range(max_bucket + 1)]

    for fid, cmask in core_masks.items():
        cm2 = cmask[y0:y1, x0:x1][::2, ::2] & sub2
        labels2[cm2] = fid + 1
        border = cm2 & (~ndimage.binary_erosion(cm2))
        bys, bxs = np.where(border)
        for py, px in zip(bys.tolist(), bxs.tolist()):
            buckets[pri[py, px]].append((py, px))

    cur_b = max_bucket
    while cur_b >= 0:
        q = buckets[cur_b]
        while q:
            py, px = q.popleft()
            lbl_val = labels2[py, px]
            if py > 0 and sub2[py - 1, px] and labels2[py - 1, px] == 0:
                labels2[py - 1, px] = lbl_val
                p = pri[py - 1, px]
                buckets[p if p <= cur_b else cur_b].append((py - 1, px))
            if py + 1 < h2 and sub2[py + 1, px] and labels2[py + 1, px] == 0:
                labels2[py + 1, px] = lbl_val
                p = pri[py + 1, px]
                buckets[p if p <= cur_b else cur_b].append((py + 1, px))
            if px > 0 and sub2[py, px - 1] and labels2[py, px - 1] == 0:
                labels2[py, px - 1] = lbl_val
                p = pri[py, px - 1]
                buckets[p if p <= cur_b else cur_b].append((py, px - 1))
            if px + 1 < w2 and sub2[py, px + 1] and labels2[py, px + 1] == 0:
                labels2[py, px + 1] = lbl_val
                p = pri[py, px + 1]
                buckets[p if p <= cur_b else cur_b].append((py, px + 1))
        cur_b -= 1

    full_labels = np.repeat(np.repeat(labels2, 2, axis=0), 2, axis=1)[:sh, :sw]
    unassigned = sub & (full_labels == 0)
    if np.any(unassigned):
        _, nearest_idx = ndimage.distance_transform_edt(
            full_labels == 0, return_indices=True
        )
        full_labels[unassigned] = full_labels[
            nearest_idx[0][unassigned], nearest_idx[1][unassigned]
        ]

    out = np.zeros(comp_mask.shape, dtype=np.int16)
    out[y0:y1, x0:x1] = np.where(sub, full_labels, 0)
    return out


def extract_frames(
    rgb: np.ndarray,
    expected_frames: int,
    *,
    preserve_white_cavities: bool = False,
    clean_ribbon_cavities: bool = False,
) -> tuple[np.ndarray, list[np.ndarray], list[np.ndarray], list[tuple[int, int, int, int]]]:
    """
    Segment a 4-frame (4x1) or 8-frame (4x2) sprite sheet into `expected_frames`
    ordered masks (left-to-right, top-to-bottom).
    """
    ext_bg = compute_exterior_bg(rgb)
    fg = ~ext_bg
    h, w = fg.shape

    fg_half = fg[::2, ::2]
    min_core_area = max(
        300,
        int(fg_half.size * (0.0022 if expected_frames == 8 else 0.0045)),
    )
    cores_half: list[tuple[float, float, np.ndarray]] = []

    for rad in [0, 1, 2, 3, 4, 6, 8, 12, 16, 22, 28]:
        if rad == 0:
            er = fg_half
        else:
            yy, xx = np.ogrid[-rad : rad + 1, -rad : rad + 1]
            disk = (xx * xx + yy * yy) <= rad * rad
            er = ndimage.binary_erosion(fg_half, structure=disk)
        elbl, en = ndimage.label(er)
        if en < expected_frames:
            continue
        sizes = ndimage.sum(er, elbl, range(1, en + 1))
        big = sorted(
            [(float(s), i + 1) for i, s in enumerate(sizes) if s > min_core_area],
            reverse=True,
        )
        if len(big) >= expected_frames:
            top = big[:expected_frames]
            cores_half = []
            for _, bid in top:
                cm = elbl == bid
                cy, cx = ndimage.center_of_mass(cm)
                cores_half.append((float(cy), float(cx), cm))
            break

    if len(cores_half) != expected_frames:
        # Fallback for tightly packed 4x2 / 4x1 sheets where hair/tails touch across cells:
        # seed one interior core per grid cell from the foreground distance transform, then let
        # watershed_split_component cleanly separate touching boundaries along the valley ridge.
        rows, cols = (2, 4) if expected_frames == 8 else (1, 4)
        hh, hw = fg_half.shape
        dist_half = ndimage.distance_transform_edt(fg_half)
        cores_half = []
        for r in range(rows):
            y0 = int(round(r * hh / rows))
            y1 = int(round((r + 1) * hh / rows))
            for c in range(cols):
                x0 = int(round(c * hw / cols))
                x1 = int(round((c + 1) * hw / cols))
                cell_d = dist_half[y0:y1, x0:x1]
                max_d = float(cell_d.max())
                if max_d < 3.0:
                    continue
                # Keep the single largest core component above 60% of the cell's peak EDT
                seed_sub = cell_d >= (max_d * 0.60)
                slbl, sn = ndimage.label(seed_sub)
                if sn == 0:
                    continue
                ssizes = ndimage.sum(seed_sub, slbl, range(1, sn + 1))
                best_id = int(np.argmax(ssizes)) + 1
                cm = np.zeros_like(fg_half, dtype=bool)
                cm[y0:y1, x0:x1] = slbl == best_id
                cy, cx = ndimage.center_of_mass(cm)
                cores_half.append((float(cy), float(cx), cm))

    if len(cores_half) != expected_frames:
        raise RuntimeError(
            f"Failed to isolate {expected_frames} body cores (found {len(cores_half)})"
        )

    # Sort cores in reading order: for 8 frames (4x2), split into Row 0 (top 4) and Row 1 (bottom 4)
    if expected_frames == 8:
        cores_half.sort(key=lambda t: t[0])
        row0 = sorted(cores_half[:4], key=lambda t: t[1])
        row1 = sorted(cores_half[4:], key=lambda t: t[1])
        ordered_cores = row0 + row1
    else:
        ordered_cores = sorted(cores_half, key=lambda t: t[1])

    core_masks: list[np.ndarray] = []
    for _, _, cm_half in ordered_cores:
        cm_full = np.repeat(np.repeat(cm_half, 2, axis=0), 2, axis=1)[:h, :w] & fg
        core_masks.append(cm_full)

    flbl, fn = ndimage.label(fg, structure=np.ones((3, 3)))
    frame_body_masks = [np.zeros((h, w), dtype=bool) for _ in range(expected_frames)]
    detached_comp_ids: list[int] = []

    comp_to_cores: dict[int, list[int]] = {}
    for fid, cm in enumerate(core_masks):
        for cid in np.unique(flbl[cm]):
            if cid != 0:
                comp_to_cores.setdefault(int(cid), []).append(fid)

    comp_slices = ndimage.find_objects(flbl)
    for cid in range(1, fn + 1):
        sl = comp_slices[cid - 1]
        if sl is None:
            continue
        touched = comp_to_cores.get(cid, [])
        if len(touched) == 1:
            frame_body_masks[touched[0]][sl] |= flbl[sl] == cid
        elif len(touched) > 1:
            comp_mask = np.zeros((h, w), dtype=bool)
            comp_mask[sl] = flbl[sl] == cid
            ws = watershed_split_component(
                comp_mask, {fid: core_masks[fid] for fid in touched}
            )
            for fid in touched:
                frame_body_masks[fid][sl] |= ws[sl] == (fid + 1)
        else:
            detached_comp_ids.append(cid)

    body_boxes: list[tuple[int, int, int, int]] = []
    for fid in range(expected_frames):
        ys, xs = np.where(frame_body_masks[fid])
        body_boxes.append((int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1))

    frame_masks = [m.copy() for m in frame_body_masks]
    if detached_comp_ids:
        dist_maps = [
            ndimage.distance_transform_edt(~m[::2, ::2]) for m in frame_body_masks
        ]
        # For 4x2 sheets, floating effects above Row 2 heads (hearts, Zzz, stars) can sit
        # slightly closer to Row 1 shoes than Row 2 heads. Nothing floats beneath Row 1's
        # shoes, so any detached prop below Row 1's bottom feet line belongs to Row 2 (4..7).
        row0_feet_cutoff = (
            float(np.median([b[3] for b in body_boxes[:4]])) - 4.0
            if expected_frames == 8
            else float(h)
        )
        for cid in detached_comp_ids:
            sl = comp_slices[cid - 1]
            sub = flbl[sl] == cid
            if int(sub.sum()) < 6:
                continue
            ys, xs = np.where(sub)
            cy_full = sl[0].start + float(ys.mean())
            cy = min(max(int(cy_full // 2), 0), dist_maps[0].shape[0] - 1)
            cx = min(max(int((sl[1].start + xs.mean()) // 2), 0), dist_maps[0].shape[1] - 1)
            candidates = (
                range(4, 8)
                if expected_frames == 8 and cy_full >= row0_feet_cutoff
                else range(expected_frames)
            )
            best_fid = min(candidates, key=lambda f: float(dist_maps[f][cy, cx]))
            frame_masks[best_fid][sl] |= sub

    ext_bg_clean = clean_trapped_white_cavities(
        rgb,
        ext_bg,
        body_boxes,
        preserve_white_cavities=preserve_white_cavities,
        clean_ribbon_cavities=clean_ribbon_cavities,
    )
    rgba_full = build_rgba_with_defringe(rgb, ext_bg_clean)
    for fid in range(expected_frames):
        frame_masks[fid] &= ~ext_bg_clean

    return rgba_full, frame_masks, frame_body_masks, body_boxes


def premultiplied_resize(rgba: np.ndarray, new_w: int, new_h: int) -> Image.Image:
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    pm = np.empty_like(rgba, dtype=np.uint8)
    pm[:, :, :3] = np.clip(np.round(rgba[:, :, :3].astype(np.float32) * a), 0, 255).astype(np.uint8)
    pm[:, :, 3] = rgba[:, :, 3]

    img = Image.fromarray(pm, mode="RGBA").resize((new_w, new_h), Image.Resampling.LANCZOS)
    arr = np.array(img, dtype=np.float32)
    aa = arr[:, :, 3:4] / 255.0
    out = np.zeros_like(arr, dtype=np.uint8)
    safe_a = np.maximum(aa, 1e-4)
    out[:, :, :3] = np.where(
        aa > 0.01, np.clip(np.round(arr[:, :, :3] / safe_a), 0, 255), 0
    ).astype(np.uint8)
    out[:, :, 3] = np.clip(np.round(arr[:, :, 3]), 0, 255).astype(np.uint8)
    return Image.fromarray(out, mode="RGBA")


def save_quantized_png(img: Image.Image, path: Path) -> int:
    q = img.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
    q.save(path, format="PNG", optimize=True)
    return path.stat().st_size


def process_main_portrait(src_path: Path, dst_path: Path) -> int:
    rgb = np.array(Image.open(src_path).convert("RGB"))
    ext_bg = compute_exterior_bg(rgb)
    rgba = build_rgba_with_defringe(rgb, ext_bg)
    ys, xs = np.where(rgba[:, :, 3] > 10)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    crop = rgba[y0:y1, x0:x1]
    ch, cw = crop.shape[:2]
    usable = FRAME_SIZE - 2 * MARGIN_PX
    scale = min(usable / cw, usable / ch)
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))
    resized = premultiplied_resize(crop, nw, nh)
    canvas = Image.new("RGBA", (FRAME_SIZE, FRAME_SIZE), (0, 0, 0, 0))
    canvas.paste(resized, ((FRAME_SIZE - nw) // 2, (FRAME_SIZE - nh) // 2))
    return save_quantized_png(canvas, dst_path)


def find_clip_source(stem: str, dir4: Path, dir8: Path | None) -> tuple[Path, int]:
    if dir8 and dir8.is_dir():
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            p = dir8 / f"{stem}{ext}"
            if p.is_file():
                return p, 8
    for ext in (".jpg", ".png", ".jpeg", ".webp"):
        p = dir4 / f"{stem}{ext}"
        if p.is_file():
            return p, 4
    raise FileNotFoundError(f"Missing sprite sheet for {stem}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Process Miss Whale 4-frame / 8-frame sprite sheets")
    parser.add_argument("--input", default=r"F:\tmp\ds-miss-whale")
    parser.add_argument("--input-8f", default=r"F:\tmp\ds-miss-whale-8f")
    parser.add_argument("--output", default=r"src\assets\desktop-pet\miss-whale")
    parser.add_argument("--contact-sheet", default=None)
    args = parser.parse_args()

    src_dir4 = Path(args.input)
    src_dir8 = Path(args.input_8f) if args.input_8f else None
    out_dir = Path(args.output)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Pass 1: Extract every sheet and normalize each clip to a unified character height
    # so 4-frame (4x1) and 8-frame (4x2) sheets render Miss Whale at the EXACT same scale!
    extracted: dict[str, dict[str, Any]] = {}
    stand_body_h = 0.0

    print("Pass 1: Segmenting all 15 sprite sheets (auto 8-frame / 4-frame)...")
    for clip in CLIPS:
        src_path, n_frames = find_clip_source(clip["stem"], src_dir4, src_dir8)
        rgb = np.array(Image.open(src_path).convert("RGB"))
        rgba_full, frame_masks, frame_body_masks, body_boxes = extract_frames(
            rgb,
            n_frames,
            preserve_white_cavities=bool(clip.get("preserveWhiteCavities", False)),
            clean_ribbon_cavities=bool(clip.get("cleanRibbonCavities", False)),
        )

        # For 8-frame (4x2), compute grounded feet per row so jump offsets stay accurate per row
        frames_data = []
        row_grounded = []
        if n_frames == 8:
            row_grounded = [
                max(b[3] for b in body_boxes[:4]),
                max(b[3] for b in body_boxes[4:]),
            ]
        else:
            row_grounded = [max(b[3] for b in body_boxes)]

        body_heights = [b[3] - b[1] for b in body_boxes]
        clip_median_h = float(np.median(body_heights))

        for fid in range(n_frames):
            fmask = frame_masks[fid]
            bmask = frame_body_masks[fid]
            ys, xs = np.where(fmask)
            fy0, fy1 = int(ys.min()), int(ys.max()) + 1
            fx0, fx1 = int(xs.min()), int(xs.max()) + 1

            bx0, by0, bx1, by1 = body_boxes[fid]
            upper_y_end = by0 + int((by1 - by0) * 0.65)
            upper_mask = bmask[by0:upper_y_end, bx0:bx1]
            _, uxs = np.where(upper_mask)
            cx = bx0 + float(np.median(uxs)) if len(uxs) > 0 else (bx0 + bx1) * 0.5

            cut = rgba_full[fy0:fy1, fx0:fx1].copy()
            cut[~fmask[fy0:fy1, fx0:fx1], 3] = 0

            row_idx = fid // 4 if n_frames == 8 else 0
            frames_data.append(
                {
                    "cut": cut,
                    "fx0": fx0,
                    "fy0": fy0,
                    "fx1": fx1,
                    "fy1": fy1,
                    "bx0": bx0,
                    "by0": by0,
                    "bx1": bx1,
                    "by1": by1,
                    "cx": cx,
                    "grounded_feet_y": row_grounded[row_idx],
                }
            )

        extracted[clip["id"]] = {
            "clip": clip,
            "n_frames": n_frames,
            "source": src_path.name,
            "median_body_h": clip_median_h,
            "frames": frames_data,
        }
        if clip["id"] == "idle_calm":
            stand_body_h = clip_median_h

    # Normalize every clip to target character body height (~264 px inside 384x384 cell)
    # so all 16 high-res 8-frame strips render Miss Whale razor-sharp even at Extra Large (280px)!
    target_body_h = 264.0
    baseline_y = 324
    center_x = FRAME_SIZE // 2
    usable_half_w = (FRAME_SIZE - 2 * MARGIN_PX) * 0.5

    # Check if any frame exceeds bounds at target_body_h and scale down slightly if needed
    max_scale_ratio = 1.0
    for info in extracted.values():
        clip_scale = target_body_h / max(1.0, info["median_body_h"])
        align = info["clip"]["align"]
        for f in info["frames"]:
            if align == "feet":
                anchor_y = float(f["by1"])
            elif align == "feet_preserve_jump":
                anchor_y = float(f["grounded_feet_y"])
            else:
                anchor_y = float(f["by0"]) + info["median_body_h"]
            above = (anchor_y - f["fy0"]) * clip_scale
            below = (f["fy1"] - anchor_y) * clip_scale
            half_w = max(f["cx"] - f["fx0"], f["fx1"] - f["cx"]) * clip_scale
            if above > baseline_y - MARGIN_PX:
                max_scale_ratio = min(max_scale_ratio, (baseline_y - MARGIN_PX) / above)
            if below > FRAME_SIZE - baseline_y - MARGIN_PX:
                max_scale_ratio = min(
                    max_scale_ratio, (FRAME_SIZE - baseline_y - MARGIN_PX) / below
                )
            if half_w > usable_half_w:
                max_scale_ratio = min(max_scale_ratio, usable_half_w / half_w)

    effective_body_h = target_body_h * max_scale_ratio
    print(f"Unified character body height={effective_body_h:.1f}px, baseline_y={baseline_y}")

    total_bytes = 0
    manifest_clips: dict[str, Any] = {}
    all_strips_for_qa: list[tuple[str, Image.Image]] = []

    main_bytes = process_main_portrait(src_dir4 / "main.jpg", out_dir / "main.png")
    total_bytes += main_bytes
    print(f"  main.png                     : {main_bytes / 1024:6.1f} KB")

    max_frames_per_strip = 4
    for clip in CLIPS:
        info = extracted[clip["id"]]
        n_frames = info["n_frames"]
        max_frames_per_strip = max(max_frames_per_strip, n_frames)
        align = clip["align"]
        clip_scale = effective_body_h / max(1.0, info["median_body_h"])
        strip = Image.new("RGBA", (FRAME_SIZE * n_frames, FRAME_SIZE), (0, 0, 0, 0))

        for fid, f in enumerate(info["frames"]):
            cut = f["cut"]
            ch, cw = cut.shape[:2]
            nw = max(1, int(round(cw * clip_scale)))
            nh = max(1, int(round(ch * clip_scale)))
            resized = premultiplied_resize(cut, nw, nh)

            if align == "feet":
                anchor_y = float(f["by1"])
            elif align == "feet_preserve_jump":
                anchor_y = float(f["grounded_feet_y"])
            else:
                anchor_y = float(f["by0"]) + info["median_body_h"]

            dx = int(round(center_x - (f["cx"] - f["fx0"]) * clip_scale))
            dy = int(round(baseline_y - (anchor_y - f["fy0"]) * clip_scale))
            dx = max(0, min(FRAME_SIZE - nw, dx))
            dy = max(0, min(FRAME_SIZE - nh, dy))

            cell = Image.new("RGBA", (FRAME_SIZE, FRAME_SIZE), (0, 0, 0, 0))
            cell.paste(resized, (dx, dy))
            strip.paste(cell, (fid * FRAME_SIZE, 0))

        out_path = out_dir / clip["output"]
        sz = save_quantized_png(strip, out_path)
        total_bytes += sz
        all_strips_for_qa.append((clip["id"], strip))
        print(f"  {clip['output']:28s} ({n_frames}f): {sz / 1024:6.1f} KB")

        is8 = n_frames == 8
        entry: dict[str, Any] = {
            "file": clip["output"],
            "fps": clip["fps8"] if is8 else clip["fps4"],
            "loopFrames": clip["loop8"] if is8 else clip["loop4"],
        }
        if "finish4" in clip:
            ff = clip["finish8"] if is8 else clip["finish4"]
            entry["finishFrame"] = ff[-1]
            entry["finishFrames"] = ff
            entry["finishHoldMs"] = clip["finishHoldMs"]
        if clip.get("oneShot"):
            entry["oneShot"] = True
        if "doze4" in clip:
            entry["dozeFrames"] = clip["doze8"] if is8 else clip["doze4"]
        if "budget4" in clip:
            entry["budgetFrames"] = clip["budget8"] if is8 else clip["budget4"]
        manifest_clips[clip["id"]] = entry

    idle_strip = np.array(all_strips_for_qa[0][1])
    idle_f0 = idle_strip[:, :FRAME_SIZE, 3] > 20
    hys, hxs = np.where(idle_f0)
    hitbox = {
        "x": round(float(hxs.min()) / FRAME_SIZE, 3),
        "y": round(float(hys.min()) / FRAME_SIZE, 3),
        "w": round(float(hxs.max() - hxs.min() + 1) / FRAME_SIZE, 3),
        "h": round(float(hys.max() - hys.min() + 1) / FRAME_SIZE, 3),
    }

    manifest = {
        "id": "miss-whale",
        "name": "Miss Whale",
        "avatar": "main.png",
        "frameWidth": FRAME_SIZE,
        "frameHeight": FRAME_SIZE,
        "framesPerStrip": max_frames_per_strip,
        "hitbox": hitbox,
        "clips": manifest_clips,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    print(
        f"\nTotal processed assets: {total_bytes / 1024:.1f} KB ({total_bytes / (1024 * 1024):.2f} MB)"
    )
    print(f"Manifest written to: {manifest_path}")


if __name__ == "__main__":
    main()
