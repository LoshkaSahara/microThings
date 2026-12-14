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

// Electron only reports key down. Query just the registered trigger key until
// release, never the keyboard as a whole. Keep a single waiter per binding.
#[cfg(windows)]
fn held(key: &str) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    let vk = match key {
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
        static KEYS: Mutex<Vec<String>> = Mutex::new(Vec::new());
        if !pressed || KEYS.lock().unwrap().contains(&shortcut) {
            return Ok(());
        }
        {
            let mut keys = KEYS.lock().unwrap();
            if keys.contains(&shortcut) {
                return Ok(());
            }
            keys.push(shortcut.clone());
        }
        let result = run(target, true);
        let key = shortcut.rsplit('+').next().unwrap_or_default();
        while held(key) && !SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(12));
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
            toggle_quick_chat(&app);
            Ok(())
        }
        ShortcutTarget::MicroMeet => runtime::block_on(open_micro_meet(app)),
        ShortcutTarget::MicroSnap => Ok(()),
    }
}
