//! Serialize settings transactions and publish complete JSON via a sibling file.
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

pub static LOCK: Mutex<()> = Mutex::new(());

pub fn write(path: impl AsRef<Path>, content: impl AsRef<[u8]>) -> std::io::Result<()> {
    let path = path.as_ref();
    let staged = path.with_file_name(format!(".settings-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&staged)?;
        file.write_all(content.as_ref())?;
        file.sync_all()?;
        drop(file);
        crate::file_publish::replace(&staged, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(staged);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_existing_settings_and_cleans_failed_staging() {
        let directory =
            std::env::temp_dir().join(format!("microthings-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("settings.json");
        write(&file, br#"{"themeMode":"light"}"#).unwrap();
        write(&file, br#"{"themeMode":"dark"}"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            r#"{"themeMode":"dark"}"#
        );
        assert!(write(&directory, b"invalid target").is_err());
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }
}
