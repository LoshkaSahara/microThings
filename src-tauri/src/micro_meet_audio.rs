// microMeet — общий слой аудиозахвата.
// Платформенные бэкенды: micro_meet_audio_windows.rs (WASAPI) и
// micro_meet_audio_linux.rs (PulseAudio). Оба отдают моно PCM s16le @ 16 кГц
// батчами через канал; запись WAV-файла и нарезка чанков — здесь, платформо-независимо.

#[cfg(target_os = "windows")]
#[path = "micro_meet_audio_windows.rs"]
mod backend;

#[cfg(target_os = "linux")]
#[path = "micro_meet_audio_linux.rs"]
mod backend;

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
#[path = "micro_meet_audio_unsupported.rs"]
mod backend;

pub use self::backend::start_audio_capture;
pub use self::backend::wait_for_capture_ready;

use std::fs::File;
use std::io::{Seek, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::JoinHandle;

/// Формат Phase 1: WAV PCM 16 кГц mono — гарантированно принимается
/// POST /audio/transcriptions (проверено, см. micromeet-spec.md §4.3).
pub const MEET_SAMPLE_RATE: u32 = 16_000;
pub const MEET_CHANNELS: u16 = 1;
/// 20 мс при 16 кГц — кадр анализа энергии (VAD).
pub const VAD_FRAME_SAMPLES: usize = 320;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TrackKind {
    /// Микрофон пользователя («Я»)
    Me,
    /// Системный звук / собеседники (loopback / monitor)
    Them,
}

impl TrackKind {
    pub fn label(&self) -> &'static str {
        match self {
            TrackKind::Me => "microphone",
            TrackKind::Them => "system",
        }
    }

    pub fn file_name(&self) -> &'static str {
        match self {
            TrackKind::Me => "track_me.wav",
            TrackKind::Them => "track_them.wav",
        }
    }

    /// Спикер по умолчанию для чанков этого трека.
    pub fn speaker(&self) -> &'static str {
        match self {
            TrackKind::Me => "me",
            TrackKind::Them => "them",
        }
    }
}

/// Ручка на поток захвата одного трека.
pub struct AudioCaptureWorker {
    pub stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<Result<(), String>>>,
}

impl AudioCaptureWorker {
    /// Остановить захват. Возвращает join-хэндл, чтобы дождаться финализации.
    pub fn stop(&mut self) -> Option<JoinHandle<Result<(), String>>> {
        self.stop_flag.store(true, Ordering::Release);
        self.handle.take()
    }
}

/// Запустить захват трека: устройство → моно s16 @16к → `sample_tx`.
/// `device_name` — friendly name устройства из настроек (пусто = системное
/// по умолчанию). Готовность сигнализируется через `ready_tx`.
pub fn spawn_audio_capture(
    kind: TrackKind,
    device_name: String,
    sample_tx: mpsc::SyncSender<Vec<i16>>,
    stop_flag: Arc<AtomicBool>,
    paused_flag: Arc<AtomicBool>,
    ready_tx: mpsc::SyncSender<Result<std::time::Instant, String>>,
) -> AudioCaptureWorker {
    let worker_stop = stop_flag.clone();
    let worker_paused = paused_flag.clone();
    let handle = std::thread::Builder::new()
        .name(format!("micromeet-audio-{}", kind.label()))
        .spawn(move || {
            let result = start_audio_capture(
                kind,
                device_name,
                sample_tx,
                worker_stop,
                worker_paused,
                ready_tx,
            );
            if let Err(error) = &result {
                eprintln!(
                    "[microMeet][AUDIO] capture failed source={}: {error}",
                    kind.label()
                );
            }
            result
        })
        .expect("failed to spawn microMeet audio thread");
    AudioCaptureWorker {
        stop_flag,
        handle: Some(handle),
    }
}

// ===== WAV (PCM s16le, mono, 16 кГц) =====

fn wav_header_bytes(data_bytes: u32) -> Vec<u8> {
    let byte_rate = MEET_SAMPLE_RATE * u32::from(MEET_CHANNELS) * 2;
    let block_align = MEET_CHANNELS * 2;
    let mut header = Vec::with_capacity(44);
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&(36u32 + data_bytes).to_le_bytes());
    header.extend_from_slice(b"WAVE");
    header.extend_from_slice(b"fmt ");
    header.extend_from_slice(&16u32.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes()); // Linear PCM
    header.extend_from_slice(&MEET_CHANNELS.to_le_bytes());
    header.extend_from_slice(&MEET_SAMPLE_RATE.to_le_bytes());
    header.extend_from_slice(&byte_rate.to_le_bytes());
    header.extend_from_slice(&block_align.to_le_bytes());
    header.extend_from_slice(&16u16.to_le_bytes());
    header.extend_from_slice(b"data");
    header.extend_from_slice(&data_bytes.to_le_bytes());
    header
}

/// Записать WAV-заголовок (до данных или с финальным размером).
pub fn write_wav_header(file: &mut File, data_bytes: u32) -> std::io::Result<()> {
    file.seek(std::io::SeekFrom::Start(0))?;
    file.write_all(&wav_header_bytes(data_bytes))?;
    file.flush()
}

/// Собрать самодостаточный WAV-файл в памяти (для чанка, уходящего на сервер).
pub fn wav_bytes_from_samples(samples: &[i16]) -> Vec<u8> {
    let mut out = wav_header_bytes((samples.len() * 2) as u32);
    out.reserve(samples.len() * 2);
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Перезаписать финальный WAV-заголовок файла с фактическим размером данных.
pub fn finalize_wav(path: &PathBuf, data_bytes: u64) -> Result<(), String> {
    if data_bytes > u64::from(u32::MAX - 36) {
        return Err("Продолжительность аудиозаписи превысила лимит WAV (4 ГБ)".into());
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|error| format!("Не удалось открыть WAV для финализации: {error}"))?;
    write_wav_header(&mut file, data_bytes as u32)
        .map_err(|error| format!("Не удалось перезаписать WAV-заголовок: {error}"))
}

// ===== Чанкер: нарезка по паузам (энергия сигнала, без ML) =====

/// RMS-порог тишины (из 32768). Значение подобрано для типичной речи:
/// тихий фон ниже, разговорная речь заметно выше. Если порог не срабатывает
/// (шумное помещение), чанк всё равно режется принудительно на 2× длине.
const SILENCE_RMS_THRESHOLD: f64 = 350.0;

pub struct AudioChunker {
    rate: usize,
    /// Целевая длина чанка в сэмплах (chunk_seconds × rate).
    target_samples: usize,
    buffer: Vec<i16>,
    /// Сколько сэмплов начала буфера уже просканировано (кратно кадру VAD).
    scanned: usize,
    /// Длина хвостовой тишины в сэмплах.
    silence_samples: usize,
    /// Сэмплов, ушедших в предыдущие чанки (для таймкода начала чанка).
    consumed: u64,
}

impl AudioChunker {
    pub fn new(rate: usize, chunk_seconds: f64) -> Self {
        let target = ((chunk_seconds.clamp(5.0, 15.0) * rate as f64).round() as usize).max(rate);
        Self {
            rate,
            target_samples: target,
            buffer: Vec::new(),
            scanned: 0,
            silence_samples: 0,
            consumed: 0,
        }
    }

    /// Добавить сэмплы; вернуть чанк (offset_sec, samples), если пора резать.
    /// Резка — по паузе >1 с либо принудительно при 2× целевой длины.
    pub fn push(&mut self, samples: &[i16]) -> Option<(f64, Vec<i16>)> {
        self.buffer.extend_from_slice(samples);
        while self.scanned + VAD_FRAME_SAMPLES <= self.buffer.len() {
            let frame = &self.buffer[self.scanned..self.scanned + VAD_FRAME_SAMPLES];
            let sum_sq: f64 = frame.iter().map(|s| i32::from(*s).pow(2) as f64).sum();
            let rms = (sum_sq / VAD_FRAME_SAMPLES as f64).sqrt();
            if rms < SILENCE_RMS_THRESHOLD {
                self.silence_samples += VAD_FRAME_SAMPLES;
            } else {
                self.silence_samples = 0;
            }
            self.scanned += VAD_FRAME_SAMPLES;

            let len = self.buffer.len();
            // Пауза > 1 с после накопления целевой длины: режем, оставляя 0.2 с тишины.
            if len >= self.target_samples && self.silence_samples >= self.rate {
                let keep = (self.rate / 5).min(self.silence_samples);
                return Some(self.cut(len - self.silence_samples + keep));
            }
            // Принудительная резка: оставляем не более 1 с тишины в хвосте.
            if len >= self.target_samples * 2 {
                let keep = self.silence_samples.min(self.rate);
                return Some(self.cut(len - keep));
            }
        }
        None
    }

    /// Финальный сброс хвоста в чанк (если он достаточно длинный).
    pub fn flush(&mut self) -> Option<(f64, Vec<i16>)> {
        let min_tail = self.rate * 3 / 10; // <0.3 с — выбрасываем
        if self.buffer.len() >= min_tail {
            Some(self.cut(self.buffer.len()))
        } else {
            self.consumed += self.buffer.len() as u64;
            self.buffer.clear();
            None
        }
    }

    fn cut(&mut self, pos: usize) -> (f64, Vec<i16>) {
        let pos = pos.min(self.buffer.len());
        let chunk = self.buffer.drain(..pos).collect();
        let offset = self.consumed as f64 / self.rate as f64;
        self.consumed += pos as u64;
        // Остаток буфера перепросканируем на следующем push — дёшево (буфер ≤ 2 чанка).
        self.scanned = self.scanned.saturating_sub(pos);
        self.silence_samples = 0;
        (offset, chunk)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f64, samples: usize) -> Vec<i16> {
        (0..samples)
            .map(|i| ((i as f64 * freq * std::f64::consts::TAU / 16_000.0).sin() * 8000.0) as i16)
            .collect()
    }

    #[test]
    fn chunker_cuts_on_silence() {
        let mut chunker = AudioChunker::new(16_000, 5.0);
        let loud = tone(220.0, 16_000 * 6);
        let silence = vec![0i16; 16_000 * 2];
        let mut got = None;
        // Подача по 1 с: чанк должен отрезаться на паузе после 6 с речи.
        'outer: for part in loud.chunks(16_000).chain(silence.chunks(16_000)) {
            if let Some((offset, chunk)) = chunker.push(part) {
                got = Some((offset, chunk));
                break 'outer;
            }
        }
        let (offset, chunk) = got.expect("chunk expected after silence");
        assert!(chunk.len() >= 16_000 * 4);
        assert!(offset < 7.0);
        // Финальный сброс — остаток уходит одним чанком.
        let (offset2, chunk2) = chunker.flush().expect("flush chunk");
        assert!(offset2 >= offset);
        assert!(!chunk2.is_empty());
    }
}
