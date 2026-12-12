#[derive(Clone, Copy)]
struct Mp4Encoding {
    width: u32,
    height: u32,
    fps: u32,
    frame_count: u32,
    target_bitrate: u32,
}
use super::{MediaRecorderExport, Mp4Export, RegionRecordingOptions};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::process::Command;
#[cfg(target_os = "windows")]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
#[cfg(target_os = "windows")]
use std::sync::RwLock;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[cfg(target_os = "windows")]
const CAPTURE_FPS: u32 = 60;
#[cfg(target_os = "windows")]
const CAPTURE_BITRATE: u32 = 20_000_000;

// Every invocation of the all-monitor selection overlay receives a fresh ID.
// Reused WebViews use it to discard stale reset events from an earlier session.
#[cfg(target_os = "windows")]
static CAPTURE_OVERLAY_SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);
#[cfg(target_os = "windows")]
static CURRENT_CAPTURE_OVERLAY_SESSION: AtomicU64 = AtomicU64::new(0);
// The HUD target is selected once when the hotkey is handled. Every WebView
// readiness callback reuses this value instead of sampling a moving cursor.
#[cfg(target_os = "windows")]
static CURRENT_CAPTURE_OVERLAY_HUD_MONITOR: Mutex<Option<String>> = Mutex::new(None);

struct BusyFlagReset<'a>(&'a AtomicBool);

impl Drop for BusyFlagReset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub struct CaptureState {
    inner: Mutex<CaptureInner>,
    starting: AtomicBool,
}

impl CaptureState {
    pub fn is_busy(&self) -> bool {
        self.starting.load(Ordering::SeqCst)
            || self
                .inner
                .lock()
                .map(|inner| inner.session_is_active() || inner.pending_recording.is_some())
                .unwrap_or(true)
    }
}

#[derive(Default)]
struct CaptureInner {
    #[cfg(target_os = "windows")]
    session: Option<RecordingSession>,
    pending_recording: Option<RecordedCapture>,
}

impl CaptureInner {
    fn session_is_active(&self) -> bool {
        #[cfg(target_os = "windows")]
        {
            self.session.is_some()
        }
        #[cfg(not(target_os = "windows"))]
        {
            false
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedAudioTrack {
    pub source: String,
    pub path: String,
    pub channels: u16,
    pub sample_rate: u32,
    pub duration_seconds: f64,
    pub offset_ms: i64,
    /// Interleaved per-channel peak values, one value per 10 ms bucket (0..255).
    pub waveform: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCapture {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub duration_seconds: u64,
    pub frame_rate: u32,
    pub audio_tracks: Vec<RecordedAudioTrack>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_warning: Option<String>,
}

#[cfg(target_os = "windows")]
type CaptureError = Box<dyn std::error::Error + Send + Sync>;

#[cfg(target_os = "windows")]
type WindowsCaptureControl =
    windows_capture::capture::CaptureControl<RegionCaptureHandler, CaptureError>;

#[cfg(target_os = "windows")]
#[derive(Clone, Copy, Debug)]
enum WasapiAudioSource {
    System,
    Microphone,
}

#[cfg(target_os = "windows")]
impl WasapiAudioSource {
    fn label(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Microphone => "microphone",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::System => "системного звука",
            Self::Microphone => "микрофона",
        }
    }

    fn endpoint_direction(self) -> wasapi::Direction {
        match self {
            Self::System => wasapi::Direction::Render,
            Self::Microphone => wasapi::Direction::Capture,
        }
    }

    fn channels(self) -> u16 {
        match self {
            Self::System => 2,
            Self::Microphone => 1,
        }
    }
}

#[cfg(target_os = "windows")]
struct AudioCaptureResult {
    bytes: u64,
    waveform: Vec<u8>,
}

#[cfg(target_os = "windows")]
struct WasapiAudioCaptureWorker {
    source: WasapiAudioSource,
    path: PathBuf,
    stop_flag: Arc<AtomicBool>,
    thread: Option<JoinHandle<Result<AudioCaptureResult, String>>>,
    started_at: Instant,
    completed: bool,
}

#[cfg(target_os = "windows")]
struct WasapiAudioTrack {
    source: WasapiAudioSource,
    path: PathBuf,
    bytes: u64,
    offset_ms: i64,
    channels: u16,
    sample_rate: u32,
    duration_seconds: f64,
    waveform: Vec<u8>,
}

#[cfg(target_os = "windows")]
struct WasapiComScope;

#[cfg(target_os = "windows")]
impl Drop for WasapiComScope {
    fn drop(&mut self) {
        wasapi::deinitialize();
    }
}

#[cfg(target_os = "windows")]
impl WasapiAudioCaptureWorker {
    fn start(
        source: WasapiAudioSource,
        path: PathBuf,
        paused: Arc<AtomicBool>,
        device_name: String,
    ) -> Result<Self, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_for_thread = stop_flag.clone();
        let path_for_thread = path.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<Instant, String>>(1);

        let thread = thread::Builder::new()
            .name(format!("microcapture-audio-{}", source.label()))
            .spawn(move || {
                run_wasapi_audio_capture(
                    source,
                    path_for_thread,
                    stop_for_thread,
                    paused,
                    ready_tx,
                    &device_name,
                )
            })
            .map_err(|error| {
                format!(
                    "Не удалось запустить захват {}: {error}",
                    source.display_name()
                )
            })?;

        match ready_rx.recv_timeout(Duration::from_secs(8)) {
            Ok(Ok(started_at)) => {
                eprintln!("[microCapture][AUDIO][SOURCE][STARTED] source={} format=pcm_s16le sample_rate=48000 channels={}", source.label(), source.channels());
                Ok(Self {
                    source,
                    path,
                    stop_flag,
                    thread: Some(thread),
                    started_at,
                    completed: false,
                })
            }
            Ok(Err(error)) => {
                let _ = thread.join();
                let _ = std::fs::remove_file(&path);
                Err(error)
            }
            Err(error) => {
                stop_flag.store(true, Ordering::SeqCst);
                let _ = thread.join();
                let _ = std::fs::remove_file(&path);
                Err(format!(
                    "Не удалось запустить захват {} за отведённое время: {error}",
                    source.display_name()
                ))
            }
        }
    }

    fn finish(&mut self, video_started_at: Instant) -> Result<WasapiAudioTrack, String> {
        self.stop_flag.store(true, Ordering::SeqCst);
        let worker = self.thread.take().ok_or_else(|| {
            format!(
                "Поток захвата {} уже остановлен",
                self.source.display_name()
            )
        })?;
        let capture = worker.join().map_err(|_| {
            format!(
                "Поток захвата {} аварийно завершился",
                self.source.display_name()
            )
        })??;
        self.completed = true;
        if capture.bytes < 1024 {
            let _ = std::fs::remove_file(&self.path);
            return Err(format!(
                "Не удалось получить аудиоданные {}",
                self.source.display_name()
            ));
        }
        let channels = self.source.channels();
        let duration_seconds = capture.bytes as f64 / (48_000.0 * f64::from(channels) * 2.0);

        let offset_ms = if self.started_at <= video_started_at {
            video_started_at
                .duration_since(self.started_at)
                .as_millis()
                .min(i64::MAX as u128) as i64
        } else {
            -(self
                .started_at
                .duration_since(video_started_at)
                .as_millis()
                .min(i64::MAX as u128) as i64)
        };
        eprintln!("[microCapture][AUDIO][SOURCE][DONE] source={} pcm_bytes={} channels={} duration_s={:.3} offset_ms={} waveform_bins={}", self.source.label(), capture.bytes, channels, duration_seconds, offset_ms, capture.waveform.len() / usize::from(channels));
        Ok(WasapiAudioTrack {
            source: self.source,
            path: self.path.clone(),
            bytes: capture.bytes,
            offset_ms,
            channels,
            sample_rate: 48_000,
            duration_seconds,
            waveform: capture.waveform,
        })
    }
}

#[cfg(target_os = "windows")]
impl Drop for WasapiAudioCaptureWorker {
    fn drop(&mut self) {
        if let Some(worker) = self.thread.take() {
            self.stop_flag.store(true, Ordering::SeqCst);
            let _ = worker.join();
        }
        if !self.completed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(target_os = "windows")]
fn write_pcm16_wav_header(file: &mut File, data_bytes: u64, channels: u16) -> Result<(), String> {
    const SAMPLE_RATE: u32 = 48_000;
    const BITS_PER_SAMPLE: u16 = 16;
    let block_align = channels * (BITS_PER_SAMPLE / 8);
    let byte_rate: u32 = SAMPLE_RATE * u32::from(channels) * (u32::from(BITS_PER_SAMPLE) / 8);

    if data_bytes > u64::from(u32::MAX - 36) {
        return Err("Продолжительность аудиозаписи превысила лимит WAV (4 ГБ)".into());
    }
    let data_size = data_bytes as u32;
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    file.write_all(b"RIFF").map_err(|error| error.to_string())?;
    file.write_all(&(36u32 + data_size).to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(b"WAVEfmt ")
        .map_err(|error| error.to_string())?;
    file.write_all(&16u32.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(&1u16.to_le_bytes())
        .map_err(|error| error.to_string())?; // Linear PCM
    file.write_all(&channels.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(&SAMPLE_RATE.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(&byte_rate.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(&block_align.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(&BITS_PER_SAMPLE.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.write_all(b"data").map_err(|error| error.to_string())?;
    file.write_all(&data_size.to_le_bytes())
        .map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn run_wasapi_audio_capture(
    source: WasapiAudioSource,
    path: PathBuf,
    stop_flag: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    ready_tx: mpsc::SyncSender<Result<Instant, String>>,
    device_name: &str,
) -> Result<AudioCaptureResult, String> {
    use wasapi::{DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat};
    const SAMPLE_RATE: u32 = 48_000;
    const WAVEFORM_BUCKET_FRAMES: usize = 480; // 10 ms at 48 kHz
    let channels = source.channels();

    if let Err(error) = wasapi::initialize_mta().ok() {
        let message = format!(
            "Не удалось инициализировать WASAPI для {}: {error}",
            source.display_name()
        );
        let _ = ready_tx.send(Err(message.clone()));
        return Err(message);
    }
    let _com_scope = WasapiComScope;

    let setup = (|| -> Result<_, String> {
        let enumerator = DeviceEnumerator::new()
            .map_err(|error| format!("Не удалось перечислить аудиоустройства: {error}"))?;
        let endpoint_direction = source.endpoint_direction();
        // Устройство из настроек по friendly name; пусто или недоступно — системное по умолчанию.
        let requested = device_name.trim();
        let device = if requested.is_empty() {
            enumerator
                .get_default_device(&endpoint_direction)
                .map_err(|error| {
                    format!(
                        "Не найдено устройство для захвата {}: {error}",
                        source.display_name()
                    )
                })?
        } else {
            match enumerator
                .get_device_collection(&endpoint_direction)
                .and_then(|collection| collection.get_device_with_name(requested))
            {
                Ok(device) => device,
                Err(_) => {
                    eprintln!(
                        "[microCapture][AUDIO][DEVICE] устройство «{requested}» ({}) недоступно — используется системное по умолчанию",
                        source.label()
                    );
                    enumerator
                        .get_default_device(&endpoint_direction)
                        .map_err(|error| {
                            format!(
                                "Не найдено устройство для захвата {}: {error}",
                                source.display_name()
                            )
                        })?
                }
            }
        };
        let mut audio_client = device.get_iaudioclient().map_err(|error| {
            format!(
                "Не удалось открыть устройство {}: {error}",
                source.display_name()
            )
        })?;
        let desired_format = WaveFormat::new(
            16,
            16,
            &SampleType::Int,
            SAMPLE_RATE as usize,
            usize::from(channels),
            None,
        );
        let (default_period, min_period) = audio_client.get_device_period().map_err(|error| {
            format!(
                "Не удалось определить период устройства {}: {error}",
                source.display_name()
            )
        })?;
        let mode = StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: default_period.max(min_period),
        };
        // For a render endpoint, WASAPI's shared loopback flag is selected by
        // the Render endpoint + Capture stream direction combination.
        audio_client
            .initialize_client(&desired_format, &Direction::Capture, &mode)
            .map_err(|error| {
                format!(
                    "Не удалось включить захват {}: {error}",
                    source.display_name()
                )
            })?;
        let event = audio_client.set_get_eventhandle().map_err(|error| {
            format!(
                "Не удалось создать событие WASAPI для {}: {error}",
                source.display_name()
            )
        })?;
        let capture_client = audio_client.get_audiocaptureclient().map_err(|error| {
            format!(
                "Не удалось получить аудиопоток {}: {error}",
                source.display_name()
            )
        })?;
        let mut file = File::create(&path).map_err(|error| {
            format!(
                "Не удалось создать временный WAV {}: {error}",
                source.display_name()
            )
        })?;
        write_pcm16_wav_header(&mut file, 0, channels)?;
        audio_client.start_stream().map_err(|error| {
            format!(
                "Не удалось запустить аудиопоток {}: {error}",
                source.display_name()
            )
        })?;
        Ok((audio_client, event, capture_client, file))
    })();

    let (audio_client, event, capture_client, mut file) = match setup {
        Ok(value) => value,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };

    let started_at = Instant::now();
    if ready_tx.send(Ok(started_at)).is_err() {
        let _ = audio_client.stop_stream();
        let _ = std::fs::remove_file(&path);
        return Err("Запуск аудиозахвата был отменён".into());
    }

    let mut sample_queue = VecDeque::<u8>::new();
    let mut data_bytes = 0u64;
    let mut waveform = Vec::<u8>::new();
    let mut bucket_peaks = vec![0u8; usize::from(channels)];
    let mut bucket_frames = 0usize;
    let capture_result = (|| -> Result<(), String> {
        while !stop_flag.load(Ordering::Acquire) {
            match event.wait_for_event(250) {
                Ok(()) => {}
                Err(wasapi::WasapiError::EventTimeout) if !stop_flag.load(Ordering::Acquire) => {
                    continue
                }
                Err(wasapi::WasapiError::EventTimeout) => break,
                Err(error) => {
                    return Err(format!(
                        "Ошибка события WASAPI {}: {error}",
                        source.display_name()
                    ))
                }
            }

            loop {
                let packet_size = capture_client
                    .get_next_packet_size()
                    .map_err(|error| {
                        format!(
                            "Не удалось получить размер аудиопакета {}: {error}",
                            source.display_name()
                        )
                    })?
                    .unwrap_or(0);
                if packet_size == 0 {
                    break;
                }
                let packet_start = sample_queue.len();
                let buffer_info = capture_client
                    .read_from_device_to_deque(&mut sample_queue)
                    .map_err(|error| {
                        format!(
                            "Не удалось прочитать аудиопакет {}: {error}",
                            source.display_name()
                        )
                    })?;
                // WASAPI may mark a packet as SILENT. Keep its duration in the
                // PCM timeline, but make its samples explicitly zero so stale
                // buffer contents can never become audible noise.
                if buffer_info.flags.silent {
                    for sample in sample_queue.iter_mut().skip(packet_start) {
                        *sample = 0;
                    }
                }
                if buffer_info.flags.data_discontinuity {
                    eprintln!(
                        "[microCapture][AUDIO][DISCONTINUITY] source={}",
                        source.label()
                    );
                }
                if buffer_info.flags.timestamp_error {
                    eprintln!(
                        "[microCapture][AUDIO][TIMESTAMP-WARNING] source={}",
                        source.label()
                    );
                }
            }

            // During a recording pause, audio is still drained from WASAPI but
            // discarded, matching the paused video timeline (which does not advance).
            if paused.load(Ordering::Acquire) {
                sample_queue.clear();
            } else if !sample_queue.is_empty() {
                let chunk = sample_queue.make_contiguous();
                let bytes_per_frame = usize::from(channels) * 2;
                for frame in chunk.chunks_exact(bytes_per_frame) {
                    for (channel_index, bucket_peak) in bucket_peaks.iter_mut().enumerate() {
                        let sample_offset = channel_index * 2;
                        let sample =
                            i16::from_le_bytes([frame[sample_offset], frame[sample_offset + 1]]);
                        let magnitude = i32::from(sample).abs().min(32_768) as u32;
                        let peak = ((magnitude * 255 + 16_384) / 32_768).min(255) as u8;
                        *bucket_peak = (*bucket_peak).max(peak);
                    }
                    bucket_frames += 1;
                    if bucket_frames >= WAVEFORM_BUCKET_FRAMES {
                        waveform.extend_from_slice(&bucket_peaks);
                        bucket_peaks.fill(0);
                        bucket_frames = 0;
                    }
                }
                file.write_all(chunk).map_err(|error| {
                    format!("Не удалось записать WAV {}: {error}", source.display_name())
                })?;
                data_bytes = data_bytes.saturating_add(chunk.len() as u64);
                sample_queue.clear();
            }
        }
        Ok(())
    })();

    let stop_result = audio_client.stop_stream().map_err(|error| {
        format!(
            "Не удалось остановить WASAPI {}: {error}",
            source.display_name()
        )
    });
    if bucket_frames > 0 {
        waveform.extend_from_slice(&bucket_peaks);
    }
    let header_result = write_pcm16_wav_header(&mut file, data_bytes, channels);
    let flush_result = file.flush().map_err(|error| {
        format!(
            "Не удалось завершить WAV {}: {error}",
            source.display_name()
        )
    });
    drop(file);

    capture_result?;
    stop_result?;
    header_result?;
    flush_result?;
    Ok(AudioCaptureResult {
        bytes: data_bytes,
        waveform,
    })
}

#[cfg(target_os = "windows")]
fn mux_audio_tracks_into_mp4(
    app: &AppHandle,
    video_path: &PathBuf,
    tracks: &[WasapiAudioTrack],
) -> Result<(), String> {
    if tracks.is_empty() {
        return Ok(());
    }
    let ffmpeg = resolve_ffmpeg_executable(app)
        .ok_or_else(|| "FFmpeg не найден: невозможно добавить звук в MP4".to_string())?;
    let file_name = video_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("microcapture");
    let temp_path = video_path.with_file_name(format!("{file_name}.audio-mux.tmp.mp4"));
    let _ = std::fs::remove_file(&temp_path);
    let mut command = Command::new(&ffmpeg);
    command
        .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(video_path);
    for track in tracks {
        command.arg("-i").arg(&track.path);
    }

    let mut filter_parts = Vec::new();
    for (index, track) in tracks.iter().enumerate() {
        let input_index = index + 1;
        let timing_filter = if track.offset_ms > 8 {
            format!(
                "atrim=start={:.3},asetpts=PTS-STARTPTS,",
                track.offset_ms as f64 / 1000.0
            )
        } else if track.offset_ms < -8 {
            format!("adelay={}:all=1,", track.offset_ms.saturating_abs())
        } else {
            String::new()
        };
        filter_parts.push(format!(
            "[{input_index}:a:0]{timing_filter}aresample=48000:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo[a{index}]"
        ));
    }
    if tracks.len() == 1 {
        filter_parts.push("[a0]apad[aout]".into());
    } else {
        let inputs = (0..tracks.len())
            .map(|index| format!("[a{index}]"))
            .collect::<String>();
        filter_parts.push(format!(
            "{inputs}amix=inputs={}:duration=longest:dropout_transition=0:normalize=1,alimiter=limit=0.95,apad[aout]",
            tracks.len()
        ));
    }
    let filter_graph = filter_parts.join(";");

    let output = command
        .arg("-filter_complex")
        .arg(filter_graph)
        .args(["-map", "0:v:0", "-map", "[aout]", "-map_metadata", "0"])
        .args([
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
        ])
        .args(["-shortest", "-movflags", "+faststart"])
        .arg(&temp_path)
        .output()
        .map_err(|error| format!("Не удалось запустить FFmpeg для добавления звука: {error}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr
            .trim()
            .chars()
            .rev()
            .take(900)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>();
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!(
            "FFmpeg не смог добавить звук в MP4: {}",
            if detail.is_empty() {
                format!("код {:?}", output.status.code())
            } else {
                detail
            }
        ));
    }
    let metadata = std::fs::metadata(&temp_path)
        .map_err(|error| format!("FFmpeg не создал MP4 со звуком: {error}"))?;
    if metadata.len() < 1024 {
        let _ = std::fs::remove_file(&temp_path);
        return Err("FFmpeg создал пустой MP4 со звуком".into());
    }

    // Перезаписываем видео версией со звуком без резервных копий
    // (по решению пользователя: никаких .backup-файлов рядом с записями).
    if let Err(error) = crate::file_publish::replace(&temp_path, video_path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!(
            "Не удалось заменить MP4 версией со звуком: {error}"
        ));
    }
    for track in tracks {
        eprintln!(
            "[microCapture][AUDIO][MUX] source={} bytes={} channels={} offset_ms={} retained_for_editor=true",
            track.source.label(), track.bytes, track.channels, track.offset_ms
        );
    }
    eprintln!(
        "[microCapture][AUDIO][MUX][DONE] tracks={} encoder=aac bitrate=192kbps",
        tracks.len()
    );
    Ok(())
}

#[cfg(target_os = "windows")]
struct RecordingSession {
    control: WindowsCaptureControl,
    stop_flag: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    ticker_stop: Arc<AtomicBool>,
    ticker_thread: Option<JoinHandle<()>>,
    pipeline: Arc<CaptureFramePipeline>,
    output_path: PathBuf,
    width: u32,
    height: u32,
    video_started_at: Instant,
    audio_workers: Vec<WasapiAudioCaptureWorker>,
}

#[cfg(target_os = "windows")]
const CAPTURE_FRAME_BUFFER_COUNT: usize = 3;

/// Triple buffering separates Windows Graphics Capture callbacks from the CFR encoder clock.
/// WGC publishes into an inactive slot; the encoder reads the latest published slot without
/// acquiring the WGC handler mutex. If no writable slot is available, the source update is skipped.
#[cfg(target_os = "windows")]
struct CaptureFramePipeline {
    encoder: Mutex<Option<windows_capture::encoder::VideoEncoder>>,
    frame_buffers: [RwLock<Vec<u8>>; CAPTURE_FRAME_BUFFER_COUNT],
    // Upper bits contain the published generation; lower two bits contain the slot index.
    published_state: AtomicU64,
    frames_sent: AtomicU64,
    unique_frames_sent: AtomicU64,
    repeated_frames_sent: AtomicU64,
    skipped_source_updates: AtomicU64,
}

#[cfg(target_os = "windows")]
impl CaptureFramePipeline {
    fn new(frame_size: usize) -> Self {
        Self {
            encoder: Mutex::new(None),
            frame_buffers: std::array::from_fn(|_| RwLock::new(vec![0u8; frame_size])),
            published_state: AtomicU64::new(0),
            frames_sent: AtomicU64::new(0),
            unique_frames_sent: AtomicU64::new(0),
            repeated_frames_sent: AtomicU64::new(0),
            skipped_source_updates: AtomicU64::new(0),
        }
    }

    fn set_encoder(
        &self,
        encoder: windows_capture::encoder::VideoEncoder,
    ) -> Result<(), CaptureError> {
        let mut slot = self
            .encoder
            .lock()
            .map_err(|_| std::io::Error::other("Не удалось получить блокировку кодировщика"))?;
        if slot.is_some() {
            return Err(std::io::Error::other("Кодировщик microRecord уже инициализирован").into());
        }
        *slot = Some(encoder);
        Ok(())
    }

    fn publish_top_down(&self, pixels: &[u8], row_bytes: usize, height: usize) -> bool {
        let current_state = self.published_state.load(Ordering::Acquire);
        let active_index = (current_state & 0b11) as usize;
        let expected_size = row_bytes.saturating_mul(height);

        for offset in 1..CAPTURE_FRAME_BUFFER_COUNT {
            let index = (active_index + offset) % CAPTURE_FRAME_BUFFER_COUNT;
            let Ok(mut target) = self.frame_buffers[index].try_write() else {
                continue;
            };
            if target.len() < expected_size || pixels.len() < expected_size {
                self.skipped_source_updates.fetch_add(1, Ordering::Relaxed);
                return false;
            }

            // VideoEncoder's raw-buffer path expects bottom-up BGRA.
            for source_row in 0..height {
                let source_start = source_row * row_bytes;
                let target_start = (height - 1 - source_row) * row_bytes;
                target[target_start..target_start + row_bytes]
                    .copy_from_slice(&pixels[source_start..source_start + row_bytes]);
            }

            let generation = (current_state >> 2).saturating_add(1);
            // Publish only after releasing the write lock; readers never wait for the callback.
            drop(target);
            self.published_state
                .store((generation << 2) | index as u64, Ordering::Release);
            return true;
        }

        self.skipped_source_updates.fetch_add(1, Ordering::Relaxed);
        false
    }

    fn tick_frame(
        &self,
        fps: u32,
        paused: &AtomicBool,
        stop_flag: &AtomicBool,
        last_encoded_generation: &mut u64,
    ) -> Result<(), CaptureError> {
        if stop_flag.load(Ordering::Relaxed) || paused.load(Ordering::Relaxed) {
            return Ok(());
        }

        let published_state = self.published_state.load(Ordering::Acquire);
        let generation = published_state >> 2;
        if generation == 0 {
            return Ok(());
        }
        let buffer_index = (published_state & 0b11) as usize;
        let frame = self.frame_buffers[buffer_index]
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let frame_index = self.frames_sent.load(Ordering::Relaxed);
        let timestamp_100ns = (frame_index.saturating_mul(10_000_000) / u64::from(fps)) as i64;
        let mut encoder_slot = self
            .encoder
            .lock()
            .map_err(|_| std::io::Error::other("Не удалось получить блокировку кодировщика"))?;
        encoder_slot
            .as_mut()
            .ok_or_else(|| std::io::Error::other("Кодировщик уже остановлен"))?
            .send_frame_buffer(frame.as_slice(), timestamp_100ns)?;
        self.frames_sent.fetch_add(1, Ordering::Relaxed);

        if generation != *last_encoded_generation {
            self.unique_frames_sent.fetch_add(1, Ordering::Relaxed);
            *last_encoded_generation = generation;
        } else {
            self.repeated_frames_sent.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }

    fn finish_encoder(&self) -> Result<(), CaptureError> {
        let encoder = self
            .encoder
            .lock()
            .map_err(|_| std::io::Error::other("Не удалось получить блокировку кодировщика"))?
            .take();
        if let Some(encoder) = encoder {
            encoder.finish()?;
        }
        Ok(())
    }
}

/// Имена аудиоустройств microRecord из настроек: (системный звук, микрофон).
/// Пустая строка = системное устройство по умолчанию.
#[cfg(target_os = "windows")]
fn micro_record_audio_devices(app: &AppHandle) -> (String, String) {
    let read = |key: &str| -> String {
        crate::portable::config_dir(app)
            .ok()
            .and_then(|dir| std::fs::read_to_string(dir.join("settings.json")).ok())
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|settings| {
                settings
                    .pointer(&format!("/microRecord/{key}"))
                    .and_then(serde_json::Value::as_str)
                    .map(|value| value.trim().to_string())
            })
            .unwrap_or_default()
    };
    (read("systemAudioDevice"), read("microphoneDevice"))
}

fn capture_theme_initialization(app: &AppHandle) -> (String, bool, bool, bool) {
    let settings = app
        .path()
        .app_config_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join("settings.json")).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .unwrap_or(serde_json::Value::Null);
    let theme_mode = settings
        .pointer("/themeMode")
        .and_then(serde_json::Value::as_str)
        .filter(|mode| ["system", "light", "dark"].contains(mode))
        .unwrap_or_else(|| {
            match settings
                .pointer("/darkTheme")
                .and_then(serde_json::Value::as_bool)
            {
                Some(true) => "dark",
                Some(false) => "light",
                None => "system",
            }
        });
    let dark = theme_mode == "dark"
        || (theme_mode == "system"
            && settings
                .pointer("/darkTheme")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false));
    let system_audio = settings
        .pointer("/microRecord/systemAudio")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let microphone_audio = settings
        .pointer("/microRecord/microphoneAudio")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let dim_screen = settings
        .pointer("/microRecord/dimScreen")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let theme_script = format!(
        "window.__MICROCAPTURE_THEME_MODE__ = {}; window.__MICROCAPTURE_INITIAL_THEME__ = {};",
        serde_json::to_string(theme_mode).unwrap_or_else(|_| "\"system\"".into()),
        serde_json::to_string(if dark { "dark" } else { "light" }).unwrap()
    );
    (theme_script, system_audio, microphone_audio, dim_screen)
}

#[cfg(target_os = "windows")]
fn windows_cursor_position() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT { x: 0, y: 0 };
    let ok = unsafe { GetCursorPos(&mut point) };
    (ok != 0).then_some((point.x, point.y))
}

#[cfg(target_os = "windows")]
fn capture_controls_geometry_below_selection(
    monitor_position: PhysicalPosition<i32>,
    monitor_size: PhysicalSize<u32>,
    capture_x: u32,
    capture_y: u32,
    capture_width: u32,
    capture_height: u32,
    scale_factor: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let scale = if scale_factor.is_finite() {
        scale_factor.clamp(0.5, 3.0)
    } else {
        1.0
    };
    let margin = (10.0 * scale).round() as i32;
    let gap = (10.0 * scale).round() as i32;
    let monitor_width = monitor_size.width as i32;
    let monitor_height = monitor_size.height as i32;
    let width = ((500.0 * scale).round() as i32).min((monitor_width - margin * 2).max(1));
    let height = ((66.0 * scale).round() as i32).min((monitor_height - margin * 2).max(1));

    let area_left = monitor_position.x + capture_x as i32;
    let area_top = monitor_position.y + capture_y as i32;
    let area_bottom = area_top + capture_height as i32;
    let area_width = capture_width as i32;
    let left = (area_left + (area_width - width) / 2).clamp(
        monitor_position.x + margin,
        (monitor_position.x + monitor_width - width - margin).max(monitor_position.x + margin),
    );

    let below_top = area_bottom + gap;
    let above_top = area_top - height - gap;
    let monitor_bottom = monitor_position.y + monitor_height - margin;
    let desired_top = if below_top + height <= monitor_bottom {
        below_top
    } else {
        above_top
    };
    let top = desired_top.clamp(
        monitor_position.y + margin,
        (monitor_position.y + monitor_height - height - margin).max(monitor_position.y + margin),
    );

    (
        PhysicalPosition::new(left, top),
        PhysicalSize::new(width.max(1) as u32, height.max(1) as u32),
    )
}

fn is_capture_overlay_label(label: &str) -> bool {
    label == "capture-overlay" || label.starts_with("capture-overlay-")
}

fn capture_overlay_label_for_monitor(monitor_name: &str, is_primary: bool) -> String {
    if is_primary {
        return "capture-overlay".to_string();
    }
    let suffix = monitor_name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if suffix.is_empty() {
        "capture-overlay-display".to_string()
    } else {
        format!("capture-overlay-{suffix}")
    }
}

fn capture_overlay_windows(app: &AppHandle) -> Vec<(String, WebviewWindow)> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| is_capture_overlay_label(label))
        .collect()
}

fn hide_capture_overlay_windows(app: &AppHandle) {
    for (_, window) in capture_overlay_windows(app) {
        let _ = window.set_ignore_cursor_events(false);
        let _ = window.hide();
    }
}

pub fn open_capture_overlay(app: &AppHandle) -> Result<(), String> {
    let _lifecycle = crate::MICRO_RECORD_LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
    if !crate::micro_record_enabled(app) {
        return Err("microRecord отключён в настройках мини-приложений".into());
    }
    let capture_state = app.state::<CaptureState>();
    if capture_state.starting.load(Ordering::SeqCst) {
        return Err("microRecord уже запускается".into());
    }
    if capture_state
        .inner
        .lock()
        .map_err(|_| "Не удалось проверить состояние microCapture")?
        .session_is_active()
    {
        return Err("Сначала заверши текущую запись microRecord".into());
    }

    let mut monitors = app
        .available_monitors()
        .map_err(|error| format!("Не удалось получить список экранов: {error}"))?;
    if monitors.is_empty() {
        return Err("Windows не обнаружила подключённые экраны".into());
    }
    let session_id = CAPTURE_OVERLAY_SESSION_COUNTER.fetch_add(1, Ordering::SeqCst);
    CURRENT_CAPTURE_OVERLAY_SESSION.store(session_id, Ordering::SeqCst);
    monitors.sort_by_key(|monitor| (monitor.position().y, monitor.position().x));

    let primary_name = app
        .primary_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| monitor.name().cloned());
    let cursor = windows_cursor_position();
    let hud_monitor_name = cursor
        .and_then(|(cursor_x, cursor_y)| {
            monitors
                .iter()
                .find(|monitor| {
                    let position = monitor.position();
                    let size = monitor.size();
                    cursor_x >= position.x
                        && cursor_y >= position.y
                        && cursor_x < position.x + size.width as i32
                        && cursor_y < position.y + size.height as i32
                })
                .and_then(|monitor| monitor.name().cloned())
        })
        .or_else(|| primary_name.clone());
    {
        let mut current_hud_monitor = CURRENT_CAPTURE_OVERLAY_HUD_MONITOR
            .lock()
            .map_err(|_| "Не удалось сохранить экран панели выбора microRecord")?;
        *current_hud_monitor = hud_monitor_name.clone();
    }

    eprintln!(
        "[microCapture][OVERLAY][ALL-MONITORS][OPEN] count={} cursor={:?} hud_monitor={}",
        monitors.len(),
        cursor,
        hud_monitor_name.as_deref().unwrap_or("unknown")
    );

    let mut expected_labels = Vec::with_capacity(monitors.len());
    let mut overlay_entries = Vec::with_capacity(monitors.len());
    let (theme_initialization, system_audio, microphone_audio, dim_screen) =
        capture_theme_initialization(app);
    eprintln!(
        "[microRecord][OVERLAY][OPEN] session={} monitors={} dim_screen={} stage=prepare",
        session_id,
        monitors.len(),
        dim_screen
    );

    for monitor in &monitors {
        let monitor_name = monitor.name().cloned().ok_or_else(|| {
            "У одного из подключённых экранов отсутствует системное имя".to_string()
        })?;
        let is_primary = primary_name
            .as_deref()
            .map(|name| name.eq_ignore_ascii_case(&monitor_name))
            .unwrap_or(false);
        let show_hud = hud_monitor_name
            .as_deref()
            .map(|name| name.eq_ignore_ascii_case(&monitor_name))
            .unwrap_or(is_primary);
        let label = capture_overlay_label_for_monitor(&monitor_name, is_primary);
        expected_labels.push(label.clone());

        let position = *monitor.position();
        let size = *monitor.size();
        let scale = monitor.scale_factor().clamp(0.5, 3.0);
        let payload = serde_json::json!({
            "monitorName": &monitor_name,
            "overlayLabel": &label,
            "sessionId": session_id,
            "showHud": show_hud,
            "systemAudio": system_audio,
            "microphoneAudio": microphone_audio,
            "dimScreen": dim_screen,
            "position": { "x": position.x, "y": position.y },
            "size": { "width": size.width, "height": size.height },
            "scaleFactor": scale,
        });
        let payload_script = serde_json::to_string(&payload).map_err(|error| {
            format!("Не удалось подготовить настройки overlay для {monitor_name}: {error}")
        })?;
        let init_script = format!(
            "{}; window.__MICROCAPTURE_OVERLAY_INIT__ = {};",
            theme_initialization, payload_script
        );

        eprintln!(
            "[microRecord][OVERLAY][OPEN] session={} label={} device={} stage=create-or-reuse",
            session_id, label, monitor_name
        );
        let overlay = if let Some(existing) = app.get_webview_window(&label) {
            eprintln!(
                "[microRecord][OVERLAY][OPEN] session={} label={} stage=reuse-existing",
                session_id, label
            );
            existing
        } else {
            let created = WebviewWindowBuilder::new(
                app,
                label.as_str(),
                WebviewUrl::App("capture-overlay.html".into()),
            )
            .title("Выделение области microRecord")
            .initialization_script(init_script)
            .position(f64::from(position.x) / scale, f64::from(position.y) / scale)
            .inner_size(
                f64::from(size.width) / scale,
                f64::from(size.height) / scale,
            )
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .content_protected(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .visible(false)
            .build()
            .map_err(|error| format!("Не удалось создать overlay для {monitor_name}: {error}"))?;
            eprintln!(
                "[microRecord][OVERLAY][OPEN] session={} label={} stage=created",
                session_id, label
            );
            created
        };

        let _ = overlay.hide();
        overlay.set_content_protected(true).map_err(|error| {
            format!("Не удалось исключить overlay {monitor_name} из захвата: {error}")
        })?;
        overlay
            .set_ignore_cursor_events(false)
            .map_err(|error| error.to_string())?;
        overlay
            .set_position(PhysicalPosition::new(position.x, position.y))
            .map_err(|error| format!("Не удалось разместить overlay на {monitor_name}: {error}"))?;
        overlay
            .set_size(PhysicalSize::new(size.width, size.height))
            .map_err(|error| format!("Не удалось растянуть overlay на {monitor_name}: {error}"))?;
        overlay_entries.push((
            monitor_name,
            label,
            overlay,
            payload,
            show_hud,
            position,
            size,
            scale,
        ));
        eprintln!(
            "[microRecord][OVERLAY][OPEN] session={} label={} stage=prepared",
            session_id,
            expected_labels
                .last()
                .map(String::as_str)
                .unwrap_or("unknown")
        );
    }

    // Hide any stale overlay from a monitor that is no longer connected.
    for (label, window) in capture_overlay_windows(app) {
        if !expected_labels.iter().any(|expected| expected == &label) {
            let _ = window.hide();
        }
    }

    // Set the HUD state before showing any window. Reused WebViews retain their
    // previous DOM state, while new WebViews start with the HUD hidden in HTML.
    // This prevents the instruction panel from flashing on each display during
    // the asynchronous WebView reset handshake.
    for (_, label, overlay, _, show_hud, _, _, _) in &overlay_entries {
        let visible = if *show_hud { "true" } else { "false" };
        let script = format!(
            "(function() {{ const visible = {visible}; if (typeof window.__MICROCAPTURE_SET_HUD_VISIBILITY_NATIVE__ === 'function') {{ window.__MICROCAPTURE_SET_HUD_VISIBILITY_NATIVE__(visible); }} else {{ const hud = document.getElementById('selection-hud'); if (hud) hud.hidden = !visible; }} }})();"
        );
        if let Err(error) = overlay.eval(&script) {
            eprintln!(
                "[microCapture][OVERLAY][HUD-PRECONFIGURE-FAILED] session={} label={} visible={} error={}",
                session_id, label, show_hud, error
            );
        }
    }

    // Show every monitor shade. Only the overlay under the hotkey cursor shows
    // the setup HUD; every display can receive a drag.
    for (_, label, overlay, _, _, _, _, _) in &overlay_entries {
        eprintln!(
            "[microRecord][OVERLAY][OPEN] session={} label={} stage=show-start",
            session_id, label
        );
        overlay
            .show()
            .map_err(|error| format!("Не удалось показать overlay на одном из экранов: {error}"))?;
        eprintln!(
            "[microRecord][OVERLAY][OPEN] session={} label={} stage=show-complete",
            session_id, label
        );
    }
    if let Some((_, _, cursor_overlay, _, _, _, _, _)) =
        overlay_entries.iter().find(|(name, _, _, _, _, _, _, _)| {
            hud_monitor_name
                .as_deref()
                .map(|hud_name| name.eq_ignore_ascii_case(hud_name))
                .unwrap_or(false)
        })
    {
        cursor_overlay
            .set_focus()
            .map_err(|error| format!("Не удалось активировать overlay под курсором: {error}"))?;
        eprintln!(
            "[microRecord][OVERLAY][OPEN] session={} stage=focus-complete",
            session_id
        );
    }

    // Reused overlay WebViews do not reliably receive visibility/focus changes
    // when shown again. Push a targeted reset for every display on every new
    // selection session, instead of relying on the browser lifecycle to request it.
    // Newly created WebViews may not have registered their listener yet; their
    // capture_overlay_webview_ready handshake below sends the same session ID.
    for (monitor_name, label, overlay, payload, _show_hud, _position, _size, _scale) in
        &overlay_entries
    {
        // Reset the DOM synchronously in the exact WebView before relying on
        // Tauri event delivery. Each display owns a separate WebView context;
        // the previously selected secondary monitor can otherwise retain its
        // old rectangle if its hidden-window event is delayed or dropped.
        let payload_script = serde_json::to_string(payload).map_err(|error| {
            format!("Не удалось сериализовать сброс overlay для {monitor_name}: {error}")
        })?;
        let reset_script = format!(
            "window.__MICROCAPTURE_RESET_SELECTION_NATIVE__ && window.__MICROCAPTURE_RESET_SELECTION_NATIVE__({payload_script});"
        );
        match overlay.eval(&reset_script) {
            Ok(()) => eprintln!(
                "[microCapture][OVERLAY][SESSION-RESET][DIRECT-EVAL] session={} label={} device={}",
                session_id, label, monitor_name
            ),
            Err(error) => eprintln!(
                "[microCapture][OVERLAY][SESSION-RESET][DIRECT-EVAL-FAILED] session={} label={} device={} error={}",
                session_id, label, monitor_name, error
            ),
        }

        match overlay.emit_to(label.as_str(), "capture-selection-reset", payload.clone()) {
            Ok(()) => eprintln!(
                "[microCapture][OVERLAY][SESSION-RESET][SENT] session={} label={} device={}",
                session_id, label, monitor_name
            ),
            Err(error) => eprintln!(
                "[microCapture][OVERLAY][SESSION-RESET][SEND-FAILED] session={} label={} device={} error={}",
                session_id, label, monitor_name, error
            ),
        }
    }

    // Each WebView emits capture_overlay_webview_ready only after it becomes
    // visible and registers capture-selection-reset. This avoids losing a reset
    // event during the hidden-to-visible transition or racing WebView startup.
    for (monitor_name, label, overlay, _payload, show_hud, position, size, scale) in
        &overlay_entries
    {
        eprintln!(
            "[microCapture][OVERLAY][ALL-MONITORS][ITEM] device={} label={} hud={} position={},{} size={}x{} scale={:.2} actual_position={:?} actual_size={:?}",
            monitor_name,
            label,
            show_hud,
            position.x,
            position.y,
            size.width,
            size.height,
            scale,
            overlay.outer_position().ok(),
            overlay.inner_size().ok(),
        );
    }
    eprintln!(
        "[microRecord][OVERLAY][OPEN] session={} stage=complete",
        session_id
    );
    Ok(())
}

#[tauri::command]
pub fn capture_overlay_webview_ready(app: AppHandle, overlay_label: String) -> Result<(), String> {
    // Do not acquire MICRO_RECORD_LIFECYCLE_LOCK here. open_capture_overlay keeps
    // that lock while showing the WebViews, and each newly visible WebView calls
    // this handshake immediately. Waiting for the same lock can deadlock startup
    // against the WebView IPC callback and trigger Windows STATUS_APPLICATION_HANG.
    eprintln!(
        "[microRecord][OVERLAY][WEBVIEW-READY] label={} stage=entered",
        overlay_label
    );
    if !crate::micro_record_enabled(&app) {
        return Ok(());
    }
    let capture_state = app.state::<CaptureState>();
    let recording_active = capture_state.starting.load(Ordering::SeqCst)
        || capture_state
            .inner
            .lock()
            .map_err(|_| "Не удалось проверить состояние записи перед синхронизацией overlay")?
            .session_is_active();
    if recording_active {
        eprintln!(
            "[microCapture][OVERLAY][WEBVIEW-READY][SKIP] label={} reason=recording_active",
            overlay_label
        );
        return Ok(());
    }
    if !is_capture_overlay_label(&overlay_label) {
        return Err(format!(
            "Недопустимая метка окна выбора области: {overlay_label}"
        ));
    }
    let overlay = app
        .get_webview_window(&overlay_label)
        .ok_or_else(|| format!("Окно выбора {overlay_label} не найдено"))?;
    let monitors = app
        .available_monitors()
        .map_err(|error| format!("Не удалось получить список экранов: {error}"))?;
    let primary_name = app
        .primary_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| monitor.name().cloned());

    let monitor = monitors
        .iter()
        .find(|monitor| {
            monitor
                .name()
                .map(|name| {
                    let is_primary = primary_name
                        .as_deref()
                        .map(|primary| primary.eq_ignore_ascii_case(name))
                        .unwrap_or(false);
                    capture_overlay_label_for_monitor(name, is_primary)
                        .eq_ignore_ascii_case(&overlay_label)
                })
                .unwrap_or(false)
        })
        .ok_or_else(|| format!("Для окна {overlay_label} не найден подключённый монитор"))?;

    let monitor_name = monitor
        .name()
        .cloned()
        .ok_or_else(|| format!("У монитора окна {overlay_label} отсутствует системное имя"))?;
    let position = *monitor.position();
    let size = *monitor.size();
    let scale = monitor.scale_factor().clamp(0.5, 3.0);
    let hud_monitor_name = CURRENT_CAPTURE_OVERLAY_HUD_MONITOR
        .lock()
        .map_err(|_| "Не удалось определить экран панели выбора microRecord")?
        .clone()
        .or_else(|| primary_name.clone());
    let is_primary = primary_name
        .as_deref()
        .map(|primary| primary.eq_ignore_ascii_case(&monitor_name))
        .unwrap_or(false);
    let show_hud = hud_monitor_name
        .as_deref()
        .map(|name| name.eq_ignore_ascii_case(&monitor_name))
        .unwrap_or(is_primary);

    let session_id = CURRENT_CAPTURE_OVERLAY_SESSION.load(Ordering::SeqCst);
    let (_, system_audio, microphone_audio, dim_screen) = capture_theme_initialization(&app);
    let payload = serde_json::json!({
        "monitorName": &monitor_name,
        "overlayLabel": &overlay_label,
        "sessionId": session_id,
        "showHud": show_hud,
        "systemAudio": system_audio,
        "microphoneAudio": microphone_audio,
        "dimScreen": dim_screen,
        "position": { "x": position.x, "y": position.y },
        "size": { "width": size.width, "height": size.height },
        "scaleFactor": scale,
    });
    // IMPORTANT: Emitter::emit broadcasts to every WebView. Each monitor overlay
    // must receive only its own device identity, otherwise all windows can end up
    // selecting whichever monitor payload was emitted last.
    overlay
        .emit_to(overlay_label.as_str(), "capture-selection-reset", payload)
        .map_err(|error| {
            format!("Не удалось передать настройки в окно выбора {overlay_label}: {error}")
        })?;

    eprintln!(
        "[microCapture][OVERLAY][WEBVIEW-READY][TARGETED] label={} device={} show_hud={} hud_monitor={} position={},{} size={}x{} scale={:.2}",
        overlay_label, monitor_name, show_hud, hud_monitor_name.as_deref().unwrap_or("unknown"), position.x, position.y, size.width, size.height, scale
    );
    Ok(())
}

#[tauri::command]
pub async fn open_capture_selection(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || open_capture_overlay(&app))
            .await
            .map_err(|error| format!("Не удалось открыть выбор области: {error}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("Запись экрана microCapture пока поддерживается только в Windows".into())
    }
}

#[tauri::command]
pub fn cancel_capture_selection(app: AppHandle) -> Result<(), String> {
    let mut first_error = None;
    for (_, overlay) in capture_overlay_windows(&app) {
        if let Err(error) = overlay.set_ignore_cursor_events(false) {
            first_error.get_or_insert_with(|| error.to_string());
        }
        if let Err(error) = overlay.hide() {
            first_error.get_or_insert_with(|| error.to_string());
        }
    }
    if let Some(error) = first_error {
        return Err(format!(
            "Не удалось закрыть все окна выбора области: {error}"
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
#[derive(Clone)]
struct RegionCaptureFlags {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    output_path: String,
    stop_flag: Arc<AtomicBool>,
    pipeline: Arc<CaptureFramePipeline>,
}

#[cfg(target_os = "windows")]
struct RegionCaptureHandler {
    flags: RegionCaptureFlags,
    source_frame_updates: u64,
    source_frames_published: u64,
    normalization_buffer: Vec<u8>,
    source_first_timestamp_100ns: Option<i64>,
    source_last_timestamp_100ns: Option<i64>,
    source_gap_total_100ns: u128,
    source_gap_count: u64,
    source_max_gap_100ns: i64,
}

#[cfg(target_os = "windows")]
impl windows_capture::capture::GraphicsCaptureApiHandler for RegionCaptureHandler {
    type Flags = RegionCaptureFlags;
    type Error = CaptureError;

    fn new(ctx: windows_capture::capture::Context<Self::Flags>) -> Result<Self, Self::Error> {
        use windows_capture::encoder::{
            AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
            VideoSettingsSubType,
        };

        let video_settings = VideoSettingsBuilder::new(ctx.flags.width, ctx.flags.height)
            .sub_type(VideoSettingsSubType::H264)
            .bitrate(CAPTURE_BITRATE)
            .frame_rate(CAPTURE_FPS);
        let encoder = VideoEncoder::new(
            video_settings,
            AudioSettingsBuilder::default().disabled(true),
            ContainerSettingsBuilder::default(),
            &ctx.flags.output_path,
        )?;
        ctx.flags.pipeline.set_encoder(encoder)?;

        Ok(Self {
            flags: ctx.flags,
            source_frame_updates: 0,
            source_frames_published: 0,
            normalization_buffer: Vec::new(),
            source_first_timestamp_100ns: None,
            source_last_timestamp_100ns: None,
            source_gap_total_100ns: 0,
            source_gap_count: 0,
            source_max_gap_100ns: 0,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut windows_capture::frame::Frame,
        _capture_control: windows_capture::graphics_capture_api::InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        if self.flags.stop_flag.load(Ordering::Relaxed) {
            return Ok(());
        }

        // Windows Graphics Capture timestamps measure source cadence independently of the 60 FPS output clock.
        if let Ok(source_timestamp) = frame.timestamp() {
            let timestamp_100ns = source_timestamp.Duration;
            if let Some(previous) = self.source_last_timestamp_100ns {
                let gap = timestamp_100ns.saturating_sub(previous);
                if gap > 0 {
                    self.source_gap_total_100ns =
                        self.source_gap_total_100ns.saturating_add(gap as u128);
                    self.source_gap_count = self.source_gap_count.saturating_add(1);
                    self.source_max_gap_100ns = self.source_max_gap_100ns.max(gap);
                }
            }
            self.source_first_timestamp_100ns
                .get_or_insert(timestamp_100ns);
            self.source_last_timestamp_100ns = Some(timestamp_100ns);
        }

        let right = self.flags.x.saturating_add(self.flags.width);
        let bottom = self.flags.y.saturating_add(self.flags.height);
        if right > frame.width() || bottom > frame.height() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Выделенная область выходит за границы кадра",
            )
            .into());
        }

        let cropped = frame.buffer_crop(self.flags.x, self.flags.y, right, bottom)?;
        let mut normalized = std::mem::take(&mut self.normalization_buffer);
        let top_down = cropped.as_nopadding_buffer(&mut normalized);
        let row_bytes = self.flags.width as usize * 4;
        let expected_size = row_bytes * self.flags.height as usize;
        if top_down.len() < expected_size {
            self.normalization_buffer = normalized;
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "Не удалось получить полный кадр области записи",
            )
            .into());
        }

        let published =
            self.flags
                .pipeline
                .publish_top_down(top_down, row_bytes, self.flags.height as usize);
        self.normalization_buffer = normalized;
        self.source_frame_updates = self.source_frame_updates.saturating_add(1);
        if published {
            self.source_frames_published = self.source_frames_published.saturating_add(1);
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        self.flags.stop_flag.store(true, Ordering::Relaxed);
        self.flags.pipeline.finish_encoder()
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn start_region_recording(
    app: AppHandle,
    options: crate::ipc_scope::FlatArgs<RegionRecordingOptions>,
) -> Result<(), String> {
    let RegionRecordingOptions {
        monitor_name,
        overlay_label,
        x,
        y,
        width,
        height,
        scale_factor,
        system_audio,
        microphone_audio,
    } = options.0;
    tauri::async_runtime::spawn_blocking(move || {
        let _lifecycle = crate::MICRO_RECORD_LIFECYCLE_LOCK
            .lock()
            .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
        if !crate::micro_record_enabled(&app) {
            return Err("microRecord отключён в настройках мини-приложений".into());
        }
        let state = app.state::<CaptureState>();
        start_region_recording_inner(
            app.clone(),
            state,
            RegionRecordingOptions {
                monitor_name,
                overlay_label,
                x,
                y,
                width,
                height,
                scale_factor,
                system_audio,
                microphone_audio,
            },
        )
    })
    .await
    .map_err(|error| format!("Ошибка потока запуска microCapture: {error}"))?
}

#[cfg(target_os = "windows")]
fn start_region_recording_inner(
    app: AppHandle,
    state: State<'_, CaptureState>,
    options: RegionRecordingOptions,
) -> Result<(), String> {
    let RegionRecordingOptions {
        monitor_name,
        overlay_label,
        x,
        y,
        width,
        height,
        scale_factor,
        system_audio,
        microphone_audio,
    } = options;
    use windows_capture::capture::GraphicsCaptureApiHandler;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };

    if state.starting.swap(true, Ordering::SeqCst) {
        return Err("microCapture уже выполняет другую операцию".into());
    }
    let _busy_reset = BusyFlagReset(&state.starting);

    let result = (|| {
        {
            let inner = state
                .inner
                .lock()
                .map_err(|_| "Не удалось проверить состояние записи")?;
            if inner.session.is_some() {
                return Err("Запись microCapture уже выполняется".into());
            }
        }

        if !scale_factor.is_finite() || scale_factor <= 0.0 {
            return Err("Некорректный масштаб экрана".into());
        }
        // Resolve the exact Windows display device selected in the overlay.
        // Tauri's Windows Monitor.name is the "\\.\DISPLAYn" device path,
        // which matches windows-capture Monitor::device_name().
        let enumerated_monitors = Monitor::enumerate()
            .map_err(|error| format!("Не удалось перечислить экраны для записи: {error}"))?;
        for candidate in &enumerated_monitors {
            eprintln!(
                "[microCapture][MONITOR][WGC][AVAILABLE] device={} size={}x{}",
                candidate
                    .device_name()
                    .unwrap_or_else(|_| String::from("unknown")),
                candidate.width().unwrap_or_default(),
                candidate.height().unwrap_or_default(),
            );
        }
        let monitor = enumerated_monitors
            .into_iter()
            .find(|candidate| {
                candidate
                    .device_name()
                    .map(|name| name.eq_ignore_ascii_case(&monitor_name))
                    .unwrap_or(false)
            })
            .ok_or_else(|| format!("Выбранный экран {monitor_name} больше недоступен"))?;
        let monitor_width = monitor.width().map_err(|error| error.to_string())?;
        let monitor_height = monitor.height().map_err(|error| error.to_string())?;

        let left = (x * scale_factor).round().max(0.0) as u32;
        let top = (y * scale_factor).round().max(0.0) as u32;
        let mut capture_width = (width * scale_factor).round().max(0.0) as u32;
        let mut capture_height = (height * scale_factor).round().max(0.0) as u32;
        if left >= monitor_width || top >= monitor_height {
            return Err("Выделенная область находится за пределами выбранного экрана".into());
        }
        capture_width = capture_width.min(monitor_width - left) & !1;
        capture_height = capture_height.min(monitor_height - top) & !1;
        if capture_width < 64 || capture_height < 64 {
            return Err("Выдели область размером не менее 64 × 64 пикселя".into());
        }
        eprintln!(
            "[microCapture][MONITOR][CAPTURE] device={} region={}x{}+{},{} scale={:.2}",
            monitor_name, capture_width, capture_height, left, top, scale_factor
        );

        // Папка записей: пользовательская (настройка microRecord.recordingsDir) или data/recordings.
        let output_dir = match crate::capture_recordings_dir_opt(&app) {
            Some(custom) => custom,
            None => crate::portable::data_dir(&app)
                .map_err(|error| error.to_string())?
                .join("recordings"),
        };
        std::fs::create_dir_all(&output_dir)
            .map_err(|error| format!("Не удалось создать папку записей: {error}"))?;
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let output_path =
            output_dir.join(format!("microcapture_{stamp}_{}.mp4", std::process::id()));
        if (system_audio || microphone_audio) && resolve_ffmpeg_executable(&app).is_none() {
            return Err(
                "FFmpeg не найден: включи FFmpeg в установщике, чтобы записывать звук в MP4".into(),
            );
        }

        // Keep only the overlay belonging to the selected display visible. All
        // other monitor shades are closed. The selected overlay becomes
        // click-through and remains protected so its frame never enters the MP4.
        let mut selected_overlay_found = false;
        for (label, overlay) in capture_overlay_windows(&app) {
            if label == overlay_label {
                overlay.set_content_protected(true).map_err(|error| {
                    format!("Не удалось исключить рамку microCapture из видео: {error}")
                })?;
                overlay.set_ignore_cursor_events(true).map_err(|error| {
                    format!("Не удалось включить прозрачную рамку области записи: {error}")
                })?;
                overlay.show().map_err(|error| {
                    format!("Не удалось оставить рамку выбранного экрана: {error}")
                })?;
                selected_overlay_found = true;
            } else {
                let _ = overlay.hide();
            }
        }
        if !selected_overlay_found {
            return Err(format!(
                "Не найдено окно выбора для выбранного экрана: {overlay_label}"
            ));
        }
        // Allow the window display-affinity change and click-through style to be
        // applied by the Windows desktop compositor before the first captured frame.
        std::thread::sleep(Duration::from_millis(120));

        let paused = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (system_audio_device, microphone_audio_device) = micro_record_audio_devices(&app);
        let mut audio_workers = Vec::new();
        if system_audio {
            let path = output_dir.join(format!(
                "microcapture_{stamp}_{}_system.wav",
                std::process::id()
            ));
            audio_workers.push(WasapiAudioCaptureWorker::start(
                WasapiAudioSource::System,
                path,
                paused.clone(),
                system_audio_device,
            )?);
        }
        if microphone_audio {
            let path = output_dir.join(format!(
                "microcapture_{stamp}_{}_microphone.wav",
                std::process::id()
            ));
            match WasapiAudioCaptureWorker::start(
                WasapiAudioSource::Microphone,
                path,
                paused.clone(),
                microphone_audio_device,
            ) {
                Ok(worker) => audio_workers.push(worker),
                Err(error) => {
                    drop(audio_workers);
                    return Err(error);
                }
            }
        }
        eprintln!(
            "[microCapture][AUDIO][CONFIG] system={} system_channels=2 microphone={} microphone_channels=1 sample_rate=48000 format=pcm_s16le",
            system_audio, microphone_audio
        );
        let frame_size = capture_width as usize * capture_height as usize * 4;
        let pipeline = Arc::new(CaptureFramePipeline::new(frame_size));
        let flags = RegionCaptureFlags {
            x: left,
            y: top,
            width: capture_width,
            height: capture_height,
            output_path: output_path.to_string_lossy().to_string(),
            stop_flag: stop_flag.clone(),
            pipeline: pipeline.clone(),
        };

        // MinUpdateInterval is available on supported recent Windows builds. It is
        // an OS-side throttle, not a target FPS; the encoder clock below remains CFR 60.
        use windows::core::HSTRING;
        use windows::Foundation::Metadata::ApiInformation;
        let min_interval_supported = ApiInformation::IsPropertyPresent(
            &HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureSession"),
            &HSTRING::from("MinUpdateInterval"),
        )
        .unwrap_or(false);
        let min_update_interval = if min_interval_supported {
            MinimumUpdateIntervalSettings::Custom(Duration::from_millis(1))
        } else {
            MinimumUpdateIntervalSettings::Default
        };
        let min_update_interval_label = if min_interval_supported {
            "1ms"
        } else {
            "os-default"
        };

        let settings = Settings::new(
            monitor,
            CursorCaptureSettings::WithCursor,
            DrawBorderSettings::WithoutBorder,
            SecondaryWindowSettings::Exclude,
            min_update_interval,
            DirtyRegionSettings::Default,
            ColorFormat::Bgra8,
            flags,
        );

        let video_started_at = Instant::now();
        let control = RegionCaptureHandler::start_free_threaded(settings)
            .map_err(|error| format!("Не удалось начать захват экрана: {error}"))?;
        eprintln!("[microCapture][CAPTURE][CONFIG] fps={}; bitrate={}Mbps; frame_clock=latest-frame; min_update_interval={}; source_timestamps=enabled; frame_buffers={}", CAPTURE_FPS, CAPTURE_BITRATE / 1_000_000, min_update_interval_label, CAPTURE_FRAME_BUFFER_COUNT);

        let ticker_stop = Arc::new(AtomicBool::new(false));
        let pipeline_for_ticker = pipeline.clone();
        let paused_for_ticker = paused.clone();
        let stop_for_ticker = stop_flag.clone();
        let ticker_stop_thread = ticker_stop.clone();
        let ticker_thread = match thread::Builder::new()
            .name("microcapture-frame-clock".into())
            .spawn(move || {
                let interval = Duration::from_nanos(1_000_000_000 / u64::from(CAPTURE_FPS));
                let mut next_tick = Instant::now();
                let mut last_encoded_generation = 0u64;
                while !ticker_stop_thread.load(Ordering::Relaxed) {
                    next_tick += interval;
                    if let Err(error) = pipeline_for_ticker.tick_frame(
                        CAPTURE_FPS,
                        &paused_for_ticker,
                        &stop_for_ticker,
                        &mut last_encoded_generation,
                    ) {
                        eprintln!("[microCapture] Ошибка кодирования кадра: {error}");
                        break;
                    }
                    let now = Instant::now();
                    if next_tick > now {
                        thread::sleep(next_tick - now);
                    } else {
                        next_tick = now;
                    }
                }
            }) {
            Ok(thread) => thread,
            Err(error) => {
                let _ = pipeline.finish_encoder();
                let _ = control.stop();
                return Err(format!("Не удалось запустить таймер кадров: {error}"));
            }
        };

        if let Err(error) = show_capture_controls(
            &app,
            &monitor_name,
            left,
            top,
            capture_width,
            capture_height,
        ) {
            ticker_stop.store(true, Ordering::SeqCst);
            let _ = ticker_thread.join();
            let _ = pipeline.finish_encoder();
            let _ = control.stop();
            return Err(error);
        }

        let mut inner = match state.inner.lock() {
            Ok(inner) => inner,
            Err(_) => {
                if let Some(controls) = app.get_webview_window("capture-controls") {
                    let _ = controls.hide();
                }
                ticker_stop.store(true, Ordering::SeqCst);
                let _ = ticker_thread.join();
                let _ = pipeline.finish_encoder();
                let _ = control.stop();
                return Err("Не удалось сохранить состояние записи".into());
            }
        };
        inner.session = Some(RecordingSession {
            control,
            stop_flag,
            paused,
            ticker_stop,
            ticker_thread: Some(ticker_thread),
            pipeline,
            output_path,
            width: capture_width,
            height: capture_height,
            video_started_at,
            audio_workers,
        });
        Ok(())
    })();

    if result.is_err() {
        let cursor = windows_cursor_position();
        let monitors = app.available_monitors().unwrap_or_default();
        let primary_name = app
            .primary_monitor()
            .ok()
            .flatten()
            .and_then(|monitor| monitor.name().cloned());
        let focus_monitor_name = cursor
            .and_then(|(x, y)| {
                monitors.iter().find(|monitor| {
                    let position = monitor.position();
                    let size = monitor.size();
                    x >= position.x
                        && y >= position.y
                        && x < position.x + size.width as i32
                        && y < position.y + size.height as i32
                })
            })
            .and_then(|monitor| monitor.name().cloned())
            .or_else(|| primary_name.clone());
        let focus_label = focus_monitor_name.map(|name| {
            let is_primary = primary_name
                .as_deref()
                .map(|primary| primary.eq_ignore_ascii_case(&name))
                .unwrap_or(false);
            capture_overlay_label_for_monitor(&name, is_primary)
        });
        for (label, overlay) in capture_overlay_windows(&app) {
            let _ = overlay.set_ignore_cursor_events(false);
            let _ = overlay.show();
            if focus_label.as_deref() == Some(label.as_str()) {
                let _ = overlay.set_focus();
            }
        }
    }
    result
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn start_region_recording(
    _app: AppHandle,
    _x: f64,
    _y: f64,
    _width: f64,
    _height: f64,
    _scale_factor: f64,
    _system_audio: bool,
    _microphone_audio: bool,
) -> Result<(), String> {
    Err("Захват выделенной области пока реализован только для Windows".into())
}

fn show_capture_controls(
    app: &AppHandle,
    selected_monitor_name: &str,
    capture_x: u32,
    capture_y: u32,
    capture_width: u32,
    capture_height: u32,
) -> Result<(), String> {
    let monitors = app
        .available_monitors()
        .map_err(|error| error.to_string())?;
    let monitor = monitors
        .iter()
        .find(|monitor| {
            monitor
                .name()
                .map(|name| name.eq_ignore_ascii_case(selected_monitor_name))
                .unwrap_or(false)
        })
        .ok_or_else(|| {
            format!("Не удалось найти монитор {selected_monitor_name} для панели записи")
        })?;
    let monitor_scale = monitor.scale_factor();
    let (position, size) = capture_controls_geometry_below_selection(
        *monitor.position(),
        *monitor.size(),
        capture_x,
        capture_y,
        capture_width,
        capture_height,
        monitor_scale,
    );

    let controls = if let Some(existing) = app.get_webview_window("capture-controls") {
        existing
    } else {
        WebviewWindowBuilder::new(
            app,
            "capture-controls",
            WebviewUrl::App("capture-controls.html".into()),
        )
        .initialization_script(capture_theme_initialization(app).0)
        .title("Управление записью microCapture")
        .inner_size(500.0, 66.0)
        .min_inner_size(280.0, 54.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .no_redirection_bitmap(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|error| format!("Не удалось открыть панель управления записью: {error}"))?
    };
    controls
        .set_content_protected(true)
        .map_err(|error| format!("Не удалось исключить панель записи из захвата: {error}"))?;
    controls.set_size(size).map_err(|error| error.to_string())?;
    controls
        .set_position(position)
        .map_err(|error| error.to_string())?;
    controls.show().map_err(|error| error.to_string())?;
    let _ = controls.emit("capture-controls-reset", ());

    eprintln!(
        "[microCapture][CONTROLS][POSITION] device={} region={}x{}+{},{} panel_position={},{} panel_size={}x{} scale={:.2} placement=below_selection_or_above_if_needed capture_excluded=true",
        selected_monitor_name,
        capture_width,
        capture_height,
        capture_x,
        capture_y,
        position.x,
        position.y,
        size.width,
        size.height,
        monitor_scale,
    );
    Ok(())
}

#[tauri::command]
pub fn set_capture_paused(state: State<'_, CaptureState>, paused: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let inner = state
            .inner
            .lock()
            .map_err(|_| "Не удалось изменить состояние записи")?;
        let session = inner.session.as_ref().ok_or("Активная запись не найдена")?;
        session.paused.store(paused, Ordering::Relaxed);
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (state, paused);
        Err("Управление записью пока доступно только в Windows".into())
    }
}

#[tauri::command]
pub async fn stop_region_recording(
    app: AppHandle,
    state: State<'_, CaptureState>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if state.starting.swap(true, Ordering::SeqCst) {
            return Err("microCapture уже выполняет другую операцию".into());
        }
        let _busy_reset = BusyFlagReset(&state.starting);
        let session = {
            let mut inner = state
                .inner
                .lock()
                .map_err(|_| "Не удалось остановить запись")?;
            inner.session.take().ok_or("Активная запись не найдена")?
        };
        session.stop_flag.store(true, Ordering::SeqCst);
        session.ticker_stop.store(true, Ordering::SeqCst);

        let app_for_audio_mux = app.clone();
        let finalize_result = tauri::async_runtime::spawn_blocking(move || {
            let output_path = session.output_path.clone();
            let width = session.width;
            let height = session.height;
            let video_started_at = session.video_started_at;
            let mut audio_workers = session.audio_workers;
            if let Some(ticker) = session.ticker_thread {
                let _ = ticker.join();
            }
            let callback = session.control.callback();
            let (
                source_frame_updates,
                source_frames_published,
                source_first_timestamp_100ns,
                source_last_timestamp_100ns,
                source_gap_total_100ns,
                source_gap_count,
                source_max_gap_100ns,
            ) = {
                let handler = callback.lock();
                (
                    handler.source_frame_updates,
                    handler.source_frames_published,
                    handler.source_first_timestamp_100ns,
                    handler.source_last_timestamp_100ns,
                    handler.source_gap_total_100ns,
                    handler.source_gap_count,
                    handler.source_max_gap_100ns,
                )
            };
            let frame_count = session.pipeline.frames_sent.load(Ordering::Relaxed);
            let unique_frames_sent = session.pipeline.unique_frames_sent.load(Ordering::Relaxed);
            let repeated_frames_sent = session
                .pipeline
                .repeated_frames_sent
                .load(Ordering::Relaxed);
            let skipped_source_updates = session
                .pipeline
                .skipped_source_updates
                .load(Ordering::Relaxed);
            let coalesced_source_updates =
                source_frames_published.saturating_sub(unique_frames_sent);
            let finish_result = session.pipeline.finish_encoder();
            let stop_result = session
                .control
                .stop()
                .map_err(|error| format!("Не удалось завершить захват: {error}"));
            finish_result.map_err(|error| format!("Не удалось сохранить MP4: {error}"))?;
            stop_result?;

            let mut audio_tracks = Vec::new();
            let mut audio_warnings = Vec::new();
            for mut worker in audio_workers.drain(..) {
                match worker.finish(video_started_at) {
                    Ok(track) => audio_tracks.push(track),
                    Err(error) => {
                        eprintln!("[microCapture][AUDIO][ERROR] {error}");
                        audio_warnings.push(error);
                    }
                }
            }
            let editor_audio_tracks = audio_tracks
                .iter()
                .map(|track| RecordedAudioTrack {
                    source: track.source.label().to_string(),
                    path: track.path.to_string_lossy().to_string(),
                    channels: track.channels,
                    sample_rate: track.sample_rate,
                    duration_seconds: track.duration_seconds,
                    offset_ms: track.offset_ms,
                    waveform: track.waveform.clone(),
                })
                .collect::<Vec<_>>();
            let audio_warning = if audio_tracks.is_empty() {
                if audio_warnings.is_empty() {
                    None
                } else {
                    Some(audio_warnings.join("; "))
                }
            } else {
                let mux_result =
                    mux_audio_tracks_into_mp4(&app_for_audio_mux, &output_path, &audio_tracks);
                match mux_result {
                    Ok(()) => {
                        if audio_warnings.is_empty() {
                            None
                        } else {
                            Some(audio_warnings.join("; "))
                        }
                    }
                    Err(error) => {
                        eprintln!("[microCapture][AUDIO][MUX][ERROR] {error}");
                        audio_warnings.push(error);
                        Some(audio_warnings.join("; "))
                    }
                }
            };
            Ok::<_, String>((
                output_path,
                width,
                height,
                frame_count,
                source_frame_updates,
                source_frames_published,
                unique_frames_sent,
                repeated_frames_sent,
                skipped_source_updates,
                coalesced_source_updates,
                source_first_timestamp_100ns,
                source_last_timestamp_100ns,
                source_gap_total_100ns,
                source_gap_count,
                source_max_gap_100ns,
                audio_warning,
                editor_audio_tracks,
            ))
        })
        .await
        .map_err(|error| format!("Ошибка потока остановки записи: {error}"));

        if let Some(controls) = app.get_webview_window("capture-controls") {
            let _ = controls.hide();
        }
        hide_capture_overlay_windows(&app);
        let (
            output_path,
            width,
            height,
            frame_count,
            source_frame_updates,
            source_frames_published,
            unique_frames_sent,
            repeated_frames_sent,
            skipped_source_updates,
            coalesced_source_updates,
            source_first_timestamp_100ns,
            source_last_timestamp_100ns,
            source_gap_total_100ns,
            source_gap_count,
            source_max_gap_100ns,
            audio_warning,
            audio_tracks,
        ) = finalize_result??;

        if frame_count == 0 {
            return Err("Не удалось сохранить видео: не получено ни одного кадра".into());
        }
        let source_span_seconds = match (source_first_timestamp_100ns, source_last_timestamp_100ns)
        {
            (Some(first), Some(last)) if last > first => {
                last.saturating_sub(first) as f64 / 10_000_000.0
            }
            _ => 0.0,
        };
        let source_update_intervals = source_frame_updates.saturating_sub(1);
        let source_updates_per_second = if source_span_seconds > 0.0 {
            source_update_intervals as f64 / source_span_seconds
        } else {
            0.0
        };
        let average_source_gap_ms = if source_gap_count > 0 {
            source_gap_total_100ns as f64 / source_gap_count as f64 / 10_000.0
        } else {
            0.0
        };
        let max_source_gap_ms = source_max_gap_100ns as f64 / 10_000.0;
        let estimated_repeated_output_frames = frame_count.saturating_sub(unique_frames_sent);
        eprintln!(
            "[microCapture][CAPTURE][DONE] encoded_frames={}; unique_frames={}; repeated_output_frames={}; source_updates={}; source_frames_published={}; coalesced_source_updates={}; source_updates_per_second={:.2}; avg_source_gap_ms={:.2}; max_source_gap_ms={:.2}; capture_buffer_skips={}; duration={:.2}s; bitrate={}Mbps",
            frame_count, unique_frames_sent, estimated_repeated_output_frames, source_frame_updates,
            source_frames_published, coalesced_source_updates, source_updates_per_second, average_source_gap_ms,
            max_source_gap_ms, skipped_source_updates,
            frame_count as f64 / f64::from(CAPTURE_FPS), CAPTURE_BITRATE / 1_000_000
        );
        eprintln!(
            "[microCapture][CAPTURE][CADENCE] output_fps={}; unique_source_fps={:.2}; repeated_frames={}; source_updates_dropped={}; coalesced_source_updates={}; capture_buffer_skips={}",
            CAPTURE_FPS,
            unique_frames_sent as f64 / (frame_count as f64 / f64::from(CAPTURE_FPS)).max(0.001),
            repeated_frames_sent,
            source_frame_updates.saturating_sub(source_frames_published),
            coalesced_source_updates,
            skipped_source_updates,
        );
        let metadata = std::fs::metadata(&output_path)
            .map_err(|error| format!("Файл записи не найден: {error}"))?;
        if metadata.len() < 1024 {
            return Err("Записанный MP4 получился пустым или повреждённым".into());
        }
        let recording = RecordedCapture {
            path: output_path.to_string_lossy().to_string(),
            width,
            height,
            duration_seconds: frame_count.saturating_add(u64::from(CAPTURE_FPS) - 1)
                / u64::from(CAPTURE_FPS),
            frame_rate: CAPTURE_FPS,
            audio_tracks,
            audio_warning,
        };
        {
            let mut inner = state
                .inner
                .lock()
                .map_err(|_| "Не удалось передать запись редактору")?;
            inner.pending_recording = Some(recording.clone());
        }

        crate::open_micro_capture(app.clone()).await?;
        if let Some(editor) = app.get_webview_window("micro-capture") {
            let _ = crate::private_events::send(&editor, "capture-recording-finished", recording);
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, state);
        Err("Остановка записи пока доступна только в Windows".into())
    }
}

#[tauri::command]
pub fn take_pending_capture_recording(state: State<'_, CaptureState>) -> Option<RecordedCapture> {
    state.inner.lock().ok()?.pending_recording.take()
}

/// Stops any active capture session before the application exits. This is kept
/// separate from `stop_region_recording`: shutdown must finalize the MP4, but
/// must not open the editor while the entire application is closing.
pub async fn shutdown_capture(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CaptureState>();
        let startup_deadline = Instant::now() + Duration::from_secs(8);

        // A recording can be starting on a blocking worker at the same time the
        // user closes the main window. Let that operation publish its session
        // before we try to stop it.
        while state.starting.load(Ordering::Acquire) && Instant::now() < startup_deadline {
            thread::sleep(Duration::from_millis(25));
        }
        if state.starting.load(Ordering::Acquire) {
            eprintln!("[microCapture][Shutdown] capture startup did not finish before timeout");
        }

        #[cfg(target_os = "windows")]
        {
            let session = {
                let mut inner = state
                    .inner
                    .lock()
                    .map_err(|_| "Не удалось получить состояние microCapture при завершении")?;
                inner.pending_recording = None;
                inner.session.take()
            };

            if let Some(session) = session {
                eprintln!("[microCapture][Shutdown] stopping active recording");
                session.stop_flag.store(true, Ordering::SeqCst);
                session.ticker_stop.store(true, Ordering::SeqCst);

                if let Some(ticker) = session.ticker_thread {
                    if ticker.join().is_err() {
                        eprintln!("[microCapture][Shutdown] frame ticker thread panicked");
                    }
                }

                let finish_result = session.pipeline.finish_encoder();
                let stop_result = session.control.stop();
                let mut audio_tracks = Vec::new();
                for mut worker in session.audio_workers {
                    match worker.finish(session.video_started_at) {
                        Ok(track) => audio_tracks.push(track),
                        Err(error) => eprintln!("[microCapture][Shutdown][AUDIO] {error}"),
                    }
                }
                if !audio_tracks.is_empty() {
                    if let Err(error) =
                        mux_audio_tracks_into_mp4(&app, &session.output_path, &audio_tracks)
                    {
                        eprintln!("[microCapture][Shutdown][AUDIO][MUX] {error}");
                    }
                    for track in &audio_tracks {
                        let _ = std::fs::remove_file(&track.path);
                    }
                }

                if let Err(error) = finish_result {
                    eprintln!("[microCapture][Shutdown] MP4 finalization failed: {error}");
                } else if let Ok(metadata) = std::fs::metadata(&session.output_path) {
                    eprintln!(
                        "[microCapture][Shutdown] recording finalized: {} ({} bytes)",
                        session.output_path.display(),
                        metadata.len()
                    );
                }
                if let Err(error) = stop_result {
                    eprintln!("[microCapture][Shutdown] Windows capture stop failed: {error}");
                }
            } else if let Ok(mut inner) = state.inner.lock() {
                inner.pending_recording = None;
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            let mut inner = state
                .inner
                .lock()
                .map_err(|_| "Не удалось получить состояние microCapture при завершении")?;
            inner.pending_recording = None;
        }

        // Hide transient capture windows before the Tauri event loop exits.
        // The native process exit then disposes every WebView, including the
        // editor and quick chat, without destroying a WebView from its own IPC.
        if let Some(controls) = app.get_webview_window("capture-controls") {
            let _ = controls.hide();
        }
        hide_capture_overlay_windows(&app);

        Ok::<(), String>(())
    })
    .await
    .map_err(|error| format!("Ошибка завершения microCapture: {error}"))?
}

// Save an untouched Medium recording without a second encode pass.
// The live capture is already an H.264 MP4 produced at 10 Mbps, which matches
// the Medium export preset. Copy through a temporary file so an existing target
// is never truncated if copying fails.
#[tauri::command]
pub async fn copy_original_recording(
    app: AppHandle,
    source_path: String,
    output_path: String,
) -> Result<(), String> {
    // Источник — запись приложения (или одобренный путь), цель — путь из диалога сохранения.
    let source_path = crate::path_scope::ensure_allowed(&app, &source_path)?;
    let output_path = crate::path_scope::ensure_allowed(&app, &output_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let source = source_path;
        if !source.is_file() {
            return Err(format!("Исходная запись не найдена: {}", source.display()));
        }
        let source_canonical = source
            .canonicalize()
            .map_err(|error| format!("Не удалось определить исходную запись: {error}"))?;
        let target = output_path;
        if target.exists() {
            if let Ok(target_canonical) = target.canonicalize() {
                if target_canonical == source_canonical {
                    return Ok(());
                }
            }
        }

        let parent = target
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Не удалось создать папку сохранения: {error}"))?;

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temp_target = parent.join(format!(
            ".microcapture-copy-{}-{stamp}.tmp.mp4",
            std::process::id()
        ));

        std::fs::copy(&source_canonical, &temp_target)
            .map_err(|error| format!("Не удалось скопировать исходный MP4: {error}"))?;
        let copied_size = std::fs::metadata(&temp_target)
            .map_err(|error| format!("Не удалось проверить скопированный MP4: {error}"))?
            .len();
        if copied_size < 1024 {
            let _ = std::fs::remove_file(&temp_target);
            return Err("Исходная запись слишком мала или повреждена".into());
        }

        // Перезаписываем существующий файл без резервных копий
        // (по решению пользователя: никаких .backup-файлов рядом с записями).
        if let Err(error) = crate::file_publish::replace(&temp_target, &target) {
            let _ = std::fs::remove_file(&temp_target);
            return Err(format!("Не удалось завершить сохранение MP4: {error}"));
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("Ошибка потока быстрого сохранения MP4: {error}"))?
}

// --- microCapture export pipeline ------------------------------------------------

fn export_root(app: &AppHandle) -> Result<PathBuf, String> {
    let mut root = crate::portable::cache_dir(app)?;
    root.push("microcapture-exports");
    std::fs::create_dir_all(&root)
        .map_err(|error| format!("Не удалось создать временную папку экспорта: {error}"))?;
    Ok(root)
}

fn export_session_path(app: &AppHandle, session_id: &str) -> Result<PathBuf, String> {
    validate_export_session_id(session_id)?;
    Ok(export_root(app)?.join(session_id))
}

/// Идентификатор экспорта попадает в имя файла/папки: допускаем только
/// короткие ASCII-строки без разделителей пути (защита от traversal).
fn validate_export_session_id(session_id: &str) -> Result<(), String> {
    if session_id.is_empty()
        || session_id.len() > 80
        || !session_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("Некорректный идентификатор экспорта".into());
    }
    Ok(())
}

#[cfg(test)]
mod export_session_tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_and_non_ascii_session_ids() {
        assert!(validate_export_session_id("").is_err());
        assert!(validate_export_session_id(&"a".repeat(81)).is_err());
        assert!(validate_export_session_id("../escape").is_err());
        assert!(validate_export_session_id("a/b").is_err());
        assert!(validate_export_session_id("a\\b").is_err());
        assert!(validate_export_session_id("сессия").is_err());
        assert!(validate_export_session_id("Abc-123_456").is_ok());
    }
}

#[tauri::command]
pub fn create_export_session(app: AppHandle) -> Result<String, String> {
    // Concurrent export requests must never share a staging directory.
    let session_id = uuid::Uuid::new_v4().to_string();
    let path = export_session_path(&app, &session_id)?;
    std::fs::create_dir(&path)
        .map_err(|error| format!("Не удалось создать временную сессию экспорта: {error}"))?;
    eprintln!("[microCapture][EXPORT][SESSION] Создана сессия {}; временные кадры будут записываться в app cache", session_id);
    Ok(session_id)
}

/// Store lossless PNG frames that were composed by the microCapture editor.
/// FFmpeg later reads this numbered image sequence for palettegen/paletteuse.
#[tauri::command]
pub fn write_gif_export_frame_batch(
    app: AppHandle,
    session_id: String,
    start_index: u32,
    width: u32,
    height: u32,
    frames: Vec<String>,
) -> Result<(), String> {
    use base64::Engine;
    use std::io::Write;

    const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    const MAX_ENCODED_FRAME: usize = 44 * 1024 * 1024;
    const MAX_DECODED_FRAME: usize = 32 * 1024 * 1024;
    const MAX_BATCH_FRAMES: usize = 8;

    if width < 2 || height < 2 || width > 65_535 || height > 65_535 {
        return Err("Некорректное разрешение кадров GIF".into());
    }
    if frames.is_empty() || frames.len() > MAX_BATCH_FRAMES {
        return Err(format!(
            "Пакет GIF должен содержать от 1 до {MAX_BATCH_FRAMES} PNG-кадров"
        ));
    }
    if start_index > 100_000 || start_index.saturating_add(frames.len() as u32) > 100_000 {
        return Err("Слишком большое количество кадров для GIF".into());
    }

    let directory = export_session_path(&app, &session_id)?;
    if !directory.is_dir() {
        return Err("Временная сессия GIF не найдена".into());
    }

    let mut total_bytes = 0usize;
    for (offset, encoded) in frames.iter().enumerate() {
        let frame_index = start_index + offset as u32;
        if encoded.is_empty() || encoded.len() > MAX_ENCODED_FRAME {
            return Err(format!(
                "PNG-кадр GIF {} превышает допустимый размер",
                frame_index + 1
            ));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| {
                format!(
                    "Не удалось декодировать PNG-кадр GIF {}: {error}",
                    frame_index + 1
                )
            })?;
        if bytes.len() < 24
            || bytes.len() > MAX_DECODED_FRAME
            || !bytes.starts_with(PNG_SIGNATURE)
            || &bytes[12..16] != b"IHDR"
        {
            return Err(format!(
                "Кадр GIF {} не является корректным PNG",
                frame_index + 1
            ));
        }
        let frame_width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let frame_height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if frame_width != width || frame_height != height {
            return Err(format!(
                "Размер PNG-кадра GIF {} ({}×{}) не совпадает с ожидаемым ({}×{})",
                frame_index + 1,
                frame_width,
                frame_height,
                width,
                height
            ));
        }
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > 48 * 1024 * 1024 {
            return Err("Суммарный размер PNG-кадров в пакете GIF превышает 48 МБ".into());
        }
        let frame_path = directory.join(format!("frame_{frame_index:06}.png"));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&frame_path)
            .map_err(|error| {
                format!(
                    "Не удалось создать PNG-кадр GIF {}: {error}",
                    frame_index + 1
                )
            })?;
        file.write_all(&bytes).map_err(|error| {
            format!(
                "Не удалось записать PNG-кадр GIF {}: {error}",
                frame_index + 1
            )
        })?;
    }

    eprintln!(
        "[microCapture][GIF][FRAME-UPLOAD] frames={}..{}; size={}x{}; bytes={:.2} MB",
        start_index + 1,
        start_index + frames.len() as u32,
        width,
        height,
        total_bytes as f64 / 1024.0 / 1024.0
    );
    Ok(())
}

pub fn write_export_mp4_blob_chunk_impl(
    app: AppHandle,
    session_id: String,
    chunk_index: u32,
    chunk_base64: String,
) -> Result<(), String> {
    use base64::Engine;
    use std::io::Write;

    const MAX_ENCODED_CHUNK: usize = 3 * 1024 * 1024;
    const MAX_DECODED_CHUNK: usize = 2 * 1024 * 1024;
    if chunk_index > 50_000 || chunk_base64.is_empty() || chunk_base64.len() > MAX_ENCODED_CHUNK {
        return Err("Некорректный или слишком большой фрагмент MP4".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&chunk_base64)
        .map_err(|error| format!("Не удалось декодировать MP4-фрагмент {chunk_index}: {error}"))?;
    if bytes.is_empty() || bytes.len() > MAX_DECODED_CHUNK {
        return Err("Размер декодированного MP4-фрагмента выходит за допустимые пределы".into());
    }

    let directory = export_session_path(&app, &session_id)?;
    if !directory.is_dir() {
        return Err("Временная сессия MediaRecorder не найдена".into());
    }
    let chunk_path = directory.join(format!("media_recorder_{chunk_index:06}.mp4part"));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&chunk_path)
        .map_err(|error| {
            format!(
                "Не удалось создать MP4-фрагмент {}: {error}",
                chunk_index + 1
            )
        })?;
    file.write_all(&bytes).map_err(|error| {
        format!(
            "Не удалось записать MP4-фрагмент {}: {error}",
            chunk_index + 1
        )
    })?;
    Ok(())
}

pub async fn finish_media_recorder_mp4_export_impl(
    app: AppHandle,
    options: MediaRecorderExport,
) -> Result<(), String> {
    let MediaRecorderExport {
        session_id,
        output_path,
        chunk_count,
        expected_size,
        frame_count,
        fps,
        duration,
        mime_type,
    } = options;
    use std::io::{Read, Write};

    if !(1..=50_001).contains(&chunk_count)
        || !(1..=100_000).contains(&frame_count)
        || !(1..=60).contains(&fps)
        || !duration.is_finite()
        || duration <= 0.0
        || !(1_024..=8 * 1024 * 1024 * 1024).contains(&expected_size)
        || !mime_type.to_ascii_lowercase().starts_with("video/mp4")
    {
        return Err("Некорректные параметры завершения MediaRecorder MP4".into());
    }
    // Цель сохранения должна быть каталогом приложения или выбором пользователя.
    let output_path = crate::path_scope::ensure_allowed(&app, &output_path)?;
    let expected_chunks = expected_size.div_ceil(2 * 1024 * 1024) as u32;
    if chunk_count != expected_chunks {
        return Err(format!("Количество MP4-фрагментов не совпадает с размером Blob: получено {chunk_count}, ожидалось {expected_chunks}"));
    }

    let directory = export_session_path(&app, &session_id)?;
    if !directory.is_dir() {
        return Err("Временная сессия MediaRecorder не найдена".into());
    }
    let cleanup_directory = directory.clone();
    let cleanup_target = {
        let target = output_path.clone();
        let parent = target
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        parent.join(format!(".microcapture-{session_id}.mediarecorder.tmp.mp4"))
    };
    let app_for_progress = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let target = output_path;
        let parent = target.parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Не удалось создать папку сохранения: {error}"))?;

        let temp_target = parent.join(format!(".microcapture-{session_id}.mediarecorder.tmp.mp4"));
        let _ = std::fs::remove_file(&temp_target);
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_target)
            .map_err(|error| format!("Не удалось создать временный MP4: {error}"))?;

        let mut total_written = 0u64;
        for index in 0..chunk_count {
            let chunk_path = directory.join(format!("media_recorder_{index:06}.mp4part"));
            let chunk_size = std::fs::metadata(&chunk_path)
                .map_err(|error| format!("Отсутствует MP4-фрагмент {}: {error}", index + 1))?
                .len();
            if chunk_size == 0 || chunk_size > 2 * 1024 * 1024 {
                return Err(format!("Некорректный размер MP4-фрагмента {}: {chunk_size} байт", index + 1));
            }
            total_written = total_written.saturating_add(chunk_size);
            if total_written > expected_size {
                return Err("Размер собранного MP4 превышает размер исходного Blob".into());
            }
            let mut input = std::fs::File::open(&chunk_path)
                .map_err(|error| format!("Не удалось открыть MP4-фрагмент {}: {error}", index + 1))?;
            std::io::copy(&mut input, &mut output)
                .map_err(|error| format!("Не удалось объединить MP4-фрагмент {}: {error}", index + 1))?;
        }
        output.flush().map_err(|error| format!("Не удалось сбросить буфер MP4: {error}"))?;
        output.sync_all().map_err(|error| format!("Не удалось синхронизировать MP4 на диске: {error}"))?;
        drop(output);

        if total_written != expected_size {
            let _ = std::fs::remove_file(&temp_target);
            return Err(format!("Размер собранного MP4 не совпадает: {} вместо {} байт", total_written, expected_size));
        }
        let mut header = [0u8; 32];
        let mut file = std::fs::File::open(&temp_target)
            .map_err(|error| format!("Не удалось проверить MP4: {error}"))?;
        let header_len = file.read(&mut header)
            .map_err(|error| format!("Не удалось прочитать заголовок MP4: {error}"))?;
        if header_len < 12 || &header[4..8] != b"ftyp" {
            let _ = std::fs::remove_file(&temp_target);
            return Err("MediaRecorder вернул данные без корректного MP4 ftyp-заголовка".into());
        }

        drop(file);
        if let Err(error) = crate::file_publish::replace(&temp_target, &target) {
            let _ = std::fs::remove_file(&temp_target);
            return Err(format!("Не удалось сохранить готовый MP4: {error}"));
        }

        let metadata = std::fs::metadata(&target)
            .map_err(|error| format!("Не удалось проверить сохранённый MP4: {error}"))?;
        let _ = app_for_progress.emit("microcapture-mp4-encode-progress", 100u32);
        let _ = std::fs::remove_dir_all(&directory);
        eprintln!(
            "[microCapture][MP4][GPU-RECORDER][SAVED] frames={frame_count}; fps={fps}; duration={duration:.3}s; mime={mime_type}; bytes={}; output={}",
            metadata.len(), target.display()
        );
        Ok(())
    })
    .await
    .map_err(|error| format!("Ошибка потока сохранения MediaRecorder MP4: {error}"))?;

    if result.is_err() {
        let _ = std::fs::remove_file(&cleanup_target);
        let _ = std::fs::remove_dir_all(&cleanup_directory);
    }
    result
}

#[tauri::command]
pub fn write_export_frame_batch(
    app: AppHandle,
    session_id: String,
    start_index: u32,
    frames: Vec<String>,
) -> Result<(), String> {
    use base64::Engine;
    if frames.is_empty() || frames.len() > 16 {
        return Err("Пакет кадров должен содержать от 1 до 16 изображений".into());
    }
    if start_index > 100_000 || start_index.saturating_add(frames.len() as u32) > 100_000 {
        return Err("Слишком большое количество кадров для экспорта".into());
    }
    let directory = export_session_path(&app, &session_id)?;
    if !directory.is_dir() {
        return Err("Временная сессия экспорта не найдена".into());
    }
    let batch_started = Instant::now();
    let mut base64_decode_time = Duration::ZERO;
    let mut disk_write_time = Duration::ZERO;
    let mut payload_bytes = 0u64;
    for (offset, encoded) in frames.iter().enumerate() {
        let frame_index = start_index + offset as u32;
        if encoded.len() > 12 * 1024 * 1024 {
            let message = format!(
                "Кадр {} экспорта превышает допустимый размер 12 МБ",
                frame_index + 1
            );
            eprintln!("[microCapture][MP4][UPLOAD][ERROR] {message}");
            return Err(message);
        }
        let decode_started = Instant::now();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| {
                format!(
                    "Не удалось декодировать Base64 кадра {}: {error}",
                    frame_index + 1
                )
            })?;
        base64_decode_time += decode_started.elapsed();
        if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            let message = format!("Кадр {} не является JPEG-изображением", frame_index + 1);
            eprintln!("[microCapture][MP4][UPLOAD][ERROR] {message}");
            return Err(message);
        }
        payload_bytes += bytes.len() as u64;
        let frame_path = directory.join(format!("frame_{:06}.jpg", frame_index));
        let write_started = Instant::now();
        std::fs::write(&frame_path, bytes).map_err(|error| {
            format!(
                "Не удалось записать JPEG кадра {} ({}): {error}",
                frame_index + 1,
                frame_path.display()
            )
        })?;
        disk_write_time += write_started.elapsed();
    }
    let elapsed = batch_started.elapsed();
    if start_index == 0
        || start_index % 40 < frames.len() as u32
        || elapsed > Duration::from_millis(250)
    {
        eprintln!(
            "[microCapture][MP4][UPLOAD] frames={}..{} count={} payload={:.2} MB; base64_decode={:.1}ms; disk_write={:.1}ms; total={:.1}ms",
            start_index + 1, start_index + frames.len() as u32, frames.len(),
            payload_bytes as f64 / 1024.0 / 1024.0,
            base64_decode_time.as_secs_f64() * 1000.0,
            disk_write_time.as_secs_f64() * 1000.0,
            elapsed.as_secs_f64() * 1000.0
        );
    }
    Ok(())
}

#[cfg(target_os = "windows")]
struct WicComApartmentGuard;

#[cfg(target_os = "windows")]
impl Drop for WicComApartmentGuard {
    fn drop(&mut self) {
        unsafe {
            windows::Win32::System::Com::CoUninitialize();
        }
    }
}

/// Decode an exported JPEG through Windows Imaging Component directly into
/// top-down BGRA memory. This avoids the previous image-crate RGB allocation
/// plus the manual RGB->BGRA per-pixel conversion loop.
#[cfg(target_os = "windows")]
fn load_export_frame_bgra_wic(
    factory: &windows::Win32::Graphics::Imaging::IWICImagingFactory,
    frame_path: &std::path::Path,
    width: u32,
    height: u32,
    destination: &mut Vec<u8>,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::GENERIC_READ;
    use windows::Win32::Graphics::Imaging::{
        GUID_WICPixelFormat32bppBGRA, IWICPalette, WICBitmapDitherTypeNone,
        WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand,
    };

    let frame_path_wide: Vec<u16> = frame_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let decoder = unsafe {
        factory.CreateDecoderFromFilename(
            PCWSTR(frame_path_wide.as_ptr()),
            None,
            GENERIC_READ,
            WICDecodeMetadataCacheOnDemand,
        )
    }
    .map_err(|error| format!("WIC не открыл JPEG {}: {error}", frame_path.display()))?;

    let frame = unsafe { decoder.GetFrame(0) }
        .map_err(|error| format!("WIC не получил кадр {}: {error}", frame_path.display()))?;
    let converter = unsafe { factory.CreateFormatConverter() }
        .map_err(|error| format!("WIC не создал BGRA-конвертер: {error}"))?;

    unsafe {
        converter.Initialize(
            &frame,
            &GUID_WICPixelFormat32bppBGRA,
            WICBitmapDitherTypeNone,
            None::<&IWICPalette>,
            0.0,
            WICBitmapPaletteTypeCustom,
        )
    }
    .map_err(|error| format!("WIC не преобразовал JPEG в BGRA: {error}"))?;

    let mut decoded_width = 0u32;
    let mut decoded_height = 0u32;
    unsafe { converter.GetSize(&mut decoded_width, &mut decoded_height) }
        .map_err(|error| format!("WIC не получил размер JPEG: {error}"))?;
    if (decoded_width, decoded_height) != (width, height) {
        return Err(format!(
            "Размер JPEG через WIC отличается от ожидаемого: {}x{} вместо {}x{}",
            decoded_width, decoded_height, width, height
        ));
    }

    let stride = width
        .checked_mul(4)
        .ok_or_else(|| "Ширина кадра слишком велика для WIC".to_string())?;
    let buffer_len = (stride as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "Размер BGRA-кадра слишком велик для WIC".to_string())?;
    destination.resize(buffer_len, 0);

    // WIC CopyPixels writes scanlines top-down and performs RGB->BGRA
    // conversion in its native Windows imaging pipeline.
    unsafe { converter.CopyPixels(std::ptr::null(), stride, destination.as_mut_slice()) }
        .map_err(|error| format!("WIC не скопировал пиксели JPEG: {error}"))?;

    Ok(())
}

#[cfg(target_os = "windows")]
fn load_export_frame_bgra_with_row_order(
    frame_path: &std::path::Path,
    width: u32,
    height: u32,
    destination: &mut Vec<u8>,
    bottom_up: bool,
) -> Result<(), String> {
    use image::GenericImageView;

    let source_row_bytes = (width as usize)
        .checked_mul(3)
        .ok_or_else(|| "Размер строки кадра превышает допустимый предел".to_string())?;
    let destination_row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| "Размер строки кадра превышает допустимый предел".to_string())?;
    let frame_buffer_len = destination_row_bytes
        .checked_mul(height as usize)
        .ok_or_else(|| "Размер кадра превышает допустимый предел памяти".to_string())?;
    destination.resize(frame_buffer_len, 0);

    let frame_bytes = std::fs::read(frame_path)
        .map_err(|error| format!("Не найден кадр экспорта {}: {error}", frame_path.display()))?;
    let decoded = image::load_from_memory_with_format(&frame_bytes, image::ImageFormat::Jpeg)
        .map_err(|error| {
            format!(
                "Не удалось декодировать кадр {}: {error}",
                frame_path.display()
            )
        })?;
    let decoded = if decoded.dimensions() != (width, height) {
        decoded.resize_exact(width, height, image::imageops::FilterType::Triangle)
    } else {
        decoded
    };

    // JPEG has no alpha channel. Convert directly from RGB to BGRA instead of
    // allocating an intermediate RGBA image. The row order is selected per
    // encoder: Media Foundation RGB32 receives top-down rows with positive
    // MF_MT_DEFAULT_STRIDE; the legacy windows-capture encoder keeps bottom-up.
    let rgb = decoded.to_rgb8();
    let source = rgb.as_raw();
    for source_row in 0..height as usize {
        let destination_row = if bottom_up {
            height as usize - 1 - source_row
        } else {
            source_row
        };
        let source_start = source_row * source_row_bytes;
        let destination_start = destination_row * destination_row_bytes;
        let source_pixels = &source[source_start..source_start + source_row_bytes];
        let destination_pixels =
            &mut destination[destination_start..destination_start + destination_row_bytes];
        for (source_pixel, destination_pixel) in source_pixels
            .as_chunks::<3>()
            .0
            .iter()
            .zip(destination_pixels.as_chunks_mut::<4>().0.iter_mut())
        {
            destination_pixel[0] = source_pixel[2];
            destination_pixel[1] = source_pixel[1];
            destination_pixel[2] = source_pixel[0];
            destination_pixel[3] = 255;
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn load_export_frame_bgra_top_down(
    frame_path: &std::path::Path,
    width: u32,
    height: u32,
    destination: &mut Vec<u8>,
) -> Result<(), String> {
    load_export_frame_bgra_with_row_order(frame_path, width, height, destination, false)
}

#[cfg(target_os = "windows")]
fn load_export_frame_bgra_bottom_up(
    frame_path: &std::path::Path,
    width: u32,
    height: u32,
    destination: &mut Vec<u8>,
) -> Result<(), String> {
    load_export_frame_bgra_with_row_order(frame_path, width, height, destination, true)
}

#[cfg(target_os = "windows")]
#[derive(Debug)]
struct SinkWriterExportError {
    frames_written: u32,
    message: String,
}

#[cfg(target_os = "windows")]
impl From<String> for SinkWriterExportError {
    fn from(message: String) -> Self {
        Self {
            frames_written: 0,
            message,
        }
    }
}

#[cfg(target_os = "windows")]
fn encode_mp4_with_media_foundation_sink_writer(
    directory: &std::path::Path,
    output_path: &std::path::Path,
    progress_app: &AppHandle,
    options: Mp4Encoding,
) -> Result<(), SinkWriterExportError> {
    let Mp4Encoding {
        width,
        height,
        fps,
        frame_count,
        target_bitrate,
    } = options;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    use windows::core::PCWSTR;
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFByteStream, MFCreateAttributes, MFCreateMediaType, MFCreateMemoryBuffer,
        MFCreateSample, MFCreateSinkWriterFromURL, MFMediaType_Video, MFShutdown, MFStartup,
        MFTranscodeContainerType_MPEG4, MFVideoFormat_H264, MFVideoFormat_RGB32,
        MFVideoInterlace_Progressive, MFSTARTUP_FULL, MF_LOW_LATENCY, MF_MT_AVG_BITRATE,
        MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
        MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
        MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, MF_SINK_WRITER_DISABLE_THROTTLING,
        MF_TRANSCODE_CONTAINERTYPE, MF_VERSION,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    // COM and Media Foundation objects are confined to this dedicated thread.
    // A fresh MTA avoids inheriting an incompatible apartment from Tauri's pool.
    eprintln!(
        "[microCapture][MP4][MF] Старт Sink Writer: {}x{} @ {} FPS, кадров={}, bitrate={} Mbps",
        width,
        height,
        fps,
        frame_count,
        target_bitrate as f64 / 1_000_000.0
    );
    let com_started = Instant::now();
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|error| SinkWriterExportError {
                frames_written: 0,
                message: format!("Не удалось инициализировать COM для Media Foundation: {error}"),
            })?;
    }
    eprintln!(
        "[microCapture][MP4][MF] COM MTA инициализирован за {:.1}ms",
        com_started.elapsed().as_secs_f64() * 1000.0
    );

    let mf_startup_started = Instant::now();
    let startup_result = unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) };
    if let Err(error) = startup_result {
        unsafe {
            CoUninitialize();
        }
        return Err(SinkWriterExportError {
            frames_written: 0,
            message: format!("Не удалось запустить Media Foundation: {error}"),
        });
    }
    eprintln!(
        "[microCapture][MP4][MF] MFStartup выполнен за {:.1}ms",
        mf_startup_started.elapsed().as_secs_f64() * 1000.0
    );

    // Shared diagnostic state lets a lightweight watchdog report the exact
    // stage/frame if a synchronous Media Foundation call stops returning.
    let decoder_frames_ready = Arc::new(AtomicU32::new(0));
    let decoder_current_frame = Arc::new(AtomicU32::new(0));
    let decoder_stage = Arc::new(AtomicU8::new(0));
    let export_stage = Arc::new(AtomicU8::new(1));
    let export_frame = Arc::new(AtomicU32::new(0));
    let watchdog_stop = Arc::new(AtomicBool::new(false));
    let watchdog_stop_thread = watchdog_stop.clone();
    let watchdog_export_stage = export_stage.clone();
    let watchdog_export_frame = export_frame.clone();
    let watchdog_decoder_ready = decoder_frames_ready.clone();
    let watchdog_decoder_current = decoder_current_frame.clone();
    let watchdog_decoder_stage = decoder_stage.clone();
    let watchdog_handle = thread::Builder::new()
        .name("microcapture-mp4-watchdog".into())
        .spawn(move || {
            let watchdog_started = Instant::now();
            while !watchdog_stop_thread.load(Ordering::SeqCst) {
                for _ in 0..20 {
                    if watchdog_stop_thread.load(Ordering::SeqCst) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(250));
                }
                if watchdog_stop_thread.load(Ordering::SeqCst) {
                    break;
                }
                let stage = watchdog_export_stage.load(Ordering::SeqCst);
                let stage_label = match stage {
                    1 => "MF setup / attributes",
                    2 => "create Sink Writer",
                    3 => "configure media types",
                    4 => "BeginWriting",
                    5 => "wait decoded frame",
                    6 => "prepare MF sample / copy BGRA",
                    7 => "WriteSample (synchronous MF call)",
                    8 => "Finalize",
                    _ => "unknown",
                };
                let decoder_stage_value = watchdog_decoder_stage.load(Ordering::SeqCst);
                let decoder_stage_label = match decoder_stage_value {
                    1 => "waiting-buffer",
                    2 => "JPEG encode-input decode (WIC)",
                    3 => "channel-send",
                    4 => "finished",
                    _ => "initializing",
                };
                eprintln!(
                    "[microCapture][MP4][WATCHDOG][HEARTBEAT] still running: elapsed={:.1}s; export_stage={} ({}); export_frame={}; decoder_stage={} ({}); decoder_frame={}; frames_ready={}",
                    watchdog_started.elapsed().as_secs_f64(), stage, stage_label,
                    watchdog_export_frame.load(Ordering::SeqCst),
                    decoder_stage_value, decoder_stage_label,
                    watchdog_decoder_current.load(Ordering::SeqCst),
                    watchdog_decoder_ready.load(Ordering::SeqCst),
                );
            }
        })
        .ok();
    if watchdog_handle.is_none() {
        eprintln!("[microCapture][MP4][WATCHDOG][WARN] Не удалось запустить heartbeat watchdog; подробные этапы экспорта всё равно логируются");
    }

    let mut frames_written = 0u32;
    let encode_result = (|| -> Result<(), String> {
        let output_wide: Vec<u16> = output_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let frame_size = ((width as u64) << 32) | height as u64;
        let frame_rate = ((fps as u64) << 32) | 1u64;
        let pixel_aspect = (1u64 << 32) | 1u64;
        let stride = width
            .checked_mul(4)
            .ok_or_else(|| "Ширина кадра слишком велика для Media Foundation".to_string())?;
        // Derive each timestamp from the exact rational frame rate instead of
        // repeatedly adding a truncated duration (e.g. 333333 × 30).
        let frame_buffer_len = (stride as usize)
            .checked_mul(height as usize)
            .ok_or_else(|| "Размер кадра превышает допустимый предел памяти".to_string())?;
        let frame_buffer_len_u32 = u32::try_from(frame_buffer_len)
            .map_err(|_| "Кадр слишком большой для буфера Media Foundation".to_string())?;

        export_stage.store(1, Ordering::SeqCst);
        export_frame.store(0, Ordering::SeqCst);
        let attributes_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] MFCreateAttributes start");
        let mut attributes_option: Option<IMFAttributes> = None;
        unsafe {
            MFCreateAttributes(&mut attributes_option, 6).map_err(|error| {
                format!("Не удалось создать параметры Media Foundation: {error}")
            })?;
        }
        let attributes = attributes_option
            .ok_or_else(|| "Media Foundation не вернула хранилище атрибутов".to_string())?;
        eprintln!(
            "[microCapture][MP4][MF] MFCreateAttributes OK за {:.1}ms",
            attributes_started.elapsed().as_secs_f64() * 1000.0
        );

        // This writer receives CPU-backed RGB32 samples, not D3D11 textures.
        // Keep the D3D11 Device Manager out of this path. Unlike a GPU surface
        // writer with a bounded tracked-sample pool, CPU RGB32 must retain the
        // Sink Writer's normal back-pressure instead of disabling throttling.
        eprintln!(
            "[microCapture][MP4][MF] D3D11 Device Manager ОТКЛЮЧЁН: вход CPU RGB32; hardware transforms=ON"
        );

        unsafe {
            attributes
                .SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)
                .map_err(|error| {
                    format!("Не удалось включить аппаратные преобразования: {error}")
                })?;
            attributes
                .SetUINT32(&MF_LOW_LATENCY, 1)
                .map_err(|error| format!("Не удалось включить режим низкой задержки: {error}"))?;
            // Explicitly keep normal throttling/back-pressure enabled for the
            // CPU path. DISABLE_THROTTLING is only valid for a bounded GPU pool.
            attributes
                .SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 0)
                .map_err(|error| {
                    format!("Не удалось включить штатное ограничение Sink Writer: {error}")
                })?;
            attributes
                .SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)
                .map_err(|error| format!("Не удалось выбрать контейнер MP4: {error}"))?;
        }
        eprintln!("[microCapture][MP4][MF][CONFIG] writer=CPU_RGB32; H/W transforms=ON; LowLatency=ON; DisableThrottling=OFF; back_pressure=ON; Container=MP4");

        export_stage.store(2, Ordering::SeqCst);
        let writer_create_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] MFCreateSinkWriterFromURL start");
        let writer = unsafe {
            MFCreateSinkWriterFromURL(
                PCWSTR(output_wide.as_ptr()),
                None::<&IMFByteStream>,
                Some(&attributes),
            )
        }
        .map_err(|error| format!("Не удалось создать Media Foundation Sink Writer: {error}"))?;
        eprintln!(
            "[microCapture][MP4][MF] Sink Writer создан за {:.1}ms",
            writer_create_started.elapsed().as_secs_f64() * 1000.0
        );

        export_stage.store(3, Ordering::SeqCst);
        let output_type_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] Создание output media type (H.264) start");
        let output_type = unsafe { MFCreateMediaType() }
            .map_err(|error| format!("Не удалось создать выходной тип MP4: {error}"))?;
        unsafe {
            output_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|error| format!("Не удалось задать тип видеопотока: {error}"))?;
            output_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                .map_err(|error| format!("Не удалось выбрать H.264: {error}"))?;
            output_type
                .SetUINT32(&MF_MT_AVG_BITRATE, target_bitrate)
                .map_err(|error| format!("Не удалось задать битрейт H.264: {error}"))?;
            output_type
                .SetUINT32(&MF_MT_MPEG2_PROFILE, 77)
                .map_err(|error| format!("Не удалось задать профиль H.264 Main: {error}"))?;
            output_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|error| format!("Не удалось задать прогрессивную развёртку: {error}"))?;
            output_type
                .SetUINT64(&MF_MT_FRAME_SIZE, frame_size)
                .map_err(|error| format!("Не удалось задать размер выходного видео: {error}"))?;
            output_type
                .SetUINT64(&MF_MT_FRAME_RATE, frame_rate)
                .map_err(|error| format!("Не удалось задать FPS выходного видео: {error}"))?;
            output_type
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pixel_aspect)
                .map_err(|error| format!("Не удалось задать соотношение пикселей: {error}"))?;
        }

        eprintln!(
            "[microCapture][MP4][MF] Output media type настроен за {:.1}ms",
            output_type_started.elapsed().as_secs_f64() * 1000.0
        );
        let input_type_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] Создание input media type (RGB32 CPU) start");
        let input_type = unsafe { MFCreateMediaType() }
            .map_err(|error| format!("Не удалось создать входной тип кадров: {error}"))?;
        unsafe {
            input_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|error| format!("Не удалось задать тип входного потока: {error}"))?;
            input_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)
                .map_err(|error| format!("Не удалось выбрать входной формат RGB32: {error}"))?;
            input_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|error| format!("Не удалось задать входную развёртку: {error}"))?;
            input_type
                .SetUINT64(&MF_MT_FRAME_SIZE, frame_size)
                .map_err(|error| format!("Не удалось задать размер входных кадров: {error}"))?;
            input_type
                .SetUINT64(&MF_MT_FRAME_RATE, frame_rate)
                .map_err(|error| format!("Не удалось задать FPS входных кадров: {error}"))?;
            input_type
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pixel_aspect)
                .map_err(|error| {
                    format!("Не удалось задать соотношение пикселей входных кадров: {error}")
                })?;
            // Positive MF_MT_DEFAULT_STRIDE means top-down RGB rows. The Sink
            // Writer receives BGRA rows in exactly that order below.
            input_type
                .SetUINT32(&MF_MT_DEFAULT_STRIDE, stride)
                .map_err(|error| format!("Не удалось задать stride входных кадров: {error}"))?;
        }

        eprintln!(
            "[microCapture][MP4][MF] Input media type настроен за {:.1}ms",
            input_type_started.elapsed().as_secs_f64() * 1000.0
        );
        let add_stream_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] AddStream start");
        let stream_index = unsafe { writer.AddStream(&output_type) }
            .map_err(|error| format!("Не удалось добавить видеопоток MP4: {error}"))?;
        eprintln!(
            "[microCapture][MP4][MF] AddStream OK за {:.1}ms",
            add_stream_started.elapsed().as_secs_f64() * 1000.0
        );
        let set_input_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] SetInputMediaType start");
        unsafe {
            writer
                .SetInputMediaType(stream_index, &input_type, None::<&IMFAttributes>)
                .map_err(|error| format!("Не удалось настроить входной поток MP4: {error}"))?;
        }
        eprintln!(
            "[microCapture][MP4][MF] SetInputMediaType RGB32 {}x{} OK за {:.1}ms",
            width,
            height,
            set_input_started.elapsed().as_secs_f64() * 1000.0
        );
        export_stage.store(4, Ordering::SeqCst);
        let begin_started = Instant::now();
        eprintln!("[microCapture][MP4][MF] BeginWriting start");
        unsafe { writer.BeginWriting() }
            .map_err(|error| format!("Не удалось начать запись MP4: {error}"))?;
        eprintln!(
            "[microCapture][MP4][MF] BeginWriting OK за {:.1}ms; начинаю передачу {} кадров",
            begin_started.elapsed().as_secs_f64() * 1000.0,
            frame_count
        );

        // Decode the next JPEG while Media Foundation consumes the current
        // sample. A small bounded pool keeps memory predictable (especially
        // for 4K) and overlaps disk I/O / JPEG decode with H.264 encoding.
        let pipeline_depth = if frame_buffer_len >= 32 * 1024 * 1024 {
            2
        } else {
            3
        };
        let (frame_tx, frame_rx) = sync_channel::<Result<(u32, Vec<u8>), String>>(pipeline_depth);
        let (recycle_tx, recycle_rx) = sync_channel::<Vec<u8>>(pipeline_depth);
        let decoder_frames_ready_worker = decoder_frames_ready.clone();
        let decoder_current_frame_worker = decoder_current_frame.clone();
        let decoder_stage_worker = decoder_stage.clone();
        let decoder_log_step = (frame_count / 20).max(1);
        eprintln!("[microCapture][MP4][PIPELINE] Создан ограниченный пул кадров: depth={}, buffer={} MB, timeout=30s", pipeline_depth, frame_buffer_len as f64 / 1024.0 / 1024.0);
        for _ in 0..pipeline_depth {
            recycle_tx
                .send(vec![0u8; frame_buffer_len])
                .map_err(|error| format!("Не удалось подготовить пул кадров экспорта: {error}"))?;
        }

        let decode_directory = directory.to_path_buf();
        let decode_worker = thread::Builder::new()
            .name("microcapture-jpeg-decode".into())
            .spawn(move || -> Result<(), String> {
                use windows::Win32::Graphics::Imaging::{
                    CLSID_WICImagingFactory, IWICImagingFactory,
                };
                use windows::Win32::System::Com::{
                    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER,
                    COINIT_MULTITHREADED,
                };

                let worker_started = Instant::now();
                eprintln!("[microCapture][MP4][ENCODE_INPUT] Поток подготовки encoder input запущен; ожидается {} JPEG", frame_count);
                let com_initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
                    .ok()
                    .is_ok();
                let _com_guard = com_initialized.then_some(WicComApartmentGuard);
                let wic_factory: Option<IWICImagingFactory> = if com_initialized {
                    match unsafe {
                        CoCreateInstance::<_, IWICImagingFactory>(
                            &CLSID_WICImagingFactory,
                            None::<&windows::core::IUnknown>,
                            CLSCTX_INPROC_SERVER,
                        )
                    } {
                        Ok(factory) => {
                            eprintln!("[microCapture][MP4][ENCODE_INPUT] WIC factory создана для JPEG encoder input");
                            Some(factory)
                        }
                        Err(error) => {
                            eprintln!("[microCapture][MP4][ENCODE_INPUT][WARN] WIC недоступен, включён image fallback: {error}");
                            None
                        }
                    }
                } else {
                    eprintln!("[microCapture][MP4][ENCODE_INPUT][WARN] COM не инициализирован для WIC; включён image fallback");
                    None
                };
                let mut wic_active = wic_factory.is_some();
                let mut wic_fallback_logged = false;
                let mut decoded_frames = 0u32;
                let mut total_decode_time = Duration::ZERO;
                let mut max_decode_time = Duration::ZERO;

                for index in 0..frame_count {
                    decoder_stage_worker.store(1, Ordering::SeqCst); // waiting for recycled buffer
                    let mut bgra_top_down = match recycle_rx.recv_timeout(Duration::from_secs(30)) {
                        Ok(buffer) => buffer,
                        Err(RecvTimeoutError::Timeout) => {
                            let message = format!("Таймаут 30s: декодер не получил свободный буфер для кадра {} из {}", index + 1, frame_count);
                            eprintln!("[microCapture][MP4][WATCHDOG] {message}");
                            let _ = frame_tx.send(Err(message.clone()));
                            return Err(message);
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            eprintln!("[microCapture][MP4][ENCODE_INPUT] Канал возврата буферов закрыт на кадре {}", index + 1);
                            return Ok(());
                        }
                    };

                    let frame_path = decode_directory.join(format!("frame_{:06}.jpg", index));
                    decoder_current_frame_worker.store(index + 1, Ordering::SeqCst);
                    let file_size = std::fs::metadata(&frame_path).map(|metadata| metadata.len()).unwrap_or(0);
                    let decode_started = Instant::now();
                    decoder_stage_worker.store(2, Ordering::SeqCst); // WIC/image decode
                    if index == 0 || (index + 1) % decoder_log_step == 0 {
                        eprintln!("[microCapture][MP4][ENCODE_INPUT] Кадр {}/{}: decode start, JPEG={} KB, backend={}", index + 1, frame_count, file_size / 1024, if wic_active { "WIC" } else { "image" });
                    }
                    let decode_result = if wic_active {
                        match load_export_frame_bgra_wic(
                            wic_factory.as_ref().expect("WIC factory checked"),
                            &frame_path, width, height, &mut bgra_top_down,
                        ) {
                            Ok(()) => Ok(()),
                            Err(wic_error) => {
                                wic_active = false;
                                if !wic_fallback_logged {
                                    eprintln!("[microCapture][MP4][ENCODE_INPUT][WARN] WIC decode failed at frame {}: {wic_error}; switching to image fallback", index + 1);
                                    wic_fallback_logged = true;
                                }
                                load_export_frame_bgra_top_down(&frame_path, width, height, &mut bgra_top_down)
                            }
                        }
                    } else {
                        load_export_frame_bgra_top_down(&frame_path, width, height, &mut bgra_top_down)
                    };
                    let frame_decode_elapsed = decode_started.elapsed();
                    total_decode_time += frame_decode_elapsed;
                    max_decode_time = max_decode_time.max(frame_decode_elapsed);
                    decoded_frames += 1;

                    if let Err(error) = decode_result {
                        let message = format!("Декодирование кадра {} из {} завершилось ошибкой: {}", index + 1, frame_count, error);
                        eprintln!("[microCapture][MP4][ERROR][DECODE] {message}");
                        let _ = frame_tx.send(Err(message.clone()));
                        return Err(message);
                    }
                    decoder_stage_worker.store(3, Ordering::SeqCst); // sending decoded frame
                    let send_started = Instant::now();
                    if frame_tx.send(Ok((index, bgra_top_down))).is_err() {
                        eprintln!("[microCapture][MP4][ENCODE_INPUT] Получатель кадров закрыт после кадра {}", index + 1);
                        return Ok(());
                    }
                    decoder_frames_ready_worker.store(index + 1, Ordering::SeqCst);
                    let send_elapsed = send_started.elapsed();
                    if (index + 1) % decoder_log_step == 0 || frame_decode_elapsed > Duration::from_millis(250) || send_elapsed > Duration::from_millis(250) {
                        eprintln!("[microCapture][MP4][ENCODE_INPUT] Кадр {}/{} готов: decode={:.1}ms, send/backpressure={:.1}ms, elapsed={:.1}s", index + 1, frame_count, frame_decode_elapsed.as_secs_f64() * 1000.0, send_elapsed.as_secs_f64() * 1000.0, worker_started.elapsed().as_secs_f64());
                    }
                }

                if decoded_frames > 0 {
                    eprintln!(
                        "[microCapture][MP4][ENCODE_INPUT][DONE] {} кадров за {:.2}s; среднее {:.2}ms/кадр; максимум {:.2}ms; backend: {}",
                        decoded_frames,
                        total_decode_time.as_secs_f64(),
                        total_decode_time.as_secs_f64() * 1000.0 / decoded_frames as f64,
                        max_decode_time.as_secs_f64() * 1000.0,
                        if wic_active { "WIC" } else { "image fallback" },
                    );
                }
                decoder_stage_worker.store(4, Ordering::SeqCst); // finished
                eprintln!("[microCapture][MP4][ENCODE_INPUT] Поток подготовки encoder input завершён за {:.2}s", worker_started.elapsed().as_secs_f64());
                Ok(())
            })
            .map_err(|error| format!("Не удалось запустить предварительную обработку кадров: {error}"))?;

        let frame_loop_result = (|| -> Result<(), String> {
            let progress_step = (frame_count / 100).max(1);
            let diagnostic_step = (frame_count / 20).max(1);
            let mut last_progress = 0u32;
            let mut total_write_sample_time = Duration::ZERO;
            let mut max_write_sample_time = Duration::ZERO;
            let mut total_decoder_wait_time = Duration::ZERO;
            let mut max_decoder_wait_time = Duration::ZERO;
            let mut total_mf_buffer_time = Duration::ZERO;
            let mut max_mf_buffer_time = Duration::ZERO;
            let encode_started = Instant::now();
            eprintln!("[microCapture][MP4][ENCODE] Начинаю WriteSample loop: frames={}, frame_buffer={} MB, queue_depth={}", frame_count, frame_buffer_len as f64 / 1024.0 / 1024.0, pipeline_depth);

            for expected_index in 0..frame_count {
                export_stage.store(5, Ordering::SeqCst);
                export_frame.store(expected_index + 1, Ordering::SeqCst);
                let receive_started = Instant::now();
                let received_frame = match frame_rx.recv_timeout(Duration::from_secs(30)) {
                    Ok(frame) => frame,
                    Err(RecvTimeoutError::Timeout) => {
                        let ready = decoder_frames_ready.load(Ordering::SeqCst);
                        let stage = decoder_stage.load(Ordering::SeqCst);
                        let stage_label = match stage {
                            1 => "waiting-buffer",
                            2 => "WIC-decode",
                            3 => "channel-send",
                            4 => "finished",
                            _ => "initializing",
                        };
                        let current = decoder_current_frame.load(Ordering::SeqCst);
                        let message = format!("Таймаут 30s ожидания кадра {} из {}; декодер подготовил {}; decoder_current_frame={}; decoder_stage={} ({})", expected_index + 1, frame_count, ready, current, stage, stage_label);
                        eprintln!("[microCapture][MP4][WATCHDOG][ERROR] {message}; last progress={}%, elapsed={:.2}s", last_progress, encode_started.elapsed().as_secs_f64());
                        return Err(message);
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        let ready = decoder_frames_ready.load(Ordering::SeqCst);
                        let message = format!(
                            "Поток декодера закрыл канал на кадре {} из {}; подготовлено {}",
                            expected_index + 1,
                            frame_count,
                            ready
                        );
                        eprintln!("[microCapture][MP4][PIPELINE][ERROR] {message}");
                        return Err(message);
                    }
                };
                let decoder_wait = receive_started.elapsed();
                total_decoder_wait_time += decoder_wait;
                max_decoder_wait_time = max_decoder_wait_time.max(decoder_wait);
                let (index, bgra_top_down) = received_frame?;
                if index != expected_index {
                    return Err(format!(
                        "Нарушен порядок кадров MP4: ожидался {}, получен {}",
                        expected_index + 1,
                        index + 1
                    ));
                }

                export_stage.store(6, Ordering::SeqCst);
                let frame_started = Instant::now();
                let log_this_frame =
                    index == 0 || (index + 1) % diagnostic_step == 0 || index + 1 == frame_count;
                if log_this_frame {
                    eprintln!("[microCapture][MP4][FRAME] {}/{} start: decoder_wait={:.1}ms, decoded_ready={}", index + 1, frame_count, decoder_wait.as_secs_f64() * 1000.0, decoder_frames_ready.load(Ordering::SeqCst));
                }
                let mf_buffer_started = Instant::now();
                if log_this_frame {
                    eprintln!(
                        "[microCapture][MP4][FRAME] {}/{} stage=MFCreateMemoryBuffer start",
                        index + 1,
                        frame_count
                    );
                }
                let buffer =
                    unsafe { MFCreateMemoryBuffer(frame_buffer_len_u32) }.map_err(|error| {
                        format!("Не удалось выделить буфер кадра {}: {error}", index + 1)
                    })?;
                let mut locked_data: *mut u8 = ptr::null_mut();
                let mut locked_capacity = 0u32;
                if log_this_frame {
                    eprintln!(
                        "[microCapture][MP4][FRAME] {}/{} stage=Buffer.Lock start",
                        index + 1,
                        frame_count
                    );
                }
                unsafe {
                    buffer
                        .Lock(&mut locked_data, Some(&mut locked_capacity), None)
                        .map_err(|error| {
                            format!(
                                "Не удалось заблокировать буфер кадра {}: {error}",
                                index + 1
                            )
                        })?;
                }
                if locked_data.is_null()
                    || bgra_top_down.len() != frame_buffer_len
                    || bgra_top_down.len() > locked_capacity as usize
                {
                    let _ = unsafe { buffer.Unlock() };
                    return Err(format!(
                        "Media Foundation вернула некорректный буфер кадра {}",
                        index + 1
                    ));
                }
                if log_this_frame {
                    eprintln!(
                        "[microCapture][MP4][FRAME] {}/{} stage=Copy BGRA start ({} bytes)",
                        index + 1,
                        frame_count,
                        bgra_top_down.len()
                    );
                }
                unsafe {
                    ptr::copy_nonoverlapping(
                        // SAFETY: Lock succeeded, the pointer is non-null and
                        // its capacity covers the exact initialized frame.
                        // The Vec and MF allocation do not overlap.
                        bgra_top_down.as_ptr(),
                        locked_data,
                        bgra_top_down.len(),
                    );
                }
                let set_length_result = unsafe { buffer.SetCurrentLength(frame_buffer_len_u32) };
                let unlock_result = unsafe { buffer.Unlock() };
                set_length_result.map_err(|error| {
                    format!(
                        "Не удалось зафиксировать размер кадра {}: {error}",
                        index + 1
                    )
                })?;
                unlock_result.map_err(|error| {
                    format!("Не удалось освободить буфер кадра {}: {error}", index + 1)
                })?;

                if log_this_frame {
                    eprintln!(
                        "[microCapture][MP4][FRAME] {}/{} stage=MFCreateSample start",
                        index + 1,
                        frame_count
                    );
                }
                let sample = unsafe { MFCreateSample() }.map_err(|error| {
                    format!("Не удалось создать sample кадра {}: {error}", index + 1)
                })?;
                let fps_i64 = i64::from(fps);
                let timestamp = (i64::from(index) * 10_000_000i64) / fps_i64;
                let next_timestamp = (i64::from(index + 1) * 10_000_000i64) / fps_i64;
                let sample_duration = next_timestamp - timestamp;
                let mf_buffer_elapsed = mf_buffer_started.elapsed();
                total_mf_buffer_time += mf_buffer_elapsed;
                max_mf_buffer_time = max_mf_buffer_time.max(mf_buffer_elapsed);
                export_stage.store(7, Ordering::SeqCst);
                let write_started = Instant::now();
                if log_this_frame {
                    eprintln!(
                        "[microCapture][MP4][FRAME] {}/{} WriteSample start; timestamp={:.3}s",
                        index + 1,
                        frame_count,
                        timestamp as f64 / 10_000_000.0
                    );
                }
                unsafe {
                    sample.AddBuffer(&buffer).map_err(|error| {
                        format!("Не удалось добавить данные кадра {}: {error}", index + 1)
                    })?;
                    sample.SetSampleTime(timestamp).map_err(|error| {
                        format!("Не удалось задать время кадра {}: {error}", index + 1)
                    })?;
                    sample.SetSampleDuration(sample_duration).map_err(|error| {
                        format!(
                            "Не удалось задать длительность кадра {}: {error}",
                            index + 1
                        )
                    })?;
                    if let Err(error) = writer.WriteSample(stream_index, &sample) {
                        let write_elapsed = write_started.elapsed();
                        eprintln!("[microCapture][MP4][ERROR][WriteSample] frame={}/{} timestamp={:.3}s call_time={:.1}ms HRESULT={}", index + 1, frame_count, timestamp as f64 / 10_000_000.0, write_elapsed.as_secs_f64() * 1000.0, error);
                        return Err(format!(
                            "Media Foundation не приняла кадр {} из {} (timestamp {:.3}s): {error}",
                            index + 1,
                            frame_count,
                            timestamp as f64 / 10_000_000.0
                        ));
                    }
                }
                let write_elapsed = write_started.elapsed();
                total_write_sample_time += write_elapsed;
                max_write_sample_time = max_write_sample_time.max(write_elapsed);
                frames_written = index + 1;
                if log_this_frame
                    || write_elapsed > Duration::from_millis(250)
                    || mf_buffer_elapsed > Duration::from_millis(250)
                {
                    eprintln!("[microCapture][MP4][FRAME] {}/{} done: MF buffer/copy={:.1}ms; WriteSample={:.1}ms; frame_total={:.1}ms; elapsed={:.2}s", index + 1, frame_count, mf_buffer_elapsed.as_secs_f64() * 1000.0, write_elapsed.as_secs_f64() * 1000.0, frame_started.elapsed().as_secs_f64() * 1000.0, encode_started.elapsed().as_secs_f64());
                }

                // The JPEG has already been copied into the Media Foundation
                // buffer, so its CPU-side BGRA vector can safely return to the
                // decoder pool while the encoder processes the sample.
                // The producer may have already queued ALL remaining frames
                // and dropped recycle_rx. A disconnected recycling channel is
                // normal completion, even before we consume the final frame.
                // Decode errors still arrive through frame_rx / decode_result.
                if index + 1 < frame_count {
                    let _ = recycle_tx.send(bgra_top_down);
                }

                if (index + 1) % progress_step == 0 || index + 1 == frame_count {
                    let percent = (((index + 1) as u64 * 95) / frame_count as u64) as u32;
                    if percent > last_progress {
                        let _ = progress_app.emit("microcapture-mp4-encode-progress", percent);
                        last_progress = percent;
                    }
                }
            }

            eprintln!(
                "[microCapture][MP4][ENCODE][DONE] frames={}/{}; elapsed={:.2}s; decoder_wait_total={:.2}s (max {:.1}ms); MF_buffer_copy_total={:.2}s (max {:.1}ms); WriteSample_total={:.2}s (max {:.1}ms)",
                frames_written, frame_count, encode_started.elapsed().as_secs_f64(),
                total_decoder_wait_time.as_secs_f64(), max_decoder_wait_time.as_secs_f64() * 1000.0,
                total_mf_buffer_time.as_secs_f64(), max_mf_buffer_time.as_secs_f64() * 1000.0,
                total_write_sample_time.as_secs_f64(), max_write_sample_time.as_secs_f64() * 1000.0
            );
            Ok(())
        })();

        // Closing both channels guarantees the producer cannot remain blocked
        // if the writer fails; join it before finalizing or returning an error.
        drop(frame_rx);
        drop(recycle_tx);
        eprintln!("[microCapture][MP4][PIPELINE] Основной цикл кадров завершился; закрываю каналы и ожидаю WIC encoder-input thread");
        let join_started = Instant::now();
        let decode_result = if frame_loop_result.is_ok() {
            decode_worker.join().map_err(|_| {
                "Поток WIC/JPEG-декодера выходных кадров завершился аварийно (panic)".to_string()
            })?
        } else {
            // A decoder can be stuck inside a driver/WIC call. Do not let a
            // failed export hang the editor forever while joining that thread.
            let worker = decode_worker;
            while !worker.is_finished() && join_started.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(20));
            }
            if worker.is_finished() {
                worker.join().map_err(|_| {
                    "Поток WIC/JPEG-декодера выходных кадров завершился аварийно (panic)"
                        .to_string()
                })?
            } else {
                eprintln!("[microCapture][MP4][WATCHDOG][WARN] WIC decoder не завершился за 2s после отмены; отсоединяю поток, чтобы не блокировать редактор");
                drop(worker);
                Ok(())
            }
        };
        eprintln!(
            "[microCapture][MP4][PIPELINE] WIC encoder-input thread завершён/отсоединён за {:.1}ms",
            join_started.elapsed().as_secs_f64() * 1000.0
        );
        frame_loop_result?;
        decode_result?;

        export_stage.store(8, Ordering::SeqCst);
        eprintln!("[microCapture][MP4][MF] Все кадры переданы; Finalize start");
        let _ = progress_app.emit("microcapture-mp4-encode-progress", 96u32);
        let finalize_started = Instant::now();
        let finalize_result = unsafe { writer.Finalize() };
        eprintln!(
            "[microCapture][MP4][MF] Finalize завершился за {:.2}s; status={}",
            finalize_started.elapsed().as_secs_f64(),
            if finalize_result.is_ok() {
                "OK"
            } else {
                "ERROR"
            }
        );
        finalize_result.map_err(|error| {
            format!("Не удалось финализировать MP4 через Media Foundation: {error}")
        })?;
        let metadata = std::fs::metadata(output_path)
            .map_err(|error| format!("Media Foundation не создала MP4: {error}"))?;
        if metadata.len() < 1024 {
            return Err("Media Foundation создала пустой или повреждённый MP4".into());
        }
        let _ = progress_app.emit("microcapture-mp4-encode-progress", 99u32);
        Ok(())
    })();

    watchdog_stop.store(true, Ordering::SeqCst);
    if let Some(handle) = watchdog_handle {
        let watchdog_join_started = Instant::now();
        if handle.join().is_err() {
            eprintln!("[microCapture][MP4][WATCHDOG][WARN] Heartbeat thread завершился с panic");
        }
        eprintln!(
            "[microCapture][MP4][WATCHDOG] Heartbeat thread остановлен за {:.1}ms",
            watchdog_join_started.elapsed().as_secs_f64() * 1000.0
        );
    }

    let result = encode_result.map_err(|message| SinkWriterExportError {
        frames_written,
        message,
    });
    let _ = unsafe { MFShutdown() };
    unsafe {
        CoUninitialize();
    }
    result
}

#[cfg(target_os = "windows")]
fn encode_mp4_with_legacy_video_encoder(
    directory: &std::path::Path,
    output_path: &std::path::Path,
    progress_app: &AppHandle,
    options: Mp4Encoding,
) -> Result<(), String> {
    let Mp4Encoding {
        width,
        height,
        fps,
        frame_count,
        target_bitrate,
    } = options;
    use windows_capture::encoder::{
        AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
        VideoSettingsSubType,
    };

    let output_string = output_path.to_string_lossy().into_owned();
    let video_settings = VideoSettingsBuilder::new(width, height)
        .sub_type(VideoSettingsSubType::H264)
        .bitrate(target_bitrate)
        .frame_rate(fps);
    let mut encoder = VideoEncoder::new(
        video_settings,
        AudioSettingsBuilder::default().disabled(true),
        ContainerSettingsBuilder::default(),
        &output_string,
    )
    .map_err(|error| format!("Не удалось запустить резервный кодировщик MP4: {error}"))?;

    let frame_buffer_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "Размер кадра превышает допустимый предел памяти".to_string())?;
    let mut bgra_bottom_up = vec![0u8; frame_buffer_len];
    let progress_step = (frame_count / 100).max(1);
    let mut last_progress = 0u32;
    for index in 0..frame_count {
        let frame_path = directory.join(format!("frame_{:06}.jpg", index));
        load_export_frame_bgra_bottom_up(&frame_path, width, height, &mut bgra_bottom_up)?;
        let timestamp_100ns = (index as u64 * 10_000_000 / fps as u64) as i64;
        encoder
            .send_frame_buffer(&bgra_bottom_up, timestamp_100ns)
            .map_err(|error| {
                format!(
                    "Резервный кодировщик не обработал кадр {}: {error}",
                    index + 1
                )
            })?;

        if (index + 1) % progress_step == 0 || index + 1 == frame_count {
            let percent = (((index + 1) as u64 * 95) / frame_count as u64) as u32;
            if percent > last_progress {
                let _ = progress_app.emit("microcapture-mp4-encode-progress", percent);
                last_progress = percent;
            }
        }
    }
    let _ = progress_app.emit("microcapture-mp4-encode-progress", 96u32);
    encoder
        .finish()
        .map_err(|error| format!("Не удалось завершить резервное кодирование MP4: {error}"))?;
    let metadata = std::fs::metadata(output_path)
        .map_err(|error| format!("Резервный кодировщик не создал MP4: {error}"))?;
    if metadata.len() < 1024 {
        return Err("Резервный кодировщик создал пустой или повреждённый MP4".into());
    }
    let _ = progress_app.emit("microcapture-mp4-encode-progress", 99u32);
    Ok(())
}

#[tauri::command]
pub async fn finish_mp4_export(
    app: AppHandle,
    options: crate::ipc_scope::FlatArgs<Mp4Export>,
) -> Result<(), String> {
    let Mp4Export {
        session_id,
        output_path,
        width,
        height,
        fps,
        frame_count,
        quality_preset,
    } = options.0;
    // Цель сохранения должна быть каталогом приложения или выбором пользователя.
    let output_path = crate::path_scope::ensure_allowed(&app, &output_path)?;
    let directory = export_session_path(&app, &session_id)?;
    if !directory.is_dir() {
        eprintln!(
            "[microCapture][MP4][PREFLIGHT][ERROR] Временная сессия не найдена: {}",
            session_id
        );
        return Err("Временная сессия экспорта не найдена".into());
    }
    if width < 2
        || height < 2
        || !width.is_multiple_of(2)
        || !height.is_multiple_of(2)
        || !(1..=60).contains(&fps)
        || frame_count == 0
        || frame_count > 100_000
    {
        eprintln!("[microCapture][MP4][PREFLIGHT][ERROR] Некорректные параметры: {}x{} @ {} FPS, frames={}", width, height, fps, frame_count);
        return Err("Некорректные параметры MP4-экспорта".into());
    }

    #[cfg(target_os = "windows")]
    {
        // Native fallback keeps preset-aligned base rates. If FFmpeg is
        // available, its final x264 CRF pass applies the requested profile.
        // Base rates are calibrated for 1280×720 @ 30 FPS.
        let base_bitrate =
            match quality_preset.as_str() {
                "low" => 3_000_000u64,
                "medium" => 6_000_000u64,
                "high" => 11_000_000u64,
                _ => return Err(
                    "Неизвестный пресет качества MP4. Выбери низкое, среднее или высокое качество."
                        .into(),
                ),
            };
        let reference_pixels = (1280u64 * 720u64) as f64;
        let actual_pixels = (width as f64) * (height as f64);
        let resolution_scale = (actual_pixels / reference_pixels).sqrt();
        let fps_scale = ((fps as f64) / 30.0).sqrt();
        let target_bitrate = (base_bitrate as f64 * resolution_scale * fps_scale)
            .round()
            .clamp(1_500_000.0, 40_000_000.0) as u32;
        let progress_app = app.clone();
        // Keep a separate handle for cleanup after the blocking closure has
        // taken ownership of the export directory.
        let cleanup_directory = directory.clone();
        let preflight_started = Instant::now();
        let mut total_jpeg_bytes = 0u64;
        let mut missing_frames = Vec::new();
        for index in 0..frame_count {
            let path = directory.join(format!("frame_{:06}.jpg", index));
            match std::fs::metadata(&path) {
                Ok(metadata) => total_jpeg_bytes = total_jpeg_bytes.saturating_add(metadata.len()),
                Err(_) => missing_frames.push(index + 1),
            }
        }
        if !missing_frames.is_empty() {
            let preview = missing_frames
                .iter()
                .take(10)
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let message = format!(
                "Не хватает {} временных кадров из {}; первые отсутствующие: {}",
                missing_frames.len(),
                frame_count,
                preview
            );
            eprintln!("[microCapture][MP4][PREFLIGHT][ERROR] {message}");
            let _ = std::fs::remove_dir_all(&cleanup_directory);
            return Err(message);
        }
        eprintln!(
            "[microCapture][MP4][PREFLIGHT] session={} frames={} resolution={}x{} fps={} duration={:.2}s preset={} target_bitrate={}Mbps jpeg_total={:.2}MB validation={:.1}ms output_name={}",
            session_id, frame_count, width, height, fps, frame_count as f64 / fps as f64,
            quality_preset, target_bitrate as f64 / 1_000_000.0,
            total_jpeg_bytes as f64 / 1024.0 / 1024.0,
            preflight_started.elapsed().as_secs_f64() * 1000.0,
            output_path.file_name().and_then(|name| name.to_str()).unwrap_or("<unknown>")
        );
        let result = tauri::async_runtime::spawn_blocking(move || {
            let target = output_path;
            let parent = target.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or_else(|| std::path::Path::new("."));
            std::fs::create_dir_all(parent).map_err(|error| format!("Не удалось создать папку сохранения: {error}"))?;
            let temp_target = parent.join(format!(".microcapture-{}.tmp.mp4", session_id));
            let _ = std::fs::remove_file(&temp_target);

            // First try the native Windows Media Foundation Sink Writer.
            // This is the CPU RGB32 input path: hardware transforms and low
            // latency are requested, while normal Sink Writer back-pressure
            // remains enabled. Keep the legacy encoder as a safe fallback.
            eprintln!("[microCapture][MP4][ROUTE] Запускаю Media Foundation Sink Writer; fallback разрешён только до первого успешно переданного кадра");
            let native_thread = std::thread::Builder::new()
                .name("microcapture-mf-export".into())
                .spawn({
                    let directory = directory.clone();
                    let temp_target = temp_target.clone();
                    let progress_app = progress_app.clone();
                    move || encode_mp4_with_media_foundation_sink_writer(
                        &directory, &temp_target, &progress_app, Mp4Encoding { width, height, fps, frame_count, target_bitrate },
                    )
                });

            let native_result: Result<(), SinkWriterExportError> = match native_thread {
                Ok(handle) => handle.join().unwrap_or_else(|_| Err(SinkWriterExportError {
                    frames_written: 0,
                    message: "Поток Media Foundation завершился аварийно (panic)".into(),
                })),
                Err(error) => Err(SinkWriterExportError {
                    frames_written: 0,
                    message: format!("Не удалось создать поток Media Foundation: {error}"),
                }),
            };

            let encoder_label = match native_result {
                Ok(()) => "Media Foundation Sink Writer",
                Err(failure) if failure.frames_written > 0 => {
                    eprintln!(
                        "[microCapture][MP4][FATAL] Sink Writer остановился после {}/{} кадров. Полный fallback с нуля НЕ запускаю, чтобы не терять время и не сбрасывать прогресс. Причина: {}",
                        failure.frames_written, frame_count, failure.message
                    );
                    let _ = std::fs::remove_file(&temp_target);
                    return Err(format!(
                        "Media Foundation остановилась после кадра {} из {}. Автоматический повтор экспорта отключён, чтобы не начинать всё заново. Этап/ошибка: {}",
                        failure.frames_written, frame_count, failure.message
                    ));
                }
                Err(failure) => {
                    eprintln!("[microCapture][MP4][FALLBACK] Sink Writer не начал передачу кадров; запускаю резервный кодировщик с 0%: {}", failure.message);
                    let _ = std::fs::remove_file(&temp_target);
                    encode_mp4_with_legacy_video_encoder(
                        &directory, &temp_target, &progress_app, Mp4Encoding { width, height, fps, frame_count, target_bitrate },
                    ).map_err(|fallback_error| format!(
                        "Media Foundation не смогла начать экспорт ({}). Резервный кодировщик тоже завершился ошибкой: {fallback_error}", failure.message
                    ))?;
                    "windows-capture fallback"
                }
            };

            let metadata = std::fs::metadata(&temp_target)
                .map_err(|error| format!("MP4-файл не создан ({encoder_label}): {error}"))?;
            eprintln!("[microCapture][MP4][VERIFY] Временный MP4 создан: size={:.2} MB; encoder={encoder_label}", metadata.len() as f64 / 1024.0 / 1024.0);
            if metadata.len() < 1024 {
                let _ = std::fs::remove_file(&temp_target);
                return Err(format!("Созданный MP4 пуст или повреждён ({encoder_label})"));
            }

            // Never touch an existing destination until the new MP4 has been
            // encoded and verified. Existing files are replaced directly,
            // without backup copies (user preference: no .backup files).
            if let Err(error) = crate::file_publish::replace(&temp_target, &target) {
                let _ = std::fs::remove_file(&temp_target);
                return Err(format!("Не удалось сохранить готовый MP4: {error}"));
            }
            let _ = progress_app.emit("microcapture-mp4-encode-progress", 100u32);
            let _ = std::fs::remove_dir_all(&directory);
            eprintln!("[microCapture][MP4][DONE] Экспорт завершён через {encoder_label}; output={}; size={:.2} MB", target.display(), metadata.len() as f64 / 1024.0 / 1024.0);
            Ok::<(), String>(())
        }).await.map_err(|error| format!("Ошибка потока экспорта MP4: {error}"))?;
        if result.is_err() {
            let _ = std::fs::remove_dir_all(&cleanup_directory);
        }
        result
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (
            app,
            output_path,
            width,
            height,
            fps,
            frame_count,
            quality_preset,
        );
        Err("Экспорт MP4 пока поддерживается только в Windows".into())
    }
}

#[tauri::command]
pub fn discard_export_session(app: AppHandle, session_id: String) -> Result<(), String> {
    let directory = export_session_path(&app, &session_id)?;
    if directory.exists() {
        std::fs::remove_dir_all(directory)
            .map_err(|error| format!("Не удалось удалить временные кадры: {error}"))?;
    }
    Ok(())
}

fn copy_gif_bytes_to_clipboard(
    app: AppHandle,
    window: tauri::WebviewWindow,
    bytes: &[u8],
) -> Result<(), String> {
    if bytes.len() < 14
        || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
        || bytes.last() != Some(&0x3b)
    {
        return Err("Файл GIF повреждён или не завершён".into());
    }

    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::HasWindowHandle;
        use raw_window_handle::RawWindowHandle;
        use std::mem::size_of;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::null_mut;
        use windows_sys::Win32::Foundation::GlobalFree;
        use windows_sys::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW,
            SetClipboardData,
        };
        use windows_sys::Win32::System::Memory::{
            GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
        };

        #[repr(C)]
        struct DropFiles {
            p_files: u32,
            point_x: i32,
            point_y: i32,
            non_client_area: i32,
            wide_names: i32,
        }

        fn set_clipboard_bytes(format: u32, source: &[u8]) -> Result<(), String> {
            let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, source.len()) };
            if memory.is_null() {
                return Err("Не удалось выделить память для GIF в буфере обмена".into());
            }
            let pointer = unsafe { GlobalLock(memory) };
            if pointer.is_null() {
                unsafe {
                    GlobalFree(memory);
                }
                return Err("Не удалось подготовить данные GIF для буфера обмена".into());
            }
            unsafe {
                std::ptr::copy_nonoverlapping(source.as_ptr(), pointer.cast::<u8>(), source.len());
                GlobalUnlock(memory);
            }
            if unsafe { SetClipboardData(format, memory) }.is_null() {
                unsafe {
                    GlobalFree(memory);
                }
                return Err("Windows не удалось добавить GIF в буфер обмена".into());
            }
            // Ownership of the movable global memory is transferred to Windows.
            Ok(())
        }

        let hwnd = match window
            .window_handle()
            .map_err(|error| format!("Не удалось получить окно microCapture: {error}"))?
            .as_raw()
        {
            RawWindowHandle::Win32(handle) => handle.hwnd.get() as *mut std::ffi::c_void,
            _ => null_mut(),
        };
        if hwnd.is_null() {
            return Err("Не удалось получить дескриптор окна Windows для буфера обмена".into());
        }

        let clipboard_dir = export_root(&app)?.join("clipboard");
        std::fs::create_dir_all(&clipboard_dir)
            .map_err(|error| format!("Не удалось создать временную папку GIF: {error}"))?;
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let gif_path =
            clipboard_dir.join(format!("microcapture-{}-{}.gif", stamp, std::process::id()));
        std::fs::write(&gif_path, bytes)
            .map_err(|error| format!("Не удалось подготовить GIF-файл: {error}"))?;

        let mut opened = false;
        for attempt in 0..6 {
            if unsafe { OpenClipboard(hwnd) } != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(15 * (attempt + 1)));
        }
        if !opened {
            let _ = std::fs::remove_file(&gif_path);
            return Err("Буфер обмена занят другим приложением. Повтори копирование.".into());
        }

        let result = unsafe {
            let format_name: Vec<u16> = "GIF".encode_utf16().chain(std::iter::once(0)).collect();
            let gif_format = RegisterClipboardFormatW(format_name.as_ptr());
            if gif_format == 0 {
                Err("Windows не удалось зарегистрировать формат GIF".to_string())
            } else if EmptyClipboard() == 0 {
                Err("Не удалось очистить буфер обмена".to_string())
            } else {
                let gif_result = set_clipboard_bytes(gif_format, bytes);
                let mut file_path: Vec<u16> = gif_path.as_os_str().encode_wide().collect();
                file_path.push(0);
                file_path.push(0);
                let header = DropFiles {
                    p_files: size_of::<DropFiles>() as u32,
                    point_x: 0,
                    point_y: 0,
                    non_client_area: 0,
                    wide_names: 1,
                };
                let mut drop_data =
                    Vec::with_capacity(size_of::<DropFiles>() + file_path.len() * size_of::<u16>());
                let header_bytes = std::slice::from_raw_parts(
                    (&header as *const DropFiles).cast::<u8>(),
                    size_of::<DropFiles>(),
                );
                drop_data.extend_from_slice(header_bytes);
                let path_bytes = std::slice::from_raw_parts(
                    file_path.as_ptr().cast::<u8>(),
                    file_path.len() * size_of::<u16>(),
                );
                drop_data.extend_from_slice(path_bytes);
                let drop_result = set_clipboard_bytes(15, &drop_data); // CF_HDROP
                match (gif_result, drop_result) {
                    (Ok(()), _) | (_, Ok(())) => Ok(()),
                    (Err(gif_error), Err(file_error)) => Err(format!(
                        "{gif_error}. Не удалось добавить GIF-файл: {file_error}"
                    )),
                }
            }
        };
        unsafe {
            CloseClipboard();
        }

        if result.is_ok() {
            if let Ok(entries) = std::fs::read_dir(&clipboard_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path != gif_path
                        && path
                            .extension()
                            .is_some_and(|extension| extension.eq_ignore_ascii_case("gif"))
                    {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
        } else {
            let _ = std::fs::remove_file(&gif_path);
        }
        result
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, window, bytes);
        Err("Копирование GIF в буфер обмена пока поддерживается только в Windows".into())
    }
}

/// Read GIF frame timing without decoding pixel payloads. GIF stores delays in 10 ms units,
/// so this verifies the actual cadence instead of echoing the requested input FPS.
fn inspect_gif_timing(path: &std::path::Path) -> Result<(u32, u64, u16, u16, u32, u32), String> {
    use std::fs::File;

    let file = File::open(path)
        .map_err(|error| format!("Не удалось открыть GIF для проверки тайминга: {error}"))?;
    let mut options = gif::DecodeOptions::new();
    options.skip_frame_decoding(true);
    let mut decoder = options
        .read_info(file)
        .map_err(|error| format!("Не удалось прочитать GIF для проверки тайминга: {error}"))?;

    let mut frame_count = 0u32;
    let mut total_delay_cs = 0u64;
    let mut min_delay_cs = u16::MAX;
    let mut max_delay_cs = 0u16;
    let mut delay_3cs = 0u32;
    let mut delay_4cs = 0u32;
    while let Some(frame) = decoder
        .read_next_frame()
        .map_err(|error| format!("Ошибка чтения тайминга GIF: {error}"))?
    {
        frame_count = frame_count.saturating_add(1);
        total_delay_cs = total_delay_cs.saturating_add(frame.delay as u64);
        min_delay_cs = min_delay_cs.min(frame.delay);
        max_delay_cs = max_delay_cs.max(frame.delay);
        if frame.delay == 3 {
            delay_3cs = delay_3cs.saturating_add(1);
        }
        if frame.delay == 4 {
            delay_4cs = delay_4cs.saturating_add(1);
        }
    }
    if frame_count == 0 {
        return Err("В GIF не обнаружено ни одного кадра".into());
    }
    Ok((
        frame_count,
        total_delay_cs.saturating_mul(10),
        min_delay_cs,
        max_delay_cs,
        delay_3cs,
        delay_4cs,
    ))
}

/// Final GIF exporter: full-stream palette and Sierra2_4A dithering,
/// matching the tested ShareX-style FFmpeg profile.
#[tauri::command]
pub async fn finish_gif_export_with_ffmpeg(
    app: AppHandle,
    window: tauri::WebviewWindow,
    session_id: String,
    frame_count: u32,
    fps: f64,
    width: u32,
    height: u32,
) -> Result<serde_json::Value, String> {
    if !(1..=100_000).contains(&frame_count)
        || !fps.is_finite()
        || !(1.0..=60.0).contains(&fps)
        || width < 2
        || height < 2
        || width > 65_535
        || height > 65_535
    {
        return Err("Некорректные параметры GIF-экспорта через FFmpeg".into());
    }

    let app_for_encode = app.clone();
    let cleanup_directory = export_session_path(&app, &session_id)?;
    let session_for_encode = session_id.clone();
    let (bytes, output_bytes, elapsed_ms, input_bytes, timing_stats) = tauri::async_runtime::spawn_blocking(move || {
        use std::process::Command;
        let started_at = Instant::now();
        let directory = export_session_path(&app_for_encode, &session_for_encode)?;
        if !directory.is_dir() {
            return Err("Временная сессия GIF не найдена".to_string());
        }

        let mut input_bytes = 0u64;
        for index in 0..frame_count {
            let frame_path = directory.join(format!("frame_{index:06}.png"));
            let metadata = std::fs::metadata(&frame_path)
                .map_err(|_| format!("Не найден PNG-кадр GIF {} из {}", index + 1, frame_count))?;
            if !metadata.is_file() || metadata.len() < 24 || metadata.len() > 32 * 1024 * 1024 {
                return Err(format!("PNG-кадр GIF {} имеет некорректный размер", index + 1));
            }
            input_bytes = input_bytes.saturating_add(metadata.len());
        }

        let Some(ffmpeg) = resolve_ffmpeg_executable(&app_for_encode) else {
            return Err("FFmpeg не найден. Проверь встроенный бинарник FFmpeg в установке microThings.".into());
        };
        if !ffmpeg_has_gif_palette_filters(&ffmpeg) {
            return Err("Эта сборка FFmpeg не содержит фильтры palettegen и paletteuse.".into());
        }

        let frame_pattern = directory.join("frame_%06d.png");
        let gif_path = directory.join("animation.gif");
        let fps_text = format!("{fps:.6}");
        eprintln!(
            "[microCapture][GIF][FFMPEG][START] profile=sharex_palette_full_sierra2_4a; frames={frame_count}; fps={fps_text}; size={width}x{height}; input_png_bytes={input_bytes}; executable={}",
            ffmpeg.display()
        );

        let gif_result = Command::new(&ffmpeg)
            .arg("-hide_banner")
            .arg("-loglevel").arg("error")
            .arg("-nostdin")
            .arg("-y")
            .arg("-framerate").arg(&fps_text)
            .arg("-start_number").arg("0")
            .arg("-i").arg(&frame_pattern)
            .arg("-filter_complex")
            .arg("[0:v]split[palette_src][gif_src];[palette_src]palettegen=max_colors=256:stats_mode=full:reserve_transparent=1[palette];[gif_src][palette]paletteuse=dither=sierra2_4a[gif]")
            .arg("-map").arg("[gif]")
            .arg("-an")
            .arg("-loop").arg("0")
            .arg("-fps_mode").arg("passthrough")
            .arg("-gifflags").arg("+offsetting+transdiff")
            .arg(&gif_path)
            .output()
            .map_err(|error| format!("Не удалось запустить FFmpeg для GIF-кодирования: {error}"))?;
        if !gif_result.status.success() {
            let detail = String::from_utf8_lossy(&gif_result.stderr);
            let detail: String = detail.chars().rev().take(2_000).collect::<String>().chars().rev().collect();
            let _ = std::fs::remove_file(&gif_path);
            return Err(format!("FFmpeg не смог закодировать GIF: {}", detail.trim()));
        }

        let gif_metadata = std::fs::metadata(&gif_path)
            .map_err(|error| format!("FFmpeg не создал итоговый GIF: {error}"))?;
        if gif_metadata.len() < 14 || gif_metadata.len() > 512 * 1024 * 1024 {
            let _ = std::fs::remove_file(&gif_path);
            return Err("Размер итогового GIF выходит за допустимые пределы".into());
        }
        let bytes = std::fs::read(&gif_path)
            .map_err(|error| format!("Не удалось прочитать итоговый GIF: {error}"))?;
        if !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) || bytes.last() != Some(&0x3b) {
            let _ = std::fs::remove_file(&gif_path);
            return Err("FFmpeg создал повреждённый или незавершённый GIF".into());
        }
        let timing_stats = inspect_gif_timing(&gif_path)?;
        let elapsed_ms = started_at.elapsed().as_millis() as u64;
        Ok::<_, String>((bytes, gif_metadata.len(), elapsed_ms, input_bytes, timing_stats))
    })
    .await
    .map_err(|error| format!("Ошибка фоновой задачи GIF/FFmpeg: {error}"))??;

    copy_gif_bytes_to_clipboard(app, window, &bytes)?;
    std::fs::remove_dir_all(&cleanup_directory).map_err(|error| {
        format!("GIF скопирован, но не удалось удалить временные кадры: {error}")
    })?;
    let (decoded_frames, gif_duration_ms, delay_min_cs, delay_max_cs, delay_3cs, delay_4cs) =
        timing_stats;
    eprintln!("[microCapture][GIF][TIMING] decoded_frames={decoded_frames}; gif_duration_ms={gif_duration_ms}; delay_min_cs={delay_min_cs}; delay_max_cs={delay_max_cs}; delay_3cs={delay_3cs}; delay_4cs={delay_4cs}");
    eprintln!("[microCapture][GIF][EXPORT][DONE] encoder=ffmpeg_palette_full_sierra2_4a; frames={frame_count}; fps={fps:.3}; size={width}x{height}; input_png_bytes={input_bytes}; bytes={output_bytes}; encode_ms={elapsed_ms}; clipboard=true");
    Ok(serde_json::json!({
        "available": true,
        "outputBytes": output_bytes,
        "inputPngBytes": input_bytes,
        "encodeElapsedMs": elapsed_ms,
        "frameCount": frame_count,
        "fps": fps,
        "width": width,
        "height": height,
        "decodedFrameCount": decoded_frames,
        "gifDurationMs": gif_duration_ms,
        "delayMinCs": delay_min_cs,
        "delayMaxCs": delay_max_cs,
        "delay3CsCount": delay_3cs,
        "delay4CsCount": delay_4cs,
        "encoder": "ffmpeg_palette_full_sierra2_4a"
    }))
}

/// Resolve the app-bundled FFmpeg first, then developer overrides and PATH.
/// The installer places `bin/ffmpeg.exe` under Tauri's resource directory.
fn resolve_ffmpeg_executable(app: &AppHandle) -> Option<PathBuf> {
    use std::process::{Command, Stdio};

    // Prefer the exact binary shipped with the app so user machines do not
    // depend on a separately installed FFmpeg or a modified system PATH.
    let mut bundled_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        bundled_candidates.push(resource_dir.join("bin").join("ffmpeg.exe"));
        bundled_candidates.push(resource_dir.join("ffmpeg").join("ffmpeg.exe"));
        bundled_candidates.push(resource_dir.join("ffmpeg.exe"));
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            bundled_candidates.push(parent.join("bin").join("ffmpeg.exe"));
            bundled_candidates.push(parent.join("ffmpeg").join("ffmpeg.exe"));
        }
    }
    if let Some(path) = bundled_candidates.into_iter().find(|path| path.is_file()) {
        eprintln!(
            "[microCapture][MP4][FFMPEG][RESOLVE] source=bundled_resource; executable={}",
            path.display()
        );
        return Some(path);
    }

    // Explicit override is a fallback for maintainers when no bundled resource exists.
    if let Some(explicit_path) = std::env::var_os("MICROTHINGS_FFMPEG_PATH") {
        let path = PathBuf::from(explicit_path);
        if path.is_file() {
            eprintln!(
                "[microCapture][MP4][FFMPEG][RESOLVE] source=MICROTHINGS_FFMPEG_PATH; executable={}",
                path.display()
            );
            return Some(path);
        }
    }

    // Source-tree/CWD probing is exclusively a development convenience. A
    // release launched from an untrusted folder must not execute its EXE.
    if cfg!(debug_assertions) {
        let mut local_candidates: Vec<PathBuf> = Vec::new();
        if let Ok(executable) = std::env::current_exe() {
            if let Some(debug_dir) = executable.parent() {
                if let Some(target_dir) = debug_dir.parent() {
                    if let Some(src_tauri_dir) = target_dir.parent() {
                        local_candidates.push(src_tauri_dir.join("bin").join("ffmpeg.exe"));
                    }
                }
            }
        }
        if let Ok(current_dir) = std::env::current_dir() {
            local_candidates.push(current_dir.join("src-tauri").join("bin").join("ffmpeg.exe"));
            local_candidates.push(
                current_dir
                    .join("src-tauri")
                    .join("binaries")
                    .join("ffmpeg.exe"),
            );
            local_candidates.push(current_dir.join("bin").join("ffmpeg.exe"));
            local_candidates.push(current_dir.join("ffmpeg.exe"));
        }
        if let Some(path) = local_candidates.into_iter().find(|path| path.is_file()) {
            eprintln!(
                "[microCapture][MP4][FFMPEG][RESOLVE] source=project_local; executable={}",
                path.display()
            );
            return Some(path);
        }
    }

    // Last resort: preserve compatibility with developers who already have
    // FFmpeg installed globally. Installed end users use the bundled resource.
    let name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let executable = std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .filter(|directory| directory.is_absolute())
            .map(|directory| directory.join(name))
            .find(|candidate| candidate.is_file())
    })?;
    let status = Command::new(&executable)
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()
        .filter(|status| status.success());
    if status.is_some() {
        eprintln!("[microCapture][MP4][FFMPEG][RESOLVE] source=PATH; executable={name}");
        return Some(executable);
    }
    None
}

fn ffmpeg_has_gif_palette_filters(executable: &std::path::Path) -> bool {
    use std::process::{Command, Stdio};
    let Ok(result) = Command::new(executable)
        .arg("-hide_banner")
        .arg("-filters")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
    else {
        return false;
    };
    if !result.status.success() {
        return false;
    }
    let mut text = String::from_utf8_lossy(&result.stdout).to_ascii_lowercase();
    text.push_str(&String::from_utf8_lossy(&result.stderr).to_ascii_lowercase());
    text.lines()
        .any(|line| line.split_whitespace().any(|part| part == "palettegen"))
        && text
            .lines()
            .any(|line| line.split_whitespace().any(|part| part == "paletteuse"))
}

#[tauri::command]
pub fn check_ffmpeg_gif_support(app: AppHandle) -> serde_json::Value {
    let Some(executable) = resolve_ffmpeg_executable(&app) else {
        eprintln!(
            "[microCapture][GIF][FFMPEG][PREFLIGHT] available=false; reason=ffmpeg_not_found"
        );
        return serde_json::json!({"available": false, "reason": "ffmpeg_not_found"});
    };
    let supported = ffmpeg_has_gif_palette_filters(&executable);
    eprintln!(
        "[microCapture][GIF][FFMPEG][PREFLIGHT] available={supported}; filters=palettegen,paletteuse; executable={}",
        executable.display()
    );
    serde_json::json!({
        "available": supported,
        "reason": if supported { "gif_palette_filters_available" } else { "gif_palette_filters_not_available" },
        "executable": executable.to_string_lossy()
    })
}

fn ffmpeg_has_libx264(executable: &std::path::Path) -> bool {
    use std::process::{Command, Stdio};
    let Ok(result) = Command::new(executable)
        .arg("-hide_banner")
        .arg("-encoders")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
    else {
        return false;
    };
    if !result.status.success() {
        return false;
    }
    let mut text = String::from_utf8_lossy(&result.stdout).to_ascii_lowercase();
    text.push_str(&String::from_utf8_lossy(&result.stderr).to_ascii_lowercase());
    text.lines()
        .any(|line| line.split_whitespace().any(|column| column == "libx264"))
}

pub fn check_ffmpeg_h264_support_impl(app: AppHandle) -> serde_json::Value {
    let Some(executable) = resolve_ffmpeg_executable(&app) else {
        eprintln!(
            "[microCapture][MP4][FFMPEG][PREFLIGHT] available=false; reason=ffmpeg_not_found"
        );
        return serde_json::json!({"available": false, "reason": "ffmpeg_not_found"});
    };
    let supported = ffmpeg_has_libx264(&executable);
    eprintln!(
        "[microCapture][MP4][FFMPEG][PREFLIGHT] available={}; encoder=libx264; executable={}",
        supported,
        executable.display()
    );
    serde_json::json!({
        "available": supported,
        "reason": if supported { "libx264_available" } else { "libx264_not_available" },
        "executable": executable.to_string_lossy()
    })
}

/// Re-encode an already composed MP4 with x264 CRF for visually transparent
/// high-quality H.264. This is intentionally optional: if FFmpeg is absent,
/// fails, or produces a larger file, the original WebCodecs result is preserved.
pub async fn optimize_mp4_h264_ffmpeg_impl(
    app: AppHandle,
    output_path: String,
    quality_preset: String,
    audio_mix: Option<serde_json::Value>,
    preserve_video: bool,
    target_fps: Option<u32>,
) -> Result<serde_json::Value, String> {
    // Цель сохранения должна быть каталогом приложения или выбором пользователя.
    let output_path = crate::path_scope::ensure_allowed(&app, &output_path)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value, String> {
        use std::process::Command;

        let (crf, quality_label) = match quality_preset.as_str() {
            "low" => ("22", "low"),
            "medium" => ("18", "medium"),
            "high" => ("10", "high"),
            _ => return Err(format!("Неизвестный пресет качества для FFmpeg: {quality_preset}")),
        };

        let target = output_path;
        if target.extension().and_then(|value| value.to_str()).map(|value| !value.eq_ignore_ascii_case("mp4")).unwrap_or(true) {
            return Err("FFmpeg can only process an MP4 export".into());
        }
        if !target.is_file() {
            return Err(format!("MP4 для FFmpeg не найден: {}", target.display()));
        }
        let input_bytes = std::fs::metadata(&target)
            .map_err(|error| format!("Не удалось прочитать размер MP4 перед FFmpeg: {error}"))?
            .len();
        if input_bytes < 1024 {
            return Err("MP4 слишком мал для FFmpeg-перекодирования".into());
        }

        let target_fps = if preserve_video { None } else { target_fps.filter(|fps| *fps == 30 || *fps == 60) };
        let audio_mix_requested = audio_mix.is_some();
        let Some(ffmpeg) = resolve_ffmpeg_executable(&app) else {
            eprintln!("[microCapture][MP4][FFMPEG][SKIP] reason=ffmpeg_not_found; kept_input=true; output={}", target.display());
            return Ok(serde_json::json!({
                "available": false,
                "optimized": false,
                "audioMixed": false,
                "reason": "ffmpeg_not_found",
                "inputBytes": input_bytes,
                "outputBytes": input_bytes,
                "outputPath": target.to_string_lossy(),
                "encoder": "input_h264_preserved"
            }));
        };
        let has_libx264 = ffmpeg_has_libx264(&ffmpeg);
        let encode_video_with_x264 = has_libx264 && !preserve_video;
        if !has_libx264 && !audio_mix_requested && !preserve_video {
            eprintln!("[microCapture][MP4][FFMPEG][SKIP] reason=libx264_not_available; kept_input=true; executable={}", ffmpeg.display());
            return Ok(serde_json::json!({
                "available": false,
                "optimized": false,
                "audioMixed": false,
                "reason": "libx264_not_available",
                "inputBytes": input_bytes,
                "outputBytes": input_bytes,
                "outputPath": target.to_string_lossy(),
                "encoder": "input_h264_preserved"
            }));
        }

        let mix_duration = audio_mix.as_ref()
            .and_then(|value| value.get("duration"))
            .and_then(serde_json::Value::as_f64)
            .unwrap_or(0.0);
        if audio_mix_requested && (!mix_duration.is_finite() || mix_duration <= 0.0) {
            return Err("Не задана корректная длительность монтажа для аудиомикса".into());
        }
        let mut audio_segments: Vec<(PathBuf, f64, f64, f64, f64)> = Vec::new();
        if let Some(mix) = audio_mix.as_ref() {
            if let Some(items) = mix.get("segments").and_then(serde_json::Value::as_array) {
                for item in items {
                    let path = item.get("sourcePath").and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "У аудиоклипа не задан путь к WAV".to_string())?;
                    let source_start = item.get("sourceStart").and_then(serde_json::Value::as_f64).unwrap_or(0.0);
                    let output_start = item.get("outputStart").and_then(serde_json::Value::as_f64).unwrap_or(0.0);
                    let duration = item.get("duration").and_then(serde_json::Value::as_f64).unwrap_or(0.0);
                    let volume = item.get("volume").and_then(serde_json::Value::as_f64).unwrap_or(1.0).clamp(0.0, 1.0);
                    if !source_start.is_finite() || !output_start.is_finite() || !duration.is_finite()
                        || source_start < 0.0 || output_start < 0.0 || duration <= 0.005 || volume <= 0.0 {
                        continue;
                    }
                    let wav_path = crate::path_scope::ensure_allowed(&app, path)?;
                    if !wav_path.is_file() {
                        return Err(format!("WAV аудиодорожки не найден: {}", wav_path.display()));
                    }
                    if output_start >= mix_duration || output_start + duration > mix_duration + 0.05 {
                        return Err("Аудиоклип выходит за пределы итоговой длительности видео".into());
                    }
                    audio_segments.push((wav_path, source_start, output_start, duration.min(mix_duration - output_start), volume));
                }
            }
        }

        // Lower CRF means higher quality/larger output. The High profile moves
        // from CRF12 to CRF10 to preserve more fine UI text and thin lines.
        // These are visually-oriented lossy profiles, not mathematical lossless.
        const PRESET: &str = "slow";
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let parent = target.parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let temp_target = parent.join(format!(".microcapture-ffmpeg-{}-{stamp}.tmp.mp4", std::process::id()));
        let _ = std::fs::remove_file(&temp_target);

        eprintln!(
            "[microCapture][MP4][FFMPEG][START] quality={quality_label}; video_mode={}; encoder={}; crf={crf}; preset={PRESET}; target_fps={:?}; pix_fmt=yuv420p; audio_mix={audio_mix_requested}; audio_segments={}; input_bytes={input_bytes}; output={}",
            if encode_video_with_x264 { "libx264_crf" } else { "copy" },
            if encode_video_with_x264 { "libx264" } else { "copy" },
            target_fps,
            audio_segments.len(),
            target.display()
        );
        let mut command = Command::new(&ffmpeg);
        command.arg("-hide_banner").arg("-loglevel").arg("error")
            .arg("-nostdin").arg("-y").arg("-i").arg(&target);
        if audio_mix_requested {
            for (wav_path, _, _, _, _) in &audio_segments {
                command.arg("-i").arg(wav_path);
            }
        }

        command.arg("-map").arg("0:v:0").arg("-map_metadata").arg("0").arg("-map_chapters").arg("0");
        if audio_mix_requested {
            if !audio_segments.is_empty() {
                let mut filters = Vec::with_capacity(audio_segments.len() + 1);
                for (index, (_, source_start, output_start, duration, gain)) in audio_segments.iter().enumerate() {
                    let delay_ms = (output_start * 1000.0).round().max(0.0) as u64;
                    filters.push(format!(
                        "[{}:a:0]atrim=start={:.6}:duration={:.6},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume={:.4},adelay={}:all=1[a{}]",
                        index + 1, source_start, duration, gain, delay_ms, index
                    ));
                }
                let inputs = (0..audio_segments.len()).map(|index| format!("[a{index}]")).collect::<String>();
                if audio_segments.len() == 1 {
                    filters.push(format!("{inputs}apad[aout]"));
                } else {
                    filters.push(format!("{inputs}amix=inputs={}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95,apad[aout]", audio_segments.len()));
                }
                command.arg("-filter_complex").arg(filters.join(";"));
                command.arg("-map").arg("[aout]")
                    .arg("-c:a").arg("aac").arg("-b:a").arg("192k")
                    .arg("-ar").arg("48000").arg("-ac").arg("2")
                    .arg("-t").arg(format!("{mix_duration:.6}"));
            } else {
                // All recorded audio clips are muted/deleted: explicitly remove
                // the baked-in capture mix from the source MP4.
                command.arg("-an").arg("-t").arg(format!("{mix_duration:.6}"));
            }
        } else {
            command.arg("-map").arg("0:a?").arg("-c:a").arg("copy");
        }

        if encode_video_with_x264 {
            command.arg("-c:v").arg("libx264").arg("-preset").arg(PRESET)
                .arg("-crf").arg(crf).arg("-profile:v").arg("high")
                .arg("-pix_fmt").arg("yuv420p");
            if let Some(fps) = target_fps {
                // Apply the same automatically selected 30/60 FPS policy to
                // original High-quality FFmpeg exports as to WebCodecs renders.
                command.arg("-vf").arg(format!("fps={fps}"))
                    .arg("-fps_mode").arg("cfr");
            } else {
                command.arg("-fps_mode").arg("passthrough");
            }
        } else {
            // Audio-only recovery must not re-encode an already completed video.
            // This is also the compatibility path when this FFmpeg build lacks libx264.
            command.arg("-c:v").arg("copy");
        }
        command.arg("-movflags").arg("+faststart").arg("-max_muxing_queue_size").arg("4096").arg(&temp_target);
        let process = command.output()
            .map_err(|error| format!("Не удалось запустить FFmpeg ({}): {error}", ffmpeg.display()))?;

        if !process.status.success() {
            let _ = std::fs::remove_file(&temp_target);
            let stderr = String::from_utf8_lossy(&process.stderr);
            let detail: String = stderr.chars().rev().take(2_000).collect::<String>().chars().rev().collect();
            eprintln!("[microCapture][MP4][FFMPEG][FAILED] exit={:?}; kept_input=true; detail={}", process.status.code(), detail.trim());
            return Ok(serde_json::json!({
                "available": true,
                "optimized": false,
                "reason": "ffmpeg_encode_failed",
                "audioMixed": false,
                "detail": detail.trim(),
                "inputBytes": input_bytes,
                "outputBytes": input_bytes,
                "outputPath": target.to_string_lossy(),
                "encoder": "input_h264_preserved"
            }));
        }

        let output_metadata = match std::fs::metadata(&temp_target) {
            Ok(metadata) if metadata.len() >= 1024 => metadata,
            _ => {
                let _ = std::fs::remove_file(&temp_target);
                eprintln!("[microCapture][MP4][FFMPEG][FAILED] reason=invalid_or_empty_output; kept_input=true");
                return Ok(serde_json::json!({
                    "available": true,
                    "optimized": false,
                    "reason": "invalid_ffmpeg_output",
                    "inputBytes": input_bytes,
                    "outputBytes": input_bytes,
                    "outputPath": target.to_string_lossy(),
                    "encoder": "input_h264_preserved"
                }));
            }
        };
        let output_bytes = output_metadata.len();
        let mut header = [0u8; 16];
        let mut header_file = std::fs::File::open(&temp_target)
            .map_err(|error| format!("Не удалось проверить MP4 от FFmpeg: {error}"))?;
        use std::io::Read;
        let header_len = header_file.read(&mut header)
            .map_err(|error| format!("Не удалось прочитать MP4 от FFmpeg: {error}"))?;
        if header_len < 12 || &header[4..8] != b"ftyp" {
            let _ = std::fs::remove_file(&temp_target);
            return Err("FFmpeg создал файл без корректного MP4 ftyp-заголовка".into());
        }

        drop(header_file);

        // Never replace a good WebCodecs file with a larger result. This is a
        // size optimization pass, not a mandatory second encode.
        if output_bytes >= input_bytes && !audio_mix_requested {
            let _ = std::fs::remove_file(&temp_target);
            eprintln!("[microCapture][MP4][FFMPEG][SKIP] quality={quality_label}; reason=not_smaller; input_bytes={input_bytes}; candidate_bytes={output_bytes}; kept_input=true");
            return Ok(serde_json::json!({
                "available": true,
                "optimized": false,
                "reason": "not_smaller",
                "inputBytes": input_bytes,
                "outputBytes": input_bytes,
                "candidateBytes": output_bytes,
                "outputPath": target.to_string_lossy(),
                "encoder": "input_h264_preserved"
            }));
        }

        // Перезаписываем существующий файл без резервных копий
        // (по решению пользователя: никаких .backup-файлов рядом с записями).
        if let Err(error) = crate::file_publish::replace(&temp_target, &target) {
            let _ = std::fs::remove_file(&temp_target);
            return Err(format!("Не удалось заменить MP4 после FFmpeg: {error}"));
        }

        let saved_bytes = std::fs::metadata(&target)
            .map_err(|error| format!("Не удалось проверить итоговый MP4 после FFmpeg: {error}"))?
            .len();
        let saved_mb = saved_bytes as f64 / (1024.0 * 1024.0);
        let saved_percent = (1.0 - saved_bytes as f64 / input_bytes as f64) * 100.0;
        let encoder_label = if encode_video_with_x264 { "libx264" } else { "copy" };
        eprintln!(
            "[microCapture][MP4][FFMPEG][SAVED] quality={quality_label}; video_mode={}; encoder={encoder_label}; audio_mix={audio_mix_requested}; audio_segments={}; crf={crf}; preset={PRESET}; input_bytes={input_bytes}; output_bytes={saved_bytes}; saved_percent={saved_percent:.1}; output={}",
            if encode_video_with_x264 { "libx264_crf" } else { "copy" },
            audio_segments.len(), target.display()
        );
        Ok(serde_json::json!({
            "available": true,
            "optimized": true,
            "audioMixed": audio_mix_requested,
            "audioSegments": audio_segments.len(),
            "encoder": encoder_label,
            "videoPreserved": !encode_video_with_x264,
            "quality": quality_label,
            "crf": crf.parse::<u8>().unwrap_or(18),
            "preset": "slow",
            "inputBytes": input_bytes,
            "outputBytes": saved_bytes,
            "savedPercent": saved_percent,
            "outputMegabytes": saved_mb,
            "outputPath": target.to_string_lossy()
        }))
    })
    .await
    .map_err(|error| format!("Ошибка фоновой задачи FFmpeg: {error}"))?
}
