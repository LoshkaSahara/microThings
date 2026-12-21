//! Bounded, visual-only preferences shared between isolated MicroSnap windows.
use crate::host::{AppHandle, Window};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

static LOCK: Mutex<()> = Mutex::new(());
const MAX_BYTES: u64 = 32 * 1024;
const TOOLS: &[&str] = &[
    "text",
    "arrow",
    "line",
    "shape",
    "blur",
    "highlight",
    "step",
    "cursor",
    "image",
    "screen-image",
];

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::portable::config_dir(app)?.join("micro-snap-preferences.json"))
}

fn valid_property(key: &str, value: &Value) -> bool {
    let number = |lo: f64, hi: f64| value.as_f64().is_some_and(|v| v >= lo && v <= hi);
    let choice = |items: &[&str]| value.as_str().is_some_and(|v| items.contains(&v));
    match key {
        "color" | "strokeColor" | "borderColor" | "fillColor" | "backgroundColor" => {
            value.as_str().is_some_and(|v| {
                v.len() == 7
                    && v.starts_with('#')
                    && v.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
            })
        }
        "borderEnabled" | "strokeEnabled" | "fillEnabled" | "backgroundEnabled" | "bold"
        | "italic" | "underline" => value.is_boolean(),
        "borderWidth" | "lineWidth" | "markerWidth" => number(0.0, 64.0),
        "opacity" | "radius" => number(0.0, 100.0),
        "fillOpacity" | "backgroundOpacity" => number(0.0, 1.0),
        "fontSize" => number(8.0, 160.0),
        "blurAmount" => number(2.0, 32.0),
        "cursorSize" => number(25.0, 400.0),
        "borderStyle" | "lineStyle" => choice(&["solid", "dashed", "dotted", "double"]),
        "fillStyle" | "backgroundFillStyle" => {
            choice(&["solid", "hachure", "cross-hatch", "checker"])
        }
        "shapeType" => choice(&["rectangle", "ellipse", "circle", "triangle", "diamond"]),
        "blurShape" => choice(&["rectangle", "ellipse"]),
        "blurType" => choice(&["blur", "pixelate"]),
        "cursorStyle" => choice(&["default", "click"]),
        "startCap" | "endCap" => choice(&["none", "dot", "arrow"]),
        "textAlign" => choice(&["left", "center", "right"]),
        "textVerticalAlign" => choice(&["top", "middle", "bottom"]),
        "fontFamily" => choice(&[
            "Arial, sans-serif",
            "Inter, sans-serif",
            "Segoe UI, sans-serif",
            "Tahoma, sans-serif",
            "Verdana, sans-serif",
            "Georgia, serif",
            "'Times New Roman', serif",
            "Consolas, monospace",
        ]),
        _ => false,
    }
}

fn validate_patch(tool: &str, patch: &Value) -> bool {
    TOOLS.contains(&tool)
        && patch.as_object().is_some_and(|fields| {
            !fields.is_empty()
                && fields.len() <= 32
                && fields.iter().all(|(key, value)| valid_property(key, value))
        })
}

fn read(path: &Path) -> Value {
    let Some(value) = fs::metadata(path)
        .ok()
        .filter(|m| m.is_file() && m.len() <= MAX_BYTES)
        .and_then(|_| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return json!({});
    };
    let mut result = json!({});
    if let Some(tools) = value.as_object() {
        for (tool, patch) in tools {
            if validate_patch(tool, patch) {
                result[tool.as_str()] = patch.clone();
            }
        }
    }
    result
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn load(app: &AppHandle) -> Value {
    let Ok(_guard) = LOCK.lock() else {
        return json!({});
    };
    path(app).map(|p| read(&p)).unwrap_or_else(|_| json!({}))
}

pub(crate) fn save(window: Window, tool: String, patch: Value) -> Result<(), String> {
    crate::micro_snap::require_micro_snap_window(&window)?;
    if !validate_patch(&tool, &patch) {
        return Err("Некорректные параметры инструмента microSnap".into());
    }
    let _guard = LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать параметры microSnap")?;
    let path = path(window.app_handle())?;
    let mut all = read(&path);
    let target = all
        .as_object_mut()
        .expect("preferences object")
        .entry(tool)
        .or_insert_with(|| json!({}));
    target
        .as_object_mut()
        .expect("tool object")
        .extend(patch.as_object().expect("validated patch").clone());
    let bytes = serde_json::to_vec(&all).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Слишком много параметров microSnap".into());
    }
    crate::settings_store::write(path, bytes)
        .map_err(|e| format!("Не удалось сохранить параметры microSnap: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_visual_preferences() {
        assert!(validate_patch(
            "arrow",
            &json!({"borderWidth":4,"borderColor":"#FF0000"})
        ));
        assert!(validate_patch("line", &json!({"lineWidth":2,"opacity":50})));
        for patch in [
            json!({"src":"data:image/png;base64,test"}),
            json!({"text":"private"}),
            json!({"x1":2}),
            json!({"step":2}),
            json!({"borderWidth":65}),
            json!({"color":"invalid"}),
        ] {
            assert!(!validate_patch("arrow", &patch));
        }
        assert!(!validate_patch("select", &json!({"borderWidth":4})));
    }
}
