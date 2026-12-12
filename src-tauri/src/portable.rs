//! Portable-режим: если рядом с исполняемым файлом лежит маркер `portable.flag`,
//! все данные приложения (настройки, БД, записи, кэш экспорта) хранятся в папке
//! `data` рядом с exe, а не в системном APPDATA. Скопировал папку — перенёс всё.
//!
//! API-ключи остаются в системном keyring (Windows Credential Manager) в любом
//! режиме: это ОС-хранилище, привязанное к пользователю, его нельзя перенести файлом.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const MARKER_FILE: &str = "portable.flag";

fn private_dir(dir: PathBuf) -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(|error| format!("Не удалось создать каталог данных: {error}"))?;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Не удалось защитить каталог данных: {error}"))?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("Не удалось создать каталог данных: {error}"))?;
    Ok(dir)
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .parent()
        .map(Path::to_path_buf)
}

/// Включён ли portable-режим (маркер рядом с exe).
pub fn is_portable() -> bool {
    exe_dir()
        .map(|dir| dir.join(MARKER_FILE).exists())
        .unwrap_or(false)
}

/// Каталог данных приложения: настройки, БД, записи по умолчанию.
pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if is_portable() {
        let dir = exe_dir()
            .ok_or_else(|| "Не удалось определить папку приложения".to_string())?
            .join("data");
        private_dir(dir)
    } else {
        private_dir(
            app.path()
                .app_data_dir()
                .map_err(|error| error.to_string())?,
        )
    }
}

/// Каталог конфигурации (settings.json).
pub fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if is_portable() {
        data_dir(app)
    } else {
        private_dir(
            app.path()
                .app_config_dir()
                .map_err(|error| error.to_string())?,
        )
    }
}

/// Каталог кэша (рабочие кадры экспорта microRecord).
#[cfg(target_os = "windows")]
pub fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if is_portable() {
        let dir = data_dir(app)?.join("cache");
        private_dir(dir)
    } else {
        private_dir(
            app.path()
                .app_cache_dir()
                .map_err(|error| error.to_string())?,
        )
    }
}

/// В portable-режиме данные лежат вне $APPDATA, поэтому asset-protocol scope
/// из tauri.conf.json их не покрывает — расширяем его на папку данных.
pub fn extend_asset_scope(app: &AppHandle) {
    // Audio/video URLs must not expose the database, WAL or settings to a
    // webview. Denials take priority over the allowed media directories.
    if let Ok(dir) = data_dir(app) {
        for name in [
            "meetings.db",
            "meetings.db-wal",
            "meetings.db-shm",
            "meetings.db-journal",
        ] {
            if let Err(error) = app
                .asset_protocol_scope()
                .forbid_file(dir.join("micromeet").join(name))
            {
                eprintln!("[asset-scope] не удалось запретить файл БД: {error}");
            }
        }
    }
    if let Ok(dir) = config_dir(app) {
        if let Err(error) = app
            .asset_protocol_scope()
            .forbid_file(dir.join("settings.json"))
        {
            eprintln!("[asset-scope] не удалось запретить файл настроек: {error}");
        }
    }
    if !is_portable() {
        return;
    }
    match data_dir(app) {
        Ok(dir) => {
            if let Err(error) = app
                .asset_protocol_scope()
                .allow_directory(dir.join("recordings"), true)
                .and_then(|_| {
                    app.asset_protocol_scope()
                        .allow_directory(dir.join("micromeet"), true)
                })
            {
                eprintln!(
                    "[portable] не удалось расширить asset scope на {}: {error}",
                    dir.display()
                );
            } else {
                eprintln!("[portable] asset scope расширен на {}", dir.display());
            }
        }
        Err(error) => eprintln!("[portable] не удалось определить папку данных: {error}"),
    }
}
