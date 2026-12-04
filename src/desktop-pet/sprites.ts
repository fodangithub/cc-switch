import manifestJson from "@/assets/desktop-pet/miss-whale/manifest.json";
import mainPng from "@/assets/desktop-pet/miss-whale/main.png";
import standIdlePng from "@/assets/desktop-pet/miss-whale/stand-idle.png";
import idlePng from "@/assets/desktop-pet/miss-whale/idle.png";
import fallingAsleepPng from "@/assets/desktop-pet/miss-whale/falling-asleep.png";
import sleepingPng from "@/assets/desktop-pet/miss-whale/sleeping.png";
import slowTokenPng from "@/assets/desktop-pet/miss-whale/slow-token-transit.png";
import fastTokenPng from "@/assets/desktop-pet/miss-whale/fast-token-transit.png";
import grepPng from "@/assets/desktop-pet/miss-whale/grep.png";
import webSearchPng from "@/assets/desktop-pet/miss-whale/web-search.png";
import bashTerminalPng from "@/assets/desktop-pet/miss-whale/bash-terminal.png";
import editWritePng from "@/assets/desktop-pet/miss-whale/edit-write.png";
import thinkPng from "@/assets/desktop-pet/miss-whale/think.png";
import subagentPng from "@/assets/desktop-pet/miss-whale/subagent.png";
import milestoneCelebratePng from "@/assets/desktop-pet/miss-whale/milestone-celebrate.png";
import errorFailoverPng from "@/assets/desktop-pet/miss-whale/error-failover.png";
import patHappyPng from "@/assets/desktop-pet/miss-whale/pat-happy.png";
import dragHeldPng from "@/assets/desktop-pet/miss-whale/drag-held.png";

import type { PetClipId, PetSpriteManifest } from "./types";

export const MISS_WHALE_MANIFEST = manifestJson as PetSpriteManifest;
export const MISS_WHALE_AVATAR_URL: string = mainPng;

export const MISS_WHALE_CLIP_URLS: Record<PetClipId, string> = {
  idle_calm: standIdlePng,
  idle_fish: idlePng,
  falling_asleep: fallingAsleepPng,
  sleep: sleepingPng,
  token_slow: slowTokenPng,
  token_fast: fastTokenPng,
  read_book: grepPng,
  web_computer: webSearchPng,
  terminal_hack: bashTerminalPng,
  craft_edit: editWritePng,
  think_cloud: thinkPng,
  summon_subagent: subagentPng,
  celebrate_milestone: milestoneCelebratePng,
  failover_alert: errorFailoverPng,
  patted: patHappyPng,
  held_drag: dragHeldPng,
};

export interface LoadedSpritePack {
  manifest: PetSpriteManifest;
  images: Record<PetClipId, HTMLImageElement>;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

let cachedPackPromise: Promise<LoadedSpritePack> | null = null;

export function loadMissWhalePack(): Promise<LoadedSpritePack> {
  if (!cachedPackPromise) {
    cachedPackPromise = Promise.all(
      (Object.keys(MISS_WHALE_CLIP_URLS) as PetClipId[]).map(async (clipId) => {
        const img = await loadImage(MISS_WHALE_CLIP_URLS[clipId]);
        return [clipId, img] as const;
      }),
    ).then((entries) => {
      const images = Object.fromEntries(entries) as Record<
        PetClipId,
        HTMLImageElement
      >;
      return {
        manifest: MISS_WHALE_MANIFEST,
        images,
      };
    });
  }
  return cachedPackPromise;
}
