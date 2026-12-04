import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, FolderPlus, X } from "lucide-react";
import { toast } from "@/lib/toast";
import type { SettingsFormState } from "@/hooks/useSettings";
import { desktopPetApi } from "@/lib/api/desktopPet";
import {
  ALL_SESSION_WATCHERS,
  DEFAULT_DESKTOP_PET_SETTINGS,
  type DesktopPetSettings,
  type PetClipId,
  type PetMotionLevel,
  type PetSize,
  type SessionWatcherId,
} from "@/desktop-pet/types";
import {
  loadMissWhalePack,
  MISS_WHALE_AVATAR_URL,
  type LoadedSpritePack,
} from "@/desktop-pet/sprites";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSwitchRow,
} from "@/components/settings/SettingsLayout";

interface DesktopPetSectionProps {
  settings: SettingsFormState;
  onAutoSave: (updates: Partial<SettingsFormState>) => Promise<boolean>;
}

interface SandboxItem {
  action: string;
  clipId: PetClipId;
  icon: string;
  labelKey: string;
  frames?: number[];
  fps: number;
}

const SANDBOX_ITEMS: SandboxItem[] = [
  { action: "grep", clipId: "read_book", icon: "📖", labelKey: "grep", fps: 4.5 },
  { action: "web-search", clipId: "web_computer", icon: "🌐", labelKey: "webSearch", fps: 4.5 },
  { action: "bash-terminal", clipId: "terminal_hack", icon: "💻", labelKey: "bashTerminal", fps: 5.5 },
  { action: "edit-write", clipId: "craft_edit", icon: "✏️", labelKey: "editWrite", fps: 4.5 },
  { action: "think", clipId: "think_cloud", icon: "💭", labelKey: "think", fps: 3.0 },
  { action: "subagent", clipId: "summon_subagent", icon: "✨", labelKey: "subagent", fps: 5.0 },
  { action: "slow-token-transit", clipId: "token_slow", icon: "🚶", labelKey: "slowToken", fps: 4.5 },
  { action: "fast-token-transit", clipId: "token_fast", icon: "🏃", labelKey: "fastToken", fps: 7.0 },
  { action: "idle", clipId: "idle_fish", icon: "🐟", labelKey: "idleFish", fps: 4.0 },
  { action: "sleep", clipId: "sleep", icon: "💤", labelKey: "sleep", fps: 3.0 },
  { action: "milestone-celebrate", clipId: "celebrate_milestone", icon: "🎉", labelKey: "milestone", fps: 5.5 },
  { action: "error-failover", clipId: "failover_alert", icon: "💧", labelKey: "failover", fps: 4.5 },
  { action: "pat-happy", clipId: "patted", icon: "❤️", labelKey: "patHappy", fps: 5.0 },
];

const BUDGET_PRESETS: Array<{ label: string; value: number | null }> = [
  { label: "Off", value: null },
  { label: "2M", value: 2_000_000 },
  { label: "10M", value: 10_000_000 },
  { label: "50M", value: 50_000_000 },
];

const POLL_PRESETS: Array<{ label: string; ms: number }> = [
  { label: "0.5s", ms: 500 },
  { label: "1s", ms: 1000 },
  { label: "1.5s", ms: 1500 },
  { label: "3s", ms: 3000 },
  { label: "5s", ms: 5000 },
];

const WATCHER_OPTIONS: Array<{ id: SessionWatcherId; labelKey: string }> = [
  { id: "claude", labelKey: "claude" },
  { id: "codex", labelKey: "codex" },
  { id: "gemini", labelKey: "gemini" },
  { id: "workbuddy", labelKey: "workbuddy" },
  { id: "agy", labelKey: "agy" },
  { id: "codebuddy", labelKey: "codebuddy" },
];

export function DesktopPetSection({
  settings,
  onAutoSave,
}: DesktopPetSectionProps) {
  const { t } = useTranslation();
  const pet: DesktopPetSettings = {
    ...DEFAULT_DESKTOP_PET_SETTINGS,
    ...(settings.desktopPet ?? {}),
  };

  const [previewClip, setPreviewClip] = useState<{
    clipId: PetClipId;
    frames: number[];
    fps: number;
    action: string;
    introClipId?: PetClipId;
    introFrames?: number[];
  }>({
    clipId: "idle_calm",
    frames: [0, 1, 2, 3, 4, 5, 6, 7],
    fps: 5.0,
    action: "stand-idle",
  });
  const [pack, setPack] = useState<LoadedSpritePack | null>(null);
  const [budgetDraft, setBudgetDraft] = useState<string>(
    pet.dailyTokenBudget ? String(pet.dailyTokenBudget) : "",
  );
  const [pollDraft, setPollDraft] = useState<string>(
    String(pet.sessionTailerPollMs ?? 1000),
  );
  const [customDirDraft, setCustomDirDraft] = useState<string>("");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    setBudgetDraft(pet.dailyTokenBudget ? String(pet.dailyTokenBudget) : "");
  }, [pet.dailyTokenBudget]);

  useEffect(() => {
    setPollDraft(String(pet.sessionTailerPollMs ?? 1000));
  }, [pet.sessionTailerPollMs]);

  useEffect(() => {
    let alive = true;
    loadMissWhalePack()
      .then((loaded) => {
        if (alive) setPack(loaded);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Inline live animated Miss Whale preview inside Settings
  useEffect(() => {
    if (!pack) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const size = 112;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let step = 0;
    const introLen = previewClip.introFrames?.length ?? 0;
    const draw = () => {
      const inIntro = Boolean(previewClip.introClipId && step < introLen);
      const activeClipId = inIntro ? previewClip.introClipId! : previewClip.clipId;
      const sheet = pack.images[activeClipId] ?? pack.images.idle_calm;
      if (!sheet) return;
      const frameIdx = inIntro
        ? previewClip.introFrames![step]
        : previewClip.frames[(step - introLen) % previewClip.frames.length];
      ctx.clearRect(0, 0, size, size);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(
        sheet,
        frameIdx * pack.manifest.frameWidth,
        0,
        pack.manifest.frameWidth,
        pack.manifest.frameHeight,
        0,
        0,
        size,
        size,
      );
      step += 1;
    };

    draw();
    const intervalMs = Math.max(110, Math.round(1000 / previewClip.fps));
    const id = window.setInterval(draw, intervalMs);
    return () => window.clearInterval(id);
  }, [pack, previewClip]);

  const updatePet = async (patch: Partial<DesktopPetSettings>) => {
    const next: DesktopPetSettings = { ...pet, ...patch };
    await onAutoSave({ desktopPet: next });
  };

  const handleSandboxTrigger = async (item: SandboxItem) => {
    const meta = pack?.manifest.clips[item.clipId];
    const sheet = pack?.images[item.clipId];
    const fw = pack?.manifest.frameWidth || 384;
    const clipFrames = sheet
      ? Math.max(1, Math.round(sheet.width / fw))
      : (meta?.loopFrames?.length ?? 8);
    const allFrames = Array.from({ length: clipFrames }, (_, i) => i);
    const fallingSheet = pack?.images.falling_asleep;
    const fallingCount = fallingSheet ? Math.max(1, Math.round(fallingSheet.width / fw)) : 8;
    setPreviewClip({
      clipId: item.clipId,
      frames: allFrames,
      fps: meta?.fps ?? item.fps,
      action: item.action,
      ...(item.action === "sleep"
        ? {
            introClipId: "falling_asleep" as PetClipId,
            introFrames: Array.from({ length: fallingCount }, (_, i) => i),
          }
        : {}),
    });
    try {
      await desktopPetApi.triggerDemo(item.action);
      if (!pet.enabled) {
        await onAutoSave({ desktopPet: { ...pet, enabled: true } });
      }
    } catch (err) {
      toast.error(
        t("settings.desktopPet.demoFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  const handleBudgetCommit = () => {
    const trimmed = budgetDraft.trim();
    if (!trimmed) {
      if (pet.dailyTokenBudget != null) {
        void updatePet({ dailyTokenBudget: null });
      }
      return;
    }
    const parsed = Number.parseInt(trimmed.replace(/[,_\s]/g, ""), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setBudgetDraft(pet.dailyTokenBudget ? String(pet.dailyTokenBudget) : "");
      return;
    }
    if (parsed !== pet.dailyTokenBudget) {
      void updatePet({ dailyTokenBudget: parsed });
    }
  };

  const activeWatchers = Array.isArray(pet.sessionWatchers)
    ? pet.sessionWatchers
    : [...ALL_SESSION_WATCHERS];
  const customDirs = Array.isArray(pet.customWatchDirs)
    ? pet.customWatchDirs
    : [];

  const handleToggleWatcher = (id: SessionWatcherId) => {
    const exists = activeWatchers.includes(id);
    const next = exists
      ? activeWatchers.filter((w) => w !== id)
      : [...activeWatchers, id];
    void updatePet({ sessionWatchers: next });
  };

  const handlePollCommit = () => {
    const parsed = Number.parseInt(pollDraft.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setPollDraft(String(pet.sessionTailerPollMs ?? 1000));
      return;
    }
    const clamped = Math.min(10_000, Math.max(250, parsed));
    setPollDraft(String(clamped));
    if (clamped !== pet.sessionTailerPollMs) {
      void updatePet({ sessionTailerPollMs: clamped });
    }
  };

  const handleAddCustomDir = () => {
    const trimmed = customDirDraft.trim();
    if (!trimmed) return;
    if (!customDirs.includes(trimmed)) {
      void updatePet({ customWatchDirs: [...customDirs, trimmed] });
    }
    setCustomDirDraft("");
  };

  const handleRemoveCustomDir = (dir: string) => {
    void updatePet({
      customWatchDirs: customDirs.filter((d) => d !== dir),
    });
  };

  return (
    <>
      <SettingsBlock title={t("settings.desktopPet.overview")}>
        <SettingsCard>
          <div className="flex items-center gap-4 px-4 py-3.5">
            <div className="relative flex h-28 w-28 shrink-0 items-center justify-center rounded-xl border border-border bg-subtle/60">
              {pack ? (
                <canvas
                  ref={canvasRef}
                  className="h-28 w-28"
                  aria-label="Miss Whale preview"
                />
              ) : (
                <img
                  src={MISS_WHALE_AVATAR_URL}
                  alt="Miss Whale"
                  className="h-24 w-24 object-contain"
                />
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-sm font-semibold text-fg-1">
                {t("settings.desktopPet.mascotName")}
              </div>
              <p className="text-xs leading-relaxed text-fg-3">
                {t("settings.desktopPet.mascotDescription")}
              </p>
              <p className="text-[11px] text-fg-3">
                {t("settings.desktopPet.interactionHint")}
              </p>
            </div>
          </div>

          <SettingsSwitchRow
            label={t("settings.desktopPet.enable")}
            description={t("settings.desktopPet.enableDescription")}
            checked={pet.enabled}
            onCheckedChange={(checked) => void updatePet({ enabled: checked })}
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.desktopPet.appearance")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.desktopPet.skin")}
            description={t("settings.desktopPet.skinDescription")}
            control={
              <div className="inline-flex items-center gap-2 rounded-control border border-border bg-subtle/60 px-2.5 py-1 text-xs font-medium text-fg-1">
                <img
                  src={MISS_WHALE_AVATAR_URL}
                  alt="Miss Whale"
                  className="h-5 w-5 rounded object-contain"
                />
                <span>Miss Whale</span>
              </div>
            }
          />
          <SettingsRow
            label={t("settings.desktopPet.size")}
            control={
              <SegmentedControl<PetSize>
                size="sm"
                aria-label={t("settings.desktopPet.size")}
                value={pet.size}
                onValueChange={(value) => void updatePet({ size: value })}
                items={[
                  { value: "small", label: t("settings.desktopPet.sizeSmall") },
                  { value: "normal", label: t("settings.desktopPet.sizeNormal") },
                  { value: "large", label: t("settings.desktopPet.sizeLarge") },
                  { value: "xlarge", label: t("settings.desktopPet.sizeXLarge") },
                ]}
              />
            }
          />
          <SettingsRow
            label={t("settings.desktopPet.motionLevel")}
            description={t("settings.desktopPet.motionLevelDescription")}
            control={
              <SegmentedControl<PetMotionLevel>
                size="sm"
                aria-label={t("settings.desktopPet.motionLevel")}
                value={pet.motionLevel}
                onValueChange={(value) => void updatePet({ motionLevel: value })}
                items={[
                  { value: "calm", label: t("settings.desktopPet.motionCalm") },
                  { value: "normal", label: t("settings.desktopPet.motionNormal") },
                  { value: "lively", label: t("settings.desktopPet.motionLively") },
                ]}
              />
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.desktopPet.behavior")}>
        <SettingsCard>
          <SettingsSwitchRow
            label={t("settings.desktopPet.reactToTools")}
            description={t("settings.desktopPet.reactToToolsDescription")}
            checked={pet.reactToTools}
            onCheckedChange={(checked) => void updatePet({ reactToTools: checked })}
          />
          <SettingsSwitchRow
            label={t("settings.desktopPet.enableSessionTailer")}
            description={t("settings.desktopPet.enableSessionTailerDescription")}
            checked={pet.enableSessionTailer}
            disabled={!pet.reactToTools}
            onCheckedChange={(checked) =>
              void updatePet({ enableSessionTailer: checked })
            }
          />
          {pet.reactToTools && pet.enableSessionTailer && (
            <>
              <SettingsRow
                label={t("settings.desktopPet.pollRate")}
                description={t("settings.desktopPet.pollRateDescription")}
                control={
                  <div className="flex flex-wrap items-center gap-1.5">
                    {POLL_PRESETS.map((preset) => {
                      const active = (pet.sessionTailerPollMs ?? 1000) === preset.ms;
                      return (
                        <Button
                          key={preset.ms}
                          type="button"
                          size="sm"
                          variant={active ? "default" : "outline"}
                          className="h-7 px-2 text-xs"
                          onClick={() =>
                            void updatePet({ sessionTailerPollMs: preset.ms })
                          }
                        >
                          {preset.label}
                        </Button>
                      );
                    })}
                    <div className="flex items-center gap-1">
                      <Input
                        type="text"
                        inputMode="numeric"
                        className="h-7 w-20 text-xs"
                        aria-label={t("settings.desktopPet.pollRate")}
                        value={pollDraft}
                        onChange={(e) => setPollDraft(e.target.value)}
                        onBlur={handlePollCommit}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handlePollCommit();
                        }}
                      />
                      <span className="text-xs text-fg-3">ms</span>
                    </div>
                  </div>
                }
              />
              <div className="border-t border-border px-4 py-3">
                <div className="mb-1 text-sm font-medium text-fg-1">
                  {t("settings.desktopPet.watchers")}
                </div>
                <p className="mb-2.5 text-xs text-fg-3">
                  {t("settings.desktopPet.watchersDescription")}
                </p>
                <div className="flex flex-wrap gap-2">
                  {WATCHER_OPTIONS.map((opt) => {
                    const enabled = activeWatchers.includes(opt.id);
                    return (
                      <Button
                        key={opt.id}
                        type="button"
                        size="sm"
                        variant={enabled ? "default" : "outline"}
                        className="h-7 gap-1.5 px-2.5 text-xs"
                        aria-pressed={enabled}
                        onClick={() => handleToggleWatcher(opt.id)}
                      >
                        {enabled && <Check className="h-3.5 w-3.5" />}
                        <span>
                          {t(`settings.desktopPet.watcherLabels.${opt.labelKey}`)}
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </div>
              <div className="border-t border-border px-4 py-3">
                <div className="mb-1 text-sm font-medium text-fg-1">
                  {t("settings.desktopPet.customWatchDirs")}
                </div>
                <p className="mb-2.5 text-xs text-fg-3">
                  {t("settings.desktopPet.customWatchDirsDescription")}
                </p>
                <div className="flex items-center gap-2">
                  <Input
                    type="text"
                    className="h-8 flex-1 text-xs"
                    placeholder={t("settings.desktopPet.customWatchDirPlaceholder")}
                    value={customDirDraft}
                    onChange={(e) => setCustomDirDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddCustomDir();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 gap-1.5 text-xs"
                    onClick={handleAddCustomDir}
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>{t("settings.desktopPet.addWatchDir")}</span>
                  </Button>
                </div>
                {customDirs.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {customDirs.map((dir) => (
                      <span
                        key={dir}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-control border border-border bg-subtle/70 px-2 py-0.5 text-xs text-fg-2"
                      >
                        <span className="truncate font-mono">{dir}</span>
                        <button
                          type="button"
                          className="text-fg-3 hover:text-fg-1"
                          onClick={() => handleRemoveCustomDir(dir)}
                          aria-label={t("settings.desktopPet.removeWatchDir")}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
          <SettingsSwitchRow
            label={t("settings.desktopPet.showToolBubbles")}
            description={t("settings.desktopPet.showToolBubblesDescription")}
            checked={pet.showToolBubbles}
            onCheckedChange={(checked) =>
              void updatePet({ showToolBubbles: checked })
            }
          />
          <SettingsSwitchRow
            label={t("settings.desktopPet.showMilestones")}
            description={t("settings.desktopPet.showMilestonesDescription")}
            checked={pet.showMilestones}
            onCheckedChange={(checked) =>
              void updatePet({ showMilestones: checked })
            }
          />
          <SettingsSwitchRow
            label={t("settings.desktopPet.quietMode")}
            description={t("settings.desktopPet.quietModeDescription")}
            checked={pet.quietMode}
            onCheckedChange={(checked) => void updatePet({ quietMode: checked })}
          />
          <SettingsRow
            label={t("settings.desktopPet.dailyTokenBudget")}
            description={t("settings.desktopPet.dailyTokenBudgetDescription")}
            control={
              <div className="flex items-center gap-1.5">
                {BUDGET_PRESETS.map((preset) => {
                  const active = (pet.dailyTokenBudget ?? null) === preset.value;
                  return (
                    <Button
                      key={preset.label}
                      type="button"
                      size="sm"
                      variant={active ? "default" : "outline"}
                      className="h-7 px-2 text-xs"
                      onClick={() => void updatePet({ dailyTokenBudget: preset.value })}
                    >
                      {preset.value === null
                        ? t("settings.desktopPet.budgetOff")
                        : preset.label}
                    </Button>
                  );
                })}
                <Input
                  type="text"
                  inputMode="numeric"
                  className="h-7 w-28 text-xs"
                  placeholder={t("settings.desktopPet.budgetPlaceholder")}
                  value={budgetDraft}
                  onChange={(e) => setBudgetDraft(e.target.value)}
                  onBlur={handleBudgetCommit}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleBudgetCommit();
                  }}
                />
              </div>
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.desktopPet.sandbox")}>
        <div className="rounded-panel border border-border bg-surface p-4">
          <p className="mb-3 text-xs text-fg-3">
            {t("settings.desktopPet.sandboxDescription")}
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {SANDBOX_ITEMS.map((item) => {
              const active = previewClip.action === item.action;
              return (
                <Button
                  key={item.action}
                  type="button"
                  size="sm"
                  variant={active ? "default" : "outline"}
                  className="justify-start gap-2 text-xs"
                  onClick={() => void handleSandboxTrigger(item)}
                >
                  <span>{item.icon}</span>
                  <span className="truncate">
                    {t(`settings.desktopPet.sandboxActions.${item.labelKey}`)}
                  </span>
                </Button>
              );
            })}
          </div>
        </div>
      </SettingsBlock>
    </>
  );
}
