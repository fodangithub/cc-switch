//! In-memory Pet Activity Hub: deduplicates proxy vs session-tailer signals,
//! tracks concurrent agent sessions, estimates live output TPS, sanitizes tool names,
//! and emits throttled Tauri events to the `desktop-pet` window without blocking.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use super::{EVENT_PET_ACTIVITY, EVENT_PET_FAILOVER, PET_LABEL};

/// Proxy events take precedence over direct session-tailer events for 10 seconds.
pub const PROXY_PRECEDENCE_MS: i64 = 10_000;
/// Active sessions expire after 45 seconds of silence.
pub const STALE_SESSION_MS: i64 = 45_000;
/// Minimum interval between consecutive `writing` text-delta broadcasts per session.
const WRITING_THROTTLE_MS: i64 = 250;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionSummary {
    pub session_id: String,
    pub app_type: String,
    pub phase: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetActivityEvent {
    pub session_id: String,
    pub app_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// `"thinking" | "writing" | "tool_use" | "done" | "error"`
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    /// `"proxy" | "session_tail" | "demo"`
    pub source: String,
    pub active_sessions: Vec<ActiveSessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tps: Option<f64>,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetFailoverEvent {
    pub app_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone)]
struct SessionRecord {
    session_id: String,
    app_type: String,
    phase: String,
    last_event_ms: i64,
    last_proxy_ms: Option<i64>,
    last_writing_emit_ms: i64,
    stream_start_ms: Option<i64>,
    est_output_tokens: f64,
    last_tps: Option<f64>,
}

#[derive(Debug, Default)]
pub struct PetActivityHub {
    sessions: HashMap<(String, String), SessionRecord>,
    last_request_tokens: Option<u64>,
    last_output_tps: Option<f64>,
}

static HUB: OnceLock<Mutex<PetActivityHub>> = OnceLock::new();

fn hub() -> &'static Mutex<PetActivityHub> {
    HUB.get_or_init(|| Mutex::new(PetActivityHub::default()))
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Sanitize a tool name strictly to `[A-Za-z0-9_.:/-]`, max 64 characters.
/// Never passes arguments, file paths, or prompts.
pub fn sanitize_tool_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '/' | '-' | ' '))
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn sanitize_model_name(raw: Option<&str>) -> Option<String> {
    raw.and_then(|s| {
        let cleaned: String = s
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '/' | '-'))
            .take(80)
            .collect();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    })
}

impl PetActivityHub {
    /// Record an activity signal and optionally return an event ready to emit.
    #[allow(clippy::too_many_arguments)]
    pub fn record_activity(
        &mut self,
        app_type: &str,
        session_id: &str,
        model: Option<&str>,
        phase: &str,
        tool_name: Option<&str>,
        source: &str,
        approx_text_chars: usize,
        explicit_tps: Option<f64>,
        ts_ms: i64,
    ) -> Option<PetActivityEvent> {
        let app = app_type.trim().to_ascii_lowercase();
        let app = if app.is_empty() {
            "claude".to_string()
        } else {
            app
        };
        let sid = if session_id.trim().is_empty() {
            format!("{app}-default")
        } else {
            session_id.trim().chars().take(64).collect()
        };

        // Prune stale sessions first
        self.sessions
            .retain(|_, rec| ts_ms.saturating_sub(rec.last_event_ms) <= STALE_SESSION_MS);

        let key = (app.clone(), sid.clone());

        // Proxy precedence deduplication: if proxy observed this session within 10s,
        // drop direct session-tailer tool/phase events for it.
        if source == "session_tail" {
            if let Some(existing) = self.sessions.get(&key) {
                if let Some(proxy_ms) = existing.last_proxy_ms {
                    if ts_ms.saturating_sub(proxy_ms) < PROXY_PRECEDENCE_MS {
                        return None;
                    }
                }
            }
        }

        let entry = self.sessions.entry(key.clone()).or_insert_with(|| SessionRecord {
            session_id: sid.clone(),
            app_type: app.clone(),
            phase: phase.to_string(),
            last_event_ms: ts_ms,
            last_proxy_ms: None,
            last_writing_emit_ms: 0,
            stream_start_ms: None,
            est_output_tokens: 0.0,
            last_tps: None,
        });

        if source == "proxy" {
            entry.last_proxy_ms = Some(ts_ms);
        }

        // Rolling streaming TPS estimation (~3.8 chars per token heuristic for live animation speed)
        if phase == "writing" && approx_text_chars > 0 {
            let start = *entry.stream_start_ms.get_or_insert(ts_ms);
            entry.est_output_tokens += (approx_text_chars as f64) / 3.8;
            let elapsed_s = ((ts_ms - start).max(250) as f64) / 1000.0;
            if elapsed_s >= 0.35 && entry.est_output_tokens >= 6.0 {
                let tps = (entry.est_output_tokens / elapsed_s).clamp(1.0, 600.0);
                entry.last_tps = Some(tps);
                self.last_output_tps = Some(tps);
            }
        } else if phase == "thinking" {
            entry.stream_start_ms = None;
            entry.est_output_tokens = 0.0;
        }

        if let Some(tps) = explicit_tps.filter(|v| v.is_finite() && *v > 0.0) {
            entry.last_tps = Some(tps);
            self.last_output_tps = Some(tps);
        }

        let prev_phase = entry.phase.clone();
        entry.phase = phase.to_string();
        entry.last_event_ms = ts_ms;

        // Throttle repeated `writing` events from streaming chunks while allowing phase transitions immediately.
        if phase == "writing"
            && prev_phase == "writing"
            && source != "demo"
            && ts_ms.saturating_sub(entry.last_writing_emit_ms) < WRITING_THROTTLE_MS
        {
            return None;
        }
        if phase == "writing" {
            entry.last_writing_emit_ms = ts_ms;
        }

        let out_tps = explicit_tps.or(entry.last_tps).or(self.last_output_tps);

        // Remove finished sessions from active list (keep brief record of proxy timestamp for dedup)
        let active_sessions: Vec<ActiveSessionSummary> = self
            .sessions
            .values()
            .filter(|r| r.phase != "done" && r.phase != "error")
            .take(6)
            .map(|r| ActiveSessionSummary {
                session_id: r.session_id.clone(),
                app_type: r.app_type.clone(),
                phase: r.phase.clone(),
            })
            .collect();

        if phase == "done" || phase == "error" {
            // Reset stream counters; keep record around briefly for proxy dedup window
            if let Some(rec) = self.sessions.get_mut(&key) {
                rec.stream_start_ms = None;
                rec.est_output_tokens = 0.0;
            }
        }

        Some(PetActivityEvent {
            session_id: sid,
            app_type: app,
            model: sanitize_model_name(model),
            phase: phase.to_string(),
            tool_name: tool_name.and_then(sanitize_tool_name),
            source: source.to_string(),
            active_sessions,
            output_tps: out_tps.map(|v| (v * 10.0).round() / 10.0),
            timestamp_ms: ts_ms,
        })
    }

    pub fn record_completed_request(&mut self, total_tokens: u64, output_tokens: u64, duration_ms: u64) {
        if total_tokens > 0 {
            self.last_request_tokens = Some(total_tokens);
        }
        if output_tokens > 0 && duration_ms >= 100 {
            let tps = (output_tokens as f64) / ((duration_ms as f64) / 1000.0);
            if tps.is_finite() && tps > 0.0 {
                self.last_output_tps = Some(((tps.clamp(0.5, 800.0)) * 10.0).round() / 10.0);
            }
        }
    }

    pub fn snapshot_active_sessions(&mut self, ts_ms: i64) -> Vec<ActiveSessionSummary> {
        self.sessions
            .retain(|_, rec| ts_ms.saturating_sub(rec.last_event_ms) <= STALE_SESSION_MS);
        self.sessions
            .values()
            .filter(|r| r.phase != "done" && r.phase != "error")
            .take(6)
            .map(|r| ActiveSessionSummary {
                session_id: r.session_id.clone(),
                app_type: r.app_type.clone(),
                phase: r.phase.clone(),
            })
            .collect()
    }

    pub fn last_metrics(&self) -> (Option<u64>, Option<f64>) {
        (self.last_request_tokens, self.last_output_tps)
    }
}

/// Emit an activity event to the `desktop-pet` window (non-blocking, best-effort).
#[allow(clippy::too_many_arguments)]
pub fn report_activity(
    app_type: &str,
    session_id: &str,
    model: Option<&str>,
    phase: &str,
    tool_name: Option<&str>,
    source: &str,
    approx_text_chars: usize,
    explicit_tps: Option<f64>,
) {
    if !super::is_active() && source != "demo" {
        return;
    }
    let Some(handle) = super::app_handle() else {
        return;
    };
    let event = {
        let Ok(mut guard) = hub().lock() else {
            return;
        };
        guard.record_activity(
            app_type,
            session_id,
            model,
            phase,
            tool_name,
            source,
            approx_text_chars,
            explicit_tps,
            now_ms(),
        )
    };
    if let Some(ev) = event {
        emit_to_pet(handle, EVENT_PET_ACTIVITY, &ev);
    }
}

pub fn report_failover(app_type: &str, provider_name: Option<&str>, reason: &str) {
    if !super::is_active() {
        return;
    }
    let Some(handle) = super::app_handle() else {
        return;
    };
    let ev = PetFailoverEvent {
        app_type: app_type.trim().to_ascii_lowercase(),
        provider_name: provider_name.map(|s| s.chars().take(48).collect()),
        reason: reason.chars().take(48).collect(),
    };
    emit_to_pet(handle, EVENT_PET_FAILOVER, &ev);
}

pub fn report_failover_demo(app_type: &str, provider_name: Option<&str>, reason: &str) {
    let Some(handle) = super::app_handle() else {
        return;
    };
    let ev = PetFailoverEvent {
        app_type: app_type.trim().to_ascii_lowercase(),
        provider_name: provider_name.map(|s| s.chars().take(48).collect()),
        reason: reason.chars().take(48).collect(),
    };
    emit_to_pet(handle, EVENT_PET_FAILOVER, &ev);
}

pub fn record_request_completion(total_tokens: u64, output_tokens: u64, duration_ms: u64) {
    if let Ok(mut guard) = hub().lock() {
        guard.record_completed_request(total_tokens, output_tokens, duration_ms);
    }
}

pub fn active_sessions_now() -> Vec<ActiveSessionSummary> {
    hub()
        .lock()
        .map(|mut g| g.snapshot_active_sessions(now_ms()))
        .unwrap_or_default()
}

pub fn last_request_metrics() -> (Option<u64>, Option<f64>) {
    hub().lock().map(|g| g.last_metrics()).unwrap_or((None, None))
}

pub fn emit_to_pet<S: Serialize + Clone>(handle: &AppHandle, event: &str, payload: &S) {
    let _ = handle.emit_to(PET_LABEL, event, payload);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_tool_name_strips_unsafe_and_limits_length() {
        assert_eq!(sanitize_tool_name("WebSearch"), Some("WebSearch".into()));
        assert_eq!(
            sanitize_tool_name("mcp__brave__search<script>;rm -rf /"),
            Some("mcp__brave__searchscriptrm -rf /".into())
        );
        assert_eq!(sanitize_tool_name("   \n\t  "), None);
        let long = "a".repeat(100);
        assert_eq!(sanitize_tool_name(&long).unwrap().len(), 64);
    }

    #[test]
    fn proxy_precedence_blocks_session_tail_within_window() {
        let mut h = PetActivityHub::default();
        let ev1 = h.record_activity("claude", "s1", None, "tool_use", Some("Grep"), "proxy", 0, None, 1_000);
        assert!(ev1.is_some());

        // Within 10s window -> session_tail ignored
        let ev2 = h.record_activity("claude", "s1", None, "tool_use", Some("Read"), "session_tail", 0, None, 5_000);
        assert!(ev2.is_none());

        // After 10s window -> session_tail accepted
        let ev3 = h.record_activity("claude", "s1", None, "tool_use", Some("Read"), "session_tail", 0, None, 12_000);
        assert!(ev3.is_some());
        assert_eq!(ev3.unwrap().tool_name.as_deref(), Some("Read"));
    }
}
