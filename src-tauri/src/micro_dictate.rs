//! microDictate — диктовка голосом: хоткей → запись у курсора → расшифровка → буфер обмена.
//!
//! Два режима захвата:
//! 1. Свободная диктовка — собственный захват микрофона (тот же движок, что у встреч).
//! 2. Диктовка во время встречи — второй захват НЕ запускается: сэмплы подхватываются
//!    из уже идущего потока микрофона встречи (`tap_samples` вызывается из её пайплайна).
//!
//! Виджет — маленькое прозрачное окно у курсора (следует за ним, клики насквозь).
//! Интерфейс приложения не открывается; статусы («Запись», «Расшифровка…»,
//! «Скопировано», «Ничего не распознано») шлются событием `microdictate-event`.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::json;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Position, State, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::micro_meet_audio::{self, AudioCaptureWorker, TrackKind};

const WIDGET_LABEL: &str = "micro-dictate";
/// Логический размер окна виджета. Пилюля внутри имеет отступ (PILL_MARGIN_*);
/// запас по краям нужен, чтобы свечение этапа не обрезалось границей окна.
const WIDGET_WIDTH: f64 = 380.0;
const WIDGET_HEIGHT: f64 = 140.0;
const PILL_MARGIN_X: f64 = 36.0;
const PILL_MARGIN_Y: f64 = 44.0;
const PILL_HEIGHT: f64 = 52.0;
/// Смещение пилюли от курсора: появляется справа-снизу.
const CURSOR_OFFSET_X: f64 = 12.0;
const CURSOR_OFFSET_Y: f64 = 16.0;
/// Дедлайн вычитки (настройка «Улучшать текст» включена). Не уложилась — сырой текст.
const POLISH_DEADLINE: Duration = Duration::from_secs(8);
/// Совсем короткие заметки не вычитываем даже с включённой настройкой.
const POLISH_MIN_CHARS: usize = 15;

/// Включена ли настройка «Улучшать текст» (вычитка моделью чата за скорость).
fn polish_enabled(app: &AppHandle) -> bool {
    let settings = crate::load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/microDictate/polishText")
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

/// Выбранный микрофон диктовки (friendly name); пусто — системное устройство
/// по умолчанию. Пока не реализовано на Linux: там параметр игнорируется.
fn dictate_microphone_device(app: &AppHandle) -> String {
    crate::load_settings(app.clone())
        .unwrap_or_else(|_| json!({}))
        .pointer("/microDictate/microphoneDevice")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string()
}

/// Буфер диктовки, подключённый к потоку микрофона встречи (режим «во время встречи»).
const MAX_DICTATION_SAMPLES: usize = micro_meet_audio::MEET_SAMPLE_RATE as usize * 5 * 60;
// Cover both PCM and the temporary WAV representation during conversion.
const DICTATION_MEMORY_RESERVATION: usize = MAX_DICTATION_SAMPLES * 4 + 44;
const LIMIT_MESSAGE: &str = "Диктовка превысила лимит 5 минут или доступной памяти";

struct BoundedSamples {
    samples: Vec<i16>,
    limit: usize,
    failed: bool,
}

impl BoundedSamples {
    fn new(limit: usize) -> Self {
        Self {
            samples: Vec::new(),
            limit,
            failed: false,
        }
    }

    fn append(&mut self, samples: &[i16]) -> bool {
        if self.failed {
            return false;
        }
        let length = self.samples.len().checked_add(samples.len());
        if let Some(length) = length.filter(|length| *length <= self.limit) {
            let capacity = self
                .samples
                .capacity()
                .max(16_000)
                .saturating_mul(2)
                .min(self.limit)
                .max(length);
            if length <= self.samples.capacity()
                || self
                    .samples
                    .try_reserve_exact(capacity - self.samples.len())
                    .is_ok()
            {
                self.samples.extend_from_slice(samples);
                return true;
            }
        }
        self.failed = true;
        self.samples = Vec::new(); // Reject the whole dictation; never transcribe a truncated prefix.
        false
    }
}

type SampleBuffer = Arc<Mutex<BoundedSamples>>;
#[derive(Clone)]
struct TapState {
    app: AppHandle,
    session: Arc<DictationSession>,
}
static TAP: OnceLock<Mutex<Option<TapState>>> = OnceLock::new();

/// Сэмплы из потока микрофона встречи отдать диктовке, если она сейчас пишет.
/// Вызывается из пайплайна встречи (дорожка «Я»), поэтому должен быть максимально лёгким.
pub(crate) fn tap_samples(samples: &[i16]) {
    let tap = TAP
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(tap) = tap {
        let accepted = tap
            .session
            .samples
            .lock()
            .map(|mut buffer| buffer.append(samples))
            .unwrap_or(false);
        if !accepted {
            clear_failed_session(&tap.app, &tap.session);
            emit_error_and_hide(&tap.app, tap.session.generation, LIMIT_MESSAGE);
        }
    }
}

pub struct DictationState {
    generation: crate::task_generation::Generation,
    session: Mutex<Option<Arc<DictationSession>>>,
    /// Останов потока следования за курсором. Живёт, пока виджет показан —
    /// включая этапы «Расшифровка…», «Скопировано» и ошибку.
    follow_stop: Mutex<Option<Arc<AtomicBool>>>,
    /// Ширина пилюли в логических пикселях (виджет сообщает через microdictate_report_layout).
    pill_width: AtomicUsize,
}

impl Default for DictationState {
    fn default() -> Self {
        Self {
            generation: crate::task_generation::Generation::default(),
            session: Mutex::new(None),
            follow_stop: Mutex::new(None),
            pill_width: AtomicUsize::new(220),
        }
    }
}

struct DictationSession {
    generation: u64,
    _memory: crate::resource_limits::Permit,
    stop_flag: Arc<AtomicBool>,
    started_at_ms: i64,
    /// true — сэмплы приходят из потока встречи (tap), false — собственный захват.
    tap: bool,
    samples: SampleBuffer,
    worker: Mutex<Option<AudioCaptureWorker>>,
    pipeline: Mutex<Option<std::thread::JoinHandle<()>>>,
    config: crate::micro_meet::TranscribeConfig,
}

fn pill_width(app: &AppHandle) -> f64 {
    app.try_state::<DictationState>()
        .map(|state| state.pill_width.load(Ordering::Acquire) as f64)
        .unwrap_or(220.0)
        .max(80.0)
}

// ===== Окно-виджет =====

pub fn ensure_widget_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(WIDGET_LABEL) {
        return Ok(window);
    }
    let window =
        WebviewWindowBuilder::new(app, WIDGET_LABEL, WebviewUrl::App("dictate.html".into()))
            .title("microDictate")
            .inner_size(WIDGET_WIDTH, WIDGET_HEIGHT)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .no_redirection_bitmap(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .focusable(false)
            .visible(false)
            .build()
            .map_err(|error| format!("Не удалось создать окно диктовки: {error}"))?;
    // Виджет не интерактивен: клики проходят сквозь него в чужие окна.
    // На Linux это применяется после показа окна (apply_clickthrough):
    // tao паникует, пока GTK-окно скрыто и не реализовано.
    #[cfg(target_os = "windows")]
    let _ = window.set_ignore_cursor_events(true);
    Ok(window)
}

/// Включить «клики сквозь виджет». На Windows — сразу при создании окна;
/// на Linux — после показа: GTK должен успеть реализовать окно, иначе
/// обработчик CursorIgnoreEvents в tao падает на `window().unwrap()`.
fn apply_clickthrough(_window: &tauri::WebviewWindow) {
    #[cfg(not(target_os = "windows"))]
    {
        let window = _window.clone();
        std::thread::spawn(move || {
            for attempt in 0..10u32 {
                std::thread::sleep(std::time::Duration::from_millis(150));
                match window.set_ignore_cursor_events(true) {
                    Ok(()) => {
                        if attempt > 0 {
                            eprintln!("[microDictate] click-through включён (попытка {attempt})");
                        }
                        return;
                    }
                    Err(error) => {
                        eprintln!("[microDictate] click-through не применён: {error}");
                    }
                }
            }
            eprintln!("[microDictate] click-through так и не применился после 10 попыток");
        });
    }
}

/// Позиция курсора в физических пикселях экрана.
#[cfg(target_os = "windows")]
fn cursor_position() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT { x: 0, y: 0 };
    (unsafe { GetCursorPos(&mut point) } != 0).then_some((point.x, point.y))
}

#[cfg(not(target_os = "windows"))]
fn cursor_position() -> Option<(i32, i32)> {
    None
}

/// Целевая позиция ОКНА (физические px) для данного положения курсора:
/// пилюля справа-снизу от курсора, у правого/нижнего края — зеркалим, кламп к монитору.
fn compute_window_target(window: &tauri::WebviewWindow, cursor: (i32, i32)) -> (i32, i32) {
    let (cx, cy) = cursor;
    let scale = window.scale_factor().unwrap_or(1.0);
    let pill_w = (pill_width(window.app_handle()) * scale).round() as i32;
    let pill_h = (PILL_HEIGHT * scale).round() as i32;
    let off_x = (CURSOR_OFFSET_X * scale).round() as i32;
    let off_y = (CURSOR_OFFSET_Y * scale).round() as i32;

    let mut px = cx + off_x;
    let mut py = cy + off_y;
    let monitor = window
        .available_monitors()
        .ok()
        .and_then(|monitors| {
            monitors.into_iter().find(|monitor| {
                let pos = monitor.position();
                let size = monitor.size();
                cx >= pos.x
                    && cx < pos.x + size.width as i32
                    && cy >= pos.y
                    && cy < pos.y + size.height as i32
            })
        })
        .or_else(|| window.current_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let pos = monitor.position();
        let size = monitor.size();
        let right = pos.x + size.width as i32;
        let bottom = pos.y + size.height as i32;
        if px + pill_w > right {
            px = cx - off_x - pill_w;
        }
        if py + pill_h > bottom {
            py = cy - off_y - pill_h;
        }
        px = px.clamp(pos.x, (right - pill_w).max(pos.x));
        py = py.clamp(pos.y, (bottom - pill_h).max(pos.y));
    }
    (
        px - (PILL_MARGIN_X * scale).round() as i32,
        py - (PILL_MARGIN_Y * scale).round() as i32,
    )
}

/// Плавное следование за курсором: 60 FPS, экспоненциальное сглаживание.
fn spawn_follow_thread(app: AppHandle, stop: Arc<AtomicBool>, generation: u64) {
    let _ = std::thread::Builder::new()
        .name("microdictate-follow".into())
        .spawn(move || {
            let mut current: Option<(i32, i32)> = None;
            while !stop.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(16));
                let Some(window) = app.get_webview_window(WIDGET_LABEL) else {
                    continue;
                };
                if !window.is_visible().unwrap_or(false) {
                    current = None;
                    continue;
                }
                let Some(cursor) = cursor_position() else {
                    continue;
                };
                let target = compute_window_target(&window, cursor);
                let next = match current {
                    None => target,
                    Some((x, y)) => {
                        let nx = x + ((target.0 - x) as f64 * 0.35).round() as i32;
                        let ny = y + ((target.1 - y) as f64 * 0.35).round() as i32;
                        (nx, ny)
                    }
                };
                current = Some(next);
                if let Some(state) = app.try_state::<DictationState>() {
                    state.generation.run(generation, || {
                        let _ = window.set_position(Position::Physical(PhysicalPosition::new(
                            next.0, next.1,
                        )));
                    });
                }
            }
        });
}

/// Остановить поток следования за курсором.
fn stop_follow_thread(app: &AppHandle) {
    if let Some(state) = app.try_state::<DictationState>() {
        if let Ok(mut guard) = state.follow_stop.lock() {
            if let Some(stop) = guard.take() {
                stop.store(true, Ordering::Release);
            }
        }
    }
}

// ===== События =====

fn emit_current(app: &AppHandle, generation: u64, payload: serde_json::Value) {
    if let Some(state) = app.try_state::<DictationState>() {
        state.generation.run(generation, || {
            let _ = app.emit("microdictate-event", payload);
        });
    }
}

fn spawn_current(
    app: &AppHandle,
    generation: u64,
    task: impl std::future::Future<Output = ()> + Send + 'static,
) {
    let registration = app
        .try_state::<DictationState>()
        .and_then(|state| state.generation.register(generation));
    if let Some(registration) = registration {
        tauri::async_runtime::spawn(async move {
            let _ = futures_util::future::Abortable::new(task, registration).await;
        });
    }
}

fn schedule_hide(app: &AppHandle, generation: u64, delay_ms: u64) {
    let app2 = app.clone();
    spawn_current(app, generation, async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        emit_current(&app2, generation, json!({ "kind": "hidden" }));
        tokio::time::sleep(Duration::from_millis(560)).await;
        if let Some(state) = app2.try_state::<DictationState>() {
            state.generation.run(generation, || {
                if let Some(window) = app2.get_webview_window(WIDGET_LABEL) {
                    let _ = window.hide();
                }
                stop_follow_thread(&app2);
            });
        }
    });
}

fn emit_error_and_hide(app: &AppHandle, generation: u64, message: &str) {
    emit_current(
        app,
        generation,
        json!({ "kind": "error", "message": message }),
    );
    schedule_hide(app, generation, 2400);
}

fn show_error_transiently(app: &AppHandle, generation: u64, message: &str) {
    if let Ok(window) = ensure_widget_window(app) {
        if let Some(cursor) = cursor_position() {
            let (x, y) = compute_window_target(&window, cursor);
            let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
        }
        let _ = window.show();
        apply_clickthrough(&window);
    }
    emit_error_and_hide(app, generation, message);
}

fn detach_tap(session: &Arc<DictationSession>) {
    if let Some(tap) = TAP.get() {
        if let Ok(mut tap) = tap.lock() {
            if tap
                .as_ref()
                .is_some_and(|tap| Arc::ptr_eq(&tap.session, session))
            {
                *tap = None;
            }
        }
    }
}

fn clear_failed_session(app: &AppHandle, session: &Arc<DictationSession>) {
    session.stop_flag.store(true, Ordering::Release);
    detach_tap(session);
    if let Some(state) = app.try_state::<DictationState>() {
        if let Ok(mut current) = state.session.lock() {
            if current
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, session))
            {
                *current = None;
            }
        }
    }
}

fn stop_session(session: &DictationSession) {
    session.stop_flag.store(true, Ordering::Release);
    if let Ok(mut worker) = session.worker.lock() {
        if let Some(handle) = worker.as_mut().and_then(AudioCaptureWorker::stop) {
            let _ = handle.join();
        }
    }
    if let Ok(mut pipeline) = session.pipeline.lock() {
        if let Some(handle) = pipeline.take() {
            let _ = handle.join();
        }
    }
}

fn spawn_collect_pipeline(
    app: AppHandle,
    rx: mpsc::Receiver<Vec<i16>>,
    mut ready_rx: mpsc::Receiver<Result<std::time::Instant, String>>,
    session: Arc<DictationSession>,
) -> Result<std::thread::JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name("microdictate-collect".into())
        .spawn(move || {
            if micro_meet_audio::wait_for_capture_ready(&mut ready_rx).is_err() {
                clear_failed_session(&app, &session);
                emit_error_and_hide(&app, session.generation, "Не удалось начать запись");
                return;
            }
            while let Ok(chunk) = rx.recv() {
                let accepted = session
                    .samples
                    .lock()
                    .map(|mut buffer| buffer.append(&chunk))
                    .unwrap_or(false);
                if !accepted {
                    clear_failed_session(&app, &session);
                    emit_error_and_hide(&app, session.generation, LIMIT_MESSAGE);
                    break;
                }
            }
        })
        .map_err(|_| "Не удалось запустить обработку диктовки".into())
}

// Every entry point (including toggle and shutdown) serializes the whole transition.
pub fn microdictate_begin(app: AppHandle) -> Result<(), String> {
    let _lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .map_err(|_| "Недоступна аудиосессия")?;
    begin_locked(app)
}

fn begin_locked(app: AppHandle) -> Result<(), String> {
    let state = app.state::<DictationState>();
    if state
        .session
        .lock()
        .map_err(|_| "Недоступна диктовка")?
        .is_some()
    {
        return Ok(());
    }
    let generation = state.generation.advance()?;
    stop_follow_thread(&app);
    let config = match crate::micro_meet::dictate_transcribe_config(&app) {
        Ok(config) => config,
        Err(error) => {
            show_error_transiently(&app, generation, &error);
            return Err(error);
        }
    };
    let memory = match crate::resource_limits::audio_budget().acquire(DICTATION_MEMORY_RESERVATION)
    {
        Ok(memory) => memory,
        Err(error) => {
            show_error_transiently(&app, generation, &error);
            return Err(error);
        }
    };
    let meet_active = app
        .try_state::<crate::micro_meet::MeetState>()
        .is_some_and(|meet| meet.is_recording());
    let window = ensure_widget_window(&app)?;
    let session = Arc::new(DictationSession {
        generation,
        _memory: memory,
        stop_flag: Arc::new(AtomicBool::new(false)),
        started_at_ms: chrono::Utc::now().timestamp_millis(),
        tap: meet_active,
        samples: Arc::new(Mutex::new(BoundedSamples::new(MAX_DICTATION_SAMPLES))),
        worker: Mutex::new(None),
        pipeline: Mutex::new(None),
        config,
    });
    // Publish before starting the collector: an immediate readiness error can only
    // clear this session, and can never be overwritten by late initialization.
    *state.session.lock().map_err(|_| "Недоступна диктовка")? = Some(session.clone());
    if let Some(cursor) = cursor_position() {
        let (x, y) = compute_window_target(&window, cursor);
        let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
    }
    let _ = window.show();
    apply_clickthrough(&window);
    let follow_stop = Arc::new(AtomicBool::new(false));
    *state
        .follow_stop
        .lock()
        .map_err(|_| "Недоступна диктовка")? = Some(follow_stop.clone());
    spawn_follow_thread(app.clone(), follow_stop, generation);
    emit_current(
        &app,
        generation,
        json!({"kind":"recording", "startedAtMs":session.started_at_ms}),
    );
    if meet_active {
        *TAP.get_or_init(|| Mutex::new(None))
            .lock()
            .map_err(|_| "Недоступен поток встречи")? = Some(TapState {
            app: app.clone(),
            session,
        });
    } else {
        let (sample_tx, sample_rx) = mpsc::sync_channel::<Vec<i16>>(64);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let worker = micro_meet_audio::spawn_audio_capture(
            TrackKind::Me,
            dictate_microphone_device(&app),
            sample_tx,
            session.stop_flag.clone(),
            Arc::new(AtomicBool::new(false)),
            ready_tx,
        );
        *session.worker.lock().map_err(|_| "Недоступен захват")? = Some(worker);
        match spawn_collect_pipeline(app.clone(), sample_rx, ready_rx, session.clone()) {
            Ok(pipeline) => {
                *session.pipeline.lock().map_err(|_| "Недоступна диктовка")? = Some(pipeline)
            }
            Err(error) => {
                clear_failed_session(&app, &session);
                stop_session(&session);
                emit_error_and_hide(&app, generation, &error);
                return Err(error);
            }
        }
    }
    Ok(())
}

pub fn microdictate_finish(app: AppHandle) -> Result<(), String> {
    let _lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .map_err(|_| "Недоступна аудиосессия")?;
    finish_locked(app)
}

fn finish_locked(app: AppHandle) -> Result<(), String> {
    let session = app
        .state::<DictationState>()
        .session
        .lock()
        .map_err(|_| "Недоступна диктовка")?
        .take()
        .ok_or("Диктовка не активна")?;
    if session.tap {
        detach_tap(&session);
    }
    stop_session(&session);
    let generation = session.generation;
    let samples = {
        let mut buffer = session.samples.lock().map_err(|_| "Недоступна запись")?;
        if buffer.failed {
            emit_error_and_hide(&app, generation, LIMIT_MESSAGE);
            return Ok(());
        }
        std::mem::take(&mut buffer.samples)
    };
    if samples.is_empty() {
        emit_error_and_hide(&app, generation, "Ничего не распознано");
        return Ok(());
    }
    emit_current(&app, generation, json!({"kind":"processing"}));
    let wav = micro_meet_audio::wav_bytes_from_samples(&samples);
    drop(samples);
    let app2 = app.clone();
    spawn_current(&app, generation, async move {
        let config = &session.config;
        match crate::micro_meet::transcribe_chunk_request(
            &config.client,
            &config.base_url,
            &config.api_key,
            &config.language,
            &config.model,
            Some(crate::micro_meet::DICTATION_ASR_PROMPT),
            wav,
        )
        .await
        {
            Ok(raw) => {
                let raw_text = crate::micro_meet::clean_transcript_text(&raw);
                if raw_text.is_empty() {
                    emit_error_and_hide(&app2, generation, "Ничего не распознано");
                    return;
                }
                let text = if !polish_enabled(&app2) || raw_text.chars().count() < POLISH_MIN_CHARS
                {
                    raw_text
                } else {
                    // Dropping the timed-out future cancels the HTTP request and releases its permit.
                    match tokio::time::timeout(
                        POLISH_DEADLINE,
                        crate::micro_meet::polish_dictation_text(&app2, &raw_text),
                    )
                    .await
                    {
                        Ok(Ok(polished)) if !polished.is_empty() => polished,
                        _ => raw_text,
                    }
                };
                let copied = app2.try_state::<DictationState>().and_then(|state| {
                    state
                        .generation
                        .run(generation, || app2.clipboard().write_text(text))
                });
                match copied {
                    Some(Ok(())) => {
                        emit_current(&app2, generation, json!({"kind":"done"}));
                        schedule_hide(&app2, generation, 2000);
                    }
                    Some(Err(_)) => {
                        emit_error_and_hide(&app2, generation, "Не удалось скопировать текст")
                    }
                    None => {}
                }
            }
            Err(error) => emit_error_and_hide(&app2, generation, &error),
        }
    });
    Ok(())
}

pub fn microdictate_toggle(app: AppHandle) -> Result<(), String> {
    let _lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .map_err(|_| "Недоступна аудиосессия")?;
    let active = app
        .state::<DictationState>()
        .session
        .lock()
        .map_err(|_| "Недоступна диктовка")?
        .is_some();
    if active {
        finish_locked(app)
    } else {
        begin_locked(app)
    }
}

pub fn is_active(app: &AppHandle) -> bool {
    app.try_state::<DictationState>().is_some_and(|state| {
        state
            .session
            .lock()
            .map(|session| session.is_some())
            .unwrap_or(false)
    })
}

pub fn shutdown(app: &AppHandle) {
    let _lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(state) = app.try_state::<DictationState>() {
        // Also invalidate a processing-only session, with no active capture handle.
        state.generation.stop();
        let session = state
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(session) = session {
            detach_tap(&session);
            stop_session(&session);
        }
    }
    if let Some(window) = app.get_webview_window(WIDGET_LABEL) {
        let _ = window.hide();
    }
    stop_follow_thread(app);
}

#[cfg(test)]
mod buffer_tests {
    use super::*;

    #[test]
    fn pcm_limit_rejects_whole_recording_and_releases_samples() {
        let mut buffer = BoundedSamples::new(8);
        assert!(buffer.append(&[1, 2, 3]));
        assert!(buffer.append(&[4, 5, 6, 7, 8]));
        assert_eq!(buffer.samples, [1, 2, 3, 4, 5, 6, 7, 8]);
        assert!(buffer.samples.capacity() <= 8);
        assert!(!buffer.append(&[9]));
        assert!(buffer.failed);
        assert!(buffer.samples.is_empty());
        assert_eq!(buffer.samples.capacity(), 0);
        assert!(!buffer.append(&[10]));
    }
}

// ===== Команды =====

#[tauri::command]
pub fn microdictate_start(app: AppHandle) -> Result<(), String> {
    microdictate_begin(app)
}

#[tauri::command]
pub fn microdictate_stop(app: AppHandle) -> Result<(), String> {
    microdictate_finish(app)
}

/// Виджет сообщает фактическую ширину пилюли — для корректного зеркалирования у края экрана.
#[tauri::command]
pub fn microdictate_report_layout(state: State<'_, DictationState>, width: f64) {
    state
        .pill_width
        .store(width.max(60.0) as usize, Ordering::Release);
}
