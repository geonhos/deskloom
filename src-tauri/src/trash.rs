use std::io;
use std::path::Path;

use objc2_foundation::{NSFileManager, NSURL};

/// Moves a file to the macOS trash, from where the user can take it back in Finder.
pub fn move_to_trash(path: &Path) -> io::Result<()> {
    let url = NSURL::from_file_path(path)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not a file path"))?;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|error| io::Error::other(error.localizedDescription().to_string()))
}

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
