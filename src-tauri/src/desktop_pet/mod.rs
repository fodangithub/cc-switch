//! Built-in Desktop Pet subsystem (`Miss Whale`).
//!
//! Coordinates:
//! - Transparent always-on-top `desktop-pet` Tauri window (`window.rs`)
//! - Non-blocking proxy SSE & non-streaming activity sniffer (`sse_sniffer.rs`)
//! - Direct-mode active session JSONL tailer (`session_tailer.rs`)
//! - In-memory activity deduplication & TPS tracker (`activity.rs`)
//! - Daily token usage & 24h sparkline snapshots (`tokens.rs`)

pub mod activity;
pub mod session_tailer;
pub mod sse_sniffer;
pub mod tokens;
pub mod window;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use serde::Serialize;
use tauri::AppHandle;

use crate::settings::DesktopPetSettings;

pub const PET_LABEL: &str = "desktop-pet";

pub const EVENT_PET_ACTIVITY: &str = "pet-activity";
pub const EVENT_PET_TOKEN_UPDATE: &str = "pet-token-update";
pub const EVENT_PET_FAILOVER: &str = "pet-failover";
pub const EVENT_PET_SETTINGS_CHANGED: &str = "pet-settings-changed";

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static PET_ACTIVE: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetSettingsBroadcast {
    pub settings: DesktopPetSettings,
    pub language: String,
}

/// Called once during app `setup()` in `lib.rs`.
pub fn init(handle: AppHandle) {
    let _ = APP_HANDLE.set(handle);
}

pub fn app_handle() -> Option<&'static AppHandle> {
    APP_HANDLE.get()
}

/// Ultra-cheap lock-free check used on the proxy hot path (`response_processor.rs`).
#[inline]
pub fn is_active() -> bool {
    PET_ACTIVE.load(Ordering::Relaxed)
}

/// Synchronize window visibility, atomic active flag, and session tailer with `DesktopPetSettings`.
pub fn sync_enabled_state(app: &AppHandle, cfg: &DesktopPetSettings) -> Result<(), String> {
    if cfg.enabled {
        PET_ACTIVE.store(true, Ordering::Release);
        window::ensure_window_shown(app, cfg)?;
        if cfg.react_to_tools && cfg.enable_session_tailer {
            session_tailer::ensure_started();
        }
        broadcast_settings(app, cfg.clone());
    } else {
        PET_ACTIVE.store(false, Ordering::Release);
        window::destroy_window(app);
    }
    Ok(())
}

/// Startup helper called from `lib.rs` after tray & state initialization.
pub fn init_on_startup(app: &AppHandle) {
    let cfg = crate::settings::get_desktop_pet_settings();
    if cfg.enabled {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = sync_enabled_state(&app_clone, &cfg) {
                log::warn!("[DesktopPet] Failed to start pet window on startup: {e}");
            }
        });
    }
}

/// Broadcast updated settings + language to the pet window.
pub fn broadcast_settings(app: &AppHandle, settings: DesktopPetSettings) {
    let language = crate::tray::tray_language();
    let payload = PetSettingsBroadcast { settings, language };
    activity::emit_to_pet(app, EVENT_PET_SETTINGS_CHANGED, &payload);
}

/// Toggle desktop pet from the system tray menu.
pub fn toggle_from_tray(app: &AppHandle) {
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut cfg = crate::settings::get_desktop_pet_settings();
        cfg.enabled = !cfg.enabled;
        if let Err(e) = crate::settings::set_desktop_pet_settings(cfg.clone()) {
            log::error!("[DesktopPet] Failed to persist tray toggle: {e}");
            return;
        }
        if let Err(e) = sync_enabled_state(&app_clone, &cfg) {
            log::error!("[DesktopPet] Failed to toggle pet window: {e}");
        }
        crate::tray::refresh_tray_menu(&app_clone);
    });
}

/// Called from `usage_events::notify_log_recorded()` (debounced, zero cost when disabled).
pub fn notify_usage_recorded() {
    if is_active() {
        tokens::schedule_token_refresh();
    }
}

/// Clean shutdown when CC Switch quits.
pub fn cleanup_on_exit(app: &AppHandle) {
    PET_ACTIVE.store(false, Ordering::Release);
    window::destroy_window(app);
}

#[cfg(test)]
mod tests {
    use crate::settings::{AppSettings, DesktopPetSettings};

    #[test]
    fn legacy_settings_json_without_desktop_pet_deserializes_cleanly() {
        let legacy_json = r#"{"showInTray":true,"minimizeToTrayOnClose":true}"#;
        let parsed: AppSettings = serde_json::from_str(legacy_json).expect("legacy json parses");
        assert!(parsed.desktop_pet.is_none());

        let defaults = parsed.desktop_pet.unwrap_or_default();
        assert!(!defaults.enabled);
        assert_eq!(defaults.size, "normal");
        assert_eq!(defaults.motion_level, "normal");
        assert_eq!(defaults.skin, "miss-whale");
        assert!(defaults.show_tool_bubbles);
        assert!(defaults.show_milestones);
        assert!(defaults.react_to_tools);
        assert!(defaults.enable_session_tailer);
        assert_eq!(defaults.session_tailer_poll_ms, 1000);
        assert!(defaults.session_watchers.contains(&"workbuddy".to_string()));
        assert!(defaults.session_watchers.contains(&"agy".to_string()));
        assert!(defaults.custom_watch_dirs.is_empty());
        assert!(!defaults.quiet_mode);
        assert!(defaults.daily_token_budget.is_none());
        assert!(defaults.position.is_none());
    }

    #[test]
    fn partial_desktop_pet_settings_fills_defaults() {
        let partial = r#"{"enabled":true,"size":"large"}"#;
        let parsed: DesktopPetSettings = serde_json::from_str(partial).expect("partial parses");
        assert!(parsed.enabled);
        assert_eq!(parsed.size, "large");
        assert_eq!(parsed.motion_level, "normal");
        assert_eq!(parsed.skin, "miss-whale");
        assert!(parsed.show_tool_bubbles);
    }
}
