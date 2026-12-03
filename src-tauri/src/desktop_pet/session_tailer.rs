//! Configurable Direct-Mode Active Session Tailer (Source B).
//!
//! When users run AI coding agents without local proxy takeover, this tailer polls
//! recently modified session JSONL files (mtime within 60s, top 5 per watcher),
//! seeks to the last read byte offset in memory, and extracts ONLY sanitized tool names
//! and phase transitions—respecting proxy-precedence deduplication (10s window).
//!
//! Supported configurable watchers:
//! - `claude`    : Claude Code (`~/.claude/projects/*/*.jsonl`)
//! - `codex`     : Codex (`~/.codex/sessions/YYYY/MM/DD/*.jsonl`)
//! - `gemini`    : Gemini CLI (`~/.gemini/tmp/*/chats/session-*.jsonl`)
//! - `workbuddy` : WorkBuddy (`~/.workbuddy/projects/*/*.jsonl` & `subagents/*.jsonl`)
//! - `agy`       : Antigravity CLI / Desktop / IDE / ACP / T3 Code (`transcript_full.jsonl`)
//! - `codebuddy` : CodeBuddy (`~/.codebuddy/projects/*/*.jsonl` & `subagents/*.jsonl`)
//! - `custom_watch_dirs`: User-configured extra directories with auto-format JSONL parsing.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tauri::Manager;

use crate::store::AppState;

use super::activity::{now_ms, report_activity, sanitize_tool_name};
use super::sse_sniffer::SniffedSignal;

pub const MIN_POLL_MS: u64 = 250;
pub const MAX_POLL_MS: u64 = 10_000;
const ACTIVE_MTIME_WINDOW: Duration = Duration::from_secs(60);
const MAX_FILES_PER_APP: usize = 5;
const DIRECT_SYNC_MIN_INTERVAL_MS: i64 = 5_000;

static TAILER_RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_DIRECT_SYNC_MS: AtomicI64 = AtomicI64::new(0);

/// Start the background session tailer task (idempotent; dynamically applies poll rate
/// & watcher changes from `DesktopPetSettings` without requiring an app restart).
pub fn ensure_started() {
    if TAILER_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut tailer = SessionTailerState::default();

        loop {
            let cfg = crate::settings::get_desktop_pet_settings();
            if !super::is_active() || !cfg.enabled {
                break;
            }
            let poll_ms = cfg.session_tailer_poll_ms.clamp(MIN_POLL_MS, MAX_POLL_MS);
            tokio::time::sleep(Duration::from_millis(poll_ms)).await;

            if !super::is_active() {
                break;
            }
            let cfg = crate::settings::get_desktop_pet_settings();
            if !cfg.enabled {
                break;
            }
            if !cfg.react_to_tools || !cfg.enable_session_tailer {
                continue;
            }

            let watchers = cfg.session_watchers.clone();
            let custom_dirs = cfg.custom_watch_dirs.clone();

            // Run filesystem metadata + incremental line reads off the async reactor
            let (next_tailer, saw_usage) = tokio::task::spawn_blocking(move || {
                let saw_usage = tailer.poll_once(&watchers, &custom_dirs);
                (tailer, saw_usage)
            })
            .await
            .unwrap_or_else(|_| (SessionTailerState::default(), false));
            tailer = next_tailer;

            if saw_usage {
                maybe_trigger_direct_usage_sync();
            }
        }
        TAILER_RUNNING.store(false, Ordering::Release);
    });
}

/// Trigger a throttled (<= once per 5s) non-overlapping session usage sync so Today's Tokens
/// updates within seconds even when running strictly in direct (non-proxy) mode.
fn maybe_trigger_direct_usage_sync() {
    if !crate::settings::get_settings().session_auto_sync_enabled {
        return;
    }
    let now = now_ms();
    let prev = LAST_DIRECT_SYNC_MS.load(Ordering::Relaxed);
    if now.saturating_sub(prev) < DIRECT_SYNC_MIN_INTERVAL_MS {
        return;
    }
    if LAST_DIRECT_SYNC_MS
        .compare_exchange(prev, now, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    let Some(handle) = super::app_handle().cloned() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let Ok(_guard) = crate::services::session_usage::session_sync_mutex().try_lock() else {
            return;
        };
        let db = state.db.clone();
        let _ = tokio::task::spawn_blocking(move || {
            crate::services::session_usage::sync_all_unlocked(&db)
        })
        .await;
    });
}

#[derive(Debug, Default)]
pub struct SessionTailerState {
    offsets: HashMap<PathBuf, u64>,
}

impl SessionTailerState {
    /// Poll all enabled watchers & custom directories once.
    /// Returns `true` if any newly appended line carried token usage data.
    pub fn poll_once(&mut self, enabled_watchers: &[String], custom_dirs: &[String]) -> bool {
        let now = SystemTime::now();
        let enabled: HashSet<&str> = enabled_watchers
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();

        let mut candidates: Vec<(String, PathBuf)> = Vec::new();

        if enabled.contains("claude") {
            for p in recent_claude_files(now) {
                candidates.push(("claude".to_string(), p));
            }
        }
        if enabled.contains("codex") {
            for p in recent_codex_files(now) {
                candidates.push(("codex".to_string(), p));
            }
        }
        if enabled.contains("gemini") {
            for p in recent_gemini_files(now) {
                candidates.push(("gemini".to_string(), p));
            }
        }
        if enabled.contains("workbuddy") {
            for p in recent_workbuddy_files(now) {
                candidates.push(("workbuddy".to_string(), p));
            }
        }
        if enabled.contains("agy") {
            for p in recent_agy_files(now) {
                candidates.push(("agy".to_string(), p));
            }
        }
        if enabled.contains("codebuddy") {
            for p in recent_codebuddy_files(now) {
                candidates.push(("codebuddy".to_string(), p));
            }
        }
        for raw_dir in custom_dirs {
            let trimmed = raw_dir.trim();
            if trimmed.is_empty() {
                continue;
            }
            let dir_path = expand_home_path(trimmed);
            for p in recent_custom_files(&dir_path, now) {
                candidates.push(("custom".to_string(), p));
            }
        }

        // Prune offsets for files no longer recently active (keep map tiny)
        let active_set: HashSet<PathBuf> = candidates.iter().map(|(_, p)| p.clone()).collect();
        self.offsets.retain(|k, _| active_set.contains(k));

        let mut saw_usage = false;
        for (app_type, path) in candidates {
            let (events, file_has_usage) = self.read_appended_signals(&app_type, &path);
            if file_has_usage {
                saw_usage = true;
            }
            let session_id = derive_session_id(&app_type, &path);
            for (model, sig) in events {
                match sig {
                    SniffedSignal::Thinking => report_activity(
                        &app_type,
                        &session_id,
                        model.as_deref(),
                        "thinking",
                        None,
                        "session_tail",
                        0,
                        None,
                    ),
                    SniffedSignal::Writing { approx_chars } => report_activity(
                        &app_type,
                        &session_id,
                        model.as_deref(),
                        "writing",
                        None,
                        "session_tail",
                        approx_chars,
                        None,
                    ),
                    SniffedSignal::ToolUse { name } => report_activity(
                        &app_type,
                        &session_id,
                        model.as_deref(),
                        "tool_use",
                        Some(&name),
                        "session_tail",
                        0,
                        None,
                    ),
                    SniffedSignal::Done => report_activity(
                        &app_type,
                        &session_id,
                        model.as_deref(),
                        "done",
                        None,
                        "session_tail",
                        0,
                        None,
                    ),
                }
            }
        }
        saw_usage
    }

    /// Read only lines appended since our last recorded byte offset.
    /// On first sight of a pre-existing file, seeks to EOF so historical turns aren't replayed.
    pub fn read_appended_signals(
        &mut self,
        app_type: &str,
        path: &Path,
    ) -> (Vec<(Option<String>, SniffedSignal)>, bool) {
        let Ok(meta) = fs::metadata(path) else {
            return (Vec::new(), false);
        };
        let len = meta.len();

        let prev_offset = match self.offsets.get(path).copied() {
            Some(off) if off <= len => off,
            Some(_) => 0, // File truncated/rotated
            None => {
                // First time seeing this file: anchor at current EOF so startup never replays old logs
                self.offsets.insert(path.to_path_buf(), len);
                return (Vec::new(), false);
            }
        };

        if len == prev_offset {
            return (Vec::new(), false);
        }

        let Ok(mut file) = File::open(path) else {
            return (Vec::new(), false);
        };
        if file.seek(SeekFrom::Start(prev_offset)).is_err() {
            return (Vec::new(), false);
        }

        let mut reader = BufReader::new(file);
        let mut out = Vec::new();
        let mut saw_usage = false;
        let mut cursor = prev_offset;
        let mut line = String::new();

        // Cap lines per poll tick to keep CPU flat even during massive flushes
        for _ in 0..64 {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(n) => {
                    // Only advance past complete newline-terminated lines to avoid partial JSON writes
                    if !line.ends_with('\n') {
                        break;
                    }
                    cursor += n as u64;
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if line_contains_usage(trimmed) {
                        saw_usage = true;
                    }
                    out.extend(parse_session_jsonl_line(app_type, trimmed));
                }
                Err(_) => break,
            }
        }

        self.offsets.insert(path.to_path_buf(), cursor);
        (out, saw_usage)
    }
}

fn line_contains_usage(line: &str) -> bool {
    line.contains("rawUsage")
        || line.contains("\"output_tokens\"")
        || line.contains("\"token_count\"")
        || line.contains("\"usage\"")
        || line.contains("\"tokens\"")
}

fn derive_session_id(app_type: &str, path: &Path) -> String {
    if app_type == "agy" {
        // .../<conversation-id>/.system_generated/logs/transcript_full.jsonl
        if let Some(conv_id) = path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
        {
            return conv_id.chars().take(64).collect();
        }
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("direct-session")
        .chars()
        .take(64)
        .collect()
}

fn expand_home_path(raw: &str) -> PathBuf {
    if let Some(stripped) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return crate::config::get_home_dir().join(stripped);
    }
    PathBuf::from(raw)
}

/// Extract sanitized signals from a single appended JSONL line across all supported formats.
pub fn parse_session_jsonl_line(
    app_type: &str,
    line: &str,
) -> Vec<(Option<String>, SniffedSignal)> {
    // Cheap pre-filter before serde_json
    if !(line.contains("tool_use")
        || line.contains("function_call")
        || line.contains("custom_tool_call")
        || line.contains("web_search_call")
        || line.contains("toolCalls")
        || line.contains("tool_calls")
        || line.contains("PLANNER_RESPONSE")
        || line.contains("USER_INPUT")
        || line.contains("thinking")
        || line.contains("reasoning")
        || line.contains("thoughts")
        || line.contains("assistant")
        || line.contains("response_item")
        || line.contains("gemini")
        || line.contains("tool_name")
        || line.contains("toolName"))
    {
        return Vec::new();
    }

    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };

    match app_type {
        "claude" => parse_claude_line(&val),
        "codex" => parse_codex_line(&val),
        "gemini" => parse_gemini_line(&val),
        "workbuddy" | "codebuddy" => parse_workbuddy_line(&val),
        "agy" => parse_agy_line(&val),
        _ => parse_auto_detect_line(&val),
    }
}

fn parse_claude_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    let mut out = Vec::new();
    if val.get("type").and_then(Value::as_str) != Some("assistant") {
        return out;
    }
    let model = val
        .get("message")
        .and_then(|m| m.get("model"))
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(content) = val
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    {
        for block in content {
            match block.get("type").and_then(Value::as_str) {
                Some("tool_use" | "server_tool_use") => {
                    if let Some(name) = block
                        .get("name")
                        .and_then(Value::as_str)
                        .and_then(sanitize_tool_name)
                    {
                        out.push((model.clone(), SniffedSignal::ToolUse { name }));
                    }
                }
                Some("thinking" | "redacted_thinking") => {
                    out.push((model.clone(), SniffedSignal::Thinking));
                }
                Some("text") => {
                    let chars = block
                        .get("text")
                        .and_then(Value::as_str)
                        .map(|s| s.chars().count())
                        .unwrap_or(1);
                    if chars > 0 {
                        out.push((
                            model.clone(),
                            SniffedSignal::Writing { approx_chars: chars },
                        ));
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn parse_codex_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    let mut out = Vec::new();
    if val.get("type").and_then(Value::as_str) != Some("response_item") {
        return out;
    }
    if let Some(payload) = val.get("payload") {
        match payload.get("type").and_then(Value::as_str) {
            Some("function_call" | "custom_tool_call") => {
                if let Some(name) = payload
                    .get("name")
                    .and_then(Value::as_str)
                    .and_then(sanitize_tool_name)
                {
                    out.push((None, SniffedSignal::ToolUse { name }));
                }
            }
            Some("web_search_call") => {
                out.push((
                    None,
                    SniffedSignal::ToolUse {
                        name: "web_search".to_string(),
                    },
                ));
            }
            Some("reasoning") => {
                out.push((None, SniffedSignal::Thinking));
            }
            Some("message")
                if payload.get("role").and_then(Value::as_str) == Some("assistant") =>
            {
                out.push((None, SniffedSignal::Writing { approx_chars: 24 }));
            }
            _ => {}
        }
    }
    out
}

fn parse_gemini_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    let mut out = Vec::new();
    if val.get("type").and_then(Value::as_str) != Some("gemini") {
        return out;
    }
    let model = val
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(tcs) = val.get("toolCalls").and_then(Value::as_array) {
        for tc in tcs {
            if let Some(name) = tc
                .get("name")
                .and_then(Value::as_str)
                .and_then(sanitize_tool_name)
            {
                out.push((model.clone(), SniffedSignal::ToolUse { name }));
            }
        }
    }
    if val
        .get("thoughts")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
        && out.is_empty()
    {
        out.push((model.clone(), SniffedSignal::Thinking));
    }
    if let Some(content) = val.get("content").and_then(Value::as_str) {
        if !content.is_empty() && out.is_empty() {
            out.push((
                model,
                SniffedSignal::Writing {
                    approx_chars: content.chars().count(),
                },
            ));
        }
    }
    out
}

/// WorkBuddy & CodeBuddy JSONL event parser:
/// - `type: "function_call"` -> `name`
/// - `type: "reasoning"` -> `Thinking`
/// - `type: "message"`, `role: "assistant"` -> `Writing`
/// - `type: "function_call_result"` -> `Done`
fn parse_workbuddy_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    let mut out = Vec::new();
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    let model = val
        .get("providerData")
        .and_then(|pd| {
            pd.get("requestModelId")
                .or_else(|| pd.get("model"))
                .and_then(Value::as_str)
        })
        .map(|m| {
            match m.split_once(':') {
                Some((prefix, id)) if prefix.starts_with("custom-") && !id.trim().is_empty() => {
                    id.trim().to_string()
                }
                _ => m.trim().to_string(),
            }
        })
        .filter(|m| !m.is_empty());

    match kind {
        "function_call" => {
            if let Some(name) = val
                .get("name")
                .and_then(Value::as_str)
                .and_then(sanitize_tool_name)
            {
                out.push((model, SniffedSignal::ToolUse { name }));
            }
        }
        "reasoning" => {
            out.push((model, SniffedSignal::Thinking));
        }
        "message" if val.get("role").and_then(Value::as_str) == Some("assistant") => {
            let chars: usize = val
                .get("content")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .map(|s| s.chars().count())
                        .sum()
                })
                .unwrap_or(24);
            out.push((
                model,
                SniffedSignal::Writing {
                    approx_chars: chars.max(12),
                },
            ));
        }
        "function_call_result" => {
            out.push((model, SniffedSignal::Done));
        }
        _ => {}
    }
    out
}

/// Antigravity CLI / Desktop / IDE / ACP / T3 Code `transcript_full.jsonl` parser:
/// - `type: "PLANNER_RESPONSE"` -> `tool_calls[].name`, `thinking`, `response`/`output_tokens`
/// - `type: "USER_INPUT"` -> `Thinking` (immediate reaction when user submits a prompt)
fn parse_agy_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    let mut out = Vec::new();
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    let model = val
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string);

    match kind {
        "PLANNER_RESPONSE" => {
            if let Some(tcs) = val.get("tool_calls").and_then(Value::as_array) {
                for tc in tcs {
                    if let Some(name) = tc
                        .get("name")
                        .and_then(Value::as_str)
                        .and_then(sanitize_tool_name)
                    {
                        out.push((model.clone(), SniffedSignal::ToolUse { name }));
                    }
                }
            }
            if out.is_empty() {
                let has_response = val
                    .get("response")
                    .or_else(|| val.get("content"))
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let output_tokens = val
                    .get("output_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let has_thinking = val
                    .get("thinking")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());

                if has_response || output_tokens > 0 {
                    let approx_chars = val
                        .get("response")
                        .or_else(|| val.get("content"))
                        .and_then(Value::as_str)
                        .map(|s| s.chars().count())
                        .unwrap_or_else(|| (output_tokens as usize).saturating_mul(4))
                        .max(16);
                    out.push((model.clone(), SniffedSignal::Writing { approx_chars }));
                    if val.get("status").and_then(Value::as_str) == Some("DONE") {
                        out.push((model, SniffedSignal::Done));
                    }
                } else if has_thinking {
                    out.push((model, SniffedSignal::Thinking));
                }
            }
        }
        "USER_INPUT" => {
            out.push((model, SniffedSignal::Thinking));
        }
        _ => {}
    }
    out
}

/// Auto-detecting fallback parser for user-configured custom watch directories.
fn parse_auto_detect_line(val: &Value) -> Vec<(Option<String>, SniffedSignal)> {
    for parser in [
        parse_agy_line,
        parse_workbuddy_line,
        parse_claude_line,
        parse_codex_line,
        parse_gemini_line,
    ] {
        let res = parser(val);
        if !res.is_empty() {
            return res;
        }
    }
    // Generic `{ tool_name | toolName }` fallback
    if let Some(name) = val
        .get("tool_name")
        .or_else(|| val.get("toolName"))
        .and_then(Value::as_str)
        .and_then(sanitize_tool_name)
    {
        return vec![(None, SniffedSignal::ToolUse { name })];
    }
    Vec::new()
}

fn is_recently_modified(path: &Path, now: SystemTime) -> Option<SystemTime> {
    let mtime = fs::metadata(path).ok()?.modified().ok()?;
    let age = now.duration_since(mtime).unwrap_or(Duration::ZERO);
    if age <= ACTIVE_MTIME_WINDOW {
        Some(mtime)
    } else {
        None
    }
}

fn take_top_recent(mut found: Vec<(SystemTime, PathBuf)>) -> Vec<PathBuf> {
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.truncate(MAX_FILES_PER_APP);
    found.into_iter().map(|(_, p)| p).collect()
}

fn recent_claude_files(now: SystemTime) -> Vec<PathBuf> {
    let projects_dir = crate::config::get_claude_config_dir().join("projects");
    let Ok(entries) = fs::read_dir(&projects_dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&p) else {
            continue;
        };
        for f in files.flatten() {
            let fp = f.path();
            if fp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                if let Some(mt) = is_recently_modified(&fp, now) {
                    found.push((mt, fp));
                }
            }
        }
    }
    take_top_recent(found)
}

fn recent_codex_files(now: SystemTime) -> Vec<PathBuf> {
    let sessions_dir = crate::codex_config::get_codex_config_dir().join("sessions");
    let mut found = Vec::new();
    walk_recent_jsonl(&sessions_dir, 0, 3, now, &mut found);
    take_top_recent(found)
}

fn recent_workbuddy_files(now: SystemTime) -> Vec<PathBuf> {
    let projects = crate::session_manager::providers::workbuddy::projects_dir();
    let files = crate::session_manager::providers::workbuddy::usage_files(&projects);
    let mut found = Vec::new();
    for (fp, _) in files {
        if let Some(mt) = is_recently_modified(&fp, now) {
            found.push((mt, fp));
        }
    }
    take_top_recent(found)
}

fn recent_codebuddy_files(now: SystemTime) -> Vec<PathBuf> {
    let projects = crate::session_manager::providers::codebuddy::projects_dir();
    let mut found = Vec::new();
    walk_recent_jsonl(&projects, 0, 3, now, &mut found);
    take_top_recent(found)
}

fn recent_agy_files(now: SystemTime) -> Vec<PathBuf> {
    let files = crate::session_manager::providers::agy::transcript_files();
    let mut found = Vec::new();
    for (_, fp) in files {
        if let Some(mt) = is_recently_modified(&fp, now) {
            found.push((mt, fp));
        }
    }
    take_top_recent(found)
}

fn recent_custom_files(dir: &Path, now: SystemTime) -> Vec<PathBuf> {
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut found = Vec::new();
    walk_recent_jsonl(dir, 0, 4, now, &mut found);
    take_top_recent(found)
}

fn walk_recent_jsonl(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    now: SystemTime,
    out: &mut Vec<(SystemTime, PathBuf)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if depth < max_depth {
                walk_recent_jsonl(&p, depth + 1, max_depth, now, out);
            }
        } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            if let Some(mt) = is_recently_modified(&p, now) {
                out.push((mt, p));
            }
        }
    }
}

fn recent_gemini_files(now: SystemTime) -> Vec<PathBuf> {
    let tmp_dir = crate::gemini_config::get_gemini_dir().join("tmp");
    let Ok(entries) = fs::read_dir(&tmp_dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let chats = entry.path().join("chats");
        let Ok(files) = fs::read_dir(&chats) else {
            continue;
        };
        for f in files.flatten() {
            let fp = f.path();
            if fp.extension().and_then(|e| e.to_str()) == Some("jsonl")
                && fp
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("session-"))
            {
                if let Some(mt) = is_recently_modified(&fp, now) {
                    found.push((mt, fp));
                }
            }
        }
    }
    take_top_recent(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    #[test]
    fn tailer_reads_only_newly_appended_lines() {
        let mut tmp = NamedTempFile::new().unwrap();
        writeln!(
            tmp,
            r#"{{"type":"assistant","message":{{"model":"claude-sonnet-4-6","content":[{{"type":"tool_use","name":"OldTool"}}]}}}}"#
        )
        .unwrap();
        tmp.flush().unwrap();

        let mut tailer = SessionTailerState::default();
        // First read anchors at EOF and skips old history
        let (first, _) = tailer.read_appended_signals("claude", tmp.path());
        assert!(first.is_empty());

        // Append a new tool_use line
        writeln!(
            tmp,
            r#"{{"type":"assistant","message":{{"model":"claude-sonnet-4-6","content":[{{"type":"tool_use","name":"Grep"}}]}}}}"#
        )
        .unwrap();
        tmp.flush().unwrap();

        let (second, _) = tailer.read_appended_signals("claude", tmp.path());
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].0.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(
            second[0].1,
            SniffedSignal::ToolUse {
                name: "Grep".into()
            }
        );

        // No further writes -> empty
        let (third, _) = tailer.read_appended_signals("claude", tmp.path());
        assert!(third.is_empty());
    }

    #[test]
    fn codex_and_gemini_lines_extract_tools() {
        let codex_line = r#"{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}"#;
        let res = parse_session_jsonl_line("codex", codex_line);
        assert_eq!(
            res,
            vec![(
                None,
                SniffedSignal::ToolUse {
                    name: "shell_command".into()
                }
            )]
        );

        let gemini_line = r#"{"id":"m1","type":"gemini","model":"gemini-2.5-pro","toolCalls":[{"name":"read_file"}]}"#;
        let gres = parse_session_jsonl_line("gemini", gemini_line);
        assert_eq!(
            gres,
            vec![(
                Some("gemini-2.5-pro".into()),
                SniffedSignal::ToolUse {
                    name: "read_file".into()
                }
            )]
        );
    }

    #[test]
    fn workbuddy_lines_extract_function_call_reasoning_and_assistant_message() {
        let fc = r#"{"type":"function_call","name":"WebSearch","providerData":{"requestModelId":"custom-local:gemini-4-neon"}}"#;
        assert_eq!(
            parse_session_jsonl_line("workbuddy", fc),
            vec![(
                Some("gemini-4-neon".into()),
                SniffedSignal::ToolUse {
                    name: "WebSearch".into()
                }
            )]
        );

        let reason = r#"{"type":"reasoning","providerData":{"model":"deepseek-r1"},"rawContent":[{"text":"hmm"}]}"#;
        assert_eq!(
            parse_session_jsonl_line("workbuddy", reason),
            vec![(Some("deepseek-r1".into()), SniffedSignal::Thinking)]
        );

        let msg = r#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello world!"}]}"#;
        assert_eq!(
            parse_session_jsonl_line("workbuddy", msg),
            vec![(None, SniffedSignal::Writing { approx_chars: 12 })]
        );

        let done = r#"{"type":"function_call_result","name":"WebSearch","status":"ok"}"#;
        assert_eq!(
            parse_session_jsonl_line("workbuddy", done),
            vec![(None, SniffedSignal::Done)]
        );
    }

    #[test]
    fn antigravity_lines_extract_planner_tools_thinking_and_writing() {
        let tool = r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","tool_calls":[{"name":"run_command","args":{"cmd":"ls"}}]}"#;
        assert_eq!(
            parse_session_jsonl_line("agy", tool),
            vec![(
                Some("gemini-4-neon".into()),
                SniffedSignal::ToolUse {
                    name: "run_command".into()
                }
            )]
        );

        let think = r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"RUNNING","model":"gemini-4-neon","thinking":"analyzing..."}"#;
        assert_eq!(
            parse_session_jsonl_line("agy", think),
            vec![(Some("gemini-4-neon".into()), SniffedSignal::Thinking)]
        );

        let write = r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","output_tokens":42,"response":"All fixed!"}"#;
        assert_eq!(
            parse_session_jsonl_line("agy", write),
            vec![
                (
                    Some("gemini-4-neon".into()),
                    SniffedSignal::Writing { approx_chars: 16 }
                ),
                (Some("gemini-4-neon".into()), SniffedSignal::Done),
            ]
        );
    }

    #[test]
    fn custom_watcher_auto_detects_formats() {
        let agy_line = r#"{"type":"PLANNER_RESPONSE","model":"gemini-4-neon","tool_calls":[{"name":"edit_file"}]}"#;
        assert_eq!(
            parse_session_jsonl_line("custom", agy_line),
            vec![(
                Some("gemini-4-neon".into()),
                SniffedSignal::ToolUse {
                    name: "edit_file".into()
                }
            )]
        );

        let generic = r#"{"toolName":"WebFetch"}"#;
        assert_eq!(
            parse_session_jsonl_line("custom", generic),
            vec![(
                None,
                SniffedSignal::ToolUse {
                    name: "WebFetch".into()
                }
            )]
        );
    }
}
