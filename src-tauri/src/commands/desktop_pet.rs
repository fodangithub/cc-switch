//! Tauri commands for the Desktop Pet subsystem.

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::desktop_pet::{
    self,
    activity::{
        active_sessions_now, emit_to_pet, report_activity, report_failover_demo,
        ActiveSessionSummary,
    },
    tokens::{compute_today_snapshot, PetTokenSnapshot},
    window::{
        clamp_and_save_position, move_by, set_hit_rects, walk_step, window_screen_info, HitRect,
        PetWindowScreenInfo, WalkStepResult,
    },
    EVENT_PET_TOKEN_UPDATE,
};
use crate::settings::{DesktopPetPosition, DesktopPetSettings};
use crate::store::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPetBootstrap {
    pub settings: DesktopPetSettings,
    pub token_snapshot: PetTokenSnapshot,
    pub language: String,
    pub active_sessions: Vec<ActiveSessionSummary>,
    pub window_info: PetWindowScreenInfo,
}

#[tauri::command]
pub async fn desktop_pet_get_bootstrap(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopPetBootstrap, String> {
    let settings = crate::settings::get_desktop_pet_settings();
    let language = crate::tray::tray_language();
    let active_sessions = active_sessions_now();
    let window_info = window_screen_info(&app);
    let db = state.db.clone();
    let token_snapshot = tokio::task::spawn_blocking(move || compute_today_snapshot(&db))
        .await
        .map_err(|e| format!("Failed to query pet token snapshot: {e}"))?;

    Ok(DesktopPetBootstrap {
        settings,
        token_snapshot,
        language,
        active_sessions,
        window_info,
    })
}

/// Async command to avoid WebView2 window-creation deadlock on Windows.
#[tauri::command]
pub async fn desktop_pet_set_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<DesktopPetSettings, String> {
    let mut cfg = crate::settings::get_desktop_pet_settings();
    cfg.enabled = enabled;
    let saved = cfg.clone();
    tokio::task::spawn_blocking(move || crate::settings::set_desktop_pet_settings(saved))
        .await
        .map_err(|e| format!("Join error: {e}"))?
        .map_err(|e| e.to_string())?;

    desktop_pet::sync_enabled_state(&app, &cfg)?;
    crate::tray::refresh_tray_menu(&app);
    Ok(cfg)
}

#[tauri::command]
pub async fn desktop_pet_update_settings(
    app: AppHandle,
    mut settings: DesktopPetSettings,
) -> Result<DesktopPetSettings, String> {
    // Preserve existing dragged position if caller omitted it
    if settings.position.is_none() {
        settings.position = crate::settings::get_desktop_pet_settings().position;
    }
    let to_save = settings.clone();
    tokio::task::spawn_blocking(move || crate::settings::set_desktop_pet_settings(to_save))
        .await
        .map_err(|e| format!("Join error: {e}"))?
        .map_err(|e| e.to_string())?;

    desktop_pet::sync_enabled_state(&app, &settings)?;
    crate::tray::refresh_tray_menu(&app);
    Ok(settings)
}

#[tauri::command]
pub fn desktop_pet_set_hit_rects(app: AppHandle, rects: Vec<HitRect>) -> Result<(), String> {
    set_hit_rects(&app, rects)
}

#[tauri::command]
pub fn desktop_pet_move_by(app: AppHandle, dx: f64, dy: f64) -> Result<(), String> {
    move_by(&app, dx, dy)
}

#[tauri::command]
pub fn desktop_pet_walk_step(app: AppHandle, dx: f64) -> Result<WalkStepResult, String> {
    walk_step(&app, dx)
}

#[tauri::command]
pub fn desktop_pet_save_position(app: AppHandle) -> Result<Option<DesktopPetPosition>, String> {
    clamp_and_save_position(&app)
}

#[tauri::command]
pub fn desktop_pet_open_main(app: AppHandle, section: String) -> Result<(), String> {
    match section.as_str() {
        "usage" => {
            crate::tray::handle_tray_menu_event(&app, "nav:usage");
        }
        "settings" | "desktopPet" => {
            crate::tray::handle_tray_menu_event(&app, "nav:settings:desktopPet");
        }
        _ => {
            crate::tray::handle_tray_menu_event(&app, "show_main");
        }
    }
    Ok(())
}

/// Emit synthetic demo events so every Miss Whale animation can be tested live from Settings.
#[tauri::command]
pub async fn desktop_pet_trigger_demo(
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
) -> Result<(), String> {
    // Ensure pet is visible when user clicks a sandbox demo button
    let cfg = crate::settings::get_desktop_pet_settings();
    if !cfg.enabled {
        let mut enabled_cfg = cfg.clone();
        enabled_cfg.enabled = true;
        let to_save = enabled_cfg.clone();
        tokio::task::spawn_blocking(move || crate::settings::set_desktop_pet_settings(to_save))
            .await
            .map_err(|e| format!("Join error: {e}"))?
            .map_err(|e| e.to_string())?;
        desktop_pet::sync_enabled_state(&app, &enabled_cfg)?;
        crate::tray::refresh_tray_menu(&app);
        // Brief pause so fresh WebView finishes mounting listeners
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
    }

    let sid = "demo-session";
    match action.as_str() {
        "grep" | "read_book" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "tool_use", Some("Grep"), "demo", 0, None);
        }
        "web-search" | "web_computer" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "tool_use", Some("WebSearch"), "demo", 0, None);
        }
        "bash-terminal" | "terminal_hack" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "tool_use", Some("Bash"), "demo", 0, None);
        }
        "edit-write" | "craft_edit" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "tool_use", Some("Edit"), "demo", 0, None);
        }
        "think" | "think_cloud" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "thinking", None, "demo", 0, None);
        }
        "subagent" | "summon_subagent" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "tool_use", Some("Agent"), "demo", 0, None);
        }
        "slow-token-transit" | "token_slow" => {
            report_activity("claude", sid, Some("claude-sonnet-4-6"), "writing", None, "demo", 40, Some(24.0));
        }
        "fast-token-transit" | "token_fast" => {
            report_activity("codex", sid, Some("gpt-5.4"), "writing", None, "demo", 180, Some(88.0));
        }
        "idle" | "idle_fish" => {
            report_activity("claude", sid, None, "demo_idle_fish", None, "demo", 0, None);
        }
        "sleep" => {
            report_activity("claude", sid, None, "demo_sleep", None, "demo", 0, None);
        }
        "pat-happy" | "patted" => {
            report_activity("claude", sid, None, "demo_pat", None, "demo", 0, None);
        }
        "error-failover" | "failover_alert" => {
            report_failover_demo("claude", Some("Backup Provider"), "failover");
        }
        "milestone-celebrate" | "celebrate_milestone" => {
            let db = state.db.clone();
            let mut snap = tokio::task::spawn_blocking(move || compute_today_snapshot(&db))
                .await
                .unwrap_or_default();
            // Emit synthetic celebrate signal alongside refreshed token snapshot
            snap.last_request_tokens = Some(100_000);
            emit_to_pet(&app, EVENT_PET_TOKEN_UPDATE, &snap);
            report_activity("claude", sid, None, "demo_celebrate", None, "demo", 0, None);
        }
        _ => {
            report_activity("claude", sid, None, "done", None, "demo", 0, None);
        }
    }
    Ok(())
}
