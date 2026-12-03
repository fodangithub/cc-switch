import type { PetAction } from "./types";

export type ToolPetAction =
  | "web_computer"
  | "read_book"
  | "terminal_hack"
  | "craft_edit"
  | "summon_subagent";

const WEB_KEYWORDS = new Set([
  "web",
  "fetch",
  "browse",
  "browser",
  "url",
  "http",
  "https",
  "curl",
  "playwright",
  "puppeteer",
  "google",
  "duckduckgo",
  "perplexity",
  "tavily",
  "brave",
  "exa",
  "online",
]);

const READ_KEYWORDS = new Set([
  "grep",
  "ripgrep",
  "rg",
  "read",
  "glob",
  "find",
  "ls",
  "list",
  "cat",
  "view",
  "open",
  "search",
  "inspect",
  "head",
  "tail",
  "tree",
  "outline",
  "symbol",
  "definition",
  "reference",
  "references",
  "file",
  "files",
]);

const TERMINAL_KEYWORDS = new Set([
  "bash",
  "shell",
  "sh",
  "zsh",
  "exec",
  "execute",
  "stdin",
  "terminal",
  "command",
  "run",
  "powershell",
  "pwsh",
  "cmd",
  "test",
  "build",
  "lint",
  "git",
]);

const CRAFT_KEYWORDS = new Set([
  "edit",
  "write",
  "patch",
  "replace",
  "create",
  "insert",
  "delete",
  "remove",
  "rename",
  "move",
  "mkdir",
  "refactor",
  "format",
  "notebook",
  "str",
  "multi",
  "apply",
  "update",
]);

const SUBAGENT_KEYWORDS = new Set([
  "agent",
  "subagent",
  "task",
  "delegate",
  "spawn",
  "swarm",
  "workflow",
  "team",
]);

/**
 * Split camelCase, PascalCase, snake_case, kebab-case, and non-alphanumeric delimiters
 * into lowercase word tokens.
 */
export function tokenizeToolName(toolName: string): string[] {
  if (!toolName) return [];
  const withSpaces = toolName
    // Split camelCase / PascalCase boundaries (e.g. WebSearch -> Web Search, HTMLParser -> HTML Parser)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    // Replace any non-alphanumeric chars with spaces
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .toLowerCase();

  if (!withSpaces) return [];
  return withSpaces.split(/\s+/).filter(Boolean);
}

/**
 * Prioritized classifier mapping arbitrary CLI / MCP tool names to Miss Whale actions.
 * Order matters: `web_search` matches `web_computer` (Priority 1), not `read_book` (Priority 2).
 */
export function classifyTool(toolName: string): ToolPetAction {
  const tokens = tokenizeToolName(toolName);
  const lower = toolName.trim().toLowerCase();

  // Priority 1: Web Computer (laptop + globe + magnifying glass)
  if (
    lower.includes("web_search") ||
    lower.includes("web_fetch") ||
    tokens.some((t) => WEB_KEYWORDS.has(t))
  ) {
    return "web_computer";
  }

  // Priority 2: Read Book (grep / file search / read / inspect)
  // Note: handle `apply_patch`, `str_replace`, `multi_edit`, `write_file`, `edit_file` before generic `file`
  if (
    lower.includes("apply_patch") ||
    lower.includes("str_replace") ||
    lower.includes("multi_edit") ||
    tokens.some((t) => t === "edit" || t === "write" || t === "patch" || t === "replace")
  ) {
    return "craft_edit";
  }

  if (tokens.some((t) => READ_KEYWORDS.has(t))) {
    return "read_book";
  }

  // Priority 3: Terminal Hack (bash / shell / exec / run_command / git)
  if (tokens.some((t) => TERMINAL_KEYWORDS.has(t))) {
    return "terminal_hack";
  }

  // Priority 4: Craft Edit (create / delete / refactor / notebook / etc.)
  if (tokens.some((t) => CRAFT_KEYWORDS.has(t))) {
    return "craft_edit";
  }

  // Priority 5: Summon Subagent (Agent / delegate_task / swarm / generic mcp__* or mcp_*)
  if (
    lower.startsWith("mcp__") ||
    lower.startsWith("mcp_") ||
    tokens.some((t) => SUBAGENT_KEYWORDS.has(t))
  ) {
    return "summon_subagent";
  }

  // Default fallback for unknown custom tools: summon_subagent (magical tool invocation)
  return "summon_subagent";
}

export function getActionIcon(action: PetAction): string {
  switch (action) {
    case "web_computer":
      return "🌐";
    case "read_book":
      return "📖";
    case "terminal_hack":
      return "💻";
    case "craft_edit":
      return "✏️";
    case "summon_subagent":
      return "✨";
    case "think_cloud":
      return "💭";
    case "token_fast":
      return "⚡";
    case "token_slow":
      return "🐾";
    case "celebrate_milestone":
      return "🎉";
    case "failover_alert":
    case "budget_hot":
      return "💧";
    case "patted":
      return "❤️";
    default:
      return "🐋";
  }
}

export function formatToolPillLabel(toolName: string, maxLen = 24): string {
  const clean = toolName.trim();
  if (clean.length <= maxLen) return clean;
  // For long mcp__server__tool names, keep the trailing action segment readable
  if (clean.startsWith("mcp__")) {
    const parts = clean.split("__").filter(Boolean);
    const short = parts.slice(-2).join(":");
    if (short.length <= maxLen) return short;
    return `${short.slice(0, maxLen - 1)}…`;
  }
  return `${clean.slice(0, maxLen - 1)}…`;
}
