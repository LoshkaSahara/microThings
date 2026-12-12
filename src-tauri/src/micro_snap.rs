//! microSnap screenshot selection and clipboard pipeline.
//!
//! This module is intentionally isolated from microCapture. Windows captures a
//! raw GDI frame and hands it to a dedicated Tauri overlay as raw RGBA through
//! the custom `microsnap-frame` URI scheme protocol (no PNG, no base64). GNOME
//! uses the desktop's native SelectArea/ScreenshotArea D-Bus interface, then
//! opens the same annotation/copy UI with the selected image.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::Instant,
};

#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::time::Duration;

#[cfg(target_os = "linux")]
use std::{
    fs,
    process::{Command, Stdio},
};

#[cfg(target_os = "linux")]
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use serde_json::json;
use tauri::{AppHandle, Manager, WebviewWindow};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;

static MICRO_SNAP_ACTIVE: AtomicBool = AtomicBool::new(false);
static READY_OVERLAYS: OnceLock<(Mutex<HashSet<String>>, Condvar)> = OnceLock::new();
static READY_SESSIONS: OnceLock<(Mutex<HashSet<String>>, Condvar)> = OnceLock::new();
const MAX_CLIPBOARD_RGBA_BYTES: usize = 256 * 1024 * 1024;

/// Raw RGBA snapshot of one monitor. Exchanged with the overlay WebView through
/// the `microsnap-frame` protocol as raw bytes: zero encode/decode work on both
/// sides of the hotkey path. Dimensions travel in the start-session JSON
/// payload and are re-validated by the frontend against the byte length.
type SnapFrame = Vec<u8>;

static FRAME_STORE: OnceLock<Mutex<HashMap<String, Arc<SnapFrame>>>> = OnceLock::new();

fn frame_store() -> &'static Mutex<HashMap<String, Arc<SnapFrame>>> {
    FRAME_STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(any(target_os = "windows", test))]
fn store_frame(label: &str, frame: SnapFrame) {
    if let Ok(mut store) = frame_store().lock() {
        store.insert(label.to_string(), Arc::new(frame));
    }
}

fn stored_frame(label: &str) -> Option<Arc<SnapFrame>> {
    frame_store().lock().ok()?.get(label).cloned()
}

/// Служит последний захваченный RGBA-кадр окну оверлея microSnap. Windows
/// резолвит схему `microsnap-frame` как `http://microsnap-frame.localhost/…`,
/// поэтому путь запроса заканчивается меткой окна оверлея.
///
/// Кадр можно читать только из окон самой программы: чужие страницы
/// (открытые сайты) получают 403. Раньше здесь стоял
/// `Access-Control-Allow-Origin: *`, из-за которого любая веб-страница
/// могла CORS-запросом вытащить снятые скриншоты.
pub fn frame_protocol_response(
    caller: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    const ALLOWED_ORIGINS: [&str; 5] = [
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://microsnap-frame.localhost",
        "https://microsnap-frame.localhost",
    ];
    // В dev-режиме WebView загружается с Vite-сервера (devUrl из tauri.conf.json),
    // поэтому кадр нужно отдавать и с этого origin — иначе в dev-сборке
    // microSnap показывает чёрный фон вместо снимка. В release эти origin
    // не добавляются: там WebView живёт на tauri.localhost.
    let mut allowed_origins: Vec<&str> = ALLOWED_ORIGINS.to_vec();
    if tauri::is_dev() {
        allowed_origins.push("http://127.0.0.1:1420");
        allowed_origins.push("http://localhost:1420");
    }
    let origin = request
        .headers()
        .get(tauri::http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase());
    if let Some(origin) = origin.as_deref() {
        if !allowed_origins.contains(&origin) {
            return tauri::http::Response::builder()
                .status(tauri::http::StatusCode::FORBIDDEN)
                .body(Vec::new())
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
        }
    }
    let label = request.uri().path().rsplit('/').next().unwrap_or("").trim();
    if !is_micro_snap_window(caller) || caller != label {
        return tauri::http::Response::builder()
            .status(tauri::http::StatusCode::FORBIDDEN)
            .body(Vec::new())
            .unwrap_or_default();
    }
    let not_found = tauri::http::Response::builder()
        .status(tauri::http::StatusCode::NOT_FOUND)
        .body(Vec::new())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
    if label.is_empty() {
        return not_found;
    }
    match stored_frame(label) {
        Some(frame) => {
            let mut builder = tauri::http::Response::builder()
                .status(tauri::http::StatusCode::OK)
                .header("Content-Type", "application/octet-stream")
                .header("Content-Length", frame.len().to_string())
                .header("Cache-Control", "no-store");
            // Эхо-ответ только на одобренный Origin вместо «*» — чужие сайты
            // не смогут прочитать ответ даже при наличии заголовка Origin.
            if let Some(origin) = origin {
                builder = builder
                    .header("Access-Control-Allow-Origin", origin)
                    .header("Vary", "Origin");
            }
            match builder.body(frame.to_vec()) {
                Ok(response) => response,
                Err(_) => not_found,
            }
        }
        None => not_found,
    }
}

fn overlay_ready_state() -> &'static (Mutex<HashSet<String>>, Condvar) {
    READY_OVERLAYS.get_or_init(|| (Mutex::new(HashSet::new()), Condvar::new()))
}

/// Called once the microSnap frontend has registered its event handlers.
/// This handshake lets the first hotkey reuse a fully initialized WebView.
pub fn mark_window_ready(window: &WebviewWindow) -> Result<(), String> {
    if !is_micro_snap_window(window.label()) {
        return Err("Это окно не принадлежит microSnap".into());
    }
    let (ready, changed) = overlay_ready_state();
    let mut labels = ready
        .lock()
        .map_err(|_| "Не удалось получить состояние окон microSnap".to_string())?;
    labels.insert(window.label().to_string());
    changed.notify_all();
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn wait_for_overlay_ready(label: &str, timeout: Duration) -> bool {
    let (ready, changed) = overlay_ready_state();
    let deadline = Instant::now() + timeout;
    let Ok(mut labels) = ready.lock() else {
        return false;
    };
    while !labels.contains(label) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let Ok((next, result)) = changed.wait_timeout(labels, remaining) else {
            return false;
        };
        labels = next;
        if result.timed_out() && !labels.contains(label) {
            return false;
        }
    }
    true
}

fn session_ready_state() -> &'static (Mutex<HashSet<String>>, Condvar) {
    READY_SESSIONS.get_or_init(|| (Mutex::new(HashSet::new()), Condvar::new()))
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn reset_session_ready(label: &str) {
    if let Ok(mut labels) = session_ready_state().0.lock() {
        labels.remove(label);
    }
}

/// Called after the new source image has decoded and the frontend is ready to
/// accept input. The native window stays hidden until this handshake is received.
pub fn mark_session_ready(window: &WebviewWindow) -> Result<(), String> {
    if !is_micro_snap_window(window.label()) {
        return Err("Это окно не принадлежит microSnap".into());
    }
    let (ready, changed) = session_ready_state();
    let mut labels = ready
        .lock()
        .map_err(|_| "Не удалось получить состояние сессии microSnap".to_string())?;
    labels.insert(window.label().to_string());
    changed.notify_all();
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn wait_for_session_ready(label: &str, timeout: Duration) -> bool {
    let (ready, changed) = session_ready_state();
    let deadline = Instant::now() + timeout;
    let Ok(mut labels) = ready.lock() else {
        return false;
    };
    while !labels.contains(label) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let Ok((next, result)) = changed.wait_timeout(labels, remaining) else {
            return false;
        };
        labels = next;
        if result.timed_out() && !labels.contains(label) {
            return false;
        }
    }
    true
}

/// Warms up the GNOME Shell screenshot D-Bus endpoint before the shortcut is registered
/// so the first user-triggered selection does not race service/proxy initialization.
#[cfg(target_os = "linux")]
pub fn warm_up_micro_snap() {
    // Complete the inexpensive D-Bus service lookup before the shortcut is
    // registered. A background warm-up could race with an immediate first use.
    let started = Instant::now();
    let result = Command::new("gdbus")
        .args([
            "introspect",
            "--session",
            "--dest",
            "org.gnome.Shell",
            "--object-path",
            "/org/gnome/Shell/Screenshot",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match result {
        Ok(status) if status.success() => eprintln!("[microSnap][WARMUP] GNOME screenshot D-Bus ready before shortcut registration ({:?})", started.elapsed()),
        Ok(status) => eprintln!("[microSnap][WARMUP] GNOME D-Bus introspection exited with {status}; first use may initialize it"),
        Err(error) => eprintln!("[microSnap][WARMUP] gdbus warmup skipped: {error}"),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn warm_up_micro_snap() {}

/// Pre-creates hidden Windows overlays while the main application starts.
/// This moves WebView creation/initialization out of the user's hotkey path.
#[cfg(target_os = "windows")]
pub fn prewarm_micro_snap_windows(app: &AppHandle) {
    let started = Instant::now();
    let mut monitors = match app.available_monitors() {
        Ok(monitors) => monitors,
        Err(error) => {
            eprintln!("[microSnap][PREWARM] could not enumerate monitors: {error}");
            return;
        }
    };
    if monitors.is_empty() {
        return;
    }
    monitors.sort_by_key(|monitor| (monitor.position().y, monitor.position().x));
    let primary_name = app
        .primary_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| monitor.name().cloned());
    let mut labels = Vec::with_capacity(monitors.len());

    for (index, monitor) in monitors.iter().enumerate() {
        let name = monitor
            .name()
            .cloned()
            .unwrap_or_else(|| format!("display-{index}"));
        let position = *monitor.position();
        let size = *monitor.size();
        let scale = monitor.scale_factor().clamp(0.5, 4.0);
        let is_primary = primary_name
            .as_deref()
            .map(|primary| primary.eq_ignore_ascii_case(&name))
            .unwrap_or(index == 0);
        let label = overlay_label_for_monitor(&name, is_primary);
        labels.push(label.clone());
        if app.get_webview_window(&label).is_some() {
            continue;
        }

        let init_script = "window.__MICROSNAP_INIT__ = { mode: 'prewarm' };";
        let built = WebviewWindowBuilder::new(
            app,
            label.as_str(),
            WebviewUrl::App("micro-snap.html".into()),
        )
        .title("microSnap — захват области")
        .initialization_script(init_script)
        .position(f64::from(position.x) / scale, f64::from(position.y) / scale)
        .inner_size(
            f64::from(size.width) / scale,
            f64::from(size.height) / scale,
        )
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .build();
        match built {
            Ok(window) => {
                let _ = window.set_position(tauri::PhysicalPosition::new(position.x, position.y));
                let _ = window.set_size(tauri::PhysicalSize::new(size.width, size.height));
                eprintln!("[microSnap][PREWARM] hidden overlay created for {name}");
            }
            Err(error) => {
                eprintln!("[microSnap][PREWARM] could not create overlay for {name}: {error}")
            }
        }
    }

    // Do not wait for JavaScript IPC while Tauri setup is still running: the
    // event loop must start before WebView can complete the ready handshake.
    eprintln!("[microSnap][PREWARM] hidden windows prepared in {:?} for {} display(s); WebViews finish loading in background", started.elapsed(), labels.len());
}

#[cfg(not(target_os = "windows"))]
pub fn prewarm_micro_snap_windows(_app: &AppHandle) {}

pub(crate) fn is_micro_snap_window(label: &str) -> bool {
    label == "micro-snap-editor"
        || label == "micro-snap-overlay"
        || label.starts_with("micro-snap-overlay-")
}

fn hide_all_micro_snap_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if is_micro_snap_window(&label) {
            // Keep WebViews alive between sessions; hide only on completion,
            // cancellation, or failed startup.
            let _ = window.hide();
        }
    }
}

#[cfg(target_os = "linux")]
fn hide_other_micro_snap_windows(app: &AppHandle, keep_label: &str) {
    for (label, window) in app.webview_windows() {
        if is_micro_snap_window(&label) && label != keep_label {
            let _ = window.hide();
        }
    }
}

/// Start the native region selector. The global-hotkey callback calls this
/// on key-down from a worker thread so D-Bus selection or window updates cannot
/// block Tauri's event loop.
pub fn open_micro_snap(app: &AppHandle) -> Result<(), String> {
    let open_started = Instant::now();
    eprintln!("[microSnap][OPEN] hotkey worker entered");
    if MICRO_SNAP_ACTIVE
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("microSnap уже выполняет захват".into());
    }

    let result = open_micro_snap_platform(app);
    eprintln!(
        "[microSnap][OPEN] platform handler returned after {:?}",
        open_started.elapsed()
    );
    if result.is_err() {
        hide_all_micro_snap_windows(app);
        if let Ok(mut store) = frame_store().lock() {
            store.clear();
        }
        MICRO_SNAP_ACTIVE.store(false, Ordering::SeqCst);
    }
    result
}

#[cfg(target_os = "windows")]
fn open_micro_snap_platform(app: &AppHandle) -> Result<(), String> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut monitors = app
        .available_monitors()
        .map_err(|error| format!("Не удалось получить список экранов: {error}"))?;
    if monitors.is_empty() {
        return Err("Windows не обнаружила подключённые экраны".into());
    }
    monitors.sort_by_key(|monitor| (monitor.position().y, monitor.position().x));

    let primary_name = app
        .primary_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| monitor.name().cloned());

    // The cursor monitor determines initial focus, not which screens may be captured.
    let cursor_started = Instant::now();
    let mut cursor = POINT { x: 0, y: 0 };
    let cursor_available = unsafe { GetCursorPos(&mut cursor) } != 0;
    let cursor_monitor_index = if cursor_available {
        monitors.iter().position(|monitor| {
            let position = monitor.position();
            let size = monitor.size();
            cursor.x >= position.x
                && cursor.y >= position.y
                && cursor.x < position.x + size.width as i32
                && cursor.y < position.y + size.height as i32
        })
    } else {
        None
    };
    let selected_index = cursor_monitor_index
        .or_else(|| {
            primary_name.as_deref().and_then(|primary| {
                monitors.iter().position(|monitor| {
                    monitor
                        .name()
                        .map(|name| name.eq_ignore_ascii_case(primary))
                        .unwrap_or(false)
                })
            })
        })
        .unwrap_or(0);

    // Bound the combined raw-frame allocation before capturing anything.
    const MAX_SESSION_FRAME_BYTES: u64 = 256 * 1024 * 1024;
    let total_bytes = monitors
        .iter()
        .try_fold(0u64, |sum, monitor| {
            let size = monitor.size();
            let bytes = u64::from(size.width)
                .checked_mul(u64::from(size.height))?
                .checked_mul(4)?;
            sum.checked_add(bytes)
        })
        .ok_or("Суммарный размер экранов превышает допустимый предел")?;
    if total_bytes > MAX_SESSION_FRAME_BYTES {
        return Err("Суммарный размер экранов превышает допустимый предел microSnap".into());
    }
    hide_all_micro_snap_windows(app);
    if let Ok(mut store) = frame_store().lock() {
        store.clear();
    }
    let mut frames = Vec::with_capacity(monitors.len());
    let mut labels = HashSet::new();
    // All frames are captured while all overlays are hidden, avoiding UI in snapshots.
    for (index, monitor) in monitors.iter().enumerate() {
        let name = monitor
            .name()
            .cloned()
            .unwrap_or_else(|| format!("display-{index}"));
        let position = *monitor.position();
        let size = *monitor.size();
        let scale = monitor.scale_factor().clamp(0.5, 4.0);
        let is_primary = primary_name
            .as_deref()
            .map(|primary| primary.eq_ignore_ascii_case(&name))
            .unwrap_or(index == 0);
        let mut label = overlay_label_for_monitor(&name, is_primary);
        if !labels.insert(label.clone()) {
            label = format!("micro-snap-overlay-display-{index}");
            if !labels.insert(label.clone()) {
                return Err("Не удалось определить уникальную метку экрана".into());
            }
        }
        let rgba = capture_monitor_rgba(position.x, position.y, size.width, size.height)?;
        store_frame(label.as_str(), rgba);
        frames.push((index, name, position, size, scale, label));
    }
    let mut prepared = Vec::with_capacity(frames.len());
    for (index, name, position, size, scale, label) in frames {
        let payload = json!({
            "mode": "select",
            "frame": true,
            "frameWidth": size.width,
            "frameHeight": size.height,
            "monitorName": name,
            "scaleFactor": scale,
            "windowLabel": label,
        });
        let payload_script = serde_json::to_string(&payload)
            .map_err(|error| format!("Не удалось подготовить данные microSnap: {error}"))?;

        reset_session_ready(label.as_str());
        let window = if let Some(window) = app.get_webview_window(label.as_str()) {
            let ready_started = Instant::now();
            if !wait_for_overlay_ready(label.as_str(), Duration::from_secs(3)) {
                return Err(format!("Окно microSnap ещё не готово к захвату: {name}"));
            }
            eprintln!(
                "[microSnap][READY] reused monitor={name} waited {:?}",
                ready_started.elapsed()
            );
            window
        } else {
            let init_script = "window.__MICROSNAP_INIT__ = { mode: 'prewarm' };";
            let window = WebviewWindowBuilder::new(
                app,
                label.as_str(),
                WebviewUrl::App("micro-snap.html".into()),
            )
            .title("microSnap — захват области")
            .initialization_script(init_script)
            .position(f64::from(position.x) / scale, f64::from(position.y) / scale)
            .inner_size(
                f64::from(size.width) / scale,
                f64::from(size.height) / scale,
            )
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .visible(false)
            .build()
            .map_err(|error| format!("Не удалось открыть microSnap на экране {name}: {error}"))?;
            let ready_started = Instant::now();
            if !wait_for_overlay_ready(label.as_str(), Duration::from_secs(3)) {
                return Err(format!(
                    "Интерфейс microSnap не успел инициализироваться на экране {name}"
                ));
            }
            eprintln!(
                "[microSnap][READY] newly-created monitor={name} ready after {:?}",
                ready_started.elapsed()
            );
            window
        };

        let dispatch_started = Instant::now();
        window
            .eval(format!(
                "window.__MICROSNAP_START__ && window.__MICROSNAP_START__({payload_script});"
            ))
            .map_err(|error| format!("Не удалось обновить microSnap на экране {name}: {error}"))?;
        eprintln!(
            "[microSnap][OPEN] frame payload dispatched to WebView after {:?}",
            dispatch_started.elapsed()
        );

        let position_started = Instant::now();
        window
            .set_position(tauri::PhysicalPosition::new(position.x, position.y))
            .map_err(|error| {
                format!("Не удалось разместить microSnap на экране {name}: {error}")
            })?;
        window
            .set_size(tauri::PhysicalSize::new(size.width, size.height))
            .map_err(|error| format!("Не удалось изменить размер окна microSnap: {error}"))?;
        eprintln!(
            "[microSnap][OPEN] window geometry set after {:?}",
            position_started.elapsed()
        );

        let session_ready_started = Instant::now();
        if !wait_for_session_ready(label.as_str(), Duration::from_secs(2)) {
            return Err(format!(
                "microSnap не подтвердил подготовку нового кадра для {name}"
            ));
        }
        eprintln!(
            "[microSnap][SESSION] monitor={name} frontend frame acknowledged after {:?}",
            session_ready_started.elapsed()
        );

        prepared.push((index, window));
    }
    if let Ok(mut store) = frame_store().lock() {
        store.clear();
    }
    // The per-window frame protocol stays scoped to the requesting overlay.
    // Every WebView has acknowledged its own frame before any overlay is shown.
    for (_, window) in &prepared {
        window
            .show()
            .map_err(|error| format!("Не удалось показать окно microSnap: {error}"))?;
    }
    if let Some((_, window)) = prepared.iter().find(|(index, _)| *index == selected_index) {
        window
            .set_focus()
            .map_err(|error| format!("Не удалось активировать microSnap: {error}"))?;
    }
    eprintln!("[microSnap][OPEN] platform=windows displays_captured={} total_frame_bytes={total_bytes} monitor_lookup={:?}", prepared.len(), cursor_started.elapsed());
    Ok(())
}

#[cfg(target_os = "windows")]
fn overlay_label_for_monitor(name: &str, is_primary: bool) -> String {
    if is_primary {
        return "micro-snap-overlay".to_string();
    }
    let suffix = name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if suffix.is_empty() {
        "micro-snap-overlay-display".to_string()
    } else {
        format!("micro-snap-overlay-{suffix}")
    }
}

#[cfg(target_os = "windows")]
fn capture_monitor_rgba(x: i32, y: i32, width: u32, height: u32) -> Result<Vec<u8>, String> {
    use std::{
        mem::{size_of, zeroed},
        ptr::null_mut,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT,
        DIB_RGB_COLORS, SRCCOPY,
    };

    if width == 0 || height == 0 || width > 32_768 || height > 32_768 {
        return Err("Размер экрана не поддерживается для снимка".into());
    }
    let pixel_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "Размер снимка превышает допустимый предел".to_string())?;

    unsafe {
        let screen_dc = GetDC(null_mut());
        if screen_dc.is_null() {
            return Err("Не удалось получить контекст рабочего стола Windows".into());
        }
        let memory_dc = CreateCompatibleDC(screen_dc);
        if memory_dc.is_null() {
            ReleaseDC(null_mut(), screen_dc);
            return Err("Не удалось создать контекст снимка".into());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        if bitmap.is_null() {
            DeleteDC(memory_dc);
            ReleaseDC(null_mut(), screen_dc);
            return Err("Не удалось выделить буфер изображения".into());
        }

        let previous_object = SelectObject(memory_dc, bitmap as _);
        if previous_object.is_null() || previous_object as isize == -1 {
            DeleteObject(bitmap as _);
            DeleteDC(memory_dc);
            ReleaseDC(null_mut(), screen_dc);
            return Err("Не удалось подготовить буфер изображения".into());
        }

        let copied = BitBlt(
            memory_dc,
            0,
            0,
            width as i32,
            height as i32,
            screen_dc,
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        );
        let _ = SelectObject(memory_dc, previous_object);
        if copied == 0 {
            DeleteObject(bitmap as _);
            DeleteDC(memory_dc);
            ReleaseDC(null_mut(), screen_dc);
            return Err("Windows не смогла получить изображение экрана".into());
        }

        let mut info: BITMAPINFO = zeroed();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // top-down rows for predictable canvas coordinates
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..zeroed()
        };

        let mut bgra = vec![0u8; pixel_bytes];
        let rows = GetDIBits(
            screen_dc,
            bitmap,
            0,
            height,
            bgra.as_mut_ptr().cast(),
            &mut info,
            DIB_RGB_COLORS,
        );
        DeleteObject(bitmap as _);
        DeleteDC(memory_dc);
        ReleaseDC(null_mut(), screen_dc);

        if rows == 0 {
            return Err("Не удалось преобразовать снимок экрана в изображение".into());
        }

        let mut rgba = vec![0u8; pixel_bytes];
        for (source, target) in bgra
            .as_chunks::<4>()
            .0
            .iter()
            .zip(rgba.as_chunks_mut::<4>().0.iter_mut())
        {
            target[0] = source[2];
            target[1] = source[1];
            target[2] = source[0];
            target[3] = 255;
        }
        // Keep the frame raw: the WebView receives these bytes as-is through
        // the microsnap-frame protocol and draws them via putImageData, so any
        // encoding here would only add hotkey-path latency.
        Ok(rgba)
    }
}

#[cfg(target_os = "linux")]
fn open_micro_snap_platform(app: &AppHandle) -> Result<(), String> {
    // GNOME Shell owns screen selection on Wayland. Using its documented
    // SelectArea + ScreenshotArea methods avoids unsupported global-position
    // overlays and captures the real desktop without our UI in the image.
    let selection_started = Instant::now();
    eprintln!("[microSnap][SELECTOR] dispatching GNOME SelectArea immediately after hotkey");
    let selector_process = Command::new("gdbus")
        .args([
            "call", "--session", "--dest", "org.gnome.Shell",
            "--object-path", "/org/gnome/Shell/Screenshot",
            "--method", "org.gnome.Shell.Screenshot.SelectArea",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Не удалось запустить системный селектор GNOME. Проверь, установлен ли пакет glib2.0-bin: {error}"))?;
    eprintln!("[microSnap][SELECTOR] gdbus process spawned after {:?}; waiting for GNOME region selection", selection_started.elapsed());
    let selection = selector_process.wait_with_output().map_err(|error| {
        format!("Не удалось получить результат системного селектора GNOME: {error}")
    })?;
    eprintln!(
        "[microSnap][SELECTOR] SelectArea returned after {:?}",
        selection_started.elapsed()
    );
    if !selection.status.success() {
        return Err(format!(
            "Системный селектор GNOME завершился с ошибкой: {}",
            String::from_utf8_lossy(&selection.stderr).trim()
        ));
    }
    let selection_text = String::from_utf8_lossy(&selection.stdout);
    let values = parse_dbus_integers(&selection_text);
    if values.len() < 4 || values[2] <= 0 || values[3] <= 0 {
        return Err("Выделение отменено или GNOME вернула пустую область".into());
    }
    let (x, y, width, height) = (values[0], values[1], values[2], values[3]);

    // Atomically create a private (0700 on Unix) directory, and clean it up on
    // every exit path. Another local user cannot preplant or read the PNG.
    let screenshot_dir = tempfile::Builder::new()
        .prefix("microthings-snap-")
        .tempdir()
        .map_err(|_| "Не удалось создать защищённый временный каталог снимка".to_string())?;
    let image_path = screenshot_dir.path().join("capture.png");
    let x_arg = x.to_string();
    let y_arg = y.to_string();
    let width_arg = width.to_string();
    let height_arg = height.to_string();
    let image_path_arg = image_path.to_string_lossy().into_owned();
    let screenshot_started = Instant::now();
    let screenshot = Command::new("gdbus")
        .args([
            "call",
            "--session",
            "--dest",
            "org.gnome.Shell",
            "--object-path",
            "/org/gnome/Shell/Screenshot",
            "--method",
            "org.gnome.Shell.Screenshot.ScreenshotArea",
            x_arg.as_str(),
            y_arg.as_str(),
            width_arg.as_str(),
            height_arg.as_str(),
            "false",
            image_path_arg.as_str(),
        ])
        .output()
        .map_err(|error| format!("Не удалось вызвать GNOME ScreenshotArea: {error}"))?;
    eprintln!(
        "[microSnap][CAPTURE] ScreenshotArea completed after {:?}",
        screenshot_started.elapsed()
    );
    if !screenshot.status.success()
        || !String::from_utf8_lossy(&screenshot.stdout)
            .trim_start()
            .starts_with("(true,")
    {
        let _ = fs::remove_file(&image_path);
        return Err(format!(
            "GNOME не смогла получить снимок выделенной области: {}",
            String::from_utf8_lossy(&screenshot.stderr).trim()
        ));
    }
    let png = fs::read(&image_path)
        .map_err(|error| format!("Не удалось прочитать временный снимок: {error}"))?;
    let _ = fs::remove_file(&image_path);
    if png.is_empty() {
        return Err("GNOME вернула пустой снимок экрана".into());
    }

    open_editor_window(app, &png)?;
    eprintln!("[microSnap][OPEN] platform=gnome-native-selector selection={width}x{height} editor=window clipboard=png");
    Ok(())
}

#[cfg(target_os = "linux")]
fn parse_dbus_integers(value: &str) -> Vec<i32> {
    value
        .split(|character: char| !character.is_ascii_digit() && character != '-')
        .filter_map(|part| part.parse::<i32>().ok())
        .collect()
}

#[cfg(target_os = "macos")]
fn open_micro_snap_platform(_app: &AppHandle) -> Result<(), String> {
    Err("Базовый захват microSnap пока не реализован для macOS".into())
}

#[cfg(target_os = "linux")]
fn open_editor_window(app: &AppHandle, png: &[u8]) -> Result<(), String> {
    let payload = json!({
        "mode": "editor",
        "screenshot": format!("data:image/png;base64,{}", BASE64.encode(png)),
    });
    let payload_script = serde_json::to_string(&payload)
        .map_err(|error| format!("Не удалось подготовить изображение для редактора: {error}"))?;
    let label = "micro-snap-editor";
    let init_script = format!("window.__MICROSNAP_INIT__ = {payload_script};");
    hide_other_micro_snap_windows(app, label);
    reset_session_ready(label);
    let window = if let Some(window) = app.get_webview_window(label) {
        if !wait_for_overlay_ready(label, Duration::from_secs(3)) {
            return Err("Окно редактора microSnap ещё не готово".into());
        }
        window
            .eval(format!(
                "window.__MICROSNAP_START__ && window.__MICROSNAP_START__({payload_script});"
            ))
            .map_err(|error| format!("Не удалось обновить редактор microSnap: {error}"))?;
        window
    } else {
        WebviewWindowBuilder::new(app, label, WebviewUrl::App("micro-snap.html".into()))
            .title("microSnap — обработка снимка")
            .initialization_script(init_script)
            .inner_size(1120.0, 820.0)
            .min_inner_size(720.0, 520.0)
            .center()
            .resizable(true)
            .decorations(true)
            .visible(false)
            .build()
            .map_err(|error| format!("Не удалось открыть редактор microSnap: {error}"))?
    };
    if !wait_for_overlay_ready(label, Duration::from_secs(3)) {
        return Err("Редактор microSnap не завершил инициализацию".into());
    }
    if !wait_for_session_ready(label, Duration::from_secs(2)) {
        return Err("Редактор microSnap не подтвердил подготовку снимка".into());
    }
    window
        .show()
        .map_err(|error| format!("Не удалось показать редактор microSnap: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("Не удалось активировать редактор microSnap: {error}"))?;
    Ok(())
}

/// Verifies that a privileged MicroSnap IPC call came from one of its own windows.
pub fn require_micro_snap_window(window: &WebviewWindow) -> Result<(), String> {
    if is_micro_snap_window(window.label()) {
        Ok(())
    } else {
        Err("Эта команда доступна только окнам microSnap".into())
    }
}

/// Copies a raw RGBA snapshot delivered over raw IPC (ArrayBuffer invoke) to
/// the system clipboard. The payload is `[u32 LE width][u32 LE height][RGBA]`.
/// Windows writes a CF_DIB directly through Win32 (the plugin/arboard path is
/// measurably slower); other platforms use the clipboard plugin. No PNG/base64
/// round trip on either side.
pub fn copy_micro_snap_frame_from_ipc(
    app: AppHandle,
    window: Option<WebviewWindow>,
    body: &[u8],
) -> Result<(), String> {
    let total_started = Instant::now();
    if body.len() < 8 {
        return Err("Некорректный формат снимка: отсутствует заголовок размера".into());
    }
    let width = u32::from_le_bytes(body[0..4].try_into().expect("fixed 4-byte slice"));
    let height = u32::from_le_bytes(body[4..8].try_into().expect("fixed 4-byte slice"));
    if width == 0 || height == 0 || width > 32_768 || height > 32_768 {
        return Err("Некорректный размер снимка".into());
    }
    let rgba = &body[8..];
    if rgba.len() != width as usize * height as usize * 4 {
        return Err("Размер данных снимка не совпадает с размером изображения".into());
    }
    if rgba.len() > MAX_CLIPBOARD_RGBA_BYTES {
        return Err("Снимок слишком большой для буфера обмена".into());
    }

    #[cfg(not(target_os = "windows"))]
    let _ = window;

    #[cfg(target_os = "windows")]
    if let Some(window) = window.as_ref() {
        match write_dib_to_clipboard_native(window, width, height, rgba) {
            Ok(timing) => {
                eprintln!(
                    "[microSnap][CLIPBOARD] native dib copied={width}x{height} rgbaBytes={} {timing} total={:.1}ms",
                    rgba.len(),
                    total_started.elapsed().as_secs_f64() * 1000.0,
                );
                return Ok(());
            }
            Err(error) => {
                eprintln!("[microSnap][CLIPBOARD] native write failed ({error}); falling back to clipboard plugin");
            }
        }
    }

    let clipboard_image = tauri::image::Image::new_owned(rgba.to_vec(), width, height);
    let clipboard_started = Instant::now();
    app.clipboard()
        .write_image(&clipboard_image)
        .map_err(|error| format!("Не удалось скопировать снимок в буфер обмена: {error}"))?;
    let clipboard_ms = clipboard_started.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "[microSnap][CLIPBOARD] plugin copied={width}x{height} rgbaBytes={} clipboardWrite={clipboard_ms:.1}ms total={:.1}ms",
        rgba.len(),
        total_started.elapsed().as_secs_f64() * 1000.0,
    );
    Ok(())
}

/// Writes the RGBA frame to the Windows clipboard as a top-down 32bpp CF_DIB,
/// following the proven Win32 pattern used for GIF exports in microCapture.
#[cfg(target_os = "windows")]
fn write_dib_to_clipboard_native(
    window: &WebviewWindow,
    width: u32,
    height: u32,
    rgba: &[u8],
) -> Result<String, String> {
    use raw_window_handle::HasWindowHandle;
    use std::{
        mem::{size_of, zeroed},
        ptr::null_mut,
        slice,
    };
    use windows_sys::Win32::Foundation::{GlobalFree, HWND};
    use windows_sys::Win32::Graphics::Gdi::{BITMAPINFOHEADER, BI_RGB};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };

    let total_started = Instant::now();
    // RGBA → top-down 32bpp BGRA device-independent bitmap. memcpy + in-place
    // R<->B swap keeps the conversion a few milliseconds even for 4K frames.
    let header_size = size_of::<BITMAPINFOHEADER>();
    let pixel_bytes = rgba.len();
    let mut dib = vec![0u8; header_size + pixel_bytes];
    let header = BITMAPINFOHEADER {
        biSize: header_size as u32,
        biWidth: width as i32,
        biHeight: -(height as i32), // top-down rows, same convention as capture
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        biSizeImage: pixel_bytes as u32,
        ..unsafe { zeroed() }
    };
    dib[..header_size].copy_from_slice(unsafe {
        slice::from_raw_parts(
            (&header as *const BITMAPINFOHEADER).cast::<u8>(),
            header_size,
        )
    });
    dib[header_size..].copy_from_slice(rgba);
    for pixel in dib[header_size..].as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }
    let convert_ms = total_started.elapsed().as_secs_f64() * 1000.0;

    let hwnd: HWND = match window
        .window_handle()
        .map_err(|error| format!("Не удалось получить окно microSnap: {error}"))?
        .as_raw()
    {
        raw_window_handle::RawWindowHandle::Win32(handle) => {
            handle.hwnd.get() as *mut std::ffi::c_void
        }
        _ => null_mut(),
    };

    let open_started = Instant::now();
    let mut opened = false;
    for attempt in 0..6 {
        if unsafe { OpenClipboard(hwnd) } != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(15 * (attempt + 1)));
    }
    if !opened {
        return Err("Буфер обмена занят другим приложением".into());
    }
    let open_ms = open_started.elapsed().as_secs_f64() * 1000.0;

    let result = unsafe {
        if EmptyClipboard() == 0 {
            Err("Не удалось очистить буфер обмена".to_string())
        } else {
            let memory = GlobalAlloc(GMEM_MOVEABLE, dib.len());
            if memory.is_null() {
                Err("Не удалось выделить память для снимка в буфере обмена".into())
            } else {
                let pointer = GlobalLock(memory);
                if pointer.is_null() {
                    GlobalFree(memory);
                    Err("Не удалось подготовить данные снимка для буфера обмена".into())
                } else {
                    std::ptr::copy_nonoverlapping(dib.as_ptr(), pointer.cast::<u8>(), dib.len());
                    GlobalUnlock(memory);
                    if SetClipboardData(8, memory).is_null() {
                        // CF_DIB = 8; ownership stays with us only on failure.
                        GlobalFree(memory);
                        Err("Windows не удалось добавить снимок в буфер обмена".into())
                    } else {
                        // Ownership of the movable global memory is transferred to Windows.
                        Ok(())
                    }
                }
            }
        }
    };
    unsafe {
        CloseClipboard();
    }
    let write_ms = open_started.elapsed().as_secs_f64() * 1000.0;
    result.map(|_| {
        format!(
            "convert={convert_ms:.1}ms clipboardOpen={open_ms:.1}ms clipboardWrite={write_ms:.1}ms"
        )
    })
}

/// Hides the MicroSnap windows and releases the capture guard. This is kept
/// separate from the clipboard IPC so a WebView is not destroyed mid-call.
pub fn close_micro_snap(app: AppHandle) -> Result<(), String> {
    let mut first_error = None;
    for (label, window) in app.webview_windows() {
        if is_micro_snap_window(&label) {
            if let Err(error) = window.hide() {
                first_error
                    .get_or_insert_with(|| format!("Не удалось закрыть окно {label}: {error}"));
            }
        }
    }
    if let Ok(mut store) = frame_store().lock() {
        store.clear();
    }
    MICRO_SNAP_ACTIVE.store(false, Ordering::SeqCst);
    eprintln!("[microSnap][CLOSE] active=false");
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Used during application shutdown to release MicroSnap's native windows.
pub fn shutdown_micro_snap(app: AppHandle) {
    for (label, window) in app.webview_windows() {
        if is_micro_snap_window(&label) {
            let _ = window.hide();
        }
    }
    MICRO_SNAP_ACTIVE.store(false, Ordering::SeqCst);
}

#[cfg(test)]
mod protocol_tests {
    use super::*;

    #[test]
    fn raw_frames_are_only_readable_by_their_own_snap_window() {
        let label = "micro-snap-overlay-security-fixture";
        store_frame(label, vec![1, 2, 3, 255]);
        let request = || {
            tauri::http::Request::builder()
                .uri(format!("http://microsnap-frame.localhost/{label}"))
                .header("Origin", "http://tauri.localhost")
                .body(Vec::new())
                .unwrap()
        };
        for caller in [
            "quick-chat",
            "main",
            "micro-meet",
            "micro-snap-overlay-other",
        ] {
            assert_eq!(frame_protocol_response(caller, request()).status(), 403);
        }
        let response = frame_protocol_response(label, request());
        assert_eq!(response.status(), 200);
        assert_eq!(response.body(), &[1, 2, 3, 255]);
        let hostile = tauri::http::Request::builder()
            .uri(format!("http://microsnap-frame.localhost/{label}"))
            .header("Origin", "https://untrusted.example")
            .body(Vec::new())
            .unwrap();
        assert_eq!(frame_protocol_response(label, hostile).status(), 403);
        frame_store().lock().unwrap().remove(label);
    }
}
