//! Explicit unavailable backend; never compile Linux PulseAudio APIs on macOS.
use super::TrackKind;
use std::sync::atomic::AtomicBool;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const UNAVAILABLE: &str = "Захват аудио пока не реализован на этой платформе";

impl TrackKind {
    pub fn display_name(&self) -> &'static str {
        match self {
            TrackKind::Me => "микрофон",
            TrackKind::Them => "звук системы",
        }
    }
}

pub fn start_audio_capture(
    _kind: TrackKind,
    _device_name: String,
    _sample_tx: mpsc::SyncSender<Vec<i16>>,
    _stop_flag: Arc<AtomicBool>,
    _paused_flag: Arc<AtomicBool>,
    ready_tx: mpsc::SyncSender<Result<Instant, String>>,
) -> Result<(), String> {
    let _ = ready_tx.send(Err(UNAVAILABLE.into()));
    Err(UNAVAILABLE.into())
}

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
    fn unsupported_capture_reports_error_and_never_produces_samples() {
        let (samples_tx, samples_rx) = mpsc::sync_channel(1);
        let (ready_tx, mut ready_rx) = mpsc::sync_channel(1);
        let result = start_audio_capture(
            TrackKind::Me,
            String::new(),
            samples_tx,
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            ready_tx,
        );
        assert_eq!(result.unwrap_err(), UNAVAILABLE);
        assert_eq!(
            wait_for_capture_ready(&mut ready_rx).unwrap_err(),
            UNAVAILABLE
        );
        assert!(samples_rx.recv().is_err());
    }
}
