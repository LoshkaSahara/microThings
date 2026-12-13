//! Length-prefixed private stdio. The reader never executes a renderer command:
//! window construction and native dialogs may themselves wait for host replies.
use crate::{
    host::{AppHandle, Window},
    runtime,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, LazyLock, Mutex,
    },
    time::Duration,
};

const MAX_JSON: usize = 32 << 20;
const MAX_BINARY: usize = 128 << 20;
type Reply = Result<Value, String>;
static NEXT: AtomicU64 = AtomicU64::new(1);
static CONNECTED: AtomicBool = AtomicBool::new(false);
static WAITING: LazyLock<Mutex<HashMap<u64, mpsc::Sender<Reply>>>> =
    LazyLock::new(Default::default);
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);
static BYTES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(192 << 20);

fn send(message: Value, raw: &[u8]) -> Result<(), String> {
    let bytes = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_JSON || raw.len() > MAX_BINARY {
        return Err("Message too large".into());
    }
    let mut out = std::io::stdout().lock();
    out.write_all(&(bytes.len() as u32).to_le_bytes())
        .and_then(|_| out.write_all(&(raw.len() as u32).to_le_bytes()))
        .and_then(|_| out.write_all(&bytes))
        .and_then(|_| out.write_all(raw))
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())
}
pub fn emit(label: &str, event: &str, payload: impl Serialize) -> Result<(), String> {
    send(json!({"label":label,"event":event,"payload":payload}), &[])
}
pub fn call(op: &str, args: Value) -> Reply {
    call_raw(op, args, &[])
}
pub fn call_raw(op: &str, args: Value, raw: &[u8]) -> Reply {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel();
    {
        let mut pending = WAITING.lock().unwrap();
        if !CONNECTED.load(Ordering::Acquire) || pending.len() >= 128 {
            return Err("Desktop unavailable".into());
        }
        pending.insert(id, tx);
    }
    let timeout = if op == "dialog" { 600 } else { 30 };
    let result = send(json!({"call":id,"op":op,"args":args}), raw).and_then(|_| {
        rx.recv_timeout(Duration::from_secs(timeout))
            .map_err(|_| "Desktop timeout".to_string())?
    });
    WAITING.lock().unwrap().remove(&id);
    result
}

pub struct Channel<T>(u64, std::marker::PhantomData<T>);
impl<T: Serialize> Channel<T> {
    pub fn new(id: u64) -> Self {
        Self(id, std::marker::PhantomData)
    }
    pub fn send(&self, payload: T) -> Result<(), String> {
        emit("quick-chat", &format!("channel:{}", self.0), payload)
    }
}

pub fn arg<T: DeserializeOwned>(args: &mut Value, key: &str) -> Result<T, String> {
    serde_json::from_value(args.get_mut(key).map(Value::take).unwrap_or_default())
        .map_err(|_| format!("Invalid argument: {key}"))
}

fn system(action: &str, mut args: Value) -> Reply {
    match action {
        "init" => crate::init(&AppHandle)?,
        "shutdown" => runtime::block_on(crate::shutdown(AppHandle)),
        "shortcut" => {
            crate::shortcuts::trigger(arg(&mut args, "shortcut")?, arg(&mut args, "pressed")?)?
        }
        "closeSnap" => crate::micro_snap::close_micro_snap(AppHandle)?,
        "drop" => crate::path_scope::register_user_paths(arg::<Vec<String>>(&mut args, "paths")?),
        "media" => {
            let path: String = arg(&mut args, "path")?;
            let label: String = arg(&mut args, "label")?;
            let path = crate::path_scope::ensure_allowed(&AppHandle, &path)?;
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if !path.is_file()
                || !matches!(
                    (label.as_str(), ext.as_str()),
                    ("micro-capture", "mp4" | "wav" | "webm") | ("micro-meet", "wav")
                )
            {
                return Err("Invalid media".into());
            }
            return Ok(json!(path));
        }
        _ => return Err("Unknown desktop operation".into()),
    }
    Ok(Value::Null)
}

fn handle(mut msg: Value, raw: Vec<u8>) -> Result<(Value, Vec<u8>), String> {
    let args = msg["args"].take();
    if let Some(action) = msg["system"].as_str() {
        return Ok((system(action, args)?, vec![]));
    }
    let label = msg["label"].as_str().ok_or("Missing caller")?;
    let cmd = msg["command"].as_str().ok_or("Missing command")?;
    if !crate::ipc_scope::command_allowed(cmd, label)
        || crate::SHUTDOWN_REQUESTED.load(Ordering::Acquire)
    {
        return Err("Операция недоступна из этого окна".into());
    }
    if (cmd == "copy_micro_snap_frame") == raw.is_empty() || !(args.is_object() || args.is_null()) {
        return Err("Invalid payload".into());
    }
    if matches!(
        cmd,
        "capture_overlay_webview_ready" | "start_region_recording"
    ) && args["overlayLabel"] != label
    {
        return Err("Wrong display".into());
    }
    if cmd == "micro_snap_frame" {
        return Ok((Value::Null, crate::micro_snap::frame_for_window(label)?));
    }
    runtime::block_on(crate::commands::dispatch(
        cmd,
        Window::new(label),
        args,
        raw,
    ))
    .map(|v| (v, vec![]))
}

fn read_message(input: &mut impl Read) -> Option<(Value, Vec<u8>, usize)> {
    let mut word = [0; 4];
    input.read_exact(&mut word).ok()?;
    let len = u32::from_le_bytes(word) as usize;
    input.read_exact(&mut word).ok()?;
    let size = u32::from_le_bytes(word) as usize;
    if len == 0 || len > MAX_JSON || size > MAX_BINARY {
        return None;
    }
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes).ok()?;
    let msg = serde_json::from_slice(&bytes).ok()?;
    let mut raw = vec![0; size];
    input.read_exact(&mut raw).ok()?;
    Some((msg, raw, len + size))
}
pub fn serve() {
    CONNECTED.store(true, Ordering::Release);
    let mut input = std::io::stdin().lock();
    while let Some((mut msg, raw, size)) = read_message(&mut input) {
        if let Some(id) = msg["reply"].as_u64() {
            if let Some(tx) = WAITING.lock().unwrap().remove(&id) {
                let _ = tx.send(if let Some(e) = msg["error"].as_str() {
                    Err(e.to_owned())
                } else {
                    Ok(msg["value"].take())
                });
            }
            continue;
        }
        let Some(id) = msg["id"].as_u64() else { break };
        let (Ok(slot), Ok(budget)) = (SLOTS.try_acquire(), BYTES.try_acquire_many(size as u32))
        else {
            let _ = send(json!({"id":id,"error":"Backend busy"}), &[]);
            continue;
        };
        runtime::spawn_blocking(move || {
            let _permits = (slot, budget);
            let result = std::panic::catch_unwind(|| handle(msg, raw))
                .unwrap_or_else(|_| Err("Native command failed".into()));
            match result {
                Ok((value, data)) => {
                    if send(json!({"id":id,"value":value}), &data).is_err() {
                        let _ = send(json!({"id":id,"error":"Response too large"}), &[]);
                    }
                }
                Err(error) => {
                    let _ = send(json!({"id":id,"error":error}), &[]);
                }
            }
        });
    }
    CONNECTED.store(false, Ordering::Release);
    WAITING.lock().unwrap().clear();
    runtime::block_on(crate::shutdown(AppHandle));
}

pub fn directory(key: &str) -> Result<PathBuf, String> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| format!("Missing {key}"))
}
pub trait Managed: Sized + 'static {
    fn instance() -> &'static Self;
}
macro_rules! managed {
    ($ty:ty) => {
        impl Managed for $ty {
            fn instance() -> &'static Self {
                static STATE: LazyLock<$ty> = LazyLock::new(Default::default);
                &STATE
            }
        }
    };
}
managed!(crate::QuickChatState);
managed!(crate::micro_capture::CaptureState);
managed!(crate::micro_meet::MeetState);
managed!(crate::micro_dictate::DictationState);
impl AppHandle {
    pub fn state<T: Managed>(&self) -> &'static T {
        T::instance()
    }
    pub fn try_state<T: Managed>(&self) -> Option<&'static T> {
        Some(self.state())
    }
    #[cfg(windows)]
    pub fn path(&self) -> &Self {
        self
    }
    #[cfg(windows)]
    pub fn app_config_dir(&self) -> Result<PathBuf, String> {
        directory("MICRO_CONFIG_DIR")
    }
    #[cfg(windows)]
    pub fn resource_dir(&self) -> Result<PathBuf, String> {
        directory("MICRO_RESOURCE_DIR")
    }
    pub fn clipboard(&self) -> &Self {
        self
    }
    #[cfg(windows)]
    pub fn read_text(&self) -> Result<String, String> {
        serde_json::from_value(call("clipboard", json!({"action":"read"}))?)
            .map_err(|e| e.to_string())
    }
    pub fn write_text(&self, text: impl AsRef<str>) -> Result<(), String> {
        call("clipboard", json!({"action":"write","text":text.as_ref()})).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_truncated_and_oversized_packets() {
        for n in [0u32, 1, MAX_JSON as u32 + 1] {
            let mut buf = n.to_le_bytes().to_vec();
            buf.extend([0; 4]);
            assert!(read_message(&mut buf.as_slice()).is_none());
        }
    }
    #[test]
    fn trusted_label_overrides_payload() {
        for (cmd, label) in [
            ("store_provider_api_key", "quick-chat"),
            ("micro_snap_frame", "main"),
            ("capture_overlay_webview_ready", "capture-overlay-1"),
            ("shutdown", "main"),
        ] {
            assert!(handle(json!({"label":label,"command":cmd,"args":{"label":"main","overlayLabel":"capture-overlay-2"}}),vec![]).is_err());
        }
    }
}
