use crate::*;

impl AppHandle {
    pub fn global_shortcut(&self) -> &Self {
        self
    }
    fn shortcut(&self, action: &str, shortcut: &str) -> Result<bool, String> {
        bridge::call("shortcut", json!({"action":action,"shortcut":shortcut}))?
            .as_bool()
            .ok_or("Invalid shortcut reply".into())
    }
    pub fn register(&self, shortcut: &str) -> Result<(), String> {
        if self.shortcut("register", shortcut)? {
            Ok(())
        } else {
            Err("Сочетание занято".into())
        }
    }
    pub fn unregister(&self, shortcut: &str) -> Result<(), String> {
        if self.shortcut("unregister", shortcut)? {
            Ok(())
        } else {
            Err("Сочетание не снято".into())
        }
    }
    pub fn is_registered(&self, shortcut: &str) -> bool {
        self.shortcut("is_registered", shortcut).unwrap_or(false)
    }
}

// Electron only reports key down. Track the trigger key and the modifiers
// that could change microChat's Ctrl+C. Keep one waiter per binding.
#[cfg(windows)]
fn held(key: &str) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    let vk = match key {
        "alt" => 0x12,
        "shift" => 0x10,
        "ctrl" | "control" => 0x11,
        "super" | "win" | "meta" => {
            return unsafe { GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0 }
        }
        "space" => 32,
        "enter" => 13,
        "tab" => 9,
        "escape" => 27,
        "backspace" => 8,
        "delete" => 46,
        "insert" => 45,
        "home" => 36,
        "end" => 35,
        "pageup" => 33,
        "pagedown" => 34,
        "up" | "arrowup" => 38,
        "down" | "arrowdown" => 40,
        "left" | "arrowleft" => 37,
        "right" | "arrowright" => 39,
        k if k.len() == 1 => i32::from(k.as_bytes()[0].to_ascii_uppercase()),
        k if k.starts_with('f') => 111 + k[1..].parse::<i32>().unwrap_or_default(),
        _ => return false,
    };
    unsafe { GetAsyncKeyState(vk) < 0 }
}

pub fn trigger(shortcut: String, pressed: bool) -> Result<(), String> {
    let app = AppHandle;
    let Some(target) = all_shortcut_targets()
        .into_iter()
        .find(|t| shortcut_for_target(&app, *t) == shortcut)
    else {
        return Ok(());
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

        static KEYS: Mutex<Vec<String>> = Mutex::new(Vec::new());
        if !pressed {
            return Ok(());
        }
        {
            let mut keys = KEYS.lock().unwrap();
            if keys.contains(&shortcut) {
                return Ok(());
            }
            keys.push(shortcut.clone());
        }
        let source = if target == ShortcutTarget::QuickChat {
            unsafe { GetForegroundWindow() }
        } else {
            std::ptr::null_mut()
        };
        let result = run(target, true);
        let key = shortcut.rsplit('+').next().unwrap_or_default();
        while held(key) && !SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(12));
        }
        if target == ShortcutTarget::QuickChat {
            let modifiers_held = || ["ctrl", "alt", "shift", "super"].into_iter().any(held);
            let deadline = Instant::now() + Duration::from_millis(750);
            while modifiers_held()
                && Instant::now() < deadline
                && !SHUTDOWN_REQUESTED.load(Ordering::Acquire)
            {
                thread::sleep(Duration::from_millis(8));
            }
            if !SHUTDOWN_REQUESTED.load(Ordering::Acquire)
                && shortcut_for_target(&app, target) == shortcut
            {
                let source_still_focused =
                    !source.is_null() && unsafe { GetForegroundWindow() == source };
                toggle_quick_chat(&app, source_still_focused && !modifiers_held());
            }
            KEYS.lock().unwrap().retain(|s| s != &shortcut);
            return result;
        }
        KEYS.lock().unwrap().retain(|s| s != &shortcut);
        result?;
        run(target, false)
    }
    #[cfg(not(windows))]
    run(target, pressed)
}

fn run(target: ShortcutTarget, pressed: bool) -> Result<(), String> {
    if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
        return Ok(());
    }
    let app = AppHandle;
    let enabled = match target {
        ShortcutTarget::QuickChat => setting_bool(&app, "/apps/aiQuickChat", true),
        ShortcutTarget::MicroRecord => micro_record_enabled(&app),
        ShortcutTarget::MicroMeet | ShortcutTarget::MicroDictate => {
            setting_bool(&app, "/apps/microMeet", true)
        }
        ShortcutTarget::MicroSnap => setting_bool(&app, "/apps/microSnap", false),
    };
    if !enabled {
        // A release may still need to finish a dictation started before disabling Meet.
        if target == ShortcutTarget::MicroDictate && !pressed && micro_dictate::is_active(&app) {
            return micro_dictate::microdictate_finish(app);
        }
        return Ok(());
    }
    if matches!(
        (target, pressed),
        (ShortcutTarget::MicroSnap, true)
            | (
                ShortcutTarget::MicroMeet | ShortcutTarget::MicroRecord,
                false
            )
    ) && setting_bool(&app, "/closeOnRepeatShortcut", true)
    {
        let visible = |label: &str| {
            app.get_window(label)
                .filter(|window| window.is_visible().unwrap_or(false))
        };
        match target {
            ShortcutTarget::MicroSnap => {
                if app.windows().iter().any(|(label, window)| {
                    label.starts_with("micro-snap-") && window.is_visible().unwrap_or(false)
                }) {
                    return micro_snap::close_micro_snap(app);
                }
            }
            ShortcutTarget::MicroMeet => {
                if let Some(window) = visible("micro-meet") {
                    return window.hide();
                }
            }
            ShortcutTarget::MicroRecord => {
                #[cfg(windows)]
                if app.state::<micro_capture::CaptureState>().is_recording() {
                    return micro_capture::open_capture_overlay(&app);
                }
                if app.windows().iter().any(|(label, window)| {
                    label.starts_with("capture-overlay") && window.is_visible().unwrap_or(false)
                }) {
                    return micro_capture::cancel_capture_selection(app);
                }
                if let Some(window) = visible("micro-capture") {
                    return window.hide();
                }
            }
            _ => {}
        }
    }
    match target {
        ShortcutTarget::MicroSnap if pressed => micro_snap::open_micro_snap(&app),
        ShortcutTarget::MicroDictate if stored_micro_dictate_push_to_talk(&app) => {
            if pressed {
                micro_dictate::microdictate_begin(app)
            } else {
                micro_dictate::microdictate_finish(app)
            }
        }
        _ if pressed => Ok(()),
        ShortcutTarget::MicroDictate => micro_dictate::microdictate_toggle(app),
        ShortcutTarget::MicroRecord => micro_capture::open_capture_overlay(&app),
        ShortcutTarget::QuickChat => {
            toggle_quick_chat(&app, true);
            Ok(())
        }
        ShortcutTarget::MicroMeet => runtime::block_on(open_micro_meet(app)),
        ShortcutTarget::MicroSnap => Ok(()),
    }
}
