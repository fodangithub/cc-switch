//! Today's token snapshot builder for the Desktop Pet HUD & milestone engine.
//!
//! Queries CC Switch's existing SQLite usage analytics (`usage_stats.rs`) for the
//! local calendar day (00:00:00 .. 23:59:59) and emits `pet-token-update`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::{DateTime, Local, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::database::Database;
use crate::store::AppState;

use super::activity::{emit_to_pet, last_request_metrics};
use super::EVENT_PET_TOKEN_UPDATE;

const TOKEN_DEBOUNCE_MS: u64 = 350;
static TOKEN_EMIT_SCHEDULED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PetTokenSnapshot {
    pub day_key: String,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub total_cost_usd: f64,
    pub request_count: u64,
    /// Length 24, local hours 0..23
    pub hourly_tokens: Vec<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_request_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_output_tps: Option<f64>,
}

/// Compute today's `PetTokenSnapshot` synchronously (call inside `spawn_blocking`).
pub fn compute_today_snapshot(db: &Database) -> PetTokenSnapshot {
    let now = Local::now();
    let day_key = now.format("%Y-%m-%d").to_string();
    let naive_start = now
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap_or_else(|| now.naive_local());
    let start_ts = Local
        .from_local_datetime(&naive_start)
        .earliest()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| now.timestamp() - 86_400);
    let end_ts = start_ts + 86_400 - 1;

    let mut snap = PetTokenSnapshot {
        day_key,
        hourly_tokens: vec![0; 24],
        ..Default::default()
    };

    if let Ok(summary) = db.get_usage_summary(Some(start_ts), Some(end_ts), None, None, None) {
        snap.total_tokens = summary.real_total_tokens;
        snap.input_tokens = summary.total_input_tokens;
        snap.output_tokens = summary.total_output_tokens;
        snap.cache_read_tokens = summary.total_cache_read_tokens;
        snap.cache_creation_tokens = summary.total_cache_creation_tokens;
        snap.total_cost_usd = summary.total_cost.parse::<f64>().unwrap_or(0.0);
        snap.request_count = summary.total_requests;
    }

    if let Ok(trends) = db.get_daily_trends(Some(start_ts), Some(end_ts), None, None, None) {
        for bucket in trends {
            if let Ok(dt) = DateTime::parse_from_rfc3339(&bucket.date) {
                let hour = dt.with_timezone(&Local).hour() as usize;
                if hour < 24 {
                    snap.hourly_tokens[hour] = snap.hourly_tokens[hour].saturating_add(bucket.total_tokens);
                }
            }
        }
    }

    if let Ok(by_app) = db.get_usage_summary_by_app(Some(start_ts), Some(end_ts), None, None) {
        snap.top_app = by_app
            .into_iter()
            .find(|a| a.summary.real_total_tokens > 0 || a.summary.total_requests > 0)
            .map(|a| a.app_type);
    }

    if let Ok(models) = db.get_model_stats(Some(start_ts), Some(end_ts), None, None, None) {
        snap.top_model = models
            .into_iter()
            .find(|m| m.total_tokens > 0 || m.request_count > 0)
            .map(|m| m.model);
    }

    let (last_tokens, last_tps) = last_request_metrics();
    snap.last_request_tokens = last_tokens;
    snap.last_output_tps = last_tps;
    snap
}

/// Schedule a debounced `pet-token-update` emission when new usage is recorded.
pub fn schedule_token_refresh() {
    if !super::is_active() {
        return;
    }
    let Some(handle) = super::app_handle().cloned() else {
        return;
    };
    if TOKEN_EMIT_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(TOKEN_DEBOUNCE_MS)).await;
        TOKEN_EMIT_SCHEDULED.store(false, Ordering::Release);
        if !super::is_active() {
            return;
        }
        emit_snapshot_now(&handle).await;
    });
}

pub async fn emit_snapshot_now(handle: &AppHandle) {
    let Some(state) = handle.try_state::<AppState>() else {
        return;
    };
    let db = state.db.clone();
    if let Ok(snap) = tokio::task::spawn_blocking(move || compute_today_snapshot(&db)).await {
        emit_to_pet(handle, EVENT_PET_TOKEN_UPDATE, &snap);
    }
}
