//! Keeps the files of the user the same on several devices, through a folder that a cloud drive
//! copies between them. The files in the root stay the originals, so the app works without the folder.
//!
//! In the cloud folder each device has a folder of its own, and never writes into that of another.
//! So no file has two writers, and the drive never has to choose between two versions of one. Each
//! file of the root has a [`Record`] there with its content and its [`Version`], which tells whether
//! a device knew the version of another when it changed the file. If it did not, both changes stay:
//! see [`merge`].
//!
//! Nothing that disappears from the cloud folder is deleted from a root. Only a record of a deletion
//! does that.

mod merge;
mod pictures;
pub mod relay;
pub mod service;

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::picture::PictureStore;
use crate::storage::{self, StorageError, StorageErrorCode};

/// The folders of the root that hold files of the user, and the extensions of those files. The
/// settings are not among them: each device has its own consent.
const FOLDERS: [(&str, &[&str]); 7] = [
    (MEMOS, &["md"]),
    ("todos", &["json"]),
    ("goals", &["json"]),
    ("tidy", &["json"]),
    ("suggestions", &["json"]),
    ("trash", &["md", "json"]),
    ("goals-trash", &["json"]),
];

const MEMOS: &str = "memos";

/// A record of a later format is left alone.
const FORMAT: u32 = 1;

/// How long two memos can have one id before one gets a new one. A move is two records, and the cloud
/// drive can bring the one of the deletion a while after the other.
const TIME_TO_MOVE: TimeDelta = TimeDelta::minutes(5);

/// Where [`Sync`] keeps what it knows, in the root.
const STATE: &str = "sync/state.json";

/// How often each device changed a file, by the id of the device.
type Version = BTreeMap<String, u64>;

/// `None` if each side has a change that the other does not know.
fn compare(one: &Version, other: &Version) -> Option<Ordering> {
    let has_more = |one: &Version, other: &Version| {
        one.iter()
            .any(|(device, count)| *count > other.get(device).copied().unwrap_or(0))
    };
    match (has_more(one, other), has_more(other, one)) {
        (false, false) => Some(Ordering::Equal),
        (true, false) => Some(Ordering::Greater),
        (false, true) => Some(Ordering::Less),
        (true, true) => None,
    }
}

fn join(one: &Version, other: &Version) -> Version {
    let mut joined = one.clone();
    for (device, count) in other {
        let known = joined.entry(device.clone()).or_default();
        *known = (*known).max(*count);
    }
    joined
}

/// A file in the cloud folder: what one device knows of one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    format: u32,
    /// Below the root, such as `memos/a.md`.
    path: String,
    version: Version,
    changed_at: DateTime<Utc>,
    /// `None` if the file was deleted.
    content: Option<String>,
}

/// What this device knows of one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Known {
    version: Version,
    changed_at: DateTime<Utc>,
    /// Of the content. `None` if the file was deleted.
    hash: Option<String>,
    /// The cloud folder has it.
    #[serde(default)]
    is_published: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct State {
    device: String,
    files: BTreeMap<String, Known>,
}

/// A file in the cloud folder, as a listing tells it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudFile {
    /// `<device>/<file>`
    pub name: String,
    /// Changes whenever the content does.
    pub stamp: String,
    /// It is on this device, and not only in the cloud.
    pub is_ready: bool,
}

/// The cloud folder. Its calls block.
pub trait Cloud {
    /// Files that are not ready are on their way after this.
    fn list(&self) -> io::Result<Vec<CloudFile>>;
    fn read(&self, name: &str) -> io::Result<Vec<u8>>;
    /// Replaces a file as a whole, and creates its folder if it is missing.
    fn write(&self, name: &str, data: &[u8]) -> io::Result<()>;
}

/// A cloud folder that is an ordinary folder, with everything in it on this device.
#[derive(Debug, Clone)]
pub struct CloudFolder(pub PathBuf);

impl Cloud for CloudFolder {
    fn list(&self) -> io::Result<Vec<CloudFile>> {
        let mut files = Vec::new();
        for device in fs::read_dir(&self.0)? {
            let device = device?;
            if !device.file_type()?.is_dir() {
                continue;
            }
            for file in fs::read_dir(device.path())? {
                let (file, device) = (file?, device.file_name());
                let (Some(device), Ok(name)) = (device.to_str(), file.file_name().into_string())
                else {
                    continue;
                };
                files.push(CloudFile {
                    name: format!("{device}/{name}"),
                    stamp: format!("{:?}", Stamp::of(&file.metadata()?)),
                    is_ready: true,
                });
            }
        }
        Ok(files)
    }

    fn read(&self, name: &str) -> io::Result<Vec<u8>> {
        fs::read(self.0.join(name))
    }

    fn write(&self, name: &str, data: &[u8]) -> io::Result<()> {
        let path = self.0.join(name);
        // Not the folder itself. If the user deleted it, they have to choose one again.
        let folder = path
            .parent()
            .expect("the file is in the folder of a device");
        match fs::create_dir(folder) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
            _ => {}
        }
        storage::write_over(&path, data)
    }
}

/// Changes whenever a file is replaced or written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stamp {
    inode: u64,
    length: u64,
    modified: (i64, i64),
}

impl Stamp {
    fn of(metadata: &fs::Metadata) -> Self {
        Self {
            inode: metadata.ino(),
            length: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
        }
    }
}

/// What one pass did, and what it left for a later one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Outcome {
    /// Files of the root that changed.
    pub changed: usize,
    /// Files that the cloud folder holds, but this device does not have yet.
    pub waiting: usize,
    /// Files of either side that cannot be read or written.
    pub failed: usize,
}

#[derive(Debug)]
pub enum SyncError {
    /// The files of the user, or what this device knows of them, cannot be read.
    Root(StorageError),
    /// The cloud folder cannot be read.
    Cloud(io::Error),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Root(error) => error.fmt(f),
            Self::Cloud(error) => write!(f, "the cloud folder: {error}"),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<StorageError> for SyncError {
    fn from(error: StorageError) -> Self {
        Self::Root(error)
    }
}

/// Use one per root. It blocks on file access, so never use it on the UI thread.
#[derive(Debug)]
pub struct Sync {
    root: PathBuf,
    state: State,
    /// What the files of the root held when they were read last.
    contents: HashMap<String, (Stamp, Option<String>)>,
    /// The records of the cloud folder when they were read last. `None` for what is no record.
    records: HashMap<String, (String, Option<Record>)>,
    /// The cloud folder in the last pass.
    listed: Vec<CloudFile>,
}

impl Sync {
    /// Reads what this device knows. A new device gets an id.
    pub fn open(root: impl AsRef<Path>) -> Result<Self, SyncError> {
        let root = root.as_ref().to_owned();
        let path = root.join(STATE);
        let is_missing =
            fs::symlink_metadata(&path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound);
        let state = if is_missing {
            State {
                device: Uuid::new_v4().hyphenated().to_string(),
                files: BTreeMap::new(),
            }
        } else {
            let data = storage::read(&path)?;
            serde_json::from_slice(&data).map_err(|error| {
                StorageError::new(StorageErrorCode::Io, &path, error.to_string())
            })?
        };
        Ok(Self {
            root,
            state,
            contents: HashMap::new(),
            records: HashMap::new(),
            listed: Vec::new(),
        })
    }

    /// Writes every record again in the next pass. For a cloud folder that was just chosen.
    pub fn publish_all(&mut self) {
        for known in self.state.files.values_mut() {
            known.is_published = false;
        }
        self.records.clear();
    }

    /// Exchanges the changes of both sides once. What fails is tried again in the next pass.
    pub fn pass(&mut self, cloud: &dyn Cloud, now: DateTime<Utc>) -> Result<Outcome, SyncError> {
        let mut outcome = Outcome::default();
        let before = self.state.clone();
        let unreadable = self.find_changes(now)?;
        outcome.failed += unreadable.len();
        // A change counts before anyone else sees it, so that its number is never used twice.
        self.keep(&before)?;

        let listed = cloud.list().map_err(SyncError::Cloud)?;
        let mut records = self.read_records(cloud, &listed, &mut outcome);
        // What was moved is there under its new name before it goes from its old one.
        records.sort_by_key(|record| record.content.is_none());
        let before = self.state.clone();
        for record in records {
            if unreadable.contains(&record.path) {
                continue;
            }
            match self.receive(record) {
                Ok(is_changed) => outcome.changed += usize::from(is_changed),
                // The user changed the file just now. The next pass sees that.
                Err(error) if error.code == StorageErrorCode::Conflict => {}
                Err(_) => outcome.failed += 1,
            }
        }
        if outcome.waiting == 0 {
            self.part_twins(now, &mut outcome);
        }
        self.keep(&before)?;

        let before = self.state.clone();
        outcome.failed += self.publish(cloud, &listed);
        self.keep(&before)?;

        let store = PictureStore::new(&self.root);
        if pictures::exchange(&store, &self.state.device, cloud, &listed, &mut outcome).is_err() {
            outcome.failed += 1;
        }
        self.listed = listed;
        Ok(outcome)
    }

    fn keep(&self, before: &State) -> Result<(), StorageError> {
        let path = self.root.join(STATE);
        if self.state == *before && path.exists() {
            return Ok(());
        }
        let folder = path.parent().expect("the state is in a folder");
        storage::reject_symlink(folder)?;
        fs::create_dir_all(folder).map_err(|error| StorageError::io(folder, error))?;
        let data = serde_json::to_vec(&self.state).expect("the state is always valid JSON");
        storage::write_over(&path, &data).map_err(|error| StorageError::io(&path, error))
    }

    /// Counts what the user changed since the last pass. Returns the files that cannot be read.
    fn find_changes(&mut self, now: DateTime<Utc>) -> Result<HashSet<String>, StorageError> {
        let mut unreadable = HashSet::new();
        let mut found = HashSet::new();
        for (folder, _) in FOLDERS {
            let folder_path = self.root.join(folder);
            storage::reject_symlink(&folder_path)?;
            let paths = match list(&self.root, folder) {
                Ok(paths) => paths,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    // The app never removes a folder, so this is no wish to delete all that was in it.
                    if self.has_files_in(folder) {
                        return Err(StorageError::io(&folder_path, error));
                    }
                    continue;
                }
                Err(error) => return Err(StorageError::io(&folder_path, error)),
            };
            for path in paths {
                let path = self.known_spelling(path);
                match self.look_at(&path) {
                    Ok(true) => drop(found.insert(path)),
                    // It went away after the listing.
                    Ok(false) => {}
                    Err(_) => drop(unreadable.insert(path)),
                }
            }
        }
        self.contents.retain(|path, _| found.contains(path));

        for path in &found {
            let hash = self.content(path).map(hash);
            self.count(path, hash, now);
        }
        let gone: Vec<_> = self
            .state
            .files
            .iter()
            .filter(|(path, known)| {
                known.hash.is_some() && !found.contains(*path) && !unreadable.contains(*path)
            })
            .map(|(path, _)| path.clone())
            .collect();
        for path in gone {
            // A listing can miss a file that is replaced at the same time. One that got another case
            // is still there for the system, but not under this name.
            let metadata = fs::symlink_metadata(self.root.join(&path));
            let is_gone = metadata.is_err_and(|error| error.kind() == io::ErrorKind::NotFound);
            if is_gone || found.iter().any(|other| is_same_name(other, &path)) {
                self.count(&path, None, now);
            }
        }
        Ok(unreadable)
    }

    /// The folders of two devices can differ in case, and the system takes them for the same one. So a
    /// file keeps the path that is known for it, whatever this device calls its folder.
    fn known_spelling(&self, path: String) -> String {
        let is_live = |known: &Known| known.hash.is_some();
        if self.state.files.get(&path).is_some_and(is_live) {
            return path;
        }
        let name = |path: &str| path.rsplit('/').next().map(str::to_owned);
        let inode = |path: &str| {
            let metadata = fs::symlink_metadata(self.root.join(path));
            metadata.ok().map(|metadata| metadata.ino())
        };
        let known = self.state.files.iter().find(|(other, known)| {
            is_live(known)
                && name(other) == name(&path)
                && is_same_name(other, &path)
                && inode(other).is_some_and(|other| Some(other) == inode(&path))
        });
        known.map_or(path, |(known, _)| known.clone())
    }

    fn has_files_in(&self, folder: &str) -> bool {
        self.state.files.iter().any(|(path, known)| {
            known.hash.is_some() && path.split_once('/').is_some_and(|(in_, _)| in_ == folder)
        })
    }

    /// Reads a file, unless it is as it was. Returns false if there is none.
    fn look_at(&mut self, path: &str) -> Result<bool, StorageError> {
        let full = self.root.join(path);
        let metadata = match fs::symlink_metadata(&full) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(StorageError::io(&full, error)),
        };
        let stamp = Stamp::of(&metadata);
        if self
            .contents
            .get(path)
            .is_some_and(|(known, _)| *known == stamp)
        {
            return Ok(true);
        }
        let content = String::from_utf8(storage::read(&full)?).map_err(|error| {
            StorageError::new(StorageErrorCode::NotUtf8, &full, error.to_string())
        })?;
        self.contents
            .insert(path.to_owned(), (stamp, Some(content)));
        Ok(true)
    }

    fn content(&self, path: &str) -> Option<&str> {
        self.contents.get(path)?.1.as_deref()
    }

    /// Notes the content of a file, as a change of this device if it is new.
    fn count(&mut self, path: &str, hash: Option<String>, now: DateTime<Utc>) {
        let device = self.state.device.clone();
        let known = self.state.files.get(path);
        if known.is_some_and(|known| known.hash == hash) {
            return;
        }
        let mut version = known.map(|known| known.version.clone()).unwrap_or_default();
        *version.entry(device).or_default() += 1;
        let known = Known {
            version,
            changed_at: now,
            hash,
            is_published: false,
        };
        self.state.files.insert(path.to_owned(), known);
    }

    /// The records of every device that can be read now. Also those of this one, which are newer than
    /// what it knows if it was set back to a backup.
    fn read_records(
        &mut self,
        cloud: &dyn Cloud,
        listed: &[CloudFile],
        outcome: &mut Outcome,
    ) -> Vec<Record> {
        let mut records = Vec::new();
        for file in listed {
            let Some((_, name)) = file.name.split_once('/').filter(|(device, name)| {
                Uuid::parse_str(device).is_ok() && !name.starts_with('.') && name.ends_with(".json")
            }) else {
                continue;
            };
            if !file.is_ready {
                outcome.waiting += 1;
                continue;
            }
            let is_known = |(stamp, _): &(String, _)| *stamp == file.stamp;
            if !self.records.get(&file.name).is_some_and(is_known) {
                let Ok(data) = cloud.read(&file.name) else {
                    outcome.failed += 1;
                    continue;
                };
                let record = serde_json::from_slice::<Record>(&data).ok();
                let record = record.filter(|record| {
                    record.format == FORMAT
                        && is_synced(&record.path)
                        && name == record_name(&record.path)
                });
                let entry = (file.stamp.clone(), record);
                self.records.insert(file.name.clone(), entry);
            }
            match &self.records[&file.name].1 {
                Some(record) => records.push(record.clone()),
                None => outcome.failed += 1,
            }
        }
        let names: HashSet<_> = listed.iter().map(|file| file.name.as_str()).collect();
        self.records.retain(|name, _| names.contains(name.as_str()));
        records
    }

    /// Takes over what a record has that this device does not know. Returns whether a file changed.
    fn receive(&mut self, record: Record) -> Result<bool, StorageError> {
        let new_hash = record.content.as_deref().map(hash);
        let known = self.state.files.get(&record.path).cloned();
        let is_new = known
            .as_ref()
            .is_none_or(|known| compare(&known.version, &record.version) == Some(Ordering::Less));
        if is_new && self.make_room(&record)? {
            return Ok(true);
        }
        let Some(known) = known else {
            let is_changed = self.write(&record.path, record.content)?;
            self.know(&record.path, record.version, record.changed_at);
            return Ok(is_changed);
        };
        match compare(&known.version, &record.version) {
            Some(Ordering::Greater) => return Ok(false),
            Some(Ordering::Equal) if known.hash == new_hash => return Ok(false),
            Some(Ordering::Less) => {
                let is_changed = self.write(&record.path, record.content)?;
                self.know(&record.path, record.version, record.changed_at);
                return Ok(is_changed);
            }
            // Equal versions with different content come from a device that was set back to a backup.
            Some(Ordering::Equal) | None => {}
        }

        // Each device that finds the same conflict has to come to the same result by itself.
        let version = join(&known.version, &record.version);
        let changed_at = known.changed_at.max(record.changed_at);
        let mine = self.content(&record.path).map(str::to_owned);
        let content = match (mine, record.content) {
            (Some(mine), Some(theirs)) if mine != theirs => {
                let order = |at: DateTime<Utc>, text: &str| (at, hash(text));
                let is_mine_later =
                    order(known.changed_at, &mine) > order(record.changed_at, &theirs);
                let (later, earlier) = match is_mine_later {
                    true => (mine, theirs),
                    false => (theirs, mine),
                };
                let merged = merge::merge(&record.path, later, &earlier);
                if let Some((path, copy)) = merged.copy {
                    // One that is known was made already, and the user may have deleted it since.
                    if !self.state.files.contains_key(&path) {
                        self.create_copy(&path, &copy)?;
                    }
                }
                Some(merged.content)
            }
            (Some(mine), Some(_)) => Some(mine),
            // A change counts more than a deletion.
            (mine, theirs) => match mine.or(theirs) {
                // Unless the memo only moved. Then the change stays as a copy next to it.
                Some(changed) if self.has_moved(&record.path, &changed) => {
                    if let Some((path, copy)) = merge::moved_copy(&record.path, &changed) {
                        if !self.state.files.contains_key(&path) {
                            self.create_copy(&path, &copy)?;
                        }
                    }
                    None
                }
                content => content,
            },
        };
        let is_changed = self.write(&record.path, content)?;
        self.know(&record.path, version, changed_at);
        Ok(is_changed)
    }

    /// Two devices can give two memos names that differ only in case, which cannot be next to each
    /// other. Then the one that sorts last gets another name, on each device that finds this. Returns
    /// whether that was the one of the record, so that nothing is left to write.
    fn make_room(&mut self, record: &Record) -> Result<bool, StorageError> {
        let Some(new) = record.content.as_deref() else {
            return Ok(false);
        };
        let Some(old) = self.same_name_as(&record.path) else {
            return Ok(false);
        };
        let content = self.content(&old).unwrap_or_default().to_owned();
        if !old.starts_with(MEMOS) || is_same_memo((&old, &content), (&record.path, new)) {
            return Ok(false);
        }
        if old < record.path {
            let path = merge::other_name(&record.path, new);
            if !self.state.files.contains_key(&path) {
                self.create_copy(&path, new)?;
            }
            let mut version = record.version.clone();
            *version.entry(self.state.device.clone()).or_default() += 1;
            self.know(&record.path, version, record.changed_at);
            return Ok(true);
        }
        self.create_copy(&merge::other_name(&old, &content), &content)?;
        // The next pass counts this.
        self.write(&old, None)?;
        Ok(false)
    }

    /// Another file that the system takes for this one, if this one is not there.
    fn same_name_as(&self, path: &str) -> Option<String> {
        if self.content(path).is_some() {
            return None;
        }
        let mut paths = self.contents.keys();
        paths.find(|other| is_same_name(other, path)).cloned()
    }

    /// Two devices that renamed or moved one memo made two files with its id, and the app saves to
    /// neither. So all but the one that changed last become memos of their own. Copies that one device
    /// made are left as they are, because the user made those.
    fn part_twins(&mut self, now: DateTime<Utc>, outcome: &mut Outcome) {
        let mut memos: HashMap<String, Vec<(DateTime<Utc>, String)>> = HashMap::new();
        for (path, (_, content)) in &self.contents {
            let content = content.as_deref().unwrap_or_default();
            if let (Some(id), Some(known)) =
                (merge::memo_id(path, content), self.state.files.get(path))
            {
                let twins = memos.entry(id).or_default();
                twins.push((known.changed_at, path.clone()));
            }
        }
        for mut twins in memos.into_values().filter(|twins| twins.len() > 1) {
            twins.sort();
            let Some((changed_at, last)) = twins.pop() else {
                continue;
            };
            if now - changed_at < TIME_TO_MOVE {
                continue;
            }
            for (_, path) in twins {
                let devices = &self.state.files[&last].version;
                let others = &self.state.files[&path].version;
                if others.keys().any(|device| devices.contains_key(device)) {
                    continue;
                }
                let content = merge::own_memo(self.content(&path).unwrap_or_default());
                match self.write(&path, Some(content)) {
                    Ok(_) => {
                        outcome.changed += 1;
                        let hash = self.content(&path).map(hash);
                        self.count(&path, hash, now);
                    }
                    // The user changed the file just now.
                    Err(error) if error.code == StorageErrorCode::Conflict => {}
                    Err(_) => outcome.failed += 1,
                }
            }
        }
    }

    /// Whether another memo has the id of this one.
    fn has_moved(&self, path: &str, content: &str) -> bool {
        let id = merge::memo_id(path, content);
        id.is_some()
            && self.contents.iter().any(|(other, (_, content))| {
                let content = content.as_deref().unwrap_or_default();
                other != path && merge::memo_id(other, content) == id
            })
    }

    /// The next pass finds it like a file of the user.
    fn create_copy(&self, path: &str, content: &str) -> Result<(), StorageError> {
        self.check_folders(path)?;
        match storage::create(&self.root.join(path), content.as_bytes()) {
            // It is there already.
            Err(error) if error.code == StorageErrorCode::Conflict => Ok(()),
            created => created,
        }
    }

    /// Refuses a path through a symbolic link, because that can lead out of the root.
    fn check_folders(&self, path: &str) -> Result<(), StorageError> {
        let folders = Path::new(path).ancestors().skip(1);
        folders
            .filter(|folder| !folder.as_os_str().is_empty())
            .try_for_each(|folder| storage::reject_symlink(&self.root.join(folder)))
    }

    /// Removes the folders that a file left empty, but not the one that holds all files of its kind.
    fn remove_empty_folders(&self, path: &str) {
        let folders = Path::new(path).ancestors().skip(1);
        for folder in folders.filter(|folder| folder.components().count() > 1) {
            // Fails if there is anything in it.
            if fs::remove_dir(self.root.join(folder)).is_err() {
                return;
            }
        }
    }

    /// The system takes two names that differ only in case for the same file. So a file that got
    /// such a name has to be renamed, because the new one cannot be created next to it.
    fn rename_to(&mut self, path: &str, new: &str) -> Result<(), StorageError> {
        let Some(old) = self.same_name_as(path) else {
            return Ok(());
        };
        let content = self.content(&old).unwrap_or_default().to_owned();
        let full = self.root.join(&old);
        if !is_same_memo((&old, &content), (path, new)) {
            let message = "another file has this name in another case";
            return Err(StorageError::new(StorageErrorCode::Io, &full, message));
        }
        storage::check_unchanged(&full, content.as_bytes())?;
        fs::rename(&full, self.root.join(path)).map_err(|error| StorageError::io(&full, error))?;
        if let Some(known) = self.contents.remove(&old) {
            self.contents.insert(path.to_owned(), known);
        }
        Ok(())
    }

    /// Writes a file that still holds what was read from it. Returns false if it holds `content`.
    fn write(&mut self, path: &str, content: Option<String>) -> Result<bool, StorageError> {
        let full = self.root.join(path);
        self.check_folders(path)?;
        if let Some(content) = content.as_deref().filter(|_| self.content(path).is_none()) {
            self.rename_to(path, content)?;
        }
        let before = self.content(path);
        if before == content.as_deref() {
            return Ok(false);
        }
        match (before, &content) {
            (None, Some(content)) => storage::create(&full, content.as_bytes())?,
            (Some(before), Some(content)) => {
                storage::replace(&full, before.as_bytes(), content.as_bytes())?;
            }
            (Some(before), None) => {
                if !storage::erase(&full, before.as_bytes())? {
                    return Err(storage::changed(&full));
                }
                self.remove_empty_folders(path);
            }
            (None, None) => {}
        }
        match content {
            Some(content) => {
                // Another change can come before this look at it. Then the next pass reads it again.
                let metadata = fs::symlink_metadata(&full);
                let stamp = metadata.map(|metadata| Stamp::of(&metadata));
                let unknown = Stamp {
                    inode: 0,
                    length: 0,
                    modified: (0, 0),
                };
                let is_same = storage::read(&full).is_ok_and(|data| data == content.as_bytes());
                let stamp = stamp.ok().filter(|_| is_same).unwrap_or(unknown);
                self.contents
                    .insert(path.to_owned(), (stamp, Some(content)));
            }
            None => drop(self.contents.remove(path)),
        }
        Ok(true)
    }

    fn know(&mut self, path: &str, version: Version, changed_at: DateTime<Utc>) {
        let known = Known {
            version,
            changed_at,
            hash: self.content(path).map(hash),
            is_published: false,
        };
        self.state.files.insert(path.to_owned(), known);
    }

    /// Writes what the cloud folder does not have from this device. Returns how many failed.
    fn publish(&mut self, cloud: &dyn Cloud, listed: &[CloudFile]) -> usize {
        let names: HashSet<_> = listed.iter().map(|file| file.name.as_str()).collect();
        let mut failed = 0;
        let mut done = Vec::new();
        for (path, known) in &self.state.files {
            let name = format!("{}/{}", self.state.device, record_name(path));
            if known.is_published && names.contains(name.as_str()) {
                continue;
            }
            let content = self.content(path).map(str::to_owned);
            if content.as_deref().map(hash) != known.hash {
                // It cannot be read now.
                continue;
            }
            let record = Record {
                format: FORMAT,
                path: path.clone(),
                version: known.version.clone(),
                changed_at: known.changed_at,
                content,
            };
            let data = serde_json::to_vec(&record).expect("a record is always valid JSON");
            match cloud.write(&name, &data) {
                Ok(()) => done.push(path.clone()),
                Err(_) => failed += 1,
            }
        }
        for path in done {
            if let Some(known) = self.state.files.get_mut(&path) {
                known.is_published = true;
            }
        }
        failed
    }
}

/// The paths of the user's files in one of [`FOLDERS`]. Memos can be in folders of their own there.
fn list(root: &Path, folder: &str) -> io::Result<Vec<String>> {
    let mut paths = Vec::new();
    let mut folders = vec![folder.to_owned()];
    while let Some(current) = folders.pop() {
        let entries = match fs::read_dir(root.join(&current)) {
            // It went away after the listing of the one above it.
            Err(error) if error.kind() == io::ErrorKind::NotFound && current != folder => continue,
            entries => entries?,
        };
        for entry in entries {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let path = format!("{current}/{name}");
            // False for a symbolic link, which is not followed.
            if entry.file_type()?.is_dir() {
                if folder == MEMOS && is_plain(&name) {
                    folders.push(path);
                }
            } else if is_synced(&path) {
                paths.push(path);
            }
        }
    }
    Ok(paths)
}

/// Whether the path is that of a file of the user. Other devices name paths too, so this also keeps
/// them from writing anywhere else.
fn is_synced(path: &str) -> bool {
    let Some((folder, name)) = path.split_once('/') else {
        return false;
    };
    let extension = Path::new(name).extension().and_then(OsStr::to_str);
    name.split('/').all(is_plain)
        && (folder == MEMOS || !name.contains('/'))
        && FOLDERS.iter().any(|(known, extensions)| {
            *known == folder && extension.is_some_and(|extension| extensions.contains(&extension))
        })
}

/// The name of a visible file or folder, and not a way to another one.
fn is_plain(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', '\0'])
}

/// Whether a Mac or an iPhone takes both for the same file.
fn is_same_name(one: &str, other: &str) -> bool {
    let key = |path: &str| path.nfc().flat_map(char::to_lowercase).collect::<String>();
    key(one) == key(other)
}

/// Whether two paths with their contents are one memo that was renamed.
fn is_same_memo(one: (&str, &str), other: (&str, &str)) -> bool {
    let id = |(path, content)| merge::memo_id(path, content);
    one.1 == other.1 || (id(one).is_some() && id(one) == id(other))
}

/// A path can be too long for a name, so this is a hash of it.
fn record_name(path: &str) -> String {
    format!("{}.json", hash(path))
}

/// The same on every device and in every version of the app.
fn hash(text: &str) -> String {
    format!("{:032x}", hash_of(text))
}

/// FNV-1a with 128 bits. It tells texts apart that nobody made to be confused.
fn hash_of(text: &str) -> u128 {
    text.bytes()
        .fold(0x6c62_272e_07bb_0142_62b8_2175_6295_c58d, |hash, byte| {
            (hash ^ u128::from(byte)).wrapping_mul(0x0000_0000_0100_0000_0000_0000_0000_013b)
        })
}

#[cfg(test)]
mod tests;
