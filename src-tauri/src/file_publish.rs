//! Publish a completed sibling file without first deleting the destination.
use std::io;
use std::path::Path;

/// Flush the completed file, close its handle and replace the destination in one
/// filesystem operation. On failure the caller still owns the staging file.
/// This does not promise durability across power loss or hostile filesystem races.
pub fn replace(staged: &Path, destination: &Path) -> io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .open(staged)?
        .sync_all()?;
    std::fs::rename(staged, destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_new_file_and_replaces_existing_file() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let staged = directory.join("staged.mp4");
        let target = directory.join("target.mp4");
        for bytes in [b"first recording", b"new recording!!"] {
            std::fs::write(&staged, bytes).unwrap();
            replace(&staged, &target).unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), bytes);
            assert!(!staged.exists());
        }
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn missing_staging_never_removes_previous_recording() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let target = directory.join("target.mp4");
        std::fs::write(&target, b"previous recording").unwrap();
        assert!(replace(&directory.join("missing.mp4"), &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"previous recording");
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn locked_destination_keeps_previous_recording_and_staging() {
        use std::os::windows::fs::OpenOptionsExt;
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let staged = directory.join("staged.mp4");
        let target = directory.join("target.mp4");
        std::fs::write(&staged, b"new recording").unwrap();
        std::fs::write(&target, b"previous recording").unwrap();
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&target)
            .unwrap();
        assert!(replace(&staged, &target).is_err());
        drop(locked);
        assert_eq!(std::fs::read(&target).unwrap(), b"previous recording");
        assert_eq!(std::fs::read(&staged).unwrap(), b"new recording");
        replace(&staged, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new recording");
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }
}
