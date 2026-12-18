//! Native commands address logical windows only. Electron owns the BrowserWindows
//! and maps labels to resources, native handles and live webContents.
use crate::bridge;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone)]
pub struct AppHandle;

pub type State<'a, T> = &'a T;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct PhysicalPosition<T = i32> {
    pub x: T,
    pub y: T,
}
impl<T> PhysicalPosition<T> {
    pub fn new(x: T, y: T) -> Self {
        Self { x, y }
    }
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct PhysicalSize<T = u32> {
    pub width: T,
    pub height: T,
}
impl<T> PhysicalSize<T> {
    pub fn new(width: T, height: T) -> Self {
        Self { width, height }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Monitor {
    name: String,
    position: PhysicalPosition,
    size: PhysicalSize,
    scale_factor: f64,
    primary: bool,
}
impl Monitor {
    pub fn name(&self) -> Option<&String> {
        (!self.name.is_empty()).then_some(&self.name)
    }
    pub fn position(&self) -> &PhysicalPosition {
        &self.position
    }
    pub fn size(&self) -> &PhysicalSize {
        &self.size
    }
    pub fn scale_factor(&self) -> f64 {
        self.scale_factor
    }
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|error| error.to_string())
}

impl AppHandle {
    pub fn windows(&self) -> Vec<(String, Window)> {
        let labels: Vec<String> = bridge::call("windows", json!({}))
            .and_then(decode)
            .unwrap_or_default();
        labels
            .into_iter()
            .map(|label| {
                let window = Window::new(&label);
                (label, window)
            })
            .collect()
    }
    pub fn get_window(&self, label: &str) -> Option<Window> {
        self.windows()
            .into_iter()
            .find(|(key, _)| key == label)
            .map(|(_, window)| window)
    }
    pub fn available_monitors(&self) -> Result<Vec<Monitor>, String> {
        #[cfg(target_os = "windows")]
        {
            win32_monitors()
        }
        #[cfg(not(target_os = "windows"))]
        {
            decode(bridge::call("monitors", json!({}))?)
        }
    }
    pub fn primary_monitor(&self) -> Result<Option<Monitor>, String> {
        Ok(self.available_monitors()?.into_iter().find(|m| m.primary))
    }
    pub fn emit(&self, event: &str, payload: impl Serialize) -> Result<(), String> {
        let label = match event {
            "microcapture-mp4-encode-progress" => "micro-capture",
            "microdictate-event" => "micro-dictate",
            "microchat-shortcut-changed"
            | "microrecord-shortcut-changed"
            | "micromeet-shortcut-changed"
            | "microsnap-shortcut-changed"
            | "microdictate-shortcut-changed" => "*",
            _ => return Err("Неизвестный адресат события".into()),
        };
        bridge::emit(label, event, payload)
    }
}

#[derive(Clone)]
pub struct Window(String);
impl Window {
    pub fn new(label: &str) -> Self {
        Self(label.to_owned())
    }
    pub fn label(&self) -> &str {
        &self.0
    }
    pub fn app_handle(&self) -> &AppHandle {
        &AppHandle
    }
    fn action(&self, action: &str, value: impl Serialize) -> Result<Value, String> {
        bridge::call(
            "window",
            json!({"label":self.label(),"action":action,"value":value}),
        )
    }
    pub fn emit(&self, event: &str, payload: impl Serialize) -> Result<(), String> {
        bridge::emit(self.label(), event, payload)
    }
    pub fn show(&self) -> Result<(), String> {
        self.action("show", ()).map(drop)
    }
    #[cfg(target_os = "windows")]
    pub fn show_inactive(&self) -> Result<(), String> {
        self.action("show_inactive", ()).map(drop)
    }
    #[cfg(target_os = "windows")]
    pub fn set_snap_bounds(
        &self,
        position: PhysicalPosition,
        size: PhysicalSize,
    ) -> Result<(), String> {
        self.action(
            "set_snap_bounds",
            json!({"x":position.x,"y":position.y,"width":size.width,"height":size.height}),
        )
        .map(drop)
    }
    pub fn hide(&self) -> Result<(), String> {
        self.action("hide", ()).map(drop)
    }
    pub fn close(&self) -> Result<(), String> {
        self.action("close", ()).map(drop)
    }
    pub fn destroy(&self) -> Result<(), String> {
        self.action("destroy", ()).map(drop)
    }
    pub fn center(&self) -> Result<(), String> {
        self.action("center", ()).map(drop)
    }
    pub fn set_focus(&self) -> Result<(), String> {
        self.action("set_focus", ()).map(drop)
    }
    pub fn is_focused(&self) -> Result<bool, String> {
        decode(self.action("is_focused", ())?)
    }
    pub fn is_visible(&self) -> Result<bool, String> {
        decode(self.action("is_visible", ())?)
    }
    pub fn set_ignore_cursor_events(&self, ignore: bool) -> Result<(), String> {
        self.action("set_ignore_cursor_events", ignore).map(drop)
    }
    pub fn available_monitors(&self) -> Result<Vec<Monitor>, String> {
        AppHandle.available_monitors()
    }
    pub fn current_monitor(&self) -> Result<Option<Monitor>, String> {
        decode(self.action("current_monitor", ())?)
    }
    pub fn set_position(&self, value: PhysicalPosition) -> Result<(), String> {
        self.action("set_position", value).map(drop)
    }
    pub fn outer_size(&self) -> Result<PhysicalSize, String> {
        decode(self.action("outer_size", ())?)
    }
    #[cfg(target_os = "windows")]
    pub fn outer_position(&self) -> Result<PhysicalPosition, String> {
        decode(self.action("outer_position", ())?)
    }
    #[cfg(target_os = "windows")]
    pub fn inner_size(&self) -> Result<PhysicalSize, String> {
        decode(self.action("inner_size", ())?)
    }
    #[cfg(target_os = "windows")]
    pub fn set_size(&self, value: PhysicalSize) -> Result<(), String> {
        self.action("set_size", value).map(drop)
    }
    #[cfg(target_os = "windows")]
    pub fn set_content_protected(&self, value: bool) -> Result<(), String> {
        self.action("set_content_protected", value).map(drop)
    }
    #[cfg(target_os = "windows")]
    pub fn native_handle(&self) -> Result<windows_sys::Win32::Foundation::HWND, String> {
        let handle: isize = decode(self.action("handle", ())?)?;
        if handle == 0 {
            return Err("Недоступен дескриптор окна".to_owned());
        }
        Ok(handle as _)
    }
}

pub struct WindowBuilder {
    label: String,
    options: Value,
}
impl WindowBuilder {
    pub fn new(label: &str) -> Self {
        Self {
            label: label.to_owned(),
            options: json!({"label":label}),
        }
    }
    fn option(mut self, key: &str, value: impl Serialize) -> Self {
        self.options[key] = json!(value);
        self
    }
    pub fn init(self, data: Value) -> Self {
        self.option("init", data)
    }
    pub fn title(self, title: &str) -> Self {
        self.option("title", title)
    }
    pub fn position(self, x: f64, y: f64) -> Self {
        self.option("x", x).option("y", y)
    }
    pub fn inner_size(self, w: f64, h: f64) -> Self {
        self.option("width", w).option("height", h)
    }
    pub fn min_inner_size(self, w: f64, h: f64) -> Self {
        self.option("minWidth", w).option("minHeight", h)
    }
    pub fn resizable(self, flag: bool) -> Self {
        self.option("resizable", flag)
    }
    pub fn decorations(self, flag: bool) -> Self {
        self.option("decorations", flag)
    }
    pub fn transparent(self, flag: bool) -> Self {
        self.option("transparent", flag)
    }
    pub fn always_on_top(self, flag: bool) -> Self {
        self.option("alwaysOnTop", flag)
    }
    pub fn skip_taskbar(self, flag: bool) -> Self {
        self.option("skipTaskbar", flag)
    }
    pub fn shadow(self, flag: bool) -> Self {
        self.option("shadow", flag)
    }
    pub fn focused(self, flag: bool) -> Self {
        self.option("focused", flag)
    }
    pub fn focusable(self, flag: bool) -> Self {
        self.option("focusable", flag)
    }
    pub fn visible(self, flag: bool) -> Self {
        self.option("visible", flag)
    }
    pub fn center(self) -> Self {
        self.option("center", true)
    }
    #[cfg(target_os = "windows")]
    pub fn content_protected(self, flag: bool) -> Self {
        self.option("contentProtected", flag)
    }
    pub fn build(self) -> Result<Window, String> {
        bridge::call("create", self.options)?;
        Ok(Window(self.label))
    }
}

// Chromium's friendly display labels are not WGC device names. Get the name,
// physical desktop rectangle and effective DPI from the same HMONITOR.
#[cfg(target_os = "windows")]
pub fn init_dpi() {
    use windows_sys::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    // SAFETY: this process never creates native windows, and this runs at startup.
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

#[cfg(target_os = "windows")]
fn win32_monitors() -> Result<Vec<Monitor>, String> {
    use windows_sys::Win32::{
        Foundation::{LPARAM, RECT},
        Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW},
        UI::{
            HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI},
            WindowsAndMessaging::MONITORINFOF_PRIMARY,
        },
    };
    unsafe extern "system" fn collect(
        handle: HMONITOR,
        _dc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> i32 {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        let (mut dpi_x, mut dpi_y) = (0, 0);
        // SAFETY: EnumDisplayMonitors provides a valid handle and invokes this
        // synchronously. The buffer size identifies the extended structure.
        if unsafe { GetMonitorInfoW(handle, &mut info.monitorInfo) } == 0
            || unsafe { GetDpiForMonitor(handle, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) } < 0
            || dpi_x == 0
        {
            return 0;
        }
        let rect = info.monitorInfo.rcMonitor;
        let len = info
            .szDevice
            .iter()
            .position(|&x| x == 0)
            .unwrap_or(info.szDevice.len());
        // SAFETY: data points to the local Vec below for the entire synchronous call.
        let output = unsafe { &mut *(data as *mut Vec<Monitor>) };
        output.push(Monitor {
            name: String::from_utf16_lossy(&info.szDevice[..len]),
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            scale_factor: f64::from(dpi_x) / 96.0,
            position: PhysicalPosition::new(rect.left, rect.top),
            size: PhysicalSize::new(
                rect.right.abs_diff(rect.left),
                rect.bottom.abs_diff(rect.top),
            ),
        });
        1
    }
    let mut monitors = Vec::new();
    // SAFETY: no aliasing reference to monitors exists while collect runs.
    let ok = unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(collect),
            std::ptr::addr_of_mut!(monitors) as LPARAM,
        )
    };
    if ok == 0 || monitors.is_empty() {
        return Err("Windows не удалось получить данные мониторов".into());
    }
    Ok(monitors)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unclassified_events_cannot_broadcast() {
        assert!(AppHandle.emit("unknown", ()).is_err());
    }
    #[test]
    fn monitor_coordinates_preserve_signed_physical_bounds() {
        let display: Monitor = decode(json!({"name":"display", "position":{"x":-2560,"y":-80},
            "size":{"width":2560,"height":1440},"primary":false,"scaleFactor":1.5}))
        .unwrap();
        assert_eq!(display.position().x, -2560);
        assert_eq!(display.size().width, 2560);
        assert_eq!(display.scale_factor(), 1.5);
    }
}
