use serde_json::{json, Value};
use tauri::WebviewWindow;

/// Decode an existing flat IPC payload into a typed group of related arguments.
/// This preserves the public JavaScript invoke contract while keeping native
/// command signatures small. Raw binary requests are deliberately rejected.
pub struct FlatArgs<T>(pub T);

impl<'de, R: tauri::Runtime, T: serde::de::DeserializeOwned> tauri::ipc::CommandArg<'de, R>
    for FlatArgs<T>
{
    fn from_command(
        command: tauri::ipc::CommandItem<'de, R>,
    ) -> Result<Self, tauri::ipc::InvokeError> {
        match command.message.payload() {
            tauri::ipc::InvokeBody::Json(value) => serde_json::from_value(value.clone())
                .map(Self)
                .map_err(|error| error.to_string().into()),
            tauri::ipc::InvokeBody::Raw(_) => Err("Ожидались JSON-параметры команды".into()),
        }
    }
}

pub fn require_window(window: &WebviewWindow, permitted: &[&str]) -> Result<(), String> {
    if permitted.contains(&window.label()) {
        Ok(())
    } else {
        Err("Операция недоступна из этого окна".into())
    }
}

pub fn settings_for_reader(label: &str, settings: &Value) -> Result<Value, String> {
    if label == "main" {
        return Ok(settings.clone());
    }
    let (keys, shortcut): (&[&str], Option<&str>) = match label {
        "quick-chat" => (
            &[
                "themeMode",
                "darkTheme",
                "quickChat",
                "providers",
                "commands",
                "deletedPresetCommands",
            ],
            Some("quickChat"),
        ),
        "micro-capture" | "capture-controls" | "capture-overlay" => (
            &["themeMode", "darkTheme", "microRecord", "apps"],
            Some("microRecord"),
        ),
        label if label.starts_with("capture-overlay-") => (
            &["themeMode", "darkTheme", "microRecord", "apps"],
            Some("microRecord"),
        ),
        label if crate::micro_snap::is_micro_snap_window(label) => {
            (&["themeMode", "darkTheme"], None)
        }
        _ => return Err("Настройки недоступны из этого окна".into()),
    };
    let mut result = json!({});
    for key in keys {
        if let Some(value) = settings.get(key) {
            result[key] = value.clone();
        }
    }
    if let Some(shortcut) = shortcut {
        if let Some(value) = settings
            .get("shortcuts")
            .and_then(|value| value.get(shortcut))
        {
            result["shortcuts"] = json!({shortcut: value});
        }
    }
    Ok(result)
}

pub fn settings_for_window(
    label: &str,
    current: &Value,
    requested: Value,
) -> Result<Value, String> {
    match label {
        "main" => Ok(requested),
        "quick-chat" => {
            // A compromised chat must not change provider endpoints, storage
            // roots, shortcuts or recording preferences through save_settings.
            let mut merged = current.clone();
            if !merged.is_object() {
                merged = json!({});
            }
            let quick = merged
                .as_object_mut()
                .unwrap()
                .entry("quickChat")
                .or_insert_with(|| json!({}));
            if !quick.is_object() {
                *quick = json!({});
            }
            for key in ["defaultModel", "reasoningModes"] {
                if let Some(value) = requested.get("quickChat").and_then(|quick| quick.get(key)) {
                    quick
                        .as_object_mut()
                        .unwrap()
                        .insert(key.into(), value.clone());
                }
            }
            Ok(merged)
        }
        _ => Err("Настройки нельзя сохранять из этого окна".into()),
    }
}

/// Explicit per-command allowlist; new commands and unknown windows fail closed.
/// Labels come from the native InvokeMessage, never from frontend parameters.
pub fn command_allowed(command: &str, window: &str) -> bool {
    let role = if window == "capture-overlay" || window.starts_with("capture-overlay-") {
        "capture-overlay-*"
    } else if crate::micro_snap::is_micro_snap_window(window) {
        "micro-snap-*"
    } else {
        window
    };
    match command {
        "load_settings" => matches!(
            role,
            "capture-controls"
                | "capture-overlay-*"
                | "main"
                | "micro-capture"
                | "micro-snap-*"
                | "quick-chat"
        ),
        "save_settings" | "pick_open_paths" => matches!(role, "main" | "quick-chat"),
        "list_audio_devices"
        | "set_autostart_enabled"
        | "is_autostart_enabled"
        | "open_quick_chat"
        | "open_micro_capture"
        | "open_capture_selection"
        | "set_quick_chat_shortcut"
        | "pause_quick_chat_shortcut"
        | "resume_quick_chat_shortcut"
        | "set_micro_record_shortcut"
        | "set_micro_record_enabled"
        | "pause_micro_record_shortcut"
        | "resume_micro_record_shortcut"
        | "set_micro_meet_shortcut"
        | "pause_micro_meet_shortcut"
        | "resume_micro_meet_shortcut"
        | "open_micro_meet"
        | "set_micro_dictate_shortcut"
        | "pause_micro_dictate_shortcut"
        | "resume_micro_dictate_shortcut"
        | "microdictate_start"
        | "microdictate_stop"
        | "set_micro_snap_shortcut"
        | "pause_micro_snap_shortcut"
        | "resume_micro_snap_shortcut"
        | "set_tray_visible"
        | "store_provider_api_key"
        | "delete_provider_api_key"
        | "test_ai_provider_connection" => matches!(role, "main"),
        "copy_micro_snap_frame"
        | "close_micro_snap"
        | "micro_snap_overlay_ready"
        | "micro_snap_session_ready" => matches!(role, "micro-snap-*"),
        "cancel_capture_selection" => matches!(role, "capture-controls" | "capture-overlay-*"),
        "list_capture_monitors"
        | "capture_overlay_webview_ready"
        | "log_capture_overlay_diagnostic"
        | "start_region_recording" => matches!(role, "capture-overlay-*"),
        "set_capture_paused" | "stop_region_recording" => matches!(role, "capture-controls"),
        "take_pending_capture_recording"
        | "create_export_session"
        | "log_export_diagnostic"
        | "write_export_frame_batch"
        | "write_export_mp4_blob_chunk"
        | "finish_media_recorder_mp4_export"
        | "check_ffmpeg_h264_support"
        | "optimize_mp4_h264_ffmpeg"
        | "finish_mp4_export"
        | "copy_original_recording"
        | "discard_export_session"
        | "write_gif_export_frame_batch"
        | "check_ffmpeg_gif_support"
        | "finish_gif_export_with_ffmpeg" => matches!(role, "micro-capture"),
        "close_quick_chat"
        | "take_pending_quick_chat_context"
        | "acknowledge_quick_chat_context"
        | "get_image_preview"
        | "generate_ai_response"
        | "generate_ai_response_stream" => matches!(role, "quick-chat"),
        "open_main_settings" => matches!(role, "micro-capture" | "micro-meet" | "quick-chat"),
        "microdictate_report_layout" => matches!(role, "micro-dictate"),
        "micromeet_start_recording"
        | "micromeet_list_meetings"
        | "micromeet_get_meeting"
        | "micromeet_update_meeting"
        | "micromeet_add_meeting_tag"
        | "micromeet_remove_meeting_tag"
        | "micromeet_add_meeting_person"
        | "micromeet_remove_meeting_person"
        | "micromeet_list_registries"
        | "micromeet_set_step_done"
        | "micromeet_add_personal_step"
        | "micromeet_delete_step"
        | "micromeet_delete_meeting"
        | "micromeet_search"
        | "micromeet_export_meeting"
        | "micromeet_wav_peaks"
        | "micromeet_regenerate_summary"
        | "micromeet_cancel_summary"
        | "micromeet_delete_ai_step" => matches!(role, "micro-meet"),
        "micromeet_pause_recording" | "micromeet_stop_recording" | "micromeet_recording_status" => {
            matches!(role, "micro-meet" | "micro-meet-recorder")
        }
        "micromeet_set_track_muted" => matches!(role, "micro-meet-recorder"),
        "micromeet_show_main_window" => matches!(role, "main" | "micro-meet-recorder"),
        "micromeet_reveal_path" | "micromeet_get_config" | "micromeet_save_config" => {
            matches!(role, "main" | "micro-meet")
        }
        "pick_save_path" => matches!(role, "micro-capture" | "micro-meet"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_reads_only_include_the_calling_modules_configuration() {
        let settings = json!({"themeMode":"dark","providers":[{"id":"chat"}],"microMeet":{"providers":[{"id":"meeting"}]},"microRecord":{"recordingsDir":"fixture"},"shortcuts":{"quickChat":"ctrl+space","microMeet":"ctrl+alt+m"}});
        let chat = settings_for_reader("quick-chat", &settings).unwrap();
        assert!(chat.get("providers").is_some());
        assert!(chat.get("microMeet").is_none());
        assert!(chat.get("microRecord").is_none());
        assert!(chat["shortcuts"].get("microMeet").is_none());
        let overlay = settings_for_reader("micro-snap-overlay-display2", &settings).unwrap();
        assert_eq!(overlay, json!({"themeMode":"dark"}));
        assert!(settings_for_reader("unknown", &settings).is_err());
    }

    #[test]
    fn commands_deny_cross_app_and_unknown_callers() {
        for caller in [
            "quick-chat",
            "micro-snap-overlay",
            "capture-overlay-DISPLAY1",
            "micro-capture",
            "micro-meet-recorder",
            "micro-dictate",
            "unknown",
        ] {
            for command in [
                "store_provider_api_key",
                "delete_provider_api_key",
                "test_ai_provider_connection",
                "set_tray_visible",
                "set_autostart_enabled",
                "set_micro_record_shortcut",
            ] {
                assert!(!command_allowed(command, caller), "{caller} -> {command}");
            }
        }
        assert!(!command_allowed("micromeet_list_meetings", "quick-chat"));
        assert!(!command_allowed("finish_mp4_export", "micro-meet"));
        assert!(!command_allowed("generate_ai_response", "micro-capture"));
        assert!(!command_allowed("microdictate_start", "micro-snap-overlay"));
        assert!(!command_allowed("future_command", "main"));
        assert!(!command_allowed("load_settings", "unknown"));
        for (command, caller) in [
            ("start_region_recording", "capture-overlay-DISPLAY2"),
            ("stop_region_recording", "capture-controls"),
            ("finish_mp4_export", "micro-capture"),
            ("micromeet_pause_recording", "micro-meet-recorder"),
            ("micromeet_list_meetings", "micro-meet"),
            ("generate_ai_response_stream", "quick-chat"),
            ("store_provider_api_key", "main"),
        ] {
            assert!(command_allowed(command, caller), "{caller} -> {command}");
        }
    }

    #[test]
    fn chat_can_save_its_model_but_cannot_replace_provider_or_storage_settings() {
        let current = json!({"providers":[{"id":"original"}],"microMeet":{"storageDir":"unchanged"},"quickChat":{"captureSelection":false,"defaultModel":"old"}});
        let requested = json!({"providers":[],"microMeet":{"storageDir":"arbitrary"},"quickChat":{"captureSelection":true,"defaultModel":"new","reasoningModes":{"new":"off"}}});
        let result = settings_for_window("quick-chat", &current, requested).unwrap();
        assert_eq!(result["providers"], current["providers"]);
        assert_eq!(result["microMeet"], current["microMeet"]);
        assert_eq!(result["quickChat"]["captureSelection"], false);
        assert_eq!(result["quickChat"]["defaultModel"], "new");
        assert_eq!(result["quickChat"]["reasoningModes"]["new"], "off");
    }

    #[test]
    fn overlays_cannot_save_settings() {
        for label in [
            "micro-snap-overlay",
            "capture-overlay-1",
            "micro-dictate",
            "micro-meet-recorder",
            "micro-capture",
        ] {
            assert!(settings_for_window(label, &json!({}), json!({})).is_err());
        }
    }
}
