// microMeet — захват аудио на Linux (PulseAudio / PipeWire-pulse) через simple API.
// Микрофон: default source. Системный звук: monitor default sink (pactl).
// Формат: PCM s16le, 16 кГц, mono — PulseAudio сам ресемплирует и микширует каналы.

use super::TrackKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

impl TrackKind {
    pub fn display_name(&self) -> &'static str {
        match self {
            TrackKind::Me => "микрофон",
            TrackKind::Them => "звук системы",
        }
    }
}

/// Имя monitor-источника default sink («system»-трек).
fn default_monitor_source() -> Option<String> {
    let output = std::process::Command::new("pactl")
        .arg("get-default-sink")
        .output()
        .ok()?;
    let sink = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if sink.is_empty() || !output.status.success() {
        return None;
    }
    Some(format!("{sink}.monitor"))
}

pub fn start_audio_capture(
    kind: TrackKind,
    device_name: String,
    sample_tx: mpsc::SyncSender<Vec<i16>>,
    stop_flag: Arc<AtomicBool>,
    paused_flag: Arc<AtomicBool>,
    ready_tx: mpsc::SyncSender<Result<Instant, String>>,
) -> Result<(), String> {
    // Выбор устройства по имени пока реализован только на Windows (WASAPI);
    // на Linux всегда используются системные устройства по умолчанию.
    let _ = device_name;
    use libpulse_binding as pulse;
    use libpulse_simple_binding::Simple;
    use pulse::sample::{Format, Spec};
    use pulse::stream::Direction;

    let spec = Spec {
        format: Format::S16NE,
        channels: 1,
        rate: super::MEET_SAMPLE_RATE,
    };
    if !spec.is_valid() {
        let message = "Некорректный формат захвата PulseAudio".to_string();
        let _ = ready_tx.send(Err(message.clone()));
        return Err(message);
    }

    let device = match kind {
        TrackKind::Me => None, // default source
        TrackKind::Them => match default_monitor_source() {
            Some(monitor) => Some(monitor),
            None => {
                let message = "Не удалось определить monitor-источник (pactl недоступен?). Системный звук не записывается."
                    .to_string();
                let _ = ready_tx.send(Err(message.clone()));
                return Err(message);
            }
        },
    };

    let simple = match Simple::new(
        None,                    // default server
        "microThings-microMeet", // app name
        Direction::Record,
        device.as_deref(),
        kind.label(), // stream name
        &spec,
        None, // channel map
        None, // buffer attributes
    ) {
        Ok(simple) => simple,
        Err(error) => {
            let message = format!(
                "Не удалось открыть источник PulseAudio для {}: {error}",
                kind.display_name()
            );
            let _ = ready_tx.send(Err(message.clone()));
            return Err(message);
        }
    };

    let _ = ready_tx.send(Ok(Instant::now()));

    // Читаем блоками по 100 мс: Simple::read блокирует до появления данных,
    // поэтому стоп-флаг проверяется каждые ~100 мс.
    let block_bytes = 1_600 * 2; // 1600 сэмплов × 2 байта = 100 мс
    let mut block = vec![0u8; block_bytes];
    loop {
        if stop_flag.load(Ordering::Acquire) {
            break;
        }
        match simple.read(&mut block) {
            Ok(()) => {}
            Err(error) => {
                return Err(format!(
                    "Ошибка чтения PulseAudio {}: {error}",
                    kind.display_name()
                ))
            }
        }
        if paused_flag.load(Ordering::Acquire) {
            continue; // высосали и выбросили — таймлайн не сдвигается
        }
        let mut batch = Vec::with_capacity(block.len() / 2);
        for pair in block.as_chunks::<2>().0 {
            batch.push(i16::from_le_bytes([pair[0], pair[1]]));
        }
        if sample_tx.send(batch).is_err() {
            break; // приёмник закрыт (остановка записи)
        }
    }
    Ok(())
}

/// Ожидание готовности захвата (тот же контракт, что и на Windows).
pub fn wait_for_capture_ready(
    ready_rx: &mut mpsc::Receiver<Result<Instant, String>>,
) -> Result<Instant, String> {
    ready_rx
        .recv_timeout(Duration::from_secs(8))
        .map_err(|_| "Истекло время ожидания запуска аудиозахвата (8 с)".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_preserves_success_and_backend_errors() {
        let (tx, mut rx) = mpsc::sync_channel(1);
        let ready = Instant::now();
        tx.send(Ok(ready)).unwrap();
        assert_eq!(wait_for_capture_ready(&mut rx).unwrap(), ready);
        tx.send(Err("synthetic source unavailable".into())).unwrap();
        assert_eq!(
            wait_for_capture_ready(&mut rx).unwrap_err(),
            "synthetic source unavailable"
        );
    }

    #[test]
    fn disconnected_readiness_channel_fails_without_waiting_for_audio() {
        let (tx, mut rx) = mpsc::sync_channel(1);
        drop(tx);
        assert!(wait_for_capture_ready(&mut rx).unwrap_err().contains("8 с"));
    }
}
