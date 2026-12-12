// microMeet — захват аудио на Windows через WASAPI (shared mode, autoconvert).
// Система: render-эндпоинт + направление Capture = loopback (как в microCapture).
// Формат: PCM s16le, 16 кГц, mono — конвертация выполняет WASAPI autoconvert.

use super::TrackKind;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

struct WasapiComScope;
impl Drop for WasapiComScope {
    fn drop(&mut self) {
        wasapi::deinitialize();
    }
}

impl TrackKind {
    pub fn endpoint_direction(&self) -> wasapi::Direction {
        match self {
            // Loopback: capture stream on the render endpoint.
            TrackKind::Them => wasapi::Direction::Render,
            TrackKind::Me => wasapi::Direction::Capture,
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            TrackKind::Me => "микрофон",
            TrackKind::Them => "звук системы",
        }
    }
}

/// Цикл захвата: устройство → mono s16 @16к → `sample_tx`.
/// Во время паузы данные высасываются из WASAPI, но выбрасываются
/// (таймлайн чанков и WAV не сдвигается).
pub fn start_audio_capture(
    kind: TrackKind,
    device_name: String,
    sample_tx: mpsc::SyncSender<Vec<i16>>,
    stop_flag: Arc<AtomicBool>,
    paused_flag: Arc<AtomicBool>,
    ready_tx: mpsc::SyncSender<Result<Instant, String>>,
) -> Result<(), String> {
    use wasapi::{DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat};
    const SAMPLE_RATE: usize = 16_000;

    if let Err(error) = wasapi::initialize_mta().ok() {
        let message = format!(
            "Не удалось инициализировать WASAPI для {}: {error}",
            kind.display_name()
        );
        let _ = ready_tx.send(Err(message.clone()));
        return Err(message);
    }
    let _com_scope = WasapiComScope;

    let setup = (|| -> Result<_, String> {
        let enumerator = DeviceEnumerator::new()
            .map_err(|error| format!("Не удалось перечислить аудиоустройства: {error}"))?;
        // Устройство из настроек по friendly name; пусто или недоступно — системное по умолчанию.
        let requested = device_name.trim();
        let device = if requested.is_empty() {
            enumerator
                .get_default_device(&kind.endpoint_direction())
                .map_err(|error| {
                    format!(
                        "Не найдено устройство для захвата {}: {error}",
                        kind.display_name()
                    )
                })?
        } else {
            match enumerator
                .get_device_collection(&kind.endpoint_direction())
                .and_then(|collection| collection.get_device_with_name(requested))
            {
                Ok(device) => device,
                Err(_) => {
                    eprintln!(
                        "[microMeet][AUDIO][DEVICE] устройство «{requested}» ({}) недоступно — используется системное по умолчанию",
                        kind.label()
                    );
                    enumerator
                        .get_default_device(&kind.endpoint_direction())
                        .map_err(|error| {
                            format!(
                                "Не найдено устройство для захвата {}: {error}",
                                kind.display_name()
                            )
                        })?
                }
            }
        };
        let mut audio_client = device.get_iaudioclient().map_err(|error| {
            format!(
                "Не удалось открыть устройство {}: {error}",
                kind.display_name()
            )
        })?;
        let desired_format = WaveFormat::new(16, 16, &SampleType::Int, SAMPLE_RATE, 1, None);
        let (default_period, min_period) = audio_client.get_device_period().map_err(|error| {
            format!(
                "Не удалось определить период устройства {}: {error}",
                kind.display_name()
            )
        })?;
        let mode = StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: default_period.max(min_period),
        };
        audio_client
            .initialize_client(&desired_format, &Direction::Capture, &mode)
            .map_err(|error| {
                format!(
                    "Не удалось включить захват {}: {error}",
                    kind.display_name()
                )
            })?;
        let event = audio_client.set_get_eventhandle().map_err(|error| {
            format!(
                "Не удалось создать событие WASAPI для {}: {error}",
                kind.display_name()
            )
        })?;
        let capture_client = audio_client.get_audiocaptureclient().map_err(|error| {
            format!(
                "Не удалось получить аудиопоток {}: {error}",
                kind.display_name()
            )
        })?;
        audio_client.start_stream().map_err(|error| {
            format!(
                "Не удалось запустить аудиопоток {}: {error}",
                kind.display_name()
            )
        })?;
        Ok((audio_client, event, capture_client))
    })();

    let (audio_client, event, capture_client) = match setup {
        Ok(value) => value,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };

    let started_at = Instant::now();
    if ready_tx.send(Ok(started_at)).is_err() {
        let _ = audio_client.stop_stream();
        return Err("Запуск аудиозахвата был отменён".into());
    }

    let mut sample_queue = VecDeque::<u8>::new();
    let mut batch: Vec<i16> = Vec::with_capacity(16_000);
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
                        kind.display_name()
                    ))
                }
            }

            loop {
                let packet_size = capture_client
                    .get_next_packet_size()
                    .map_err(|error| {
                        format!(
                            "Не удалось получить размер аудиопакета {}: {error}",
                            kind.display_name()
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
                            kind.display_name()
                        )
                    })?;
                if buffer_info.flags.silent {
                    for sample in sample_queue.iter_mut().skip(packet_start) {
                        *sample = 0;
                    }
                }
                if buffer_info.flags.data_discontinuity {
                    eprintln!("[microMeet][AUDIO][DISCONTINUITY] source={}", kind.label());
                }
            }

            if paused_flag.load(Ordering::Acquire) {
                sample_queue.clear();
            } else if !sample_queue.is_empty() {
                // Формат уже mono s16le @16к (autoconvert) — парсим напрямую.
                let bytes = sample_queue.make_contiguous();
                let aligned = bytes.len() - bytes.len() % 2;
                batch.reserve(aligned / 2);
                for pair in bytes[..aligned].as_chunks::<2>().0 {
                    batch.push(i16::from_le_bytes([pair[0], pair[1]]));
                }
                if batch.len() >= 1_600 {
                    // Отправка может блокироваться, если конвейер отстаёт — это нормально:
                    // WASAPI-буфер продолжит накапливать, но при autoconvert мы не потеряем данные.
                    if sample_tx.send(std::mem::take(&mut batch)).is_err() {
                        break; // приёмник закрыт (остановка записи)
                    }
                }
                sample_queue.clear();
            }
        }
        Ok(())
    })();

    let stop_result = audio_client.stop_stream().map_err(|error| {
        format!(
            "Не удалось остановить WASAPI {}: {error}",
            kind.display_name()
        )
    });

    if !batch.is_empty() {
        let _ = sample_tx.send(batch);
    }

    capture_result?;
    stop_result
}

/// Прогрев/проверка доступности устройств (используется для диагностики старта).
pub fn wait_for_capture_ready(
    ready_rx: &mut mpsc::Receiver<Result<Instant, String>>,
) -> Result<Instant, String> {
    ready_rx
        .recv_timeout(Duration::from_secs(8))
        .map_err(|_| "Истекло время ожидания запуска аудиозахвата (8 с)".to_string())?
}
