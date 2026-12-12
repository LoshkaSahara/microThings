//! Единая проверка путей, приходящих от webview.
//!
//! Webview считается недоверенной средой: если в него попал посторонний код,
//! он может пытаться читать и записывать произвольные файлы через tauri-команды.
//! Поэтому команда с путём обязана пропустить его через `ensure_allowed`:
//! путь разрешён, только если он (1) внутри каталогов данных приложения,
//! (2) выбран пользователем в системном диалоге (регистрируется командами
//! `pick_save_path` / `pick_open_paths`) или (3) перетащен пользователем в окно
//! (регистрируется слушателем `tauri://drag-drop` в main.rs).

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

/// Пути, одобренные пользователем (диалог или перетаскивание), в нормализованной форме.
static USER_PATHS: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();

fn user_paths() -> &'static Mutex<HashMap<String, bool>> {
    USER_PATHS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn eq_ci(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// Сравнение «root содержит child или совпадает с ним» без обращения к диску.
fn contains(root: &Path, child: &Path) -> bool {
    let mut root_components = root
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned());
    let mut child_components = child
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned());
    loop {
        match (root_components.next(), child_components.next()) {
            (None, _) => return true,
            (Some(expected), Some(actual)) => {
                if !eq_ci(&expected, &actual) {
                    return false;
                }
            }
            (Some(_), None) => return false,
        }
    }
}

/// Ключ нормализованного пути для реестра (регистронезависимый на Windows).
fn path_key(path: &Path) -> String {
    let joined = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    if cfg!(windows) {
        joined.to_ascii_lowercase()
    } else {
        joined
    }
}

/// Абсолютный нормализованный путь: лексически раскрывает `.`, `..`,
/// затем канонизирует ближайший существующий предок (симлинки, регистр),
/// возвращая канонический префикс + лексический «хвост» для ещё не существующих файлов.
pub fn normalize(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return None;
    }

    let mut lexical: Vec<OsString> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                // `..` не может выйти за пределы корня (например, `C:\..` → `C:`).
                let parent_allowed = lexical
                    .last()
                    .map(|part| {
                        !matches!(
                            Path::new(part).components().next(),
                            Some(Component::Prefix(_)) | Some(Component::RootDir)
                        )
                    })
                    .unwrap_or(false);
                if !parent_allowed {
                    return None;
                }
                lexical.pop();
            }
            other => lexical.push(other.as_os_str().to_os_string()),
        }
    }
    let mut rebuilt = PathBuf::new();
    for part in &lexical {
        rebuilt.push(part);
    }

    let mut probe = rebuilt.clone();
    let mut tail: Vec<OsString> = Vec::new();
    loop {
        match dunce::canonicalize(&probe) {
            Ok(existing) => {
                let mut result = existing;
                for part in tail.into_iter().rev() {
                    result.push(part);
                }
                return Some(result);
            }
            Err(_) => {
                if !probe.pop() {
                    // Дошли до корня, а он не канонизируется — используем лексический вариант.
                    return Some(rebuilt);
                }
                tail.push(lexical.pop().unwrap_or_default());
            }
        }
    }
}

/// Запомнить пути, одобренные пользователем (диалог или перетаскивание).
pub fn register_user_paths<I: IntoIterator<Item = String>>(paths: I) {
    let mut guard = user_paths().lock().unwrap();
    for raw in paths {
        if let Some(normalized) = normalize(&raw) {
            let directory = normalized.is_dir();
            guard.insert(path_key(&normalized), directory);
        }
    }
}

fn is_registered(normalized: &Path) -> bool {
    let key = path_key(normalized);
    let guard = user_paths().lock().unwrap();
    guard
        .iter()
        .any(|(registered, directory)| registered_path_allows(registered, *directory, &key))
}

/// A settings write cannot grant itself access to a new filesystem root.
/// Existing configured directories stay usable after restarting the app.
pub fn authorize_directory_change(current: &str, requested: &str) -> Result<(), String> {
    if requested.trim().is_empty() {
        return Ok(());
    }
    let normalized = normalize(requested).ok_or("Некорректный путь к папке")?;
    if normalized.exists() && !normalized.is_dir() {
        return Err("Путь указывает на файл, а не на папку".into());
    }
    if normalize(current)
        .map(|path| path_key(&path) == path_key(&normalized))
        .unwrap_or(false)
        || user_paths()
            .lock()
            .unwrap()
            .iter()
            .any(|(registered, directory)| {
                *directory && registered_path_allows(registered, true, &path_key(&normalized))
            })
    {
        return Ok(());
    }
    Err("Новую папку записей необходимо выбрать кнопкой «Выбрать…» в системном диалоге".into())
}

fn registered_path_allows(registered: &str, directory: bool, key: &str) -> bool {
    registered == key
        || (directory
            && key.len() > registered.len()
            && key.starts_with(registered)
            && key.as_bytes().get(registered.len()) == Some(&b'/'))
}

/// Каталоги данных приложения, которые разрешены всегда.
fn app_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(dir) = crate::portable::data_dir(app) {
        roots.push(dir.join("recordings"));
        roots.push(dir.join("micromeet"));
    }
    // Пользовательская папка записей microRecord (настраивается в настройках).
    if let Some(custom) = crate::capture_recordings_dir_opt(app) {
        roots.push(custom);
    }
    // Пользовательская папка записей microMeet (настраивается в настройках).
    if let Some(custom) = crate::micro_meet::recordings_base_dir_opt(app) {
        roots.push(custom);
    }
    roots
}

/// Разрешить путь, если он в каталогах приложения или одобрен пользователем.
pub fn ensure_allowed(app: &AppHandle, raw: &str) -> Result<PathBuf, String> {
    let normalized = normalize(raw)
        .ok_or_else(|| format!("Отказано: некорректный или относительный путь «{raw}»"))?;
    let mut protected = Vec::new();
    if let Ok(dir) = crate::portable::config_dir(app) {
        protected.push(dir.join("settings.json"));
    }
    if let Ok(dir) = crate::portable::data_dir(app) {
        for name in [
            "meetings.db",
            "meetings.db-wal",
            "meetings.db-shm",
            "meetings.db-journal",
        ] {
            protected.push(dir.join("micromeet").join(name));
        }
    }
    if protected
        .iter()
        .filter_map(|path| normalize(&path.to_string_lossy()))
        .any(|path| path_key(&path) == path_key(&normalized))
    {
        return Err("Отказано: внутренние настройки и БД недоступны через файловые команды".into());
    }
    if app_roots(app)
        .iter()
        .filter_map(|root| normalize(&root.to_string_lossy()))
        .any(|root| contains(&root, &normalized))
    {
        return Ok(normalized);
    }
    if is_registered(&normalized) {
        return Ok(normalized);
    }
    Err(format!(
        "Отказано: путь «{}» не выбран пользователем и не относится к данным приложения.",
        normalized.display()
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DialogFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

fn apply_filters<R: Runtime>(
    mut builder: tauri_plugin_dialog::FileDialogBuilder<R>,
    filters: Option<&Vec<DialogFilter>>,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    if let Some(filters) = filters {
        for filter in filters {
            let extensions: Vec<&str> = filter.extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter(filter.name.clone(), &extensions);
        }
    }
    builder
}

/// Системный диалог «Сохранить как». Возвращённый путь сразу регистрируется
/// как одобренный пользователем, поэтому последующие команды его примут.
#[tauri::command]
pub async fn pick_save_path(
    app: AppHandle,
    title: Option<String>,
    default_path: Option<String>,
    filters: Option<Vec<DialogFilter>>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    builder = apply_filters(builder, filters.as_ref());
    if let Some(default_path) = default_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let candidate = PathBuf::from(default_path);
        if candidate.is_absolute() {
            if let Some(parent) = candidate
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                builder = builder.set_directory(parent);
            }
            if let Some(name) = candidate.file_name() {
                builder = builder.set_file_name(name.to_string_lossy().into_owned());
            }
        } else {
            builder = builder.set_file_name(default_path.to_string());
        }
    }
    let picked = tauri::async_runtime::spawn_blocking(move || builder.blocking_save_file())
        .await
        .map_err(|error| format!("Не удалось открыть диалог сохранения: {error}"))?;
    let Some(path) = picked else { return Ok(None) };
    let Some(text) = path
        .as_path()
        .map(|path| path.to_string_lossy().into_owned())
    else {
        return Ok(None);
    };
    register_user_paths([text.clone()]);
    Ok(Some(text))
}

/// Системный диалог «Открыть» (файлы или папка). Выбранные пути регистрируются
/// как одобренные пользователем.
#[tauri::command]
pub async fn pick_open_paths(
    app: AppHandle,
    title: Option<String>,
    directory: Option<bool>,
    multiple: Option<bool>,
    filters: Option<Vec<DialogFilter>>,
) -> Result<Vec<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    builder = apply_filters(builder, filters.as_ref());
    let directory = directory.unwrap_or(false);
    let multiple = multiple.unwrap_or(true);
    let picked = tauri::async_runtime::spawn_blocking(move || {
        if directory {
            builder.blocking_pick_folder().map(|path| vec![path])
        } else if multiple {
            builder.blocking_pick_files()
        } else {
            builder.blocking_pick_file().map(|path| vec![path])
        }
    })
    .await
    .map_err(|error| format!("Не удалось открыть диалог выбора: {error}"))?;
    let Some(paths) = picked else {
        return Ok(Vec::new());
    };
    let mut approved = Vec::new();
    for path in paths {
        let Some(text) = path
            .as_path()
            .map(|path| path.to_string_lossy().into_owned())
        else {
            continue;
        };
        register_user_paths([text.clone()]);
        approved.push(text);
    }
    Ok(approved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_selection_never_authorizes_ancestors_siblings_or_descendants() {
        let selected = "volume/users/example/chosen.txt";
        assert!(registered_path_allows(selected, false, selected));
        for denied in [
            "volume",
            "volume/users",
            "volume/users/example",
            "volume/users/example/other.txt",
            "volume/users/example/chosen.txt/child",
        ] {
            assert!(!registered_path_allows(selected, false, denied));
        }
    }

    #[test]
    fn folder_selection_only_authorizes_itself_and_descendants() {
        let selected = "volume/data/selected";
        assert!(registered_path_allows(selected, true, selected));
        assert!(registered_path_allows(
            selected,
            true,
            "volume/data/selected/child.txt"
        ));
        assert!(!registered_path_allows(selected, true, "volume/data"));
        assert!(!registered_path_allows(
            selected,
            true,
            "volume/data/selected-other/child.txt"
        ));
    }

    #[test]
    fn settings_cannot_grant_access_to_an_unselected_directory() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let text = directory.to_string_lossy();
        assert!(authorize_directory_change("", &text).is_err());
        assert!(authorize_directory_change(&text, &text).is_ok());
        assert!(authorize_directory_change(&text, "").is_ok());
    }

    #[test]
    fn normalizes_parent_and_dot_segments() {
        let base = std::env::temp_dir();
        let raw = base.join("sub").join("..").join(".").join("file.txt");
        let normalized = normalize(raw.to_string_lossy().as_ref()).expect("absolute path");
        assert_eq!(
            normalized,
            dunce::canonicalize(base).unwrap().join("file.txt")
        );
    }

    #[test]
    fn rejects_relative_paths_and_escaping_parents() {
        assert!(normalize("relative/file.txt").is_none());
        let root_prefix = if cfg!(windows) { "C:\\" } else { "/" };
        assert!(normalize(&format!("{root_prefix}..")).is_none());
        assert!(normalize("").is_none());
    }

    #[test]
    fn contains_checks_prefix() {
        let root = Path::new("/app/data");
        assert!(contains(root, Path::new("/app/data/file.txt")));
        assert!(contains(root, Path::new("/app/data")));
        assert!(!contains(root, Path::new("/app/database")));
        assert!(!contains(root, Path::new("/app")));
    }
}
