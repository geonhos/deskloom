use std::io;
use std::path::Path;

/// Moves a file to the macOS trash, from where the user can take it back in Finder.
#[cfg(not(target_os = "ios"))]
pub fn move_to_trash(path: &Path) -> io::Result<()> {
    use objc2_foundation::{NSFileManager, NSURL};
    let url = NSURL::from_file_path(path)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not a file path"))?;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|error| io::Error::other(error.localizedDescription().to_string()))
}

/// Deletes the file, because iOS has no trash. [`IS_FINAL`] lets the screen ask first.
#[cfg(target_os = "ios")]
pub fn move_to_trash(path: &Path) -> io::Result<()> {
    std::fs::remove_file(path)
}

/// Whether nobody can take back a file after [`move_to_trash`].
pub const IS_FINAL: bool = cfg!(target_os = "ios");

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn a_missing_file_is_an_error() {
        let folder = tempfile::tempdir().unwrap();
        assert!(move_to_trash(&folder.path().join("a.md")).is_err());
    }

    #[test]
    #[ignore = "leaves a file in the user's trash"]
    fn a_file_leaves_its_folder() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("deskloom-trash-test.md");
        fs::write(&path, "test").unwrap();
        move_to_trash(&path).unwrap();
        assert!(!path.exists());
    }
}
