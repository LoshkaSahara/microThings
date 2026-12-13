//! Portable-режим: если рядом с исполняемым файлом лежит маркер `portable.flag`,
//! все данные приложения (настройки, БД, записи, кэш экспорта) хранятся в папке
//! `data` рядом с exe, а не в системном APPDATA. Скопировал папку — перенёс всё.
//!
//! API-ключи остаются в системном keyring (Windows Credential Manager) в любом
//! режиме: это ОС-хранилище, привязанное к пользователю, его нельзя перенести файлом.

use crate::host::AppHandle;
use std::path::PathBuf;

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

// The parent resolves portable.flag next to the Electron executable.
pub fn data_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    private_dir(crate::bridge::directory("MICRO_DATA_DIR")?)
}
pub fn config_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    private_dir(crate::bridge::directory("MICRO_CONFIG_DIR")?)
}
#[cfg(windows)]
pub fn cache_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    private_dir(crate::bridge::directory("MICRO_CACHE_DIR")?)
}
