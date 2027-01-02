//! The pictures of the memos, in the `memos/attachments` folder of the root. A memo shows one with
//! `![[20260310-1a2b3c4d.jpg]]`, as in Obsidian. A picture is never changed, and its name is never
//! used again, so a name always stands for the same picture on every device.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::storage::{self, StorageError, StorageErrorCode};

/// More than a picture that the app made smaller has.
pub const MAX_BYTES: usize = 10 * 1024 * 1024;

const FOLDER: [&str; 2] = ["memos", "attachments"];

/// The extension for the kind of picture that the bytes are. `None` if they are none that every
/// device shows.
fn extension_of(data: &[u8]) -> Option<&'static str> {
    match data {
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => Some("png"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

/// Whether the app gives a picture such a name. Other devices name pictures too, so this also keeps
/// them from writing anywhere else.
pub fn is_name(name: &str) -> bool {
    let Some((stem, extension)) = name.split_once('.') else {
        return false;
    };
    let Some((date, id)) = stem.split_once('-') else {
        return false;
    };
    let is_hex = |c: char| matches!(c, '0'..='9' | 'a'..='f');
    date.len() == 8
        && date.chars().all(|c| c.is_ascii_digit())
        && id.len() == 8
        && id.chars().all(is_hex)
        && ["jpg", "png", "gif", "webp"].contains(&extension)
}

/// Whether the line has pictures in it and nothing else.
pub(crate) fn is_only_pictures(line: &str) -> bool {
    let mut rest = line.trim();
    while let Some((target, after)) = rest
        .strip_prefix("![[")
        .and_then(|text| text.split_once("]]"))
    {
        if !is_name(target.split('|').next().unwrap_or_default()) {
            return false;
        }
        rest = after.trim_start();
    }
    rest.is_empty() && !line.trim().is_empty()
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct PictureStore {
    memos: PathBuf,
    folder: PathBuf,
}

impl PictureStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        let memos = root.as_ref().join(FOLDER[0]);
        Self {
            folder: memos.join(FOLDER[1]),
            memos,
        }
    }

    /// Saves a picture under a new name, and returns that.
    pub fn add(&self, data: &[u8], now: DateTime<Utc>) -> Result<String, StorageError> {
        let Some(extension) = extension_of(data) else {
            return Err(self.refusal("this is no picture that can be shown"));
        };
        let id = Uuid::new_v4().simple().to_string();
        let name = format!("{}-{}.{extension}", now.format("%Y%m%d"), &id[..8]);
        self.put(&name, data)?;
        Ok(name)
    }

    /// Writes a picture under the name that it has on another device. A conflict if it is there.
    pub(crate) fn put(&self, name: &str, data: &[u8]) -> Result<(), StorageError> {
        let is_kind = extension_of(data).is_some_and(|kind| name.ends_with(&format!(".{kind}")));
        if !is_name(name) || !is_kind || data.len() > MAX_BYTES {
            return Err(self.refusal("the name or the size does not fit a picture"));
        }
        storage::reject_symlink(&self.memos)?;
        storage::create(&self.folder.join(name), data)
    }

    /// `None` if the picture is not on this device, as when it is still on its way.
    pub fn read(&self, name: &str) -> Result<Option<Vec<u8>>, StorageError> {
        if !is_name(name) {
            return Ok(None);
        }
        self.check_folders()?;
        let path = self.folder.join(name);
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            _ => storage::read(&path).map(Some),
        }
    }

    /// Only the files that the app made.
    pub(crate) fn names(&self) -> Result<Vec<String>, StorageError> {
        self.check_folders()?;
        let entries = match fs::read_dir(&self.folder) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(StorageError::io(&self.folder, error)),
        };
        let mut names: Vec<_> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| is_name(name))
            .collect();
        names.sort();
        Ok(names)
    }

    fn check_folders(&self) -> Result<(), StorageError> {
        storage::reject_symlink(&self.memos)?;
        storage::reject_symlink(&self.folder)
    }

    fn refusal(&self, message: &str) -> StorageError {
        StorageError::new(StorageErrorCode::NotUtf8, &self.folder, message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n...";

    #[test]
    fn a_picture_is_kept_under_a_name_of_its_kind() {
        let root = tempfile::tempdir().unwrap();
        let store = PictureStore::new(root.path());
        let now = "2026-03-10T00:00:00Z".parse().unwrap();

        let name = store.add(PNG, now).unwrap();

        assert!(name.starts_with("20260310-") && name.ends_with(".png"));
        assert!(is_name(&name));
        assert_eq!(store.read(&name).unwrap().as_deref(), Some(PNG));
        assert_eq!(store.names().unwrap(), std::slice::from_ref(&name));
        assert!(store.put(&name, PNG).is_err());
        assert_eq!(store.read("20260310-00000000.png").unwrap(), None);
    }

    #[test]
    fn what_is_no_picture_or_too_large_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let store = PictureStore::new(root.path());
        let mut large = PNG.to_vec();
        large.resize(MAX_BYTES + 1, 0);
        for data in [b"<svg>".as_slice(), b"", &large] {
            assert!(store
                .add(data, "2026-03-10T00:00:00Z".parse().unwrap())
                .is_err());
        }
        assert!(store.put("20260310-1a2b3c4d.jpg", PNG).is_err());
        assert!(store.put("../20260310-1a2b3c4d.png", PNG).is_err());
        assert_eq!(store.names().unwrap(), [""; 0]);
    }

    #[test]
    fn only_names_that_the_app_gives_count() {
        for name in [
            "20260310-1a2b3c4d.svg",
            "20260310-1a2b3c4d.jpg.jpg",
            "20260310-1A2B3C4D.jpg",
            "a/20260310-1a2b3c4d.jpg",
            "20260310-1a2b3c4.jpg",
            "휴가.jpg",
            "",
        ] {
            assert!(!is_name(name), "{name}");
        }
        assert!(is_only_pictures(
            " ![[20260310-1a2b3c4d.jpg]] ![[20260310-1a2b3c4d.png|300]]"
        ));
        assert!(!is_only_pictures("![[20260310-1a2b3c4d.jpg]] 바다"));
        assert!(!is_only_pictures("![[메모]]"));
        assert!(!is_only_pictures(" "));
    }
}
