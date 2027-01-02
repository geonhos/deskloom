//! Memos as Markdown files in the `memos` folder of the root. The files are the source of truth.
//! A file can be in a folder below that one, and its name follows the title of the memo.
//! A deleted memo's file moves to the `trash` folder of the root, and stays there until the user
//! restores or discards it.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::iter;
use std::path::{Path, PathBuf};

use chrono::{DateTime, SubsecRound, Utc};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::frontmatter::Frontmatter;
use crate::picture::is_only_pictures;
use crate::storage::{
    self, format_timestamp, parse_timestamp, LoadFailure, Loaded, StorageError, StorageErrorCode,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Memo {
    id: String,
    path: PathBuf,
    /// Below the `memos` folder, with `/` between the names. Empty if the file is not in another one.
    folder: String,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    pub body: String,
    pub title: Option<String>,
    pub category: Option<String>,
    pub summary: Option<String>,
    pub excluded_from_ai: bool,
    /// The user keeps it at the top of the list.
    pub is_pinned: bool,
    frontmatter: Frontmatter,
    /// The file's bytes when it was loaded or last saved, for conflict detection.
    disk_data: Vec<u8>,
}

impl Memo {
    /// The `id` in the file. A file without one uses its name, until a save writes it.
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// An opaque token for the file and the bytes this memo was read from. It changes when either
    /// does, so it tells whether a caller still has the current version.
    pub fn revision(&self) -> String {
        let name = self.path.file_name().unwrap_or_default();
        if self.folder.is_empty() {
            return storage::revision(name, &self.disk_data);
        }
        let mut path = OsString::from(format!("{}/", self.folder));
        path.push(name);
        storage::revision(&path, &self.disk_data)
    }

    pub fn folder(&self) -> &str {
        &self.folder
    }

    /// In a folder, where another one can hold a file of the same name. So the id of a file that has
    /// none of its own names the folder too.
    fn within(self, folder: String) -> Self {
        let id = match self.frontmatter.get("id") {
            None => join(&folder, &self.name()),
            Some(_) => self.id,
        };
        Self { id, folder, ..self }
    }

    /// The name of the file without its extension.
    pub fn name(&self) -> String {
        stem_of(&self.path)
    }

    /// Other titles that links can use, as Obsidian keeps them.
    pub fn aliases(&self) -> Vec<String> {
        self.frontmatter.list("aliases")
    }

    /// The title, or else the first line without the mark of a heading. `None` for an empty memo.
    pub fn shown_title(&self) -> Option<&str> {
        let title = self.title.as_deref();
        title.or_else(|| first_line(&self.body))
    }

    /// Whether the file has the name that the app gives it for the title.
    pub fn is_named_by_title(&self) -> bool {
        let stem = self.shown_title().map(file_stem).unwrap_or_default();
        // The system takes a name in another case for the same one.
        is_named(&self.name().to_lowercase(), &stem.to_lowercase())
    }

    pub fn created_at(&self) -> DateTime<Utc> {
        self.created_at
    }

    pub fn updated_at(&self) -> DateTime<Utc> {
        self.updated_at
    }

    fn read(path: &Path) -> Result<Self, StorageError> {
        let data = storage::read(path)?;
        Self::parse(path, data)
    }

    fn parse(path: &Path, data: Vec<u8>) -> Result<Self, StorageError> {
        let text = std::str::from_utf8(&data).map_err(|error| {
            StorageError::new(StorageErrorCode::NotUtf8, path, error.to_string())
        })?;
        let (frontmatter, body) = Frontmatter::split(text.strip_prefix('\u{feff}').unwrap_or(text));
        let metadata = fs::metadata(path).map_err(|error| StorageError::io(path, error))?;
        let modified = metadata
            .modified()
            .map_err(|error| StorageError::io(path, error))?;
        let created = metadata.created().unwrap_or(modified);
        let time = |key, fallback| {
            frontmatter
                .get(key)
                .and_then(|text| parse_timestamp(&text))
                .unwrap_or_else(|| DateTime::<Utc>::from(fallback).round_subsecs(3))
        };
        let id = frontmatter.get("id").unwrap_or_else(|| {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        Ok(Self {
            id,
            path: path.to_owned(),
            folder: String::new(),
            created_at: time("created", created),
            updated_at: time("updated", modified),
            body: body.to_owned(),
            title: frontmatter.get("title"),
            category: frontmatter.get("category"),
            summary: frontmatter.get("summary"),
            excluded_from_ai: is_excluded(frontmatter.get("excludedFromAI")),
            is_pinned: is_pinned(frontmatter.get("pinned")),
            frontmatter,
            disk_data: data,
        })
    }

    /// Brings the frontmatter up to date and returns the file contents.
    fn serialize(&mut self) -> Vec<u8> {
        let frontmatter = &mut self.frontmatter;
        if frontmatter.get("id").is_none() {
            frontmatter.set("id", Some(&self.id));
        }
        if frontmatter.get("created").is_none() {
            frontmatter.set("created", Some(&format_timestamp(self.created_at)));
        }
        let written = frontmatter.get("updated");
        if written.and_then(|text| parse_timestamp(&text)) != Some(self.updated_at) {
            frontmatter.set("updated", Some(&format_timestamp(self.updated_at)));
        }
        frontmatter.set("title", self.title.as_deref());
        frontmatter.set("category", self.category.as_deref());
        frontmatter.set("summary", self.summary.as_deref());
        if is_excluded(frontmatter.get("excludedFromAI")) != self.excluded_from_ai {
            let value = self.excluded_from_ai.to_string();
            frontmatter.set("excludedFromAI", Some(&value));
        }
        if is_pinned(frontmatter.get("pinned")) != self.is_pinned {
            frontmatter.set("pinned", self.is_pinned.then_some("true"));
        }
        frontmatter.render(&self.body).into_bytes()
    }
}

/// A memo whose file is in the `trash` folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedMemo(Memo);

impl TrashedMemo {
    /// Its path and revision are those of the file in the trash.
    pub fn memo(&self) -> &Memo {
        &self.0
    }

    /// Unknown for a file that something else put into the folder.
    pub fn deleted_at(&self) -> Option<DateTime<Utc>> {
        self.split_name().map(|(at, _)| at)
    }

    /// The folder that the memo was in, and the name of its file there.
    fn old_place(&self) -> (String, OsString) {
        let name = self.0.path.file_name().unwrap_or_default();
        let Some((_, old)) = self.split_name() else {
            return (String::new(), name.to_owned());
        };
        let (folder, name) = old.rsplit_once(SLASH).unwrap_or(("", old));
        let decoded = |text: &str| text.replace(SLASH, "/").replace("%25", "%");
        (decoded(folder), decoded(name).into())
    }

    fn split_name(&self) -> Option<(DateTime<Utc>, &str)> {
        storage::split_trash_name(self.0.path.file_name()?)
    }

    fn read(path: &Path) -> Result<Self, StorageError> {
        // A hidden file would stay out of sight after a restore.
        if !storage::is_visible(path, "md") {
            let message = "only visible memo files belong in the trash";
            return Err(StorageError::new(
                StorageErrorCode::OutsideRoot,
                path,
                message,
            ));
        }
        Memo::read(path).map(Self)
    }
}

/// Stands for the `/` of a folder in the name of a file in the trash, which has no folders. There, a
/// `%` of the old name is `%25`.
const SLASH: &str = "%2F";

/// Anything other than a clear "no" excludes the memo.
fn is_excluded(value: Option<String>) -> bool {
    value.is_some_and(|value| !["false", "no", "off"].contains(&value.to_lowercase().as_str()))
}

/// Only a clear "yes" pins the memo.
fn is_pinned(value: Option<String>) -> bool {
    value.is_some_and(|value| ["true", "yes", "on"].contains(&value.to_lowercase().as_str()))
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct MemoStore {
    folder: PathBuf,
    trash: PathBuf,
}

impl MemoStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("memos"),
            trash: root.as_ref().join("trash"),
        }
    }

    /// Reads every `.md` file, also in the visible folders below, ordered by path. Never writes.
    pub fn load(&self) -> Result<Loaded<Memo>, StorageError> {
        let mut loaded = storage::load(&self.folder, Some("md"), Memo::read)?;
        let mut folders = self.folders_in("")?;
        while let Some(folder) = folders.pop() {
            let path = self.folder.join(&folder);
            let read = |path: &Path| Ok(Memo::read(path)?.within(folder.clone()));
            let found = storage::load(&path, Some("md"), read)
                .and_then(|found| Ok((found, self.folders_in(&folder)?)));
            match found {
                Ok((found, below)) => {
                    loaded.items.extend(found.items);
                    loaded.failures.extend(found.failures);
                    folders.extend(below);
                }
                // The others still load.
                Err(error) => loaded.failures.push(LoadFailure { path, error }),
            }
        }
        loaded.items.sort_by(|one, other| one.path.cmp(&other.path));
        Ok(loaded)
    }

    /// The visible folders right below one. A symbolic link is none.
    fn folders_in(&self, folder: &str) -> Result<Vec<String>, StorageError> {
        let path = self.folder.join(folder);
        let entries = match fs::read_dir(&path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(StorageError::io(&path, error)),
        };
        let mut folders = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| StorageError::io(&path, error))?;
            let is_folder = entry.file_type().is_ok_and(|kind| kind.is_dir());
            let name = entry.file_name().into_string().ok();
            if let Some(name) = name.filter(|name| is_folder && !name.starts_with('.')) {
                folders.push(join(folder, &name));
            }
        }
        Ok(folders)
    }

    /// The folder for what the user typed, where `/` leads to one below. A name that is there in
    /// another case is the same folder, as it is for the system.
    fn find_folder(&self, typed: &str) -> Result<String, StorageError> {
        let mut found = String::new();
        for typed in typed.split('/') {
            let there = self.folders_in(&found)?;
            let find = |name: &str| {
                let wanted = join(&found, name);
                there.iter().find(|folder| is_same_name(folder, &wanted))
            };
            // One that another app made can have a name that this one would not give.
            let name = file_stem(typed);
            let next = match find(typed).or_else(|| find(&name)) {
                Some(folder) => folder.clone(),
                None if name.is_empty() => continue,
                None => join(&found, &name),
            };
            found = next;
        }
        check_folders(&self.folder, &self.folder.join(&found))?;
        Ok(found)
    }

    pub fn create(&self, body: &str, now: DateTime<Utc>) -> Result<Memo, StorageError> {
        self.create_in("", body, now)
    }

    /// Creates a memo in a folder below, which is made if it is missing.
    pub fn create_in(
        &self,
        folder: &str,
        body: &str,
        now: DateTime<Utc>,
    ) -> Result<Memo, StorageError> {
        let folder = self.find_folder(folder)?;
        let id = Uuid::new_v4().hyphenated().to_string().to_uppercase();
        let now = format_timestamp(now);
        let mut frontmatter = Frontmatter::default();
        frontmatter.set("id", Some(&id));
        frontmatter.set("created", Some(&now));
        frontmatter.set("updated", Some(&now));
        let data = frontmatter.render(body).into_bytes();
        let stem = first_line(body).map(file_stem).unwrap_or_default();
        for name in free_names(&stem) {
            let path = self.folder.join(&folder).join(name);
            match storage::create(&path, &data) {
                Err(error) if error.code == StorageErrorCode::Conflict => {}
                created => {
                    created?;
                    return Ok(Memo::parse(&path, data)?.within(folder));
                }
            }
        }
        unreachable!("there is always another name")
    }

    /// Moves the memo's file to a folder below, which is made if it is missing, unless the file
    /// changed after it was loaded. An empty name leads out of all folders.
    pub fn move_to(&self, memo: &Memo, folder: &str) -> Result<Memo, StorageError> {
        check_owner(memo, &self.folder)?;
        let folder = self.find_folder(folder)?;
        let memo = self.saved(memo)?;
        if folder == memo.folder {
            return Ok(memo);
        }
        let memo = self.with_own_id(memo)?;
        let name = memo.path.file_name().unwrap_or_default();
        self.relocate(&memo, folder, free_names_like(name))
    }

    /// For a memo whose title was `old` until now. Its file gets the name of the new title, if it had
    /// that of the old one. If `is_linked`, the old title stays as an alias, so that links to it still
    /// lead here. The updated time stays.
    pub fn follow_title(
        &self,
        memo: &Memo,
        old: &str,
        is_linked: bool,
    ) -> Result<Memo, StorageError> {
        let mut memo = self.saved(memo)?;
        if is_linked && !memo.aliases().iter().any(|alias| alias == old) {
            memo.frontmatter.add_to_list("aliases", old);
            memo = self.save(&memo, memo.updated_at)?;
        }
        match is_named(&memo.name(), &file_stem(old)) {
            true => self.name_by_title(&memo),
            false => Ok(memo),
        }
    }

    /// Gives the memo's file the name of its title, or a free one like it.
    pub fn name_by_title(&self, memo: &Memo) -> Result<Memo, StorageError> {
        let memo = self.saved(memo)?;
        if memo.is_named_by_title() {
            return Ok(memo);
        }
        let memo = self.with_own_id(memo)?;
        let stem = memo.shown_title().map(file_stem).unwrap_or_default();
        self.relocate(&memo, memo.folder.clone(), free_names(&stem))
    }

    /// The id of a file without one is its place, and others know the memo by that.
    fn with_own_id(&self, memo: Memo) -> Result<Memo, StorageError> {
        match memo.frontmatter.get("id") {
            None => self.save(&memo, memo.updated_at),
            Some(_) => Ok(memo),
        }
    }

    fn relocate(
        &self,
        memo: &Memo,
        folder: String,
        names: impl Iterator<Item = OsString>,
    ) -> Result<Memo, StorageError> {
        let target = self.folder.join(&folder);
        let path = storage::relocate(&memo.path, &memo.disk_data, &target, names)?;
        self.remove_empty_folders(&memo.folder);
        let memo = memo.clone();
        Ok(Memo {
            path,
            folder,
            ..memo
        })
    }

    /// Removes the folders that a file left empty.
    fn remove_empty_folders(&self, folder: &str) {
        let mut folder = Path::new(folder);
        // Fails if there is anything in it.
        while !folder.as_os_str().is_empty() && fs::remove_dir(self.folder.join(folder)).is_ok() {
            folder = folder.parent().unwrap_or(Path::new(""));
        }
    }

    /// Saves the user's changes and sets the updated time. Continue with the returned memo; saving
    /// the old value again is a conflict.
    pub fn save(&self, memo: &Memo, now: DateTime<Utc>) -> Result<Memo, StorageError> {
        check_owner(memo, &self.folder)?;
        let mut memo = memo.clone();
        memo.updated_at = now.round_subsecs(3);
        let data = memo.serialize();
        storage::replace(&memo.path, &memo.disk_data, &data)?;
        memo.disk_data = data;
        Ok(memo)
    }

    /// Keeps the memo at the top of the list, or no longer. The updated time stays.
    pub fn set_pinned(&self, memo: &Memo, is_pinned: bool) -> Result<Memo, StorageError> {
        let memo = Memo {
            is_pinned,
            ..memo.clone()
        };
        self.save(&memo, memo.updated_at)
    }

    /// Gives the memo the title that the user typed, in place of the one from the AI. With a blank one,
    /// the first line is the title again.
    pub fn set_title(
        &self,
        memo: &Memo,
        title: &str,
        now: DateTime<Utc>,
    ) -> Result<Memo, StorageError> {
        let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        let memo = Memo {
            title: Some(title).filter(|title| !title.is_empty()),
            ..memo.clone()
        };
        self.save(&memo, now)
    }

    /// The memo as its file holds it, without unsaved changes. A conflict if the file changed after
    /// `memo` was loaded.
    pub(crate) fn saved(&self, memo: &Memo) -> Result<Memo, StorageError> {
        check_owner(memo, &self.folder)?;
        storage::check_unchanged(&memo.path, &memo.disk_data)?;
        Ok(Memo::parse(&memo.path, memo.disk_data.clone())?.within(memo.folder.clone()))
    }

    /// Reads every file in the trash except todos, which [`crate::todo::TodoStore::load_trash`]
    /// reads, and those that Finder or the app makes. One that is not a visible memo file is a
    /// failure, so that it is reported.
    pub fn load_trash(&self) -> Result<Loaded<TrashedMemo>, StorageError> {
        let mut loaded = storage::load(&self.trash, None, TrashedMemo::read)?;
        let is_todo = |path: &Path| storage::is_visible(path, "json");
        loaded.failures.retain(|failure| !is_todo(&failure.path));
        Ok(loaded)
    }

    /// Moves the memo's file to the `trash` folder, unless it changed after it was loaded. Only for
    /// a request by the user, never for the AI.
    pub fn trash(&self, memo: &Memo, now: DateTime<Utc>) -> Result<TrashedMemo, StorageError> {
        check_owner(memo, &self.folder)?;
        let old_name = name_in_trash(memo);
        let names = storage::trash_names(&old_name, now);
        let path = storage::relocate(&memo.path, &memo.disk_data, &self.trash, names)?;
        self.remove_empty_folders(&memo.folder);
        let memo = memo.clone();
        Ok(TrashedMemo(Memo {
            path,
            folder: String::new(),
            ..memo
        }))
    }

    /// Moves the file back to its old name and folder, or to a free name like it if that is taken.
    pub fn restore(&self, trashed: &TrashedMemo) -> Result<Memo, StorageError> {
        let memo = &trashed.0;
        check_owner(memo, &self.trash)?;
        let (folder, name) = trashed.old_place();
        let folder = self.find_folder(&folder)?;
        let target = self.folder.join(&folder);
        let names = free_names_like(&name);
        let path = storage::relocate(&memo.path, &memo.disk_data, &target, names)?;
        Ok(Memo::parse(&path, memo.disk_data.clone())?.within(folder))
    }

    /// Hands one file in the trash to the system trash. Only for a request by the user, never for
    /// the AI.
    pub fn discard(
        &self,
        trashed: &TrashedMemo,
        move_to_trash: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), StorageError> {
        let memo = &trashed.0;
        check_owner(memo, &self.trash)?;
        storage::trash(&memo.path, &memo.disk_data, move_to_trash)
    }
}

/// What a file name can hold less than a title: enough for a title that reads as one.
const MAX_STEM: usize = 60;

/// The name for a file or a folder with this title, without an extension. It has none of the characters
/// that some system, or a link of Obsidian, cannot have in a name. Empty if nothing is left.
fn file_stem(title: &str) -> String {
    let is_bad = |c: char| c.is_control() || "/\\:*?\"<>|#^[]%".contains(c);
    let title: String = title
        .nfc()
        .map(|c| if is_bad(c) { ' ' } else { c })
        .collect();
    let words = title.split_whitespace().collect::<Vec<_>>().join(" ");
    // A name that starts with a dot is hidden.
    let text: String = words
        .trim_start_matches(['.', ' '])
        .chars()
        .take(MAX_STEM)
        .collect();
    text.trim_end_matches(['.', ' ']).to_owned()
}

/// Names for a file with this stem: the first is the plain one.
fn free_names(stem: &str) -> impl Iterator<Item = OsString> {
    let stem = match stem {
        "" => UNTITLED.to_owned(),
        stem => stem.to_owned(),
    };
    let more = stem.clone();
    iter::once(format!("{stem}.md"))
        .chain((2..).map(move |number| format!("{more} {number}.md")))
        .map(OsString::from)
}

const UNTITLED: &str = "제목 없음";

/// Whether `free_names` makes this name from the stem.
fn is_named(name: &str, stem: &str) -> bool {
    let stem = if stem.is_empty() { UNTITLED } else { stem };
    let name: String = name.nfc().collect();
    name.strip_prefix(stem).is_some_and(|rest| {
        let number = rest
            .strip_prefix(' ')
            .and_then(|text| text.parse::<u32>().ok());
        rest.is_empty() || number.is_some_and(|number| number >= 2)
    })
}

/// The name of a file, and then free ones like it.
fn free_names_like(name: &OsStr) -> impl Iterator<Item = OsString> + '_ {
    iter::once(name.to_owned()).chain((2..).map(move |number| {
        let suffix = format!("-{number}.md");
        let mut name = OsString::from(stem_of(Path::new(&shortened(name, suffix.len()))));
        name.push(suffix);
        name
    }))
}

fn stem_of(path: &Path) -> String {
    let stem = path.file_stem().unwrap_or_default();
    stem.to_string_lossy().into_owned()
}

/// Names the folder too, if there is room for it.
fn name_in_trash(memo: &Memo) -> OsString {
    let name = memo.path.file_name().unwrap_or_default();
    let encoded = |text: &str| text.replace('%', "%25").replace('/', SLASH);
    if let Some(text) = name.to_str().filter(|_| !memo.folder.is_empty()) {
        let whole = format!("{}{SLASH}{}", encoded(&memo.folder), encoded(text));
        if length(&whole) <= MAX_NAME - storage::TRASH_PREFIX_LENGTH {
            return whole.into();
        }
    }
    let name = name
        .to_str()
        .map_or(name.to_owned(), |text| encoded(text).into());
    shortened(&name, storage::TRASH_PREFIX_LENGTH)
}

fn join(folder: &str, name: &str) -> String {
    match folder {
        "" => name.to_owned(),
        folder => format!("{folder}/{name}"),
    }
}

/// Whether a Mac or an iPhone takes both for the same file.
pub(crate) fn is_same_name(one: &str, other: &str) -> bool {
    let key = |name: &str| name.nfc().flat_map(char::to_lowercase).collect::<String>();
    key(one) == key(other)
}

/// The first line with text, without the `#` of a heading. The front end shows titles the same way.
fn first_line(body: &str) -> Option<&str> {
    let mut lines = body.lines().map(heading_text);
    let text = lines.find(|text| !text.is_empty() && !is_only_pictures(text));
    text.or_else(|| (!body.trim().is_empty()).then_some(PICTURE))
}

/// The title of a memo that has only pictures.
const PICTURE: &str = "그림";

fn heading_text(line: &str) -> &str {
    let line = line.trim();
    let text = line.trim_start_matches('#');
    let marks = line.len() - text.len();
    if (1..=6).contains(&marks) && text.starts_with(char::is_whitespace) {
        text.trim_start()
    } else {
        line
    }
}

const MAX_NAME: usize = 255;

/// APFS counts UTF-16 units, and Linux counts bytes.
fn length(text: &str) -> usize {
    match cfg!(target_vendor = "apple") {
        true => text.encode_utf16().count(),
        false => text.len(),
    }
}

/// The name of a memo file, with its stem cut if `extra` more bytes would not fit in a file name.
fn shortened(name: &OsStr, extra: usize) -> OsString {
    let limit = MAX_NAME - extra;
    let Some(text) = name.to_str().filter(|text| length(text) > limit) else {
        return name.to_owned();
    };
    let mut stem = text.strip_suffix(".md").unwrap_or(text).to_owned();
    while length(&stem) + ".md".len() > limit {
        stem.pop();
    }
    OsString::from(stem + ".md")
}

fn check_owner(memo: &Memo, folder: &Path) -> Result<(), StorageError> {
    let parent = memo.path.parent().unwrap_or(&memo.path);
    if parent == folder.join(&memo.folder) {
        return check_folders(folder, parent);
    }
    let message = "the memo belongs to another store";
    Err(StorageError::new(
        StorageErrorCode::OutsideRoot,
        &memo.path,
        message,
    ))
}

/// Refuses a folder that a symbolic link leads to, because that can be outside the root.
fn check_folders(root: &Path, folder: &Path) -> Result<(), StorageError> {
    let below = folder.ancestors().take_while(|folder| *folder != root);
    below.chain([root]).try_for_each(storage::reject_symlink)
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn t0() -> DateTime<Utc> {
        at("2026-03-10T00:00:00Z")
    }

    struct Root {
        folder: TempDir,
        store: MemoStore,
    }

    impl Root {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            fs::create_dir(folder.path().join("memos")).unwrap();
            let store = MemoStore::new(folder.path());
            Self { folder, store }
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.folder.path().join("memos").join(name);
            fs::write(&path, content).unwrap();
            path
        }

        fn trash(&self) -> PathBuf {
            self.folder.path().join("trash")
        }

        fn only_memo(&self) -> Memo {
            let mut loaded = self.store.load().unwrap();
            assert_eq!(loaded.failures, []);
            assert_eq!(loaded.items.len(), 1);
            loaded.items.remove(0)
        }

        fn file_names(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(self.folder.path().join("memos"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    fn text(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn created_memos_get_separate_files_and_reload() {
        // The root and its memos folder do not exist yet.
        let folder = tempfile::tempdir().unwrap();
        let store = MemoStore::new(folder.path().join("new"));
        assert_eq!(store.load().unwrap().items, []);

        let first = store.create("같은 내용\n", t0()).unwrap();
        let second = store.create("같은 내용\n", t0()).unwrap();

        assert_ne!(first.path(), second.path());
        assert_ne!(first.id(), second.id());
        let memos = folder.path().join("new/memos");
        assert_eq!(first.path(), memos.join("같은 내용.md"));
        assert_eq!(second.path(), memos.join("같은 내용 2.md"));
        let loaded = store.load().unwrap().items;
        assert_eq!(loaded.len(), 2);
        let reloaded = loaded.iter().find(|memo| memo.id() == first.id()).unwrap();
        assert_eq!(reloaded.body, "같은 내용\n");
        assert_eq!(reloaded.created_at(), t0());
        assert_eq!(reloaded.updated_at(), t0());
        assert_eq!(reloaded.title, None);
        assert!(!reloaded.excluded_from_ai);
    }

    #[test]
    fn saving_keeps_unknown_keys() {
        let root = Root::new();
        let unknown = "tags:\n  - a\n\n  - b\n# a comment\nplugin: {x: 1}\n";
        let file = root.write(
            "a.md",
            format!("---\nid: abc\ncreated: 2026-03-10T09:00:00+09:00\n{unknown}title: 'it''s'\nsummary: >-\n  one\n  two\n---\nbody\n"),
        );
        let mut memo = root.only_memo();
        assert_eq!(memo.title.as_deref(), Some("it's"));
        assert_eq!(memo.summary.as_deref(), Some("one two"));
        assert_eq!(memo.created_at(), t0());

        memo.category = Some("work: \"x\" #1".into());
        memo.summary = Some("new".into());
        root.store.save(&memo, at("2026-03-10T00:01:00Z")).unwrap();

        assert_eq!(
            text(&file),
            format!("---\nid: abc\ncreated: 2026-03-10T09:00:00+09:00\n{unknown}title: 'it''s'\nsummary: \"new\"\nupdated: \"2026-03-10T00:01:00.000Z\"\ncategory: \"work: \\\"x\\\" #1\"\n---\nbody\n")
        );
        assert_eq!(root.only_memo().category.as_deref(), Some("work: \"x\" #1"));
    }

    #[test]
    fn a_plain_file_loads_as_body_without_being_modified() {
        for content in [
            "just text\n",
            "---\n\nprose between rules\n\n---\nmore\n",
            "---\nunclosed: true\n",
            "",
        ] {
            let root = Root::new();
            let file = root.write("plain.md", content);
            let memo = root.only_memo();
            assert_eq!(memo.body, content);
            assert_eq!(memo.id(), "plain", "{content:?}");
            assert_eq!(text(&file), content);
        }
    }

    #[test]
    fn saving_a_plain_file_keeps_its_body_and_id() {
        let root = Root::new();
        let file = root.write("plain.md", "first\r\nsecond");
        root.store.save(&root.only_memo(), t0()).unwrap();
        fs::rename(&file, file.with_file_name("renamed.md")).unwrap();

        let reloaded = root.only_memo();
        assert_eq!(reloaded.id(), "plain");
        assert_eq!(reloaded.body, "first\r\nsecond");
    }

    #[test]
    fn windows_line_endings_survive_saving() {
        let root = Root::new();
        let file = root.write("w.md", "---\r\nid: w\r\nother: 1\r\n---\r\nbody\r\n");
        let mut memo = root.only_memo();
        assert_eq!(memo.body, "body\r\n");
        memo.title = Some("t".into());
        root.store.save(&memo, t0()).unwrap();
        assert!(text(&file).starts_with("---\r\nid: w\r\nother: 1\r\n"));
        assert!(text(&file).ends_with("title: \"t\"\r\n---\r\nbody\r\n"));
    }

    #[test]
    fn the_exclusion_flag_fails_closed() {
        for (value, excluded) in [
            ("true", true),
            ("Yes", true),
            ("maybe", true),
            ("false # ok", false),
            ("", false),
        ] {
            let root = Root::new();
            root.write("a.md", format!("---\nexcludedFromAI: {value}\n---\n"));
            assert_eq!(root.only_memo().excluded_from_ai, excluded, "{value:?}");
        }
    }

    #[test]
    fn a_byte_order_mark_does_not_hide_metadata() {
        let root = Root::new();
        root.write("a.md", "\u{feff}---\nexcludedFromAI: true\n---\nbody");
        let memo = root.only_memo();
        assert!(memo.excluded_from_ai);
        assert_eq!(memo.body, "body");
    }

    #[test]
    fn saving_over_an_external_change_is_a_conflict() {
        for theirs in [Some("theirs"), None] {
            let root = Root::new();
            let mut memo = root.store.create("mine", t0()).unwrap();
            match theirs {
                Some(content) => fs::write(memo.path(), content).unwrap(),
                None => fs::remove_file(memo.path()).unwrap(),
            }
            let names = root.file_names();
            memo.body = "mine, edited".into();

            let error = root.store.save(&memo, t0()).unwrap_err();

            assert_eq!(error.code, StorageErrorCode::Conflict);
            assert_eq!(fs::read_to_string(memo.path()).ok().as_deref(), theirs);
            assert_eq!(root.file_names(), names);
        }
    }

    #[test]
    fn only_the_returned_memo_can_be_saved_again() {
        let root = Root::new();
        let first = root.store.create("one", t0()).unwrap();
        let second = root.store.save(&first, t0() + chrono::Duration::seconds(1));
        let later = t0() + chrono::Duration::seconds(2);

        let stale = root.store.save(&first, later).unwrap_err();
        assert_eq!(stale.code, StorageErrorCode::Conflict);
        assert!(root.store.save(&second.unwrap(), later).is_ok());
    }

    #[test]
    fn an_unreadable_file_is_reported_and_the_others_load() {
        let root = Root::new();
        root.write("bad.md", [0xff, 0xfe, 0x00]);
        root.write("good.md", "good");
        root.write(".hidden.md", "hidden");
        root.write("other.txt", "not a memo");

        let loaded = root.store.load().unwrap();

        let bodies: Vec<_> = loaded.items.iter().map(|memo| &memo.body).collect();
        assert_eq!(bodies, ["good"]);
        assert_eq!(loaded.failures.len(), 1);
        assert!(loaded.failures[0].path.ends_with("bad.md"));
        assert_eq!(loaded.failures[0].error.code, StorageErrorCode::NotUtf8);
    }

    #[test]
    fn a_trashed_memo_can_be_restored_exactly_as_it_was() {
        let root = Root::new();
        // Without frontmatter, the shown date comes from the file.
        let path = root.write("a.md", "우유\r\n");
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(t0().into()).unwrap();
        let mut permissions = file.metadata().unwrap().permissions();
        permissions.set_readonly(true);
        file.set_permissions(permissions.clone()).unwrap();
        let memo = root.store.load().unwrap().items.remove(0);

        let deleted_at = at("2026-12-22T12:12:26.123Z");
        root.store.trash(&memo, deleted_at).unwrap();
        assert_eq!(root.store.load().unwrap().items, []);
        let trashed = root.store.load_trash().unwrap().items.remove(0);
        assert_eq!(trashed.deleted_at(), Some(deleted_at));
        let file = root.trash().join("20261222T121226123Z-a.md");
        assert_eq!(trashed.memo().path(), file);
        assert_eq!(text(&file), "우유\r\n");

        let restored = root.store.restore(&trashed).unwrap();
        assert_eq!(text(&path), "우유\r\n");
        assert_eq!(restored.updated_at(), t0());
        assert_eq!(fs::metadata(&path).unwrap().permissions(), permissions);
        assert_eq!(restored.revision(), memo.revision());
        assert_eq!(root.store.load_trash().unwrap().items, []);
    }

    #[test]
    fn a_memo_that_changed_or_disappeared_is_not_trashed() {
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        let trash = || root.store.trash(&memo, t0());

        fs::write(memo.path(), "theirs").unwrap();
        assert_eq!(trash().unwrap_err().code, StorageErrorCode::Conflict);
        assert_eq!(text(memo.path()), "theirs");

        fs::remove_file(memo.path()).unwrap();
        assert_eq!(trash().unwrap_err().code, StorageErrorCode::Conflict);
        assert_eq!(root.store.load_trash().unwrap().items, []);
    }

    #[test]
    fn memos_deleted_under_the_same_name_at_the_same_time_are_both_kept() {
        let root = Root::new();
        for content in ["one", "two"] {
            root.write("a.md", content);
            root.store.trash(&root.only_memo(), t0()).unwrap();
        }

        assert_eq!(text(&root.trash().join("20260310T000000000Z-a.md")), "one");
        assert_eq!(text(&root.trash().join("20260310T000000001Z-a.md")), "two");
    }

    #[test]
    fn trash_files_with_another_name_are_listed_or_reported() {
        let root = Root::new();
        fs::create_dir(root.trash()).unwrap();
        // The second would be hidden under its old name, and the third has no real date.
        let names = [
            "2026-a.md",
            "20261222T121226123Z-.b.md",
            "20261322T121226123Z-c.md",
        ];
        for name in names.iter().chain(&["notes.txt", ".a.md", ".DS_Store"]) {
            fs::write(root.trash().join(name), "text").unwrap();
        }

        let loaded = root.store.load_trash().unwrap();

        assert_eq!(loaded.failures.len(), 2);
        assert!(loaded.failures[0].path.ends_with(".a.md"));
        assert!(loaded.failures[1].path.ends_with("notes.txt"));
        assert_eq!(loaded.items.len(), 3);
        for trashed in &loaded.items {
            assert_eq!(trashed.deleted_at(), None);
            root.store.restore(trashed).unwrap();
        }
        assert_eq!(root.file_names(), names);
    }

    #[test]
    fn only_an_unchanged_memo_in_the_trash_is_discarded() {
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        let trashed = root.store.trash(&memo, t0()).unwrap();
        let path = trashed.memo().path();
        let outside = tempfile::tempdir().unwrap();
        let system_trash = outside.path().join("a.md");

        fs::write(path, "theirs").unwrap();
        let error = root
            .store
            .discard(&trashed, |_| panic!("must not be moved"))
            .unwrap_err();
        assert_eq!(error.code, StorageErrorCode::Conflict);
        assert_eq!(text(path), "theirs");

        let trashed = root.store.load_trash().unwrap().items.remove(0);
        let discard = |path: &Path| fs::rename(path, &system_trash);
        root.store.discard(&trashed, discard).unwrap();
        assert_eq!(root.store.load_trash().unwrap().items, []);
        assert_eq!(text(&system_trash), "theirs");
    }

    #[test]
    fn a_restore_never_replaces_a_file() {
        let root = Root::new();
        root.write("a.md", "mine");
        let trashed = root.store.trash(&root.only_memo(), t0()).unwrap();
        root.write("a.md", "theirs");
        root.write("a-2.md", "theirs too");

        let restored = root.store.restore(&trashed).unwrap();

        assert!(restored.path().ends_with("memos/a-3.md"));
        assert_eq!(text(restored.path()), "mine");
        assert_eq!(root.file_names(), ["a-2.md", "a-3.md", "a.md"]);
        assert_eq!(text(&root.folder.path().join("memos/a.md")), "theirs");
    }

    #[test]
    fn a_memo_whose_file_name_is_as_long_as_can_be_is_trashed_and_restored() {
        // 252 UTF-16 units on macOS and 252 bytes elsewhere, before the extension.
        let decomposed = "\u{1112}\u{1161}\u{11ab}";
        let stems = match cfg!(target_vendor = "apple") {
            true => ["a".repeat(252), "한".repeat(252), decomposed.repeat(84)],
            false => ["a".repeat(252), "한".repeat(84), decomposed.repeat(28)],
        };
        for stem in stems {
            let root = Root::new();
            root.write(&format!("{stem}.md"), "mine");

            let trashed = root.store.trash(&root.only_memo(), t0()).unwrap();
            assert_eq!(trashed.deleted_at(), Some(t0()));
            root.store.restore(&trashed).unwrap();
            assert_eq!(root.only_memo().body, "mine");

            // The restored name can be taken too.
            let trashed = root.store.trash(&root.only_memo(), t0()).unwrap();
            let name = trashed.old_place().1.into_string().unwrap();
            root.write(&name, "theirs");
            let restored = root.store.restore(&trashed).unwrap();
            assert_eq!(text(restored.path()), "mine");
            assert_eq!(root.file_names().len(), 2);
        }
    }

    #[test]
    fn a_memo_of_another_store_is_not_saved_or_trashed() {
        let (mine, other) = (Root::new(), Root::new());
        let memo = other.store.create("theirs", t0()).unwrap();
        let before = text(memo.path());

        let error = mine.store.save(&memo, t0()).unwrap_err();

        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        let error = mine.store.trash(&memo, t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        assert_eq!(text(memo.path()), before);
    }

    #[cfg(unix)]
    #[test]
    fn symbolic_links_are_not_followed_out_of_the_root() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.md");
        fs::write(&secret, "secret").unwrap();

        // A file that is a link, at load time and after it.
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        fs::remove_file(memo.path()).unwrap();
        symlink(&secret, memo.path()).unwrap();
        let loaded = root.store.load().unwrap();
        assert_eq!(loaded.items, []);
        assert_eq!(loaded.failures[0].error.code, StorageErrorCode::OutsideRoot);
        let error = root.store.save(&memo, t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        let error = root.store.trash(&memo, t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);

        // A memos folder that is a link.
        let folder = tempfile::tempdir().unwrap();
        symlink(outside.path(), folder.path().join("memos")).unwrap();
        let store = MemoStore::new(folder.path());
        let loading = store.load().unwrap_err();
        assert_eq!(loading.code, StorageErrorCode::OutsideRoot);
        let creating = store.create("new", t0()).unwrap_err();
        assert_eq!(creating.code, StorageErrorCode::OutsideRoot);

        // A trash folder that is a link.
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        symlink(outside.path(), root.trash()).unwrap();
        let loading = root.store.load_trash().unwrap_err();
        assert_eq!(loading.code, StorageErrorCode::OutsideRoot);
        let trashing = root.store.trash(&memo, t0()).unwrap_err();
        assert_eq!(trashing.code, StorageErrorCode::OutsideRoot);
        assert!(memo.path().exists());

        assert_eq!(text(&secret), "secret");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    /// The fixture is what the Swift `MemoStore` wrote for these values.
    #[test]
    fn a_file_written_by_the_swift_app_reads_back_identically() {
        let fixture = include_str!("../tests/fixtures/swift-memo.md");
        let root = Root::new();
        let file = root.write("2026-03-10-F95A2652.md", fixture);

        let memo = root.only_memo();

        assert_eq!(memo.id(), "F95A2652-655E-427F-A72C-9D7AEC66D4B2");
        assert_eq!(memo.created_at(), at("2026-03-10T00:00:00.123Z"));
        assert_eq!(memo.updated_at(), at("2026-03-10T00:01:01Z"));
        assert_eq!(
            memo.title.as_deref(),
            Some("제목: \"x\" #1 a/b \\ \t\u{1}\u{1f}\u{7f}\u{2028}é")
        );
        assert_eq!(memo.category.as_deref(), Some("업무"));
        assert_eq!(memo.summary.as_deref(), Some("one\ntwo\r\u{8}\u{c}"));
        assert!(memo.excluded_from_ai);
        assert_eq!(
            memo.body,
            "# 회의 메모\n\n- a/b \"q\" \\ end\nlast line without newline"
        );
        root.store.save(&memo, memo.updated_at()).unwrap();
        assert_eq!(text(&file), fixture);

        // Writing every value again produces the same bytes as Swift did.
        let mut rewritten = memo.clone();
        rewritten.frontmatter = Frontmatter::default();
        assert_eq!(String::from_utf8(rewritten.serialize()).unwrap(), fixture);
    }

    /// The paths of all files below the `memos` folder.
    fn places(root: &Root) -> Vec<String> {
        let memos = root.store.load().unwrap().items;
        let place = |memo: &Memo| join(memo.folder(), &memo.name());
        memos.iter().map(place).collect()
    }

    #[test]
    fn memos_in_visible_folders_are_loaded_and_saved_where_they_are() {
        let root = Root::new();
        for folder in ["일/회의", ".obsidian", "빈 폴더"] {
            fs::create_dir_all(root.folder.path().join("memos").join(folder)).unwrap();
        }
        root.write("a.md", "top");
        root.write("일/a.md", "one");
        root.write("일/회의/a.md", "two");
        root.write(".obsidian/a.md", "hidden");

        let memos = root.store.load().unwrap().items;

        let ids: Vec<_> = memos.iter().map(Memo::id).collect();
        assert_eq!(ids, ["a", "일/a", "일/회의/a"]);
        let mut memo = memos[2].clone();
        memo.body = "edited".into();
        let saved = root.store.save(&memo, t0()).unwrap();
        assert_eq!((saved.id(), saved.folder()), ("일/회의/a", "일/회의"));
        assert_eq!(root.store.load().unwrap().items[2], saved);
        assert_eq!(
            saved.revision(),
            root.store.saved(&saved).unwrap().revision()
        );
    }

    #[test]
    fn a_file_name_is_made_of_the_title_without_what_a_name_cannot_have() {
        let cases = [
            ("# 회의: 3/4분기 [초안] #1", "회의 3 4분기 초안 1"),
            ("../..\\x", "x"),
            (".숨김.", "숨김"),
            ("\n\n  a\tb  ", "a b"),
            ("???", "제목 없음"),
            ("\u{1112}\u{1161}\u{11ab}", "한"),
        ];
        for (body, name) in cases {
            let root = Root::new();
            let memo = root.store.create(body, t0()).unwrap();
            assert_eq!(memo.name(), name);
            assert!(memo.is_named_by_title());
        }
        let root = Root::new();
        let long = root.store.create(&"🙂".repeat(100), t0()).unwrap();
        assert_eq!(long.name().chars().count(), MAX_STEM);
        assert_eq!(root.only_memo(), long);
    }

    #[test]
    fn a_memo_moves_between_folders_and_leaves_no_empty_one() {
        let root = Root::new();
        root.write("a.md", "mine");

        let memo = root.only_memo();
        let moved = root.store.move_to(&memo, " 일 / 회의: 주간 /../").unwrap();
        assert_eq!(moved.folder(), "일/회의 주간");
        // Its id was its file name, and stays.
        assert_eq!((moved.id(), moved.body.as_str()), ("a", "mine"));
        assert_eq!(root.only_memo(), moved);
        assert_eq!(moved.updated_at(), memo.updated_at());

        root.write("a.md", "theirs");
        let back = root.store.move_to(&moved, "").unwrap();
        assert_eq!(places(&root), ["a-2", "a"]);
        assert_eq!((back.id(), back.name().as_str()), ("a", "a-2"));
        assert_eq!(root.file_names(), ["a-2.md", "a.md"]);

        let error = root.store.move_to(&moved, "일").unwrap_err();
        assert_eq!(error.code, StorageErrorCode::Conflict);
    }

    #[test]
    fn a_folder_that_another_app_made_keeps_its_name() {
        let root = Root::new();
        let folder = root.folder.path().join("memos/Work #1");
        fs::create_dir(&folder).unwrap();
        let memo = root.store.create_in("work #1", "a", t0()).unwrap();
        assert_eq!(memo.folder(), "Work #1");
        let trashed = root.store.trash(&memo, t0()).unwrap();
        fs::create_dir(&folder).unwrap();
        assert_eq!(root.store.restore(&trashed).unwrap(), memo);
    }

    #[test]
    fn a_memo_goes_back_from_the_trash_to_its_folder() {
        let root = Root::new();
        let memo = root.store.create_in("일/50% 할인", "살 것", t0()).unwrap();
        assert_eq!(memo.folder(), "일/50 할인");
        fs::create_dir_all(root.folder.path().join("memos/100%2F")).unwrap();
        let memo = root.store.move_to(&memo, "100%2F").unwrap();
        assert_eq!(root.file_names(), ["100%2F"]);

        root.store.trash(&memo, t0()).unwrap();
        assert_eq!(root.file_names(), Vec::<String>::new());
        let trashed = root.store.load_trash().unwrap().items.remove(0);
        assert_eq!(trashed.deleted_at(), Some(t0()));
        let restored = root.store.restore(&trashed).unwrap();
        // The folder is gone, so it is made again like one that the user typed.
        assert_eq!(restored.folder(), "100 2F");
        assert_eq!(
            (restored.id(), restored.name().as_str()),
            (memo.id(), "살 것")
        );

        // Too long to keep in one name, but not for a path on macOS.
        let deep = ["a".repeat(60).as_str(); 5].join("/");
        let memo = root.store.move_to(&restored, &deep).unwrap();
        let trashed = root.store.trash(&memo, t0()).unwrap();
        assert_eq!(root.store.restore(&trashed).unwrap().folder(), "");
    }

    #[test]
    fn a_file_follows_its_title_only_if_it_had_the_name_of_the_old_one() {
        let root = Root::new();
        root.write("2026-03-10-F95A2652.md", "치과");
        let dated = root.only_memo();
        let mut named = root.store.create("치과", t0()).unwrap();
        for memo in [&dated, &named] {
            assert_eq!(&root.store.follow_title(memo, "치과", false).unwrap(), memo);
        }

        let mut renamed = dated.clone();
        renamed.body = "병원".into();
        let renamed = root.store.save(&renamed, t0()).unwrap();
        let kept = root.store.follow_title(&renamed, "치과", true).unwrap();
        assert_eq!(kept.name(), "2026-03-10-F95A2652");
        assert_eq!(kept.aliases(), ["치과"]);
        assert!(!kept.is_named_by_title());
        // Only when the user asks for it.
        let asked = root.store.name_by_title(&kept).unwrap();
        assert_eq!((asked.name().as_str(), asked.id()), ("병원", dated.id()));

        named.body = "# 병원\n내일".into();
        let named = root.store.save(&named, t0()).unwrap();
        let followed = root.store.follow_title(&named, "치과", false).unwrap();
        assert_eq!(followed.name(), "병원 2");
        assert!(followed.aliases().is_empty());
        assert_eq!(followed.updated_at(), named.updated_at());
        assert_eq!(places(&root), ["병원 2", "병원"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_is_a_symbolic_link_is_not_used() {
        let root = Root::new();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.folder.path().join("memos/link")).unwrap();
        assert!(root.store.load().unwrap().items.is_empty());

        let error = root.store.create_in("link", "a", t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        let memo = root.store.create("a", t0()).unwrap();
        let error = root.store.move_to(&memo, "link/below").unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_memo_is_pinned_without_a_change_of_its_time_and_titled_by_hand() {
        let root = tempfile::tempdir().unwrap();
        let store = MemoStore::new(root.path());
        let (then, now) = ("2026-03-10T00:00:00Z", "2026-03-11T00:00:00Z");
        let (then, now): (DateTime<Utc>, DateTime<Utc>) =
            (then.parse().unwrap(), now.parse().unwrap());
        let memo = store.create("first line", then).unwrap();
        let plain = fs::read_to_string(memo.path()).unwrap();

        let pinned = store.set_pinned(&memo, true).unwrap();
        assert!(pinned.is_pinned);
        assert_eq!(pinned.updated_at(), then);
        assert_eq!(store.load().unwrap().items, std::slice::from_ref(&pinned));
        assert!(store.set_pinned(&memo, false).is_err());
        let memo = store.set_pinned(&pinned, false).unwrap();
        assert_eq!(fs::read_to_string(memo.path()).unwrap(), plain);

        let titled = store.set_title(&memo, " my\n title ", now).unwrap();
        assert_eq!(titled.shown_title(), Some("my title"));
        assert_eq!(titled.updated_at(), now);
        let cleared = store.set_title(&titled, " ", now).unwrap();
        assert_eq!(cleared.shown_title(), Some("first line"));
    }

    #[test]
    fn a_picture_gives_no_title() {
        let picture = "![[20260310-1a2b3c4d.jpg]]";
        assert_eq!(first_line(&format!("{picture}\n# 바다")), Some("바다"));
        assert_eq!(first_line(picture), Some("그림"));
        assert_eq!(first_line(" \n"), None);
    }
}
