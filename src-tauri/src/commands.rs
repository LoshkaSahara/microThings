//! Typed mapping of renderer command names and camelCase arguments.
use crate::bridge::{arg, Channel};
use crate::*;

fn encode(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

pub async fn dispatch(
    command: &str,
    window: Window,
    mut args: Value,
    raw: Vec<u8>,
) -> Result<Value, String> {
    match command {
        "load_settings" => encode(invoke_load_settings(AppHandle, window)?),
        "save_settings" => {
            save_settings(AppHandle, window, arg(&mut args, "settings")?)?;
            Ok(Value::Null)
        }
        "list_audio_devices" => encode(audio_devices::list_audio_devices().await?),
        "copy_micro_snap_frame" => {
            copy_micro_snap_frame(window, raw).await?;
            Ok(Value::Null)
        }
        "close_micro_snap" => {
            close_micro_snap(window)?;
            Ok(Value::Null)
        }
        "save_micro_snap_preferences" => {
            snap_preferences::save(window, arg(&mut args, "tool")?, arg(&mut args, "patch")?)?;
            Ok(Value::Null)
        }
        "micro_snap_overlay_ready" => {
            micro_snap_overlay_ready(window)?;
            Ok(Value::Null)
        }
        "micro_snap_session_ready" => {
            micro_snap_session_ready(window)?;
            Ok(Value::Null)
        }
        "set_autostart_enabled" => encode(set_autostart_enabled(
            AppHandle,
            arg(&mut args, "enabled")?,
        )?),
        "is_autostart_enabled" => encode(is_autostart_enabled(AppHandle)?),
        "open_quick_chat" => {
            open_quick_chat(AppHandle).await?;
            Ok(Value::Null)
        }
        "open_micro_capture" => {
            open_micro_capture(AppHandle).await?;
            Ok(Value::Null)
        }
        "open_capture_selection" => {
            micro_capture::open_capture_selection(AppHandle).await?;
            Ok(Value::Null)
        }
        "cancel_capture_selection" => {
            micro_capture::cancel_capture_selection(AppHandle)?;
            Ok(Value::Null)
        }
        "list_capture_monitors" => encode(micro_capture::list_capture_monitors(AppHandle)?),
        "capture_overlay_webview_ready" => {
            micro_capture::capture_overlay_webview_ready(
                AppHandle,
                arg(&mut args, "overlayLabel")?,
            )?;
            Ok(Value::Null)
        }
        "log_capture_overlay_diagnostic" => {
            micro_capture::log_capture_overlay_diagnostic(arg(&mut args, "message")?);
            Ok(Value::Null)
        }
        "start_region_recording" => {
            micro_capture::start_region_recording(
                AppHandle,
                ipc_scope::FlatArgs(serde_json::from_value(args).map_err(|e| e.to_string())?),
            )
            .await?;
            Ok(Value::Null)
        }
        "set_capture_muted" => {
            micro_capture::set_capture_muted(AppHandle.state(), arg(&mut args, "muted")?)?;
            Ok(Value::Null)
        }
        "set_capture_paused" => {
            micro_capture::set_capture_paused(AppHandle.state(), arg(&mut args, "paused")?)?;
            Ok(Value::Null)
        }
        "stop_region_recording" => {
            micro_capture::stop_region_recording(AppHandle, AppHandle.state()).await?;
            Ok(Value::Null)
        }
        "take_pending_capture_recording" => encode(micro_capture::take_pending_capture_recording(
            AppHandle.state(),
        )),
        "create_export_session" => encode(micro_capture::create_export_session(AppHandle)?),
        "log_export_diagnostic" => {
            micro_capture::log_export_diagnostic(arg(&mut args, "message")?);
            Ok(Value::Null)
        }
        "write_export_frame_batch" => {
            micro_capture::write_export_frame_batch(
                AppHandle,
                arg(&mut args, "sessionId")?,
                arg(&mut args, "startIndex")?,
                arg(&mut args, "frames")?,
            )?;
            Ok(Value::Null)
        }
        "write_export_mp4_blob_chunk" => {
            write_export_mp4_blob_chunk(
                AppHandle,
                arg(&mut args, "sessionId")?,
                arg(&mut args, "chunkIndex")?,
                arg(&mut args, "chunkBase64")?,
            )?;
            Ok(Value::Null)
        }
        "finish_media_recorder_mp4_export" => {
            finish_media_recorder_mp4_export(
                AppHandle,
                ipc_scope::FlatArgs(serde_json::from_value(args).map_err(|e| e.to_string())?),
            )
            .await?;
            Ok(Value::Null)
        }
        "check_ffmpeg_h264_support" => encode(check_ffmpeg_h264_support(AppHandle)),
        "optimize_mp4_h264_ffmpeg" => encode(
            optimize_mp4_h264_ffmpeg(
                AppHandle,
                arg(&mut args, "outputPath")?,
                arg(&mut args, "qualityPreset")?,
                arg(&mut args, "audioMix")?,
                arg(&mut args, "preserveVideo")?,
                arg(&mut args, "targetFps")?,
            )
            .await?,
        ),
        "finish_mp4_export" => {
            micro_capture::finish_mp4_export(
                AppHandle,
                ipc_scope::FlatArgs(serde_json::from_value(args).map_err(|e| e.to_string())?),
            )
            .await?;
            Ok(Value::Null)
        }
        "copy_original_recording" => {
            micro_capture::copy_original_recording(
                AppHandle,
                arg(&mut args, "sourcePath")?,
                arg(&mut args, "outputPath")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "discard_export_session" => {
            micro_capture::discard_export_session(AppHandle, arg(&mut args, "sessionId")?)?;
            Ok(Value::Null)
        }
        "write_gif_export_frame_batch" => {
            micro_capture::write_gif_export_frame_batch(
                AppHandle,
                arg(&mut args, "sessionId")?,
                arg(&mut args, "startIndex")?,
                arg(&mut args, "width")?,
                arg(&mut args, "height")?,
                arg(&mut args, "frames")?,
            )?;
            Ok(Value::Null)
        }
        "check_ffmpeg_gif_support" => encode(micro_capture::check_ffmpeg_gif_support(AppHandle)),
        "finish_gif_export_with_ffmpeg" => encode(
            micro_capture::finish_gif_export_with_ffmpeg(
                AppHandle,
                window,
                arg(&mut args, "sessionId")?,
                arg(&mut args, "frameCount")?,
                arg(&mut args, "fps")?,
                arg(&mut args, "width")?,
                arg(&mut args, "height")?,
            )
            .await?,
        ),
        "close_quick_chat" => {
            close_quick_chat(AppHandle)?;
            Ok(Value::Null)
        }
        "open_main_settings" => {
            open_main_settings(AppHandle, arg(&mut args, "section")?)?;
            Ok(Value::Null)
        }
        "take_pending_quick_chat_context" => {
            encode(take_pending_quick_chat_context(AppHandle.state()))
        }
        "acknowledge_quick_chat_context" => {
            acknowledge_quick_chat_context(arg(&mut args, "id")?, AppHandle.state());
            Ok(Value::Null)
        }
        "set_quick_chat_shortcut" => encode(set_quick_chat_shortcut(
            AppHandle,
            arg(&mut args, "shortcut")?,
        )?),
        "pause_quick_chat_shortcut" => {
            pause_quick_chat_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "resume_quick_chat_shortcut" => {
            resume_quick_chat_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "set_micro_record_shortcut" => encode(set_micro_record_shortcut(
            AppHandle,
            arg(&mut args, "shortcut")?,
        )?),
        "set_micro_record_enabled" => {
            set_micro_record_enabled_command(AppHandle, arg(&mut args, "enabled")?)?;
            Ok(Value::Null)
        }
        "pause_micro_record_shortcut" => {
            pause_micro_record_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "resume_micro_record_shortcut" => {
            resume_micro_record_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "set_micro_meet_shortcut" => encode(set_micro_meet_shortcut(
            AppHandle,
            arg(&mut args, "shortcut")?,
        )?),
        "pause_micro_meet_shortcut" => {
            pause_micro_meet_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "resume_micro_meet_shortcut" => {
            resume_micro_meet_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "open_micro_meet" => {
            open_micro_meet(AppHandle).await?;
            Ok(Value::Null)
        }
        "set_micro_dictate_shortcut" => encode(set_micro_dictate_shortcut(
            AppHandle,
            arg(&mut args, "shortcut")?,
        )?),
        "pause_micro_dictate_shortcut" => {
            pause_micro_dictate_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "resume_micro_dictate_shortcut" => {
            resume_micro_dictate_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "microdictate_start" => {
            micro_dictate::microdictate_start(AppHandle)?;
            Ok(Value::Null)
        }
        "microdictate_stop" => {
            micro_dictate::microdictate_stop(AppHandle)?;
            Ok(Value::Null)
        }
        "microdictate_report_layout" => {
            micro_dictate::microdictate_report_layout(AppHandle.state(), arg(&mut args, "width")?);
            Ok(Value::Null)
        }
        "micromeet_start_recording" => encode(micro_meet::micromeet_start_recording(
            AppHandle,
            AppHandle.state(),
        )?),
        "micromeet_pause_recording" => {
            micro_meet::micromeet_pause_recording(
                AppHandle,
                AppHandle.state(),
                arg(&mut args, "paused")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_set_track_muted" => {
            micro_meet::micromeet_set_track_muted(
                AppHandle,
                AppHandle.state(),
                arg(&mut args, "track")?,
                arg(&mut args, "muted")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_stop_recording" => {
            micro_meet::micromeet_stop_recording(AppHandle, AppHandle.state())?;
            Ok(Value::Null)
        }
        "micromeet_recording_status" => {
            encode(micro_meet::micromeet_recording_status(AppHandle.state()))
        }
        "micromeet_show_main_window" => {
            micromeet_show_main_window(AppHandle)?;
            Ok(Value::Null)
        }
        "micromeet_list_meetings" => encode(micro_meet::micromeet_list_meetings(AppHandle)),
        "micromeet_get_meeting" => encode(micro_meet::micromeet_get_meeting(
            AppHandle,
            arg(&mut args, "id")?,
        )?),
        "micromeet_update_meeting" => {
            micro_meet::micromeet_update_meeting(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "patch")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_add_meeting_tag" => {
            micro_meet::micromeet_add_meeting_tag(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "value")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_remove_meeting_tag" => {
            micro_meet::micromeet_remove_meeting_tag(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "value")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_add_meeting_person" => {
            micro_meet::micromeet_add_meeting_person(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "value")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_remove_meeting_person" => {
            micro_meet::micromeet_remove_meeting_person(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "value")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_list_registries" => encode(micro_meet::micromeet_list_registries(AppHandle)),
        "micromeet_set_step_done" => {
            micro_meet::micromeet_set_step_done(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "stepId")?,
                arg(&mut args, "done")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_add_personal_step" => encode(micro_meet::micromeet_add_personal_step(
            AppHandle,
            arg(&mut args, "id")?,
            arg(&mut args, "task")?,
        )?),
        "micromeet_delete_step" => {
            micro_meet::micromeet_delete_step(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "stepId")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_delete_meeting" => {
            micro_meet::micromeet_delete_meeting(
                AppHandle,
                window,
                arg(&mut args, "id")?,
                arg(&mut args, "deleteAudio")?,
            )?;
            Ok(Value::Null)
        }
        "micromeet_search" => encode(micro_meet::micromeet_search(
            AppHandle,
            arg(&mut args, "query")?,
        )),
        "micromeet_export_meeting" => encode(micro_meet::micromeet_export_meeting(
            AppHandle,
            arg(&mut args, "id")?,
            arg(&mut args, "targetPath")?,
        )?),
        "micromeet_reveal_path" => {
            micro_meet::micromeet_reveal_path(AppHandle, arg(&mut args, "path")?)?;
            Ok(Value::Null)
        }
        "micromeet_get_config" => encode(micro_meet::micromeet_get_config(AppHandle)?),
        "micromeet_save_config" => encode(micro_meet::micromeet_save_config(
            AppHandle,
            window,
            arg(&mut args, "patch")?,
        )?),
        "micromeet_wav_peaks" => encode(
            micro_meet::micromeet_wav_peaks(
                AppHandle,
                arg(&mut args, "path")?,
                arg(&mut args, "buckets")?,
            )
            .await?,
        ),
        "micromeet_regenerate_summary" => {
            micro_meet::micromeet_regenerate_summary(AppHandle, arg(&mut args, "id")?)?;
            Ok(Value::Null)
        }
        "micromeet_cancel_summary" => {
            micro_meet::micromeet_cancel_summary(AppHandle, arg(&mut args, "id")?)?;
            Ok(Value::Null)
        }
        "micromeet_delete_ai_step" => {
            micro_meet::micromeet_delete_ai_step(
                AppHandle,
                arg(&mut args, "id")?,
                arg(&mut args, "index")?,
            )?;
            Ok(Value::Null)
        }
        "set_micro_snap_shortcut" => encode(set_micro_snap_shortcut(
            AppHandle,
            arg(&mut args, "shortcut")?,
        )?),
        "pause_micro_snap_shortcut" => {
            pause_micro_snap_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "resume_micro_snap_shortcut" => {
            resume_micro_snap_shortcut(AppHandle)?;
            Ok(Value::Null)
        }
        "set_tray_visible" => {
            set_tray_visible(AppHandle, arg(&mut args, "visible")?)?;
            Ok(Value::Null)
        }
        "get_image_preview" => encode(get_image_preview(
            AppHandle,
            window,
            arg(&mut args, "path")?,
        )?),
        "pick_save_path" => encode(
            path_scope::pick_save_path(
                AppHandle,
                arg(&mut args, "title")?,
                arg(&mut args, "defaultPath")?,
                arg(&mut args, "filters")?,
            )
            .await?,
        ),
        "pick_open_paths" => encode(
            path_scope::pick_open_paths(
                AppHandle,
                arg(&mut args, "title")?,
                arg(&mut args, "directory")?,
                arg(&mut args, "multiple")?,
                arg(&mut args, "filters")?,
            )
            .await?,
        ),
        "store_provider_api_key" => {
            ai_providers::store_provider_api_key(
                window,
                arg(&mut args, "providerId")?,
                arg(&mut args, "apiKey")?,
            )?;
            Ok(Value::Null)
        }
        "delete_provider_api_key" => {
            ai_providers::delete_provider_api_key(window, arg(&mut args, "providerId")?)?;
            Ok(Value::Null)
        }
        "test_ai_provider_connection" => encode(
            ai_providers::test_ai_provider_connection(
                window,
                arg(&mut args, "provider")?,
                arg(&mut args, "apiKey")?,
            )
            .await?,
        ),
        "generate_ai_response" => encode(
            invoke_generate_ai_response(
                AppHandle,
                window,
                arg(&mut args, "providerId")?,
                arg(&mut args, "modelId")?,
                arg(&mut args, "messages")?,
                arg(&mut args, "providersScope")?,
            )
            .await?,
        ),
        "generate_ai_response_stream" => {
            invoke_generate_ai_response_stream(
                AppHandle,
                window,
                arg(&mut args, "providerId")?,
                arg(&mut args, "modelId")?,
                arg(&mut args, "messages")?,
                arg(&mut args, "thinkingMode")?,
                Channel::new(arg(&mut args, "onEvent")?),
            )
            .await?;
            Ok(Value::Null)
        }
        _ => Err("Unknown command".into()),
    }
}
