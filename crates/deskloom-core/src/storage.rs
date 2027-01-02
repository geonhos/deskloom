//! Files under a root folder that the caller supplies. Other devices and editors change them too.
//! A file is never erased. It can only move to a free name, or to a trash that the caller supplies.
//! One exception is undoing a tidy, which erases three kinds of file that the app itself made: the
//! tidy record, an added todo whose file still holds exactly the bytes the tidy wrote, and a
//! suggestion that the user has not answered. The other is [`crate::sync`], which erases a file that
//! was moved or deleted on another device and is unchanged here.

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use chrono::{
    DateTime, Datelike, NaiveDateTime, SecondsFormat, SubsecRound, TimeDelta, Timelike, Utc,
};
use rustix::fs::{renameat_with, RenameFlags, CWD};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageErrorCode {
    /// The file changed or disappeared on disk after it was loaded.
    Conflict,
    NotUtf8,
    /// The path is a symbolic link or does not belong to the store.
    OutsideRoot,
    Io,
}

/// `message` is for developers. The UI chooses its own text from `code`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageError {
    pub code: StorageErrorCode,
    pub path: PathBuf,
    pub message: String,
}

impl StorageError {
    pub(crate) fn new(code: StorageErrorCode, path: &Path, message: impl Into<String>) -> Self {
        Self {
            code,
            path: path.to_owned(),
            message: message.into(),
        }
    }

    pub(crate) fn io(path: &Path, error: io::Error) -> Self {
        Self::new(StorageErrorCode::Io, path, error.to_string())
    }
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let path = self.path.display();
        write!(f, "{:?}: {path}: {}", self.code, self.message)
    }
}

impl std::error::Error for StorageError {}

/// A file that could not be read. The other files still load.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoadFailure {
    pub path: PathBuf,
    pub error: StorageError,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Loaded<T> {
    pub items: Vec<T>,
    pub failures: Vec<LoadFailure>,
}

/// Reads the visible files with the extension, ordered by file name. Without an extension, reads
/// every file but those that Finder or this module makes. A missing folder is empty.
pub(crate) fn load<T>(
    folder: &Path,
    extension: Option<&str>,
    read: impl Fn(&Path) -> Result<T, StorageError>,
) -> Result<Loaded<T>, StorageError> {
    reject_symlink(folder)?;
    let mut loaded = Loaded {
        items: Vec::new(),
        failures: Vec::new(),
    };
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(loaded),
        Err(error) => return Err(StorageError::io(folder, error)),
    };
    let mut paths = entries
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<io::Result<Vec<_>>>()
        .map_err(|error| StorageError::io(folder, error))?;
    paths.retain(|path| {
        let name = path.file_name().unwrap_or_default().as_encoded_bytes();
        match extension {
            Some(extension) => is_visible(path, extension),
            None => name != b".DS_Store" && !(name.starts_with(b".") && name.ends_with(b".tmp")),
        }
    });
    paths.sort();
    for path in paths {
        match read(&path) {
            Ok(item) => loaded.items.push(item),
            Err(error) => loaded.failures.push(LoadFailure { path, error }),
        }
    }
    Ok(loaded)
}

/// Whether a file has the extension and is not hidden.
pub(crate) fn is_visible(path: &Path, extension: &str) -> bool {
    let name = path.file_name().unwrap_or_default().as_encoded_bytes();
    !name.starts_with(b".") && path.extension() == Some(OsStr::new(extension))
}

/// An opaque token for the name and the bytes of a file. It changes when either does.
pub(crate) fn revision(name: &OsStr, data: &[u8]) -> String {
    // FNV-1a: the UI keeps the token across app updates, and std's hashes may change.
    let bytes = name.as_encoded_bytes().iter().chain(&[0]).chain(data);
    let hash = bytes.fold(0xcbf2_9ce4_8422_2325_u64, |hash, &byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

/// When a file was deleted, in front of its old name in the `trash` folder:
/// `20261222T121226123Z-a.md`.
const DELETED_AT: &str = "%Y%m%dT%H%M%S%3fZ";

/// How much longer than its old name the name of a file in the trash is.
pub(crate) const TRASH_PREFIX_LENGTH: usize = "20261222T121226123Z-".len();

/// The names a file can get in the trash, with a later time for the unlikely case that one is taken.
pub(crate) fn trash_names(old_name: &OsStr, now: DateTime<Utc>) -> impl Iterator<Item = OsString> {
    let old_name = old_name.to_owned();
    (0..).map(move |delay| {
        let at = now + TimeDelta::milliseconds(delay);
        let mut name = OsString::from(format!("{}-", at.format(DELETED_AT)));
        name.push(&old_name);
        name
    })
}

/// When a file in the trash was deleted, and its old name. `None` for a name that `trash_names` does
/// not make.
pub(crate) fn split_trash_name(name: &OsStr) -> Option<(DateTime<Utc>, &str)> {
    let (time, old) = name.to_str()?.split_once('-')?;
    let at = NaiveDateTime::parse_from_str(time, DELETED_AT).ok()?;
    // Restoring a hidden name would lose sight of the file.
    let is_ours = at.format(DELETED_AT).to_string() == time && !old.starts_with('.');
    is_ours.then_some((at.and_utc(), old))
}

/// The bytes of a file. A symbolic link is refused, because it can lead out of the root.
pub(crate) fn read(path: &Path) -> Result<Vec<u8>, StorageError> {
    reject_symlink(path)?;
    fs::read(path).map_err(|error| StorageError::io(path, error))
}

/// Atomically creates a file, and fails with a conflict instead of replacing an existing one.
pub(crate) fn create(path: &Path, data: &[u8]) -> Result<(), StorageError> {
    let folder = parent(path)?;
    reject_symlink(folder)?;
    fs::create_dir_all(folder).map_err(|error| StorageError::io(folder, error))?;
    let temporary = write_temporary(folder, data).map_err(|error| StorageError::io(path, error))?;
    temporary.persist_noclobber(path).map_err(|failed| {
        if failed.error.kind() == io::ErrorKind::AlreadyExists {
            StorageError::new(StorageErrorCode::Conflict, path, "the file already exists")
        } else {
            StorageError::io(path, failed.error)
        }
    })?;
    Ok(())
}

/// Atomically replaces a file that still holds `expected`.
///
/// A program outside this process can still write between the comparison and the rename.
pub(crate) fn replace(path: &Path, expected: &[u8], data: &[u8]) -> Result<(), StorageError> {
    let _guard = lock();
    replace_locked(path, expected, data)
}

/// Replaces a file with what `change` makes of its current bytes. Other changes in this process
/// wait, so none of them is lost.
pub(crate) fn update<T, E: From<StorageError>>(
    path: &Path,
    change: impl FnOnce(&[u8]) -> Result<(Vec<u8>, T), E>,
) -> Result<T, E> {
    let _guard = lock();
    let current = read(path)?;
    let (data, value) = change(&current)?;
    replace_locked(path, &current, &data)?;
    Ok(value)
}

fn replace_locked(path: &Path, expected: &[u8], data: &[u8]) -> Result<(), StorageError> {
    let folder = parent(path)?;
    reject_symlink(folder)?;
    let permissions = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata.permissions(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(changed(path)),
        Err(error) => return Err(StorageError::io(path, error)),
    };
    // Written before the comparison, to keep the time between it and the rename short.
    let temporary = write_temporary(folder, data).map_err(|error| StorageError::io(path, error))?;
    if read(path)? != expected {
        return Err(changed(path));
    }
    temporary
        .as_file()
        .set_permissions(permissions)
        .map_err(|error| StorageError::io(path, error))?;
    temporary
        .persist(path)
        .map_err(|failed| StorageError::io(path, failed.error))?;
    Ok(())
}

/// Moves a file that still holds `expected` to the trash.
pub(crate) fn trash(
    path: &Path,
    expected: &[u8],
    move_to_trash: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), StorageError> {
    let _guard = lock();
    check_unchanged(path, expected)?;
    move_to_trash(path).map_err(|error| StorageError::io(path, error))
}

/// Moves a file that still holds `expected` into `folder`, under the first of `names` that is free,
/// and returns its new path. The rename itself refuses to replace a file.
pub(crate) fn relocate(
    path: &Path,
    expected: &[u8],
    folder: &Path,
    names: impl IntoIterator<Item = OsString>,
) -> Result<PathBuf, StorageError> {
    let _guard = lock();
    check_unchanged(path, expected)?;
    reject_symlink(folder)?;
    fs::create_dir_all(folder).map_err(|error| StorageError::io(folder, error))?;
    for name in names {
        let target = folder.join(name);
        match renameat_with(CWD, path, CWD, &target, RenameFlags::NOREPLACE) {
            Ok(()) => return Ok(target),
            Err(Errno::EXIST) => {}
            Err(error) => return Err(StorageError::io(path, error.into())),
        }
    }
    let message = "every name for the file is taken";
    Err(StorageError::new(StorageErrorCode::Conflict, path, message))
}

pub(crate) fn check_unchanged(path: &Path, expected: &[u8]) -> Result<(), StorageError> {
    reject_symlink(parent(path)?)?;
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Err(changed(path)),
        _ if read(path)? != expected => Err(changed(path)),
        _ => Ok(()),
    }
}

/// Erases a file that still holds `expected`. Only for the files named at the top of this module.
///
/// Returns false and leaves the file if it holds anything else or cannot be read. A file that is
/// already gone counts as erased. A program outside this process can still write between the
/// comparison and the removal.
pub(crate) fn erase(path: &Path, expected: &[u8]) -> Result<bool, StorageError> {
    let _guard = lock();
    reject_symlink(parent(path)?)?;
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(true),
        _ if read(path).ok().as_deref() != Some(expected) => return Ok(false),
        _ => {}
    }
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(StorageError::io(path, error)),
        _ => Ok(true),
    }
}

pub(crate) fn changed(path: &Path) -> StorageError {
    let message = "the file changed on disk since it was loaded";
    StorageError::new(StorageErrorCode::Conflict, path, message)
}

/// So that two writes in this process cannot both pass the comparison.
fn lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Atomically replaces or creates a file that only this module's caller writes.
pub(crate) fn write_over(path: &Path, data: &[u8]) -> io::Result<()> {
    let folder = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    write_temporary(folder, data)?
        .persist(path)
        .map_err(|failed| failed.error)?;
    Ok(())
}

/// A hidden file that is removed unless it is renamed into place.
fn write_temporary(folder: &Path, data: &[u8]) -> io::Result<NamedTempFile> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(".").suffix(".tmp");
    // The default for temporary files is private to the owner.
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
    let mut temporary = builder.tempfile_in(folder)?;
    temporary.write_all(data)?;
    temporary.as_file().sync_all()?;
    Ok(temporary)
}

fn parent(path: &Path) -> Result<&Path, StorageError> {
    path.parent().ok_or_else(|| {
        StorageError::new(
            StorageErrorCode::OutsideRoot,
            path,
            "the path has no folder",
        )
    })
}

pub(crate) fn reject_symlink(path: &Path) -> Result<(), StorageError> {
    if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_symlink()) {
        let message = "symbolic links are not followed";
        return Err(StorageError::new(
            StorageErrorCode::OutsideRoot,
            path,
            message,
        ));
    }
    Ok(())
}

/// ISO 8601 UTC with millisecond precision, stable across a round trip.
pub(crate) fn format_timestamp(at: DateTime<Utc>) -> String {
    at.round_subsecs(3)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Accepts `Z` and the offsets `+09:00`, `+0900` and `+09`. A leap second counts as the second
/// before it, and a time outside the years 1 to 9999 is refused, because other programs cannot read
/// either.
pub(crate) fn parse_timestamp(text: &str) -> Option<DateTime<Utc>> {
    let format = "%Y-%m-%dT%H:%M:%S%.f%#z";
    DateTime::parse_from_str(text, format)
        .ok()
        .or_else(|| {
            let local = text.strip_suffix('Z')?;
            let local = NaiveDateTime::parse_from_str(local, "%Y-%m-%dT%H:%M:%S%.f").ok()?;
            Some(local.and_utc().fixed_offset())
        })
        .and_then(|at| {
            let at = at.to_utc();
            // chrono marks a leap second with a nanosecond of one billion or more.
            let at = at.with_nanosecond(at.nanosecond() % 1_000_000_000)?;
            // Checked before rounding too, which panics at the end of chrono's range.
            let is_readable = |at: &DateTime<Utc>| (1..=9999).contains(&at.year());
            let rounded = Some(at).filter(is_readable)?.round_subsecs(3);
            Some(rounded).filter(is_readable)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_parse_like_the_swift_app() {
        let cases = [
            ("2026-03-10T09:00:00Z", Some("2026-03-10T09:00:00.000Z")),
            (
                "2026-03-10T09:00:00+09:00",
                Some("2026-03-10T00:00:00.000Z"),
            ),
            ("2026-03-10T09:00:00+0900", Some("2026-03-10T00:00:00.000Z")),
            ("2026-03-10T09:00:00+09", Some("2026-03-10T00:00:00.000Z")),
            (
                "2026-03-10T09:00:00.1236Z",
                Some("2026-03-10T09:00:00.124Z"),
            ),
            ("2016-12-31T23:59:60Z", Some("2016-12-31T23:59:59.000Z")),
            (
                "2017-01-01T08:59:60+09:00",
                Some("2016-12-31T23:59:59.000Z"),
            ),
            ("+12345-01-01T00:00:00Z", None),
            ("+262142-12-31T23:59:59.9999Z", None),
            ("0001-01-01T00:00:00+09:00", None),
            ("9999-12-31T23:59:59.9999Z", None),
            ("2026-03-10T09:00:00", None),
            ("2026-03-10", None),
        ];
        for (text, expected) in cases {
            let parsed = parse_timestamp(text).map(format_timestamp);
            assert_eq!(parsed.as_deref(), expected, "{text}");
        }
    }

    #[test]
    fn create_never_replaces_a_file_and_leaves_no_temporary_one() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("a.md");
        fs::write(&path, "theirs").unwrap();

        let error = create(&path, b"mine").unwrap_err();

        assert_eq!(error.code, StorageErrorCode::Conflict);
        assert_eq!(fs::read_to_string(&path).unwrap(), "theirs");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }
}
