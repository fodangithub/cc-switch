export interface PetTexts {
  todayTokens: string;
  input: string;
  output: string;
  cache: string;
  cost: string;
  busiest: string;
  nextMilestone: string;
  allMilestonesDone: string;
  openUsage: string;
  menuToggleUsage: string;
  menuOpenUsage: string;
  menuQuietMode: string;
  menuMotion: string;
  menuSize: string;
  menuSettings: string;
  menuHidePet: string;
  motionCalm: string;
  motionNormal: string;
  motionLively: string;
  sizeSmall: string;
  sizeNormal: string;
  sizeLarge: string;
  sizeXLarge: string;
  noActivityYet: string;
}

const ZH_TEXTS: PetTexts = {
  todayTokens: "今日 Token",
  input: "输入",
  output: "输出",
  cache: "缓存",
  cost: "预估费用",
  busiest: "主力",
  nextMilestone: "距下一里程碑",
  allMilestonesDone: "今日里程碑已全部达成 👑",
  openUsage: "打开用量统计 →",
  menuToggleUsage: "显示 / 隐藏今日统计",
  menuOpenUsage: "打开用量统计",
  menuQuietMode: "安静模式",
  menuMotion: "活泼程度",
  menuSize: "尺寸",
  menuSettings: "宠物设置…",
  menuHidePet: "隐藏桌面宠物",
  motionCalm: "安静",
  motionNormal: "标准",
  motionLively: "活泼",
  sizeSmall: "小",
  sizeNormal: "中",
  sizeLarge: "大",
  sizeXLarge: "特大",
  noActivityYet: "今日暂无调用记录",
};

const EN_TEXTS: PetTexts = {
  todayTokens: "Today's Tokens",
  input: "In",
  output: "Out",
  cache: "Cache",
  cost: "Est. Cost",
  busiest: "Top",
  nextMilestone: "Next milestone",
  allMilestonesDone: "All daily milestones unlocked 👑",
  openUsage: "Open Usage →",
  menuToggleUsage: "Toggle Today's Usage",
  menuOpenUsage: "Open Usage Dashboard",
  menuQuietMode: "Quiet Mode",
  menuMotion: "Motion",
  menuSize: "Size",
  menuSettings: "Pet Settings…",
  menuHidePet: "Hide Pet",
  motionCalm: "Calm",
  motionNormal: "Normal",
  motionLively: "Lively",
  sizeSmall: "S",
  sizeNormal: "M",
  sizeLarge: "L",
  sizeXLarge: "XL",
  noActivityYet: "No token activity yet today",
};

const JA_TEXTS: PetTexts = {
  todayTokens: "本日のトークン",
  input: "入力",
  output: "出力",
  cache: "キャッシュ",
  cost: "推定コスト",
  busiest: "主力",
  nextMilestone: "次のマイルストーン",
  allMilestonesDone: "全マイルストーン達成 👑",
  openUsage: "使用統計を開く →",
  menuToggleUsage: "本日の統計を表示 / 非表示",
  menuOpenUsage: "使用統計を開く",
  menuQuietMode: "おやすみモード",
  menuMotion: "モーション",
  menuSize: "サイズ",
  menuSettings: "ペット設定…",
  menuHidePet: "ペットを隠す",
  motionCalm: "控えめ",
  motionNormal: "標準",
  motionLively: "活発",
  sizeSmall: "小",
  sizeNormal: "中",
  sizeLarge: "大",
  sizeXLarge: "特大",
  noActivityYet: "本日の利用記録はありません",
};

export function getPetTexts(language: string): PetTexts {
  const lower = (language || "en").toLowerCase();
  if (lower.startsWith("zh")) return ZH_TEXTS;
  if (lower.startsWith("ja")) return JA_TEXTS;
  return EN_TEXTS;
}

export function formatTokensCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
