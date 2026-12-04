//! Dedicated transparent always-on-top Tauri window management for the Desktop Pet.
//!
//! Mirrors `src-tauri/src/tray_panel.rs` conventions:
//! - Non-focus-stealing (`focused(false)`, `SWP_NOACTIVATE`)
//! - Native Windows `SetWindowRgn` union of frontend-reported hit rects for 100% transparent click-through
//! - Smooth multi-monitor dragging with work-area clamping & normalized position persistence

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::settings::{DesktopPetPosition, DesktopPetSettings};

use super::PET_LABEL;

/// Logical canvas dimensions of the transparent pet window.
/// Sized generously so even at `xlarge` (280px) the Daily Usage Summary bubble (~205px),
/// shadows, floating milestone badge, and companion orbs never get clipped.
pub const WINDOW_WIDTH: f64 = 440.0;
pub const WINDOW_HEIGHT: f64 = 540.0;
const EDGE_MARGIN: f64 = 8.0;

static LAST_HIT_RECTS: std::sync::OnceLock<std::sync::Mutex<Vec<HitRect>>> =
    std::sync::OnceLock::new();

fn last_hit_rects() -> &'static std::sync::Mutex<Vec<HitRect>> {
    LAST_HIT_RECTS.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WalkStepResult {
    pub hit_left: bool,
    pub hit_right: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PetWindowScreenInfo {
    pub window_width: f64,
    pub window_height: f64,
    pub near_top: bool,
    pub near_left: bool,
    pub near_right: bool,
}

/// Ensure the `desktop-pet` window exists and is shown without stealing focus.
/// IMPORTANT: On Windows, callers invoking this from Tauri commands MUST be `async` to avoid WebView2 deadlock.
pub fn ensure_window_shown(app: &AppHandle, settings: &DesktopPetSettings) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(PET_LABEL) {
        let _ = existing.show();
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(app, PET_LABEL, WebviewUrl::App("desktop-pet.html".into()))
        .title("")
        .inner_size(WINDOW_WIDTH, WINDOW_HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(!cfg!(target_os = "linux"))
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to create desktop-pet window: {e}"))?;

    // Never allow OS close button / Alt+F4 on pet window to destroy the app;
    // also re-apply Win32 hit-region whenever DPI changes across 2K/4K monitors!
    let win_clone = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = win_clone.hide();
        }
        WindowEvent::ScaleFactorChanged { .. } | WindowEvent::Resized(_) => {
            if let Ok(guard) = last_hit_rects().lock() {
                if !guard.is_empty() {
                    platform::apply_hit_rects(&win_clone, guard.clone());
                }
            }
        }
        _ => {}
    });

    platform::init(&window);
    restore_position(app, &window, settings.position.as_ref());

    // Show without stealing focus
    platform::show_no_activate(&window);
    Ok(())
}

/// Destroy or hide the desktop pet window cleanly.
pub fn destroy_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(PET_LABEL) {
        let _ = win.destroy();
    }
}

/// Apply frontend-computed interactive hit rects so transparent pixels pass clicks through to apps below.
/// Deduplicates identical rect lists to avoid unnecessary Win32 `SetWindowRgn` redraw churn.
pub fn set_hit_rects(app: &AppHandle, rects: Vec<HitRect>) -> Result<(), String> {
    if let Ok(mut guard) = last_hit_rects().lock() {
        let same = guard.len() == rects.len()
            && guard.iter().zip(rects.iter()).all(|(a, b)| {
                (a.x - b.x).abs() < 0.5
                    && (a.y - b.y).abs() < 0.5
                    && (a.w - b.w).abs() < 0.5
                    && (a.h - b.h).abs() < 0.5
            });
        if same {
            return Ok(());
        }
        *guard = rects.clone();
    }
    let Some(win) = app.get_webview_window(PET_LABEL) else {
        return Ok(());
    };
    platform::apply_hit_rects(&win, rects);
    Ok(())
}

/// Move the pet horizontally by logical `dx` during walk/run transit, clamping to the
/// current monitor's `work_area` and reporting whether the left or right screen edge was reached.
pub fn walk_step(app: &AppHandle, dx: f64) -> Result<WalkStepResult, String> {
    if !dx.is_finite() || dx.abs() < 0.05 {
        return Ok(WalkStepResult::default());
    }
    let Some(win) = app.get_webview_window(PET_LABEL) else {
        return Ok(WalkStepResult::default());
    };
    let Ok(pos) = win.outer_position() else {
        return Ok(WalkStepResult::default());
    };
    let Ok(Some(mon)) = win.current_monitor() else {
        platform::move_by(&win, dx, 0.0);
        return Ok(WalkStepResult::default());
    };

    let scale = mon.scale_factor();
    let wa = mon.work_area();
    let wa_x = wa.position.x as f64 / scale;
    let wa_w = wa.size.width as f64 / scale;

    // Match `clamp_and_save_position` bounds so the pet turns cleanly before the window/bubble
    // clips off the screen edge and never snaps back when saving position at the end of a walk.
    let min_x = wa_x + EDGE_MARGIN;
    let max_x = (wa_x + wa_w - WINDOW_WIDTH - EDGE_MARGIN).max(min_x);

    let cur_x = pos.x as f64 / scale;
    let cur_y = pos.y as f64 / scale;
    let target_x = cur_x + dx;

    let mut result = WalkStepResult::default();
    let clamped_x = if target_x <= min_x {
        result.hit_left = true;
        min_x
    } else if target_x >= max_x {
        result.hit_right = true;
        max_x
    } else {
        target_x
    };

    platform::set_logical_position(&win, clamped_x, cur_y, scale);
    Ok(result)
}

/// Move the pet window smoothly by logical pixel delta `(dx, dy)` during pointer drag.
pub fn move_by(app: &AppHandle, dx: f64, dy: f64) -> Result<(), String> {
    if !dx.is_finite() || !dy.is_finite() || (dx.abs() < 0.01 && dy.abs() < 0.01) {
        return Ok(());
    }
    let Some(win) = app.get_webview_window(PET_LABEL) else {
        return Ok(());
    };
    platform::move_by(&win, dx, dy);
    Ok(())
}

/// Clamp the window cleanly inside the current monitor's `work_area` and persist normalized coordinates.
pub fn clamp_and_save_position(app: &AppHandle) -> Result<Option<DesktopPetPosition>, String> {
    let Some(win) = app.get_webview_window(PET_LABEL) else {
        return Ok(None);
    };

    let scale = win.scale_factor().unwrap_or(1.0);
    let pos = win
        .outer_position()
        .map_err(|e| format!("Failed to read pet position: {e}"))?;
    let cx = (pos.x as f64) + (WINDOW_WIDTH * scale) * 0.5;
    let cy = (pos.y as f64) + (WINDOW_HEIGHT * scale) * 0.5;

    let monitors = app.available_monitors().unwrap_or_default();
    let target = monitors
        .iter()
        .find(|m| {
            let wa = m.work_area();
            let x0 = wa.position.x as f64;
            let y0 = wa.position.y as f64;
            let x1 = x0 + wa.size.width as f64;
            let y1 = y0 + wa.size.height as f64;
            cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1
        })
        .or_else(|| app.primary_monitor().ok().flatten().as_ref().and_then(|p| {
            monitors.iter().find(|m| m.name() == p.name())
        }))
        .or_else(|| monitors.first());

    let Some(monitor) = target else {
        return Ok(None);
    };

    let m_scale = monitor.scale_factor();
    let wa = monitor.work_area();
    let wa_x = wa.position.x as f64 / m_scale;
    let wa_y = wa.position.y as f64 / m_scale;
    let wa_w = wa.size.width as f64 / m_scale;
    let wa_h = wa.size.height as f64 / m_scale;

    let cur_log_x = pos.x as f64 / m_scale;
    let cur_log_y = pos.y as f64 / m_scale;

    let min_x = wa_x + EDGE_MARGIN;
    let max_x = (wa_x + wa_w - WINDOW_WIDTH - EDGE_MARGIN).max(min_x);
    let min_y = wa_y + EDGE_MARGIN;
    let max_y = (wa_y + wa_h - WINDOW_HEIGHT - EDGE_MARGIN).max(min_y);

    let clamped_x = cur_log_x.clamp(min_x, max_x);
    let clamped_y = cur_log_y.clamp(min_y, max_y);

    platform::set_logical_position(&win, clamped_x, clamped_y, m_scale);
    // Re-apply hit region after cross-monitor drag so DPI scaling stays exact on 2K/4K displays
    if let Ok(guard) = last_hit_rects().lock() {
        if !guard.is_empty() {
            platform::apply_hit_rects(&win, guard.clone());
        }
    }

    let x_ratio = if (max_x - min_x) > 1.0 {
        ((clamped_x - min_x) / (max_x - min_x)).clamp(0.0, 1.0)
    } else {
        0.92
    };
    let y_ratio = if (max_y - min_y) > 1.0 {
        ((clamped_y - min_y) / (max_y - min_y)).clamp(0.0, 1.0)
    } else {
        0.85
    };

    let saved = DesktopPetPosition {
        monitor_name: monitor.name().cloned(),
        x_ratio: (x_ratio * 1000.0).round() / 1000.0,
        y_ratio: (y_ratio * 1000.0).round() / 1000.0,
    };

    let mut cfg = crate::settings::get_desktop_pet_settings();
    cfg.position = Some(saved.clone());
    crate::settings::set_desktop_pet_settings(cfg).map_err(|e| e.to_string())?;
    Ok(Some(saved))
}

/// Restore pet window position from saved normalized coordinates, falling back to primary bottom-right.
pub fn restore_position(
    app: &AppHandle,
    win: &WebviewWindow,
    saved: Option<&DesktopPetPosition>,
) {
    let monitors = app.available_monitors().unwrap_or_default();
    let monitor = saved
        .and_then(|p| p.monitor_name.as_deref())
        .and_then(|name| monitors.iter().find(|m| m.name().map(String::as_str) == Some(name)))
        .or_else(|| {
            app.primary_monitor()
                .ok()
                .flatten()
                .and_then(|p| monitors.iter().find(|m| m.name() == p.name()))
        })
        .or_else(|| monitors.first());

    let Some(monitor) = monitor else {
        return;
    };

    let m_scale = monitor.scale_factor();
    let wa = monitor.work_area();
    let wa_x = wa.position.x as f64 / m_scale;
    let wa_y = wa.position.y as f64 / m_scale;
    let wa_w = wa.size.width as f64 / m_scale;
    let wa_h = wa.size.height as f64 / m_scale;

    let min_x = wa_x + EDGE_MARGIN;
    let max_x = (wa_x + wa_w - WINDOW_WIDTH - EDGE_MARGIN).max(min_x);
    let min_y = wa_y + EDGE_MARGIN;
    let max_y = (wa_y + wa_h - WINDOW_HEIGHT - EDGE_MARGIN).max(min_y);

    let x_ratio = saved.map(|p| p.x_ratio.clamp(0.0, 1.0)).unwrap_or(0.95);
    let y_ratio = saved.map(|p| p.y_ratio.clamp(0.0, 1.0)).unwrap_or(0.92);

    let x = min_x + (max_x - min_x) * x_ratio;
    let y = min_y + (max_y - min_y) * y_ratio;
    platform::set_logical_position(win, x, y, m_scale);
}

pub fn window_screen_info(app: &AppHandle) -> PetWindowScreenInfo {
    let mut info = PetWindowScreenInfo {
        window_width: WINDOW_WIDTH,
        window_height: WINDOW_HEIGHT,
        near_top: false,
        near_left: false,
        near_right: false,
    };
    let Some(win) = app.get_webview_window(PET_LABEL) else {
        return info;
    };
    let Ok(pos) = win.outer_position() else {
        return info;
    };
    let Ok(Some(mon)) = win.current_monitor() else {
        return info;
    };
    let scale = mon.scale_factor();
    let wa = mon.work_area();
    let x = pos.x as f64 / scale;
    let y = pos.y as f64 / scale;
    let wa_x = wa.position.x as f64 / scale;
    let wa_y = wa.position.y as f64 / scale;
    let wa_w = wa.size.width as f64 / scale;

    info.near_top = (y - wa_y) < 120.0;
    info.near_left = (x - wa_x) < 80.0;
    info.near_right = (wa_x + wa_w - (x + WINDOW_WIDTH)) < 80.0;
    info
}

#[cfg(target_os = "windows")]
mod platform {
    use tauri::WebviewWindow;
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        ClientToScreen, CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, HRGN, RGN_OR,
    };
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowLongPtrW, GetWindowRect, SetWindowLongPtrW, SetWindowPos,
        ShowWindow, GWL_EXSTYLE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNOACTIVATE,
        WS_EX_NOACTIVATE,
    };

    use super::{HitRect, WINDOW_HEIGHT, WINDOW_WIDTH};

    pub fn init(window: &WebviewWindow) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            let raw = hwnd.0 as HWND;
            // Mark pet window WS_EX_NOACTIVATE so Windows never activates it or attaches
            // IME/CTF focus tracking (also avoids tao-0.34.6 Windows IME flush_paint_messages panics).
            // SAFETY: Valid live HWND on main thread.
            unsafe {
                let ex = GetWindowLongPtrW(raw, GWL_EXSTYLE);
                if ex != 0 {
                    SetWindowLongPtrW(raw, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE as isize));
                }
            }
        });
    }

    pub fn show_no_activate(window: &WebviewWindow) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(hwnd) = target.hwnd() {
                // SAFETY: Valid live HWND on main thread.
                unsafe {
                    ShowWindow(hwnd.0 as HWND, SW_SHOWNOACTIVATE);
                }
            } else {
                let _ = target.show();
            }
        });
    }

    pub fn set_logical_position(window: &WebviewWindow, x: f64, y: f64, scale: f64) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            let px = (x * scale).round() as i32;
            let py = (y * scale).round() as i32;
            // SAFETY: Valid live HWND on main thread.
            unsafe {
                SetWindowPos(
                    hwnd.0 as HWND,
                    std::ptr::null_mut(),
                    px,
                    py,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        });
    }

    pub fn move_by(window: &WebviewWindow, dx: f64, dy: f64) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            let raw = hwnd.0 as HWND;
            let mut rect = RECT::default();
            // SAFETY: Valid live HWND on main thread.
            unsafe {
                if GetWindowRect(raw, &mut rect) == 0 {
                    return;
                }
                let dpi = GetDpiForWindow(raw);
                let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
                let nx = rect.left + (dx * scale).round() as i32;
                let ny = rect.top + (dy * scale).round() as i32;
                SetWindowPos(
                    raw,
                    std::ptr::null_mut(),
                    nx,
                    ny,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        });
    }

    /// Clip the Win32 window region to the union of active UI rects so empty transparent pixels
    /// pass 100% of mouse hover/click/scroll events natively to underlying windows.
    pub fn apply_hit_rects(window: &WebviewWindow, rects: Vec<HitRect>) {
        if rects.is_empty() {
            return;
        }
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            let raw = hwnd.0 as HWND;
            let mut outer = RECT::default();
            let mut client = RECT::default();
            let mut origin = POINT::default();
            // SAFETY: Valid live HWND on main thread. Every created HRGN is either handed off to
            // SetWindowRgn (which takes ownership on success) or explicitly freed with DeleteObject.
            unsafe {
                if GetWindowRect(raw, &mut outer) == 0
                    || GetClientRect(raw, &mut client) == 0
                    || ClientToScreen(raw, &mut origin) == 0
                {
                    return;
                }
                let dpi = GetDpiForWindow(raw);
                let dpi_scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
                let client_w = (client.right - client.left) as f64;
                let client_h = (client.bottom - client.top) as f64;
                // Use actual live client-area physical-to-logical ratio so fractional DPI
                // (125%/150%/175%/200% across 2K/4K screens) maps pixel-accurately to SetWindowRgn.
                let scale_x = if client_w > 10.0 {
                    client_w / WINDOW_WIDTH
                } else {
                    dpi_scale
                };
                let scale_y = if client_h > 10.0 {
                    client_h / WINDOW_HEIGHT
                } else {
                    dpi_scale
                };
                let ox = origin.x - outer.left;
                let oy = origin.y - outer.top;

                let mut combined: HRGN = std::ptr::null_mut();
                for r in &rects {
                    if r.w <= 0.5 || r.h <= 0.5 {
                        continue;
                    }
                    let left = ox + (r.x * scale_x).floor() as i32;
                    let top = oy + (r.y * scale_y).floor() as i32;
                    let right = ox + ((r.x + r.w) * scale_x).ceil() as i32;
                    let bottom = oy + ((r.y + r.h) * scale_y).ceil() as i32;
                    let rgn = CreateRectRgn(left, top, right, bottom);
                    if rgn.is_null() {
                        continue;
                    }
                    if combined.is_null() {
                        combined = rgn;
                    } else {
                        CombineRgn(combined, combined, rgn, RGN_OR);
                        DeleteObject(rgn);
                    }
                }
                if !combined.is_null() && SetWindowRgn(raw, combined, 1) == 0 {
                    DeleteObject(combined);
                }
            }
        });
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
    use tauri::{PhysicalPosition, WebviewWindow};

    use super::HitRect;

    pub fn init(window: &WebviewWindow) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let _ = target.set_shadow(false);
            if let Ok(ns_win) = target.ns_window() {
                let ns_window = unsafe { &*(ns_win as *const NSWindow) };
                let behavior = ns_window.collectionBehavior();
                ns_window.setCollectionBehavior(
                    behavior | NSWindowCollectionBehavior::FullScreenAuxiliary,
                );
            }
        });
    }

    pub fn show_no_activate(window: &WebviewWindow) {
        let _ = window.show();
    }

    pub fn set_logical_position(window: &WebviewWindow, x: f64, y: f64, scale: f64) {
        let _ = window.set_position(PhysicalPosition::new(
            (x * scale).round() as i32,
            (y * scale).round() as i32,
        ));
    }

    pub fn move_by(window: &WebviewWindow, dx: f64, dy: f64) {
        if let Ok(pos) = window.outer_position() {
            let scale = window.scale_factor().unwrap_or(1.0);
            let _ = window.set_position(PhysicalPosition::new(
                pos.x + (dx * scale).round() as i32,
                pos.y + (dy * scale).round() as i32,
            ));
        }
    }

    pub fn apply_hit_rects(_window: &WebviewWindow, _rects: Vec<HitRect>) {}
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod platform {
    use tauri::{PhysicalPosition, WebviewWindow};

    use super::HitRect;

    pub fn init(_window: &WebviewWindow) {}

    pub fn show_no_activate(window: &WebviewWindow) {
        let _ = window.show();
    }

    pub fn set_logical_position(window: &WebviewWindow, x: f64, y: f64, scale: f64) {
        let _ = window.set_position(PhysicalPosition::new(
            (x * scale).round() as i32,
            (y * scale).round() as i32,
        ));
    }

    pub fn move_by(window: &WebviewWindow, dx: f64, dy: f64) {
        if let Ok(pos) = window.outer_position() {
            let scale = window.scale_factor().unwrap_or(1.0);
            let _ = window.set_position(PhysicalPosition::new(
                pos.x + (dx * scale).round() as i32,
                pos.y + (dy * scale).round() as i32,
            ));
        }
    }

    pub fn apply_hit_rects(_window: &WebviewWindow, _rects: Vec<HitRect>) {}
}
