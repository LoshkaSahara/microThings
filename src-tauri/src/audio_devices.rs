//! Перечисление аудиоустройств для выбора источника записи в настройках.
//! Windows: WASAPI (крейт wasapi) — активные capture- и render-эндпоинты.
//! На других ОС списки пусты: выбор недоступен, всегда пишем устройство
//! по умолчанию (настройки с именем устройства просто игнорируются).

use serde::Serialize;

#[derive(Serialize)]
pub struct AudioDeviceLists {
    /// Микрофоны (capture-эндпоинты).
    pub capture: Vec<String>,
    /// Устройства вывода (render-эндпоинты; для loopback-записи системного звука).
    pub render: Vec<String>,
    /// Имя системного устройства записи по умолчанию (для подсказки в UI).
    pub default_capture: String,
    /// Имя системного устройства вывода по умолчанию.
    pub default_render: String,
}

#[cfg(target_os = "windows")]
fn enumerate_windows() -> Result<AudioDeviceLists, String> {
    use wasapi::{DeviceEnumerator, Direction};

    if let Err(error) = wasapi::initialize_mta().ok() {
        return Err(format!("Не удалось инициализировать WASAPI: {error}"));
    }
    struct ComScope;
    impl Drop for ComScope {
        fn drop(&mut self) {
            wasapi::deinitialize();
        }
    }
    let _com_scope = ComScope;

    let enumerator = DeviceEnumerator::new()
        .map_err(|error| format!("Не удалось перечислить аудиоустройства: {error}"))?;
    let collect = |direction: Direction, title: &str| -> Result<(Vec<String>, String), String> {
        let collection = enumerator
            .get_device_collection(&direction)
            .map_err(|error| format!("Не удалось получить список «{title}»: {error}"))?;
        let count = collection
            .get_nbr_devices()
            .map_err(|error| format!("Не удалось получить список «{title}»: {error}"))?;
        let mut names = Vec::with_capacity(count as usize);
        for index in 0..count {
            let device = collection
                .get_device_at_index(index)
                .map_err(|error| format!("Не удалось получить список «{title}»: {error}"))?;
            let name = device
                .get_friendlyname()
                .map_err(|error| format!("Не удалось получить список «{title}»: {error}"))?;
            if !names.contains(&name) {
                names.push(name);
            }
        }
        let default_name = enumerator
            .get_default_device(&direction)
            .ok()
            .and_then(|device| device.get_friendlyname().ok())
            .unwrap_or_default();
        Ok((names, default_name))
    };

    let (capture, default_capture) = collect(Direction::Capture, "микрофоны")?;
    let (render, default_render) = collect(Direction::Render, "устройства вывода")?;
    Ok(AudioDeviceLists {
        capture,
        render,
        default_capture,
        default_render,
    })
}

/// Списки устройств для селектов в настройках. Выполняется в blocking-потоке:
/// инициализация COM и опрос эндпоинтов не должны блокировать рантайм.
#[tauri::command]
pub async fn list_audio_devices() -> Result<AudioDeviceLists, String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(enumerate_windows)
            .await
            .map_err(|error| format!("Ошибка потока перечисления аудиоустройств: {error}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(AudioDeviceLists {
            capture: Vec::new(),
            render: Vec::new(),
            default_capture: String::new(),
            default_render: String::new(),
        })
    }
}
