# CC Switch Desktop Pet System — Requirements & Architecture Specification

> **Purpose:** Hand-off specification for implementing a built-in, always-on-top pixel-art desktop pet in **CC Switch** that reacts in real time to **token usage** and **agent loop tool calls** (e.g., opening a book on `Grep`/`Read`, sitting at a computer on `WebSearch`/`WebFetch`, typing at a terminal on `Bash`, crafting on `Edit`/`Write`).
>
> **Target Repository:** `cc-switch` (Tauri 2 + Rust backend + React/TypeScript/Vite frontend)  
> **Primary Platform:** Windows 10/11 x64 (with macOS and Linux support matching `tray_panel.rs` conventions)

---

## 1. Goals & Product Vision

Build a lightweight, delightful, non-intrusive **pixel-art desktop pet** living in a dedicated transparent always-on-top Tauri window (`desktop-pet`). The pet serves two roles:

1. **Glanceable Token Usage Monitor:** Shows today's token burn, generation pace, hourly activity, and celebratory progression milestones (unlockable pixel accessories) without forcing the user to open the main window or tray popup.
2. **Live Agent Loop Companion:** Observes what AI coding agents (Claude Code, Codex, Gemini CLI, OpenCode, etc.) are doing right now and performs matching pixel-art animations for specific tools and phases—making long agent runs legible and fun at a glance.

### Non-Goals
- Do **not** build a generic third-party UI plugin runtime for CC Switch. Implement this as a first-class built-in subsystem (similar to `tray-panel`).
- Do **not** expose raw prompts, tool arguments, file contents, or API keys in the pet UI or events. Only aggregate metrics (tokens, cost, TPS) and sanitized tool/model/app names are surfaced.
- Do **not** degrade proxy throughput or block SSE streaming on the proxy hot path.

---

## 2. Feasibility & Signal Architecture: How the Pet Knows Tool Calls & Token Usage

CC Switch already has two complementary observation layers. The desktop pet should consume a unified backend **Pet Activity Bus** (`src-tauri/src/desktop_pet/activity.rs`) fed by both layers:

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Signal Source A: Local Proxy Tap (Real-time, <100 ms latency)        │
│   • src-tauri/src/proxy/handler_context.rs  (request start / app)    │
│   • src-tauri/src/proxy/response_processor.rs (SSE stream & JSON)    │
│   • src-tauri/src/proxy/failover_switch.rs  (failover / error)       │
├──────────────────────────────────────────────────────────────────────┤
│ Signal Source B: Active Session Tailer (Direct mode, ~0.5–2 s)       │
│   • Lightweight tail of recently modified session JSONL files        │
│     (Claude ~/.claude/projects, Codex ~/.codex/sessions, etc.)       │
│     reusing directory/format conventions from session_usage*.rs      │
├──────────────────────────────────────────────────────────────────────┤
│ Signal Source C: Usage & Token Feed (Existing infrastructure)        │
│   • src-tauri/src/usage_events.rs (`usage-log-recorded` event)       │
│   • src-tauri/src/commands/usage.rs (`get_usage_summary`, trends)    │
└──────────────────────────────────┬───────────────────────────────────┘
                                   ▼
                 ┌──────────────────────────────────┐
                 │  Pet Activity Hub (Rust, in-mem) │
                 │  • Deduplicates by session_id    │
                 │  • Tracks concurrent sessions    │
                 │  • Estimates live output TPS     │
                 │  • Throttles/emits Tauri events  │
                 └─────────────────┬────────────────┘
                                   ▼
                 ┌──────────────────────────────────┐
                 │  `desktop-pet` Tauri Webview     │
                 │  • State machine + pacing queue  │
                 │  • Pixel-art canvas renderer     │
                 │  • Speech bubble + hit-testing   │
                 └──────────────────────────────────┘
```

### 2.1 Signal Source A — Proxy SSE & Non-Streaming Tap (Primary, Real-Time)

When local proxy takeover is enabled for an app, every API request and SSE frame passes through `src-tauri/src/proxy/response_processor.rs`.

**Hook points:**
1. **Request Start:** When a proxied inference request begins (with `ctx.app_type_str`, `ctx.session_id`, `ctx.outbound_model` / `ctx.request_model` from `src-tauri/src/proxy/handler_context.rs`), emit `AgentPhase::Thinking` (or `Waiting`) for `(app_type, session_id)`.
2. **SSE Hot Path (`response_processor.rs`, adjacent to `collector.observe_data(event_name, data)` around line 1248):**
   - Add a **non-blocking, fast-path sniffer** (`pet_activity::observe_sse_event`) that only runs when the desktop pet is currently enabled/visible (checked via an `AtomicBool`—zero overhead when pet is off).
   - Use cheap substring pre-checks (e.g. `"tool_use"`, `"tool_calls"`, `"function_call"`, `"functionCall"`, `"web_search"`, `"thinking"`, `"reasoning"`) before parsing JSON so normal text delta frames do not incur extra `serde_json::from_str` overhead.
   - Protocol extraction rules:
     | Wire Protocol | Thinking / Reasoning | Text Writing | Tool Call Name Extraction | Turn Complete |
     |---|---|---|---|---|
     | **Anthropic / Claude SSE** | `content_block_start` where `content_block.type == "thinking"` or `"redacted_thinking"` | `content_block_start` where `content_block.type == "text"` | `content_block_start` where `content_block.type` is `"tool_use"` or `"server_tool_use"` → `content_block.name` | `message_stop` or `message_delta.stop_reason` (`"tool_use"` keeps tool active briefly; `"end_turn"` → done) |
     | **OpenAI Chat Completions SSE** | `choices[0].delta.reasoning_content` or `delta.reasoning` non-empty | `choices[0].delta.content` non-empty | `choices[0].delta.tool_calls[i].function.name` non-empty | `choices[0].finish_reason` or `[DONE]` |
     | **OpenAI Responses / Codex SSE** | `response.output_item.added` (`item.type == "reasoning"`) or `response.reasoning_summary_text.delta` | `response.output_text.delta` | `response.output_item.added` where `item.type` is `"function_call"` / `"custom_tool_call"` → `item.name`; `"web_search_call"` → `"web_search"` | `response.completed` |
     | **Gemini SSE** | `candidates[0].content.parts[i].thought == true` | `parts[i].text` (non-thought) | `parts[i].functionCall.name` | Stream end / `finishReason` |
3. **Non-Streaming Responses (`handle_non_streaming` in `response_processor.rs`):**
   - Inspect parsed `json_value` once to extract any `tool_use` / `tool_calls` / `functionCall` names and emit the corresponding activity event.
4. **Failover & Errors (`failover_switch.rs` / `forwarder.rs`):**
   - Emit `pet-failover` when automatic failover switches providers or an upstream request fails with 429/5xx, triggering an alert/sweat-drop reaction.
5. **Request Finish / Token Delta:**
   - When `spawn_log_usage` logs a completed request (which already calls `crate::usage_events::notify_log_recorded()`), emit updated daily token stats and the per-request output TPS to the pet.

### 2.2 Signal Source B — Direct-Mode Active Session Tailer (Fallback Without Proxy)

Users who run Claude Code, Codex, or Gemini CLI **without** proxy takeover should still get tool reactions and live token updates.

- Reuse the session directory discovery from `src-tauri/src/services/session_usage.rs` (Claude `~/.claude/projects/*/*.jsonl`), `session_usage_codex.rs` (`~/.codex/sessions/YYYY/MM/DD/*.jsonl`), and `session_usage_gemini.rs`.
- **Important constraint:** Do **not** run full historical `sync_all_unlocked` on a tight loop. Instead, when the pet is enabled, run a lightweight **active-file tailer** (polling every `1.0s–1.5s`, or using OS file modification checks) that:
  1. Only inspects files whose `mtime` changed within the last **60 seconds** (at most top 5 most recently modified files per supported app).
  2. Seeks to the last read byte offset in memory (no SQLite writes required for ephemeral tool animation events) and scans newly appended JSONL lines:
     - **Claude JSONL:** `type == "assistant"` → inspect `message.content[]` for `type == "tool_use"` (`name`), `type == "thinking"`, `type == "text"`.
     - **Codex JSONL:** `type == "response_item"` → `payload.type` in `["function_call", "custom_tool_call", "web_search_call"]` (`payload.name`), plus `token_count` deltas.
  3. **Deduplication:** If a `(app_type, session_id)` received a proxy event within the last 10 seconds, ignore session-tailer tool events for that session so proxy mode stays authoritative and instant.

### 2.3 Signal Source C — Future Extension (Optional Phase 4, Out of Initial Scope)
- Optional localhost hook endpoint for CLI native hooks (e.g., Claude Code `PreToolUse` / `PostToolUse` / `Stop` hooks) for exact local tool execution start/end timestamps. Keep the `PetActivityEvent` schema source-agnostic (`source: "proxy" | "session_tail" | "hook" | "demo"`) so this can plug in later with zero frontend changes.

---

## 3. Tool-to-Pixel-Animation System

### 3.1 Tool Name Normalization & Action Classification

Tool names vary across CLIs and MCP servers (e.g., `Grep`, `grep_search`, `ripgrep`, `WebSearch`, `web_search`, `mcp__brave__brave_web_search`, `Bash`, `run_command`, `apply_patch`, `Edit`).

Implement a pure, unit-tested classifier `classifyTool(toolName: string): PetAction` (in TS, mirrored or shared cleanly):

1. Tokenize `toolName` by splitting `camelCase`, `snake_case`, `kebab-case`, and non-alphanumeric separators into lowercase words (e.g., `WebSearch` → `["web", "search"]`, `mcp__github__search_code` → `["mcp", "github", "search", "code"]`).
2. Match against prioritized action categories (order matters so `web_search` maps to **Web Computer**, not **Read Book**):

| Priority | Action ID | Sprite Sheet (`F:\tmp\ds-miss-whale`) | Frame Playback & Visual | Matched Keywords / Tool Examples |
|---|---|---|---|---|
| 1 | `web_computer` | `web-search.jpg` | Loop `[0, 1, 2]` (laptop + globe + magnifying glass), flash `[3]` (happy sparkle) on finish | `web`, `fetch`, `browse`, `browser`, `url`, `http`, `curl`, `playwright`, `puppeteer`, `google`, `duckduckgo`, `perplexity`, `tavily`, `brave`, `exa`, `online`, `web_search`, `web_fetch` |
| 2 | `read_book` | `grep.jpg` | Loop `[0, 1, 2]` (reading & flipping dark gold-trimmed book), flash `[3]` (happy match found) on finish | `grep`, `ripgrep`, `rg`, `read`, `glob`, `find`, `ls`, `list`, `cat`, `view`, `open`, `search`, `inspect`, `head`, `tail`, `tree`, `outline`, `symbol`, `definition`, `reference` |
| 3 | `terminal_hack` | `bash-terminal.jpg` | Loop `[0, 1, 2]` (green visor + holographic terminal typing), flash `[3]` (`OK/SUCCESS` peace sign) on finish | `bash`, `shell`, `sh`, `zsh`, `exec`, `execute`, `stdin`, `terminal`, `command`, `run`, `powershell`, `pwsh`, `cmd`, `test`, `build`, `lint`, `git` |
| 4 | `craft_edit` | `edit-write.jpg` | Loop `[0, 1, 2]` (oversized fountain pen sketching blue blueprint), flash `[3]` (proud smile) on finish | `edit`, `write`, `patch`, `replace`, `create`, `insert`, `delete`, `remove`, `rename`, `move`, `mkdir`, `refactor`, `format`, `notebook`, `apply_patch`, `multi_edit`, `str_replace` |
| 5 | `summon_subagent` | `subagent.jpg` | Loop `[0, 1, 2, 3]` (star wand summoning orbiting glowing whale spirits) | `agent`, `subagent`, `task`, `delegate`, `spawn`, `swarm`, `workflow`, `team`, or generic `mcp__*` not matched above |
| — | `think_cloud` | `think.jpg` | Loop `[0, 1, 2]` (empty cloud → `.` → `...`), flash `[3]` (eureka lightbulb!) when reasoning transitions to output/tool | LLM reasoning/thinking block, or waiting for first token |
| — | `token_slow` | `slow-token-transit.jpg` | Loop `[0, 1, 2, 3]` (gentle walking stride) | Streaming assistant text output at low/normal TPS (`< 50 tok/s`) |
| — | `token_fast` | `fast-token-transit.jpg` | Loop `[0, 1, 2, 3]` (energetic running stride with starry eyes & cyan sparkles) | Streaming assistant text output at high TPS (`>= 50 tok/s`) or heavy token burst |
| — | `idle_calm` | `stand-idle.jpg` | Loop `[0, 1, 2, 3]` at low FPS (breathing, `:3` blink, gentle tail sway) | Default idle (`< 30 s` without activity) |
| — | `idle_fish` | `idle.jpg` | Play `[0, 1, 2, 3]` once every ~20–30 s during calm idle (noticing & hugging little blue fish with hearts) | Periodic charming idle trick while awake and idle |
| — | `doze` | `sleep.jpg` | Loop `[0, 1]` slowly (yawning & nodding off) | Idle `30 s – 5 min` |
| — | `sleep` | `sleep.jpg` | Loop `[2, 3]` slowly (peacefully asleep with `Zzz` and sleeping bubble) | Idle `> 5 min` |

### 3.2 Special Event & Interaction Animations

| Event / State | Sprite Sheet (`F:\tmp\ds-miss-whale`) | Playback Behavior |
|---|---|---|
| `celebrate_milestone` | `milestone-celebrate.jpg` | Play `[0, 1, 2, 3]` (jump, confetti burst, golden halo sparkle, clasped hands) when crossing a daily token milestone |
| `failover_alert` | `error-failover.jpg` | Play `[0, 1, 2, 3]` (`!` startled hop → sweat drop → dizzy steam → determined puff-cheek retry) on rate-limit, upstream error, or failover |
| `budget_hot` | `error-failover.jpg` | Reuse frames `[1, 2]` (sweat drop / steam puff) + warning bubble when optional daily token/cost budget threshold is exceeded |
| `patted` | `pat-happy.jpg` | Play `[0, 1, 2, 3]` (headpat hand + happy `:3` / `^ ^` + floating pixel hearts + wave) on left-click |
| `poked` | `error-failover.jpg` (frame `[0]`) or `drag-held.jpg` (frame `[2]` `> <`) | Brief `0.8 s` startled/flustered reaction on rapid triple-click |
| `held_drag` | `drag-held.jpg` | Loop `[0, 1, 2, 3]` (dangling mid-air, kicking feet, swishing whale tail, `> <` blush) while user drags the pet across the desktop |

### 3.3 Concurrency, Priority & Pacing Rules

Real agent loops can fire 5–10 tool calls in a few seconds, or run multiple sessions (e.g., Claude Code + Codex) simultaneously. To keep animations readable and charming rather than flickering:

1. **Minimum Hold Duration:** Once a tool animation starts, hold it for at least **`2.5 s`** (configurable by motion level) before switching to the next queued action, unless interrupted by a high-priority reaction (`poked`, `held_drag`, `failover_alert`, `celebrate_milestone`).
2. **Bounded Action Queue:** Keep at most **2 pending tool actions** in the queue. If more arrive during a burst, drop intermediate ones and retain the newest so the pet catches up quickly without falling 30 seconds behind reality.
3. **Multi-Session Priority:** When multiple sessions are active at once, drive the pet's main pose from the highest-priority active session using rank:
   `web_computer` / `read_book` / `terminal_hack` / `craft_edit` / `summon_subagent` > `token_fast` / `token_slow` > `think_cloud` > `idle_calm`.
   - Optionally display tiny floating **pixel companion orbs** (up to 3) beside the pet, colored by app type (`claude`, `codex`, `gemini`, etc.), when `> 1` session is active simultaneously.
4. **Idle & Stale Safety Timeout:** If a proxy stream drops abruptly without a terminal event (or a direct-mode session exits mid-tool), auto-expire any active session state after **`45 s`** of silence so the pet never gets stuck reading a book forever.

---

## 4. Token Usage Reactions & Progression

Integrate directly with CC Switch's existing usage store (`proxy_request_logs`, `usage_events.rs`, `commands/usage.rs`):

### 4.1 Live Pace & Throughput Reactivity
- Compute a rolling **output tokens/sec (TPS)** estimate (from completed requests and/or streaming chunk cadence).
- Drive token-transit animations directly from live TPS:
  - **`< 50 tok/s`:** Play `slow-token-transit` (gentle walking stride).
  - **`>= 50 tok/s`:** Switch to `fast-token-transit` (energetic running stride with starry eyes & cyan sparkles).
- Modulate frame cadence and reaction frequency by user's `motionLevel: "calm" | "normal" | "lively"`:
  - **Calm:** Slower frame rate (`0.7×`), disable periodic `idle_fish` trick and milestone jump animations (show milestone bubble quietly).
  - **Normal (default):** Standard frame rates (see Section 5.2), `fast-token-transit` at `>= 50 tok/s`.
  - **Lively:** Slightly snappier animation cadence (`1.25×`), `fast-token-transit` triggers earlier (`>= 35 tok/s`).

### 4.2 Daily Token Milestones & Unlockable Pixel Accessories
Track today's total tokens (local day midnight–now, refreshed on `usage-log-recorded` and on midnight rollover):

| Stage | Today's Tokens | Unlocked Pixel Accessory (worn on pet for the day) |
|---|---|---|
| 0 | `0` | None |
| 1 | `100K` | Yellow pixel star hairclip |
| 2 | `500K` | *(Milestone toast/celebration)* |
| 3 | `2M` | Pink pixel flower pin |
| 4 | `10M` | *(Milestone toast/celebration)* |
| 5 | `50M` | Red pixel bow / ribbon |
| 6 | `200M` | *(Milestone toast/celebration)* |
| 7 | `1B` | Golden pixel crown (replaces bow) |

- Milestones reset cleanly at local midnight.
- Do **not** spam celebrations on app startup for milestones already passed earlier today: seed `lastKnownTokens` on initial load, and only celebrate when tokens *cross* a stage upward while running.

### 4.3 Token & Tool Speech Bubble (HUD)
- **Live Tool Pill / Mini-Bubble (auto-fading):** While a tool is active (if `showToolBubbles` is on), display a tiny crisp pixel-bordered pill near the pet, e.g.:
  - `[📖 Grep]` / `[🌐 WebSearch]` / `[💻 Bash]` / `[✏️ Edit]` (showing the actual sanitized tool name, truncated to ~24 chars).
- **Daily Usage Summary Bubble (on left-click / hover toggle):**
  - Today's total tokens (compact format via existing `formatTokensCompact`, e.g., `1.42M tokens`), plus input / output / cache-read breakdown on second line.
  - Today's estimated cost (formatted using CC Switch's existing currency/money settings).
  - Compact **24-hour pixel bar sparkline** (24 tiny vertical bars, highlighting the peak hour and current hour).
  - Busiest app & model today (e.g., `Claude · claude-sonnet-4-6`).
  - Next milestone progress (e.g., `580K to 2M`).
  - Action link: **"Open Usage"** (opens/focuses CC Switch main window navigated to the Usage Dashboard).
- **Optional Daily Budget Alert:** If user sets a daily token or cost cap in Pet Settings, trigger `budget_hot` animation + warning bubble once per day when exceeded.

---

## 5. Pixel Art Assets (Miss Whale) & Rendering Architecture

### 5.1 Pre-Generated Miss Whale Asset Library (`F:\tmp\ds-miss-whale`)

A complete set of **16 crisp chibi pixel-art assets** for **Miss Whale (DeepSeek maid mascot)** has already been prepared at `F:\tmp\ds-miss-whale`:

- **Character reference / avatar:** `main.jpg` (`2048 × 2048` JPG) — usable for the Settings preview card / character selector icon.
- **15 four-frame horizontal sprite strips:** all `2752 × 1536` JPG on pure solid white (`#FFFFFF`) background with consistent scale, proportions, and dark navy outlines.

| File (`F:\tmp\ds-miss-whale\`) | Raw Size | Animation ID | Recommended FPS | Frame Sequence & Loop Strategy |
|---|---|---|---|---|
| `main.jpg` | `2048×2048` | *(avatar / ref)* | — | Static portrait for Settings UI / skin picker |
| `stand-idle.jpg` | `2752×1536` | `idle_calm` | `2.5–3 FPS` | Loop `[0, 1, 2, 3]` — gentle breathing, `:3` blink, slight tail sway |
| `idle.jpg` | `2752×1536` | `idle_fish` | `4 FPS` | One-shot `[0, 1, 2, 3]` every ~20–30 s during calm idle — notices & hugs little blue fish with hearts |
| `sleep.jpg` | `2752×1536` | `doze` / `sleep` | `1.5–2 FPS` | `doze`: loop `[0, 1]` (yawn & nod); `sleep`: loop `[2, 3]` (`Zzz` + sleeping bubble) |
| `slow-token-transit.jpg` | `2752×1536` | `token_slow` | `4–5 FPS` | Loop `[0, 1, 2, 3]` — gentle walking stride |
| `fast-token-transit.jpg` | `2752×1536` | `token_fast` | `6–8 FPS` | Loop `[0, 1, 2, 3]` — energetic run with starry eyes & cyan sparkles |
| `grep.jpg` | `2752×1536` | `read_book` | `4–5 FPS` | Active: loop `[0, 1, 2]` (reading/flipping book); finish beat: hold `[3]` (`0.7 s`, happy match) |
| `web-search.jpg` | `2752×1536` | `web_computer` | `4–5 FPS` | Active: loop `[0, 1, 2]` (laptop + globe + magnifying glass); finish beat: hold `[3]` (`0.7 s`) |
| `bash-terminal.jpg` | `2752×1536` | `terminal_hack` | `5–6 FPS` | Active: loop `[0, 1, 2]` (green visor + holographic terminal); finish beat: hold `[3]` (`0.8 s`, `OK/SUCCESS` peace sign) |
| `edit-write.jpg` | `2752×1536` | `craft_edit` | `4–5 FPS` | Active: loop `[0, 1, 2]` (fountain pen + blue blueprint); finish beat: hold `[3]` (`0.7 s`, proud smile) |
| `think.jpg` | `2752×1536` | `think_cloud` | `3 FPS` | Active: loop `[0, 1, 2]` (empty → `.` → `...`); transition out: flash `[3]` (`0.6 s`, eureka lightbulb!) |
| `subagent.jpg` | `2752×1536` | `summon_subagent` | `5 FPS` | Loop `[0, 1, 2, 3]` — star wand summoning orbiting glowing whale spirits |
| `milestone-celebrate.jpg` | `2752×1536` | `celebrate_milestone` | `5–6 FPS` | One-shot `[0, 1, 2, 3]` (repeat 2× on major milestones) — jump, confetti burst, golden halo |
| `error-failover.jpg` | `2752×1536` | `failover_alert` | `4–5 FPS` | One-shot `[0, 1, 2, 3]` (`!` startled → sweat → dizzy steam → determined recovery); reuse `[1, 2]` for `budget_hot` |
| `pat-happy.jpg` | `2752×1536` | `patted` | `5 FPS` | One-shot `[0, 1, 2, 3]` — headpat hand, happy `:3` / `^ ^`, floating pixel hearts, wave |
| `drag-held.jpg` | `2752×1536` | `held_drag` | `5–6 FPS` | Loop `[0, 1, 2, 3]` while dragged — kicking feet, swishing whale tail, `> <` blush |

### 5.2 Build-Time Sprite Preprocessing & Slicing Pipeline (CRITICAL)

Do **not** embed the raw ~30 MB of `2752×1536` JPGs directly into `dist/` (remember Tauri v2 embeds `dist/` directly into the single executable!). Add a repeatable preprocessing script (e.g. `scripts/process-pet-sprites.mjs` using `sharp`/Node or Python `Pillow`/`scipy`) that imports from `F:\tmp\ds-miss-whale` and outputs optimized transparent PNG strips into `src/assets/desktop-pet/miss-whale/` (plus a `manifest.json`):

1. **CRITICAL — Do NOT slice blindly at `width / 4` (`688 px`):**
   - Verified pixel inspection of all 15 sheets shows **non-white sprite pixels crossing `x = 688, 1376, 2064`** on every strip (Frame *N*'s whale tail extends horizontally slightly past the quarter line under Frame *N+1*'s wavy left hair).
   - **Required slicing algorithm:**
     1. Run exterior background segmentation across the full `2752×1536` sheet first.
     2. Run **connected-component labeling** on the foreground mask: the **4 largest components** (sorted left-to-right by centroid X) are the 4 Miss Whale bodies.
     3. If a whale tail tip touches an adjacent hair tip by 1–2 px, split along the minimum-width bridge between adjacent body centroids (never a blind vertical cut through the tail).
     4. Assign every smaller detached foreground component (floating hearts, `Zzz`, thought cloud, `!`, sparkles, steam puff, globe, magnifying glass, orbiting whale spirits, patting hand, sleeping bubble) to the nearest of the 4 body centroids.
2. **CRITICAL — Do NOT use global white chroma-keying:**
   - Miss Whale has a **white frilly maid headband, white apron, white socks, white dress lace, white thought cloud (`think.jpg`), white steam puff (`error-failover.jpg`), and white eye specular highlights**. Global white removal will punch transparent holes inside her!
   - **Required transparency algorithm:**
     1. **Exterior flood-fill** from all 4 image edges using a near-white threshold (e.g. `luminance >= 242 && chroma <= 16`) so the flood stops cleanly at her dark navy outlines.
     2. **Interior cavity cleanup:** Also clear enclosed background gaps that are purely white canvas peeking through (specifically small bright-white cavities bordered by dark outline between her legs, between her whale tail and skirt, inside her curved ahoge loop, and between hair strands—distinguishable from her apron/headband/thought cloud or handled via targeted seed heuristics / color-uniformity check and visual spot-check).
     3. **Semi-transparent glow preservation:** On `bash-terminal.jpg` (green holographic screen & glow) and `web-search.jpg` (cyan laptop screen glow), use smooth alpha ramping on saturated pastel pixels adjacent to the white background so the glow composites cleanly over dark desktops without milky white halos.
     4. **JPEG halo de-fringing:** Erode/despill 1 px of bright-white anti-aliased fringe along dark-navy exterior outlines so the sprite looks razor-sharp over dark IDE themes (VS Code, terminal).
3. **Uniform Frame Packing & Size Budget:**
   - Normalize every extracted frame into a uniform transparent square cell (e.g., **`256 × 256` px** per frame, aligned by **feet baseline** for standing/tool sheets and by **torso center** for `drag-held` / `sleep`) and pack each animation into a clean `1024 × 256` (4-column) transparent PNG strip (`src/assets/desktop-pet/miss-whale/<name>.png`) + `main.png` (`256 × 256`).
   - Run PNG quantization/optimization (`pngquant` / `sharp` palette PNG) so all 16 processed assets total **~400 KB – 1.2 MB** (instead of ~30 MB raw JPGs).

### 5.3 Runtime Canvas Renderer
- **Technology:** Standalone HTML5 `<canvas>` inside `src/desktop-pet.html` (separate Vite entry point, zero main-app bundle bloat).
- **Sharp Rendering & Sizing:**
  - Preload processed PNG strips (`src/assets/desktop-pet/miss-whale/*.png`) via Vite static imports and draw frames via `ctx.drawImage(sheet, frameIdx * frameSize, 0, frameSize, frameSize, dx, dy, drawW, drawH)` with DPR-aware backing store.
  - Selectable display sizes (`small`: `128 px`, `normal`: `168 px`, `large`: `216 px` logical pet size) inside a compact transparent window (`~320 × 340` logical px max, leaving headroom for the speech bubble and context menu).
- **Milestone Accessory Overlay:**
  - For daily token milestones (`star`, `flower`, `bow`, `crown` in Section 4.2), render a small crisp pixel-art badge icon either pinned cleanly above/beside her headband or inside a tiny pixel badge ribbon beside her feet/bubble so it complements Miss Whale's existing headband and whale-fin ears cleanly without clashing with her silhouette.
- **Low CPU / GPU Footprint:**
  - Drive canvas redraws strictly on frame changes (2–8 FPS depending on active clip; 60 FPS only during active drag/bubble fade transitions). When sleeping (`sleep`), redraw at ~1.5 FPS (`< 0.5%` CPU).
- **Extensible Character Pack Structure:**
  - Store Miss Whale under `src/assets/desktop-pet/miss-whale/` with a `manifest.json` declaring `frameWidth`, `frameHeight`, `clips`, `fps`, `loopFrames`, `finishFrame`, and `hitbox` so additional character packs (e.g. Claude / Codex / Gemini pets) can be added later with zero renderer changes.

---

## 6. Desktop Windowing, Hit-Testing & Platform Behavior (Tauri 2)

Follow the proven patterns already established in `src-tauri/src/tray_panel.rs` and `vite.config.ts`.

### 6.1 Vite & Tauri Configuration
1. **`vite.config.ts`:** Add a third entry point under `build.rollupOptions.input`:
   ```ts
   "desktop-pet": path.resolve(__dirname, "src/desktop-pet.html"),
   ```
2. **`src-tauri/capabilities/desktop-pet.json`:** Create a minimal capability file scoped to `"windows": ["desktop-pet"]` with `"permissions": ["core:default"]` (keep OS-level window positioning/region manipulation in Rust commands).
3. **`src-tauri/src/lib.rs` (CRITICAL):**
   - Add `desktop_pet::PET_LABEL` (`"desktop-pet"`) to `tauri_plugin_window_state`'s denylist:
     ```rust
     .with_denylist(&[tray_panel::PANEL_LABEL, desktop_pet::PET_LABEL])
     ```
     Otherwise `window-state` will fight the pet's saved coordinates and show/hide state.
   - Register the new `desktop_pet` Tauri commands in `tauri::generate_handler![...]`.
   - On app startup (after settings & tray init), if `settings.desktop_pet.enabled == true`, create and show the pet window.
   - In **Lightweight Mode** (`src-tauri/src/lightweight.rs`): closing the main window to tray must **keep** the desktop pet alive if enabled; quitting the app cleanly destroys the pet window.

### 6.2 Window Flags (`src-tauri/src/desktop_pet.rs`)
Build the window with `WebviewWindowBuilder::new(app, "desktop-pet", WebviewUrl::App("desktop-pet.html".into()))`:
- `.decorations(false)`
- `.transparent(!cfg!(target_os = "linux"))` *(on Linux, handle Wayland/WebKitGTK transparency caveats gracefully; see `#9216` in `tray_panel.rs`)*
- `.shadow(false)` *(prevents rectangular shadow box around transparent canvas on Windows & macOS)*
- `.always_on_top(true)`
- `.skip_taskbar(true)`
- `.visible_on_all_workspaces(true)`
- `.resizable(false)`
- `.focused(false)` *(never steal keyboard focus from the user's IDE or terminal!)*

### 6.3 Transparent Click-Through (Critical Usability Requirement)
Empty transparent pixels around the pet and speech bubble **must pass clicks through** to the IDE/browser underneath.

- **Recommended Cross-Platform Approach (Hit-Rect Region Sync):**
  - The frontend computes the tight logical bounding rects `[ { x, y, w, h } ]` of:
    1. The pet sprite hitbox
    2. The active speech bubble (when visible)
    3. The right-click context menu (when open)
  - Whenever those rects change (bubble opens/closes, menu opens/closes, size changes), frontend calls `invoke("desktop_pet_set_hit_rects", { rects })`.
  - **Windows implementation:** Mirror `tray_panel.rs` (`CreateRectRgn` / `CombineRgn` / `SetWindowRgn` in `windows-sys`) to clip the Win32 window region to the union of the active hit rects (scaled by monitor DPI). Outside the region, Windows natively passes 100% of mouse hover/click/scroll events to underlying windows with zero polling overhead!
    - *Note during drag:* When dragging, either move the OS window directly via Rust `set_position` using global cursor delta (avoiding WebView drag lag) or `start_dragging`, keeping the hit-rect stable.
  - **macOS implementation:** Use `set_ignore_cursor_events` toggled by a lightweight pointer-hover check (or `NSWindow` `ignoresMouseEvents` + hit-test), and set window level/collection behavior so it floats over spaces without stealing focus.
  - **Linux fallback:** Document best-effort support; on X11 use shape/input mask or `set_ignore_cursor_events`; on Wayland note compositor limitations for programmatic positioning.

### 6.4 Dragging & Multi-Monitor Position Persistence
- User can press-and-drag the pet sprite anywhere on the desktop (including across monitors).
- Clamp final resting position to the target monitor's visible `work_area()` with a small edge margin (`8 px`) so the pet can never get lost off-screen if a secondary monitor is unplugged.
- Persist position in `DesktopPetSettings` as `{ monitorName: Option<String>, xRatio: f64, yRatio: f64 }` (normalized `0.0..=1.0` within monitor work area). On startup, restore within the matching monitor or fall back to primary monitor bottom-right corner (`xRatio: 0.92, yRatio: 0.85`).

### 6.5 User Interactions
- **Left-click on pet:** Pat animation (hearts!) + toggle the Daily Token Summary speech bubble.
- **Triple-click / rapid clicks (≥ 3 clicks within 1.2 s):** Playful "poked" reaction (`!` + hop).
- **Click & drag:** Pick up pet (`held_drag` animation), move smoothly, drop gently in place.
- **Right-click on pet:** Compact in-window pixel/clean context menu (no native OS blocking menu issues):
  - Show / Hide Today's Usage
  - Open Usage Dashboard (focuses main window → Usage view)
  - Quiet Mode (mutes pop-up bubbles while keeping pixel animations)
  - Motion Level (`Calm` / `Normal` / `Lively`)
  - Size (`Small` / `Normal` / `Large`)
  - Pet Settings… (focuses main window → Settings → Desktop Pet)
  - Hide Pet
- **System Tray Toggle (`src-tauri/src/tray.rs` & `tray_panel.rs`):** Add a quick "Desktop Pet" toggle item so users can bring the pet back easily after hiding it.

---

## 7. Data Contracts, Settings & IPC API

### 7.1 Persisted Settings (`src-tauri/src/settings.rs`)
Add an optional field to `AppSettings` with `#[serde(default)]` so existing `settings.json` files upgrade seamlessly without breaking deserialization:

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPetSettings {
    #[serde(default)]
    pub enabled: bool,                    // Default: false (opt-in) or toggleable in Settings & Tray
    #[serde(default = "default_pet_size")]
    pub size: String,                     // "small" | "normal" | "large" (default: "normal")
    #[serde(default = "default_pet_motion")]
    pub motion_level: String,             // "calm" | "normal" | "lively" (default: "normal")
    #[serde(default = "default_pet_skin")]
    pub skin: String,                     // Default: "miss-whale" (extensible for future packs)
    #[serde(default = "default_true")]
    pub show_tool_bubbles: bool,          // Show [📖 Grep] mini-pills on tool calls
    #[serde(default = "default_true")]
    pub show_milestones: bool,            // Celebrate daily token milestones + wear accessories
    #[serde(default = "default_true")]
    pub react_to_tools: bool,             // Enable tool-specific animations (proxy + session tailer)
    #[serde(default = "default_true")]
    pub enable_session_tailer: bool,      // Direct-mode fallback when proxy is off
    #[serde(default)]
    pub quiet_mode: bool,                 // Suppress unsolicited bubbles (click still shows summary)
    #[serde(default)]
    pub daily_token_budget: Option<u64>,  // Optional warning threshold (e.g. 5_000_000)
    #[serde(default)]
    pub position: Option<DesktopPetPosition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPetPosition {
    pub monitor_name: Option<String>,
    pub x_ratio: f64,
    pub y_ratio: f64,
}
```

### 7.2 Tauri Backend → Frontend Events (emitted to `"desktop-pet"`)

1. **`pet-activity`** (`PetActivityEvent`):
   ```ts
   export interface PetActivityEvent {
     sessionId: string;
     appType: string;           // "claude" | "codex" | "gemini" | "opencode" | ...
     model?: string;
     phase: "thinking" | "writing" | "tool_use" | "done" | "error";
     toolName?: string;         // Sanitized tool name only, e.g. "Grep", "WebSearch", "Bash"
     source: "proxy" | "session_tail" | "demo";
     activeSessions: Array<{ sessionId: string; appType: string; phase: string }>;
     outputTps?: number;        // Rolling tokens/sec if available
     timestampMs: number;
   }
   ```
2. **`pet-token-update`** (`PetTokenSnapshot`):
   ```ts
   export interface PetTokenSnapshot {
     dayKey: string;            // Local YYYY-MM-DD
     totalTokens: number;
     inputTokens: number;
     outputTokens: number;
     cacheReadTokens: number;
     cacheCreationTokens: number;
     totalCostUsd: number;
     requestCount: number;
     hourlyTokens: number[];    // Length 24, local hours 0..23
     topApp?: string;
     topModel?: string;
     lastRequestTokens?: number;
     lastOutputTps?: number;
   }
   ```
3. **`pet-failover`** (`PetFailoverEvent`):
   ```ts
   export interface PetFailoverEvent {
     appType: string;
     providerName?: string;
     reason: string;            // Short safe code/summary, e.g. "rate_limit" | "failover" | "upstream_error"
   }
   ```
4. **`pet-settings-changed`**: Full `DesktopPetSettings` payload + current app language/theme.

### 7.3 Tauri Frontend → Backend Commands (`src-tauri/src/commands/desktop_pet.rs`)
- `desktop_pet_get_bootstrap() -> DesktopPetBootstrap` (returns current `DesktopPetSettings`, `PetTokenSnapshot`, locale, theme, and active sessions so the pet hydrates immediately on open).
- `desktop_pet_set_enabled(enabled: bool)` (creates/shows or hides/closes the pet window and updates settings).
- `desktop_pet_update_settings(patch: DesktopPetSettings)` (persists settings and broadcasts `pet-settings-changed`).
- `desktop_pet_set_hit_rects(rects: Vec<HitRect>)` (updates OS click-through region).
- `desktop_pet_move_by(dx: f64, dy: f64)` / `desktop_pet_save_position()` (smooth native drag + clamped persistence).
- `desktop_pet_open_main(section: String)` (opens/focuses main CC Switch window and navigates to `"usage"` or `"settings"`).
- `desktop_pet_trigger_demo(action: String)` (emits a synthetic `pet-activity` / `pet-token-update` / `pet-failover` event so users can test every animation from the Settings page).

---

## 8. Main App Settings UI & Animation Sandbox

Add a **Desktop Pet** section in CC Switch Settings (`src/components/settings/`), styled with existing CC Switch UI primitives (`Switch`, `SegmentedControl`, `Button`, etc.):

- **Enable Desktop Pet** toggle (immediately shows/hides the floating pet).
- **Appearance:** Size (`Small` / `Normal` / `Large`), Character/Skin selector, Motion Level (`Calm` / `Normal` / `Lively`).
- **Behavior Toggles:**
  - React to agent tool calls (Proxy + Direct-mode session tailer)
  - Show tool name mini-bubbles (`[📖 Grep]`, `[🌐 WebSearch]`)
  - Daily token milestones & pixel accessories
  - Quiet mode
  - Optional daily token budget threshold
- **Interactive Animation Sandbox (Test Buttons):**
  Allow one-click previewing of every Miss Whale sprite sheet on the live pet (and optionally an inline mini canvas preview inside Settings):
  - `📖 Grep (Read Book)` → `grep`
  - `🌐 WebSearch (Laptop)` → `web-search`
  - `💻 Bash (Green Terminal)` → `bash-terminal`
  - `✏️ Edit (Fountain Pen)` → `edit-write`
  - `💭 Thinking (Lightbulb)` → `think`
  - `✨ Subagent (Whale Orbs)` → `subagent`
  - `🚶 Slow Token Walk` → `slow-token-transit`
  - `🏃 Fast Token Run` → `fast-token-transit`
  - `🐟 Fish Idle Trick` → `idle`
  - `💤 Sleep` → `sleep`
  - `🎉 Token Milestone` → `milestone-celebrate`
  - `💧 Error / Failover` → `error-failover`
  - `❤️ Headpat` → `pat-happy`
- **i18n:** Add translations to CC Switch's locale bundles (`zh`, `en`, `ja` in `src/i18n/`).

---

## 9. Privacy, Safety & Performance Guardrails

1. **Zero Secret / Content Leakage:** Never attach `tool.input`, `arguments`, file paths, shell command text, or message bodies to `PetActivityEvent`. Extract **only** `tool.name` (sanitized to `[A-Za-z0-9_.:/-]`, max 64 chars).
2. **Non-Blocking Proxy Hot Path:**
   - Guard all proxy sniffer calls with an `AtomicBool` (`desktop_pet::is_active()`). When disabled, cost is a single relaxed atomic load.
   - Use `try_send` on a bounded channel (or throttled `OnceLock<AppHandle>` emitter like `usage_events.rs`). If the channel is full, drop the event—never `await` UI delivery on the proxy forwarding path.
3. **No Focus Stealing:** Showing the pet window, updating its hit region, or popping a speech bubble must never steal keyboard focus from active user applications.
4. **Clean Upstream Syncing (`AGENTS.md` compatibility):** Keep the desktop pet isolated in dedicated modules (`src-tauri/src/desktop_pet/`, `src-tauri/src/commands/desktop_pet.rs`, `src/desktop-pet/`, `src/desktop-pet.html`) with minimal 1–5 line hooks in existing files (`lib.rs`, `settings.rs`, `tray.rs`, `response_processor.rs`, `vite.config.ts`) so future `git pull` / upstream merges remain conflict-free.

---

## 10. Suggested Phased Implementation Plan

### Phase 1 — Window Shell, Settings & Token Usage Loop
- Add `DesktopPetSettings` to `src-tauri/src/settings.rs` and `src/types.ts`.
- Create `src-tauri/src/desktop_pet/mod.rs` (window creation, `SetWindowRgn` click-through on Windows, multi-monitor drag & clamped position persistence) + `src-tauri/capabilities/desktop-pet.json` + denylist in `lib.rs`.
- Add `src/desktop-pet.html` entry point in `vite.config.ts` and `src/desktop-pet/` frontend shell.
- Subscribe to `usage-log-recorded` (`usage_events.rs`) to compute & push `PetTokenSnapshot` (daily tokens, 24-hour buckets, cost, milestones).
- Wire Settings UI + Tray menu toggle.

### Phase 2 — Miss Whale Sprite Pipeline, Renderer, State Machine & Tool Animations
- Write and run `scripts/process-pet-sprites.mjs` (or Python script) to process all 16 raw files from `F:\tmp\ds-miss-whale` into transparent, baseline-aligned, quantized PNG strips under `src/assets/desktop-pet/miss-whale/` + `manifest.json` (using connected-component slicing + exterior flood-fill alpha extraction per Section 5.2).
- Implement pure TypeScript state machine (`src/desktop-pet/brain.ts`) with priority ranking, 2.5 s minimum hold, bounded burst queue, `[0, 1, 2]` active-loop + `[3]` finish-beat playback, `idle_calm` / periodic `idle_fish` / `doze` / `sleep` timers, TPS-driven `token_slow` / `token_fast` switching, milestone tracking, and pat/poke/drag states.
- Implement `classifyTool(toolName)` mapper (`src/desktop-pet/toolMap.ts`).
- Build the `<canvas>` sprite strip renderer (`src/desktop-pet/renderer.ts`), speech bubble (live tool pill + clickable daily usage summary with 24h sparkline), milestone badge overlay, and right-click context menu.
- Wire the Settings Animation Sandbox buttons (`desktop_pet_trigger_demo`).

### Phase 3 — Live Tool Detection (Proxy Tap + Direct Session Tailer)
- Implement `src-tauri/src/desktop_pet/sse_sniffer.rs` and hook it into `src-tauri/src/proxy/response_processor.rs` (SSE & non-streaming) and `failover_switch.rs`.
- Implement `src-tauri/src/desktop_pet/session_tailer.rs` for direct (non-proxy) Claude Code & Codex session JSONL files with proxy-precedence deduplication.
- Add multi-session companion orbs when >1 agent is active concurrently.

---

## 11. Verification & Acceptance Criteria

### Automated Tests
1. **Rust unit tests (`cargo test` in `src-tauri`):**
   - SSE sniffer extracts tool names and phases accurately for:
     - Anthropic `content_block_start` (`tool_use`, `server_tool_use`, `thinking`, `text`)
     - OpenAI Chat Completions (`tool_calls[].function.name`, `reasoning_content`, `content`)
     - OpenAI Responses / Codex (`function_call`, `custom_tool_call`, `web_search_call`, `reasoning`)
     - Gemini (`functionCall.name`, `thought`, `text`)
   - Sniffer ignores malformed/partial chunks gracefully and strips unsafe characters from tool names.
   - `DesktopPetSettings` deserializes cleanly from legacy `settings.json` missing the `desktopPet` field.
   - Direct-mode session tailer reads only appended lines and respects proxy-event deduplication.
2. **Frontend unit tests (`pnpm test:unit`):**
   - `classifyTool` maps representative tools (`Grep`, `rg`, `Read`, `Glob` → `read_book`; `WebSearch`, `WebFetch`, `mcp__brave__search` → `web_computer`; `Bash`, `run_command` → `terminal_hack`; `Edit`, `apply_patch`, `Write` → `craft_edit`; `Agent`, `delegate_task` → `summon_subagent`).
   - State machine enforces minimum hold duration, drops excess burst queue items keeping newest, expires stale sessions after 45 s, transitions `idle → doze → sleep`, and celebrates milestones only when crossed upward (never on cold start).
3. **Static checks (per `AGENTS.md`):**
   - `cd src-tauri && cargo check --all-targets`
   - `pnpm typecheck`
   - `pnpm test:unit`

### Manual Verification Checklist (Windows 10/11)
- [ ] All 15 processed Miss Whale sprite strips render with clean transparency: **no clipped whale tails or hair** between adjacent frames, **no transparent holes** inside her white apron/headband/socks/thought cloud/steam puff, and no milky white halos over dark IDE windows.
- [ ] Pet floats crisply above VS Code / Terminal / Browser with sharp pixel edges on both light and dark backgrounds, and total bundled sprite assets stay lightweight (`~0.4–1.2 MB`).
- [ ] Clicking empty transparent areas around the pet interacts normally with the window underneath (click-through works).
- [ ] Clicking the pet does **not** steal focus when popping a bubble from background tool activity; dragging (`drag-held`) works smoothly across monitors and persists across app restarts.
- [ ] Triggering each Settings Sandbox button plays the exact Miss Whale sprite animation (`grep`, `web-search`, `bash-terminal`, `edit-write`, `think`, `subagent`, `slow/fast-token-transit`, `idle`, `sleep`, `milestone-celebrate`, `error-failover`, `pat-happy`).
- [ ] Running a real Claude Code / Codex agent turn triggers live tool animations (with frame `[3]` completion beats), switches between slow/fast token transit based on TPS, and updates today's token count & hourly bars in the summary bubble.
- [ ] Enabling Lightweight Mode (closing main window to tray) keeps the pet running; quitting from tray exits cleanly with no orphan process.
