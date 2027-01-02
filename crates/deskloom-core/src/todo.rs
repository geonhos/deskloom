//! Todos as JSON files in the `todos` folder of the root, one per todo, so devices that change
//! different todos never touch the same file.
//!
//! A file is a todo only if it is named `<id>.json` after the `id` inside it, written in upper
//! case. Any other file, such as a sync conflict copy, is a load failure, and a change never
//! writes to it. A deleted todo's file moves to the `trash` folder of the root, and stays there until
//! the user restores or discards it.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use chrono::{DateTime, Datelike, NaiveDate, SubsecRound, TimeZone, Utc};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::value::{to_raw_value, RawValue};
use uuid::Uuid;

use crate::storage::{
    self, format_timestamp, parse_timestamp, Loaded, StorageError, StorageErrorCode,
};

/// A calendar day of the years 1 to 9999, without a time or time zone, written as `YYYY-MM-DD`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Day(pub(crate) NaiveDate);

impl Day {
    pub fn parse(text: &str) -> Option<Self> {
        let shaped = text.len() == 10
            && text.bytes().enumerate().all(|(i, byte)| match i {
                4 | 7 => byte == b'-',
                _ => byte.is_ascii_digit(),
            });
        let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
        (shaped && date.year() >= 1).then_some(Self(date))
    }
}

impl fmt::Display for Day {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0.format("%Y-%m-%d"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Todo {
    id: Uuid,
    created_at: DateTime<Utc>,
    pub title: String,
    pub due: Option<Day>,
    pub completed_at: Option<DateTime<Utc>>,
    pub source_memo_id: Option<String>,
    /// The file's bytes when it was read or written, for conflict detection.
    disk_data: Vec<u8>,
}

impl Todo {
    pub(crate) fn new(
        title: &str,
        due: Option<Day>,
        source_memo_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Self, TodoError> {
        let mut todo = Self {
            id: Uuid::new_v4(),
            created_at: now.round_subsecs(3),
            title: trimmed(title)?,
            due,
            completed_at: None,
            source_memo_id: source_memo_id.map(str::to_owned),
            disk_data: Vec::new(),
        };
        todo.disk_data = todo.to_json();
        Ok(todo)
    }

    /// What a new file of this todo holds.
    pub(crate) fn to_json(&self) -> Vec<u8> {
        render(self, BTreeMap::new())
    }

    /// Reads what `to_json` wrote. `path` is only for the error.
    pub(crate) fn from_json(path: &Path, json: &str) -> Result<Self, StorageError> {
        let invalid = |message: String| StorageError::new(StorageErrorCode::Io, path, message);
        let fields: Fields =
            serde_json::from_str(json).map_err(|error| invalid(error.to_string()))?;
        let id: String = required(&fields, "id").map_err(invalid)?;
        let name = format!("{id}.json");
        let (todo, _) = parse(Path::new(&name), json.as_bytes())
            .map_err(|error| invalid(format!("todo {id}: {}", error.message)))?;
        Ok(todo)
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn created_at(&self) -> DateTime<Utc> {
        self.created_at
    }

    /// An opaque token for the bytes this todo was read from, like [`crate::memo::Memo::revision`].
    pub fn revision(&self) -> String {
        storage::revision(file_name(self.id).as_ref(), &self.disk_data)
    }
}

/// A todo whose file is in the `trash` folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedTodo {
    todo: Todo,
    file_name: OsString,
}

impl TrashedTodo {
    pub fn todo(&self) -> &Todo {
        &self.todo
    }

    /// The token of the file in the trash. It differs from that of the todo.
    pub fn revision(&self) -> String {
        storage::revision(&self.file_name, &self.todo.disk_data)
    }

    /// Unknown for a file that something else put into the folder.
    pub fn deleted_at(&self) -> Option<DateTime<Utc>> {
        storage::split_trash_name(&self.file_name).map(|(at, _)| at)
    }
}

/// Overdue (oldest due day first), due today, no due day, completed today, then due later (next due
/// day first), where days are those of `zone`. Ties are ordered by creation (completion for completed
/// todos), then id.
pub fn agenda<Z: TimeZone>(todos: Vec<Todo>, now: DateTime<Utc>, zone: &Z) -> Vec<Todo> {
    let day = |at: DateTime<Utc>| at.with_timezone(zone).date_naive();
    let today = day(now);
    let mut ranked: Vec<_> = todos
        .into_iter()
        .filter_map(|todo| {
            let (group, due, at) = match (todo.completed_at, todo.due) {
                (Some(completed), _) if day(completed) == today => (3, None, completed),
                (Some(_), _) => return None,
                (None, None) => (2, None, todo.created_at),
                (None, Some(due)) if due.0 > today => (4, Some(due), todo.created_at),
                (None, Some(due)) => (u8::from(due.0 == today), Some(due), todo.created_at),
            };
            Some(((group, due, at, todo.id), todo))
        })
        .collect();
    ranked.sort_by_key(|(key, _)| *key);
    ranked.into_iter().map(|(_, todo)| todo).collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TodoError {
    NotFound(Uuid),
    /// A restore would replace the file of this todo.
    AlreadyExists(Uuid),
    /// The title has nothing but white space.
    EmptyTitle,
    Storage(StorageError),
}

impl fmt::Display for TodoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "no todo with id {id}"),
            Self::AlreadyExists(id) => write!(f, "there is a todo with id {id} already"),
            Self::EmptyTitle => f.write_str("the title is empty"),
            Self::Storage(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for TodoError {}

impl From<StorageError> for TodoError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct TodoStore {
    folder: PathBuf,
    trash: PathBuf,
}

impl TodoStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("todos"),
            trash: root.as_ref().join("trash"),
        }
    }

    /// Reads every `.json` file, ordered by file name. Never writes.
    pub fn load(&self) -> Result<Loaded<Todo>, StorageError> {
        storage::load(&self.folder, Some("json"), |path| {
            Ok(parse(path, &storage::read(path)?)?.0)
        })
    }

    pub fn add(
        &self,
        title: &str,
        due: Option<Day>,
        source_memo_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Todo, TodoError> {
        let todo = Todo::new(title, due, source_memo_id, now)?;
        self.create(&todo)?;
        Ok(todo)
    }

    /// Adds a todo unless one has this title and day already, done or not. Returns whether it did.
    pub fn add_once(
        &self,
        title: &str,
        due: Option<Day>,
        source_memo_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<bool, TodoError> {
        /// From the check to the save, so that of two calls at once one sees the todo of the other.
        static ADDING: Mutex<()> = Mutex::new(());
        let _guard = ADDING.lock().unwrap_or_else(PoisonError::into_inner);
        let todo = Todo::new(title, due, source_memo_id, now)?;
        let is_same = |other: &Todo| other.title == todo.title && other.due == todo.due;
        if self.load()?.items.iter().any(is_same) {
            return Ok(false);
        }
        self.create(&todo)?;
        Ok(true)
    }

    pub(crate) fn create(&self, todo: &Todo) -> Result<(), StorageError> {
        storage::create(&self.path(todo.id), &todo.to_json())
    }

    /// Erases a todo whose file still holds exactly what `create` wrote. Returns false if it does
    /// not or cannot be read. Only for undoing a tidy.
    pub(crate) fn erase(&self, todo: &Todo) -> Result<bool, StorageError> {
        storage::erase(&self.path(todo.id), &todo.to_json())
    }

    pub fn edit(&self, id: Uuid, title: &str, due: Option<Day>) -> Result<Todo, TodoError> {
        let title = trimmed(title)?;
        self.update(id, |todo| {
            todo.title = title;
            todo.due = due;
        })
    }

    /// Completing a completed todo keeps its first completion time.
    pub fn complete(&self, id: Uuid, now: DateTime<Utc>) -> Result<Todo, TodoError> {
        self.update(id, |todo| {
            todo.completed_at.get_or_insert(now.round_subsecs(3));
        })
    }

    pub fn uncomplete(&self, id: Uuid) -> Result<Todo, TodoError> {
        self.update(id, |todo| todo.completed_at = None)
    }

    /// Reads every visible `.json` file in the trash, under any name.
    pub fn load_trash(&self) -> Result<Loaded<TrashedTodo>, StorageError> {
        storage::load(&self.trash, Some("json"), |path| {
            let (todo, _) = parse_under_any_name(path, &storage::read(path)?)?;
            let file_name = path.file_name().unwrap_or_default().to_owned();
            Ok(TrashedTodo { todo, file_name })
        })
    }

    /// Moves the todo's file to the `trash` folder, unless it changed after it was loaded. Only for
    /// a request by the user, never for the AI.
    pub fn trash(&self, todo: &Todo, now: DateTime<Utc>) -> Result<TrashedTodo, StorageError> {
        let names = storage::trash_names(OsStr::new(&file_name(todo.id)), now);
        let path = storage::relocate(&self.path(todo.id), &todo.disk_data, &self.trash, names)?;
        Ok(TrashedTodo {
            todo: todo.clone(),
            file_name: path.file_name().unwrap_or_default().to_owned(),
        })
    }

    /// Moves the file back. A file under a name other than that of its id is no todo, so the restore
    /// is refused if that one is taken.
    pub fn restore(&self, trashed: &TrashedTodo) -> Result<Todo, TodoError> {
        let todo = &trashed.todo;
        // Only for a clear error. The move refuses to replace a file too.
        if fs::symlink_metadata(self.path(todo.id)).is_ok() {
            return Err(TodoError::AlreadyExists(todo.id));
        }
        let path = self.trash.join(&trashed.file_name);
        let names = [file_name(todo.id).into()];
        storage::relocate(&path, &todo.disk_data, &self.folder, names)?;
        Ok(todo.clone())
    }

    /// Hands one file in the trash to the system trash. Only for a request by the user, never for
    /// the AI.
    pub fn discard(
        &self,
        trashed: &TrashedTodo,
        move_to_trash: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), StorageError> {
        let path = self.trash.join(&trashed.file_name);
        storage::trash(&path, &trashed.todo.disk_data, move_to_trash)
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.folder.join(file_name(id))
    }

    /// Applies a change to what is on disk now, and keeps the keys this version does not know.
    fn update(&self, id: Uuid, change: impl FnOnce(&mut Todo)) -> Result<Todo, TodoError> {
        let path = self.path(id);
        if fs::symlink_metadata(&path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
            return Err(TodoError::NotFound(id));
        }
        storage::update(&path, |data| {
            let (mut todo, fields) = parse(&path, data)?;
            change(&mut todo);
            let data = render(&todo, fields);
            todo.disk_data.clone_from(&data);
            Ok((data, todo))
        })
    }
}

pub(crate) fn file_name(id: Uuid) -> String {
    let mut name = id.hyphenated().to_string().to_uppercase();
    name.push_str(".json");
    name
}

fn trimmed(title: &str) -> Result<String, TodoError> {
    match title.trim() {
        "" => Err(TodoError::EmptyTitle),
        title => Ok(title.to_owned()),
    }
}

/// Every key of a JSON object, with its value as written.
pub(crate) type Fields = BTreeMap<String, Box<RawValue>>;

fn parse(path: &Path, data: &[u8]) -> Result<(Todo, Fields), StorageError> {
    let (todo, fields) = parse_under_any_name(path, data)?;
    if path.file_name() != Some(file_name(todo.id).as_ref()) {
        let message = "the file is not named after its id";
        return Err(StorageError::new(
            StorageErrorCode::OutsideRoot,
            path,
            message,
        ));
    }
    Ok((todo, fields))
}

fn parse_under_any_name(path: &Path, data: &[u8]) -> Result<(Todo, Fields), StorageError> {
    let invalid = |message: String| StorageError::new(StorageErrorCode::Io, path, message);
    let fields = parse_fields(path, data)?;
    let id: String = required(&fields, "id").map_err(invalid)?;
    let id = parse_id(&id).ok_or_else(|| invalid("invalid id".into()))?;
    let time = |text: String| parse_timestamp(&text).ok_or_else(|| invalid("invalid time".into()));
    let due: Option<String> = optional(&fields, "due").map_err(invalid)?;
    let completed_at: Option<String> = optional(&fields, "completedAt").map_err(invalid)?;
    let todo = Todo {
        id,
        created_at: time(required(&fields, "createdAt").map_err(invalid)?)?,
        title: required(&fields, "title").map_err(invalid)?,
        due: due
            .map(|text| Day::parse(&text).ok_or_else(|| invalid("invalid due day".into())))
            .transpose()?,
        completed_at: completed_at.map(time).transpose()?,
        source_memo_id: optional(&fields, "sourceMemoID").map_err(invalid)?,
        disk_data: data.to_vec(),
    };
    Ok((todo, fields))
}

pub(crate) fn parse_fields(path: &Path, data: &[u8]) -> Result<Fields, StorageError> {
    let text = std::str::from_utf8(data)
        .map_err(|error| StorageError::new(StorageErrorCode::NotUtf8, path, error.to_string()))?;
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text))
        .map_err(|error| StorageError::new(StorageErrorCode::Io, path, error.to_string()))
}

pub(crate) fn parse_id(text: &str) -> Option<Uuid> {
    let is_hyphenated = text.len() == 36;
    Uuid::parse_str(text).ok().filter(|_| is_hyphenated)
}

/// `None` if the key is missing or null.
pub(crate) fn optional<T: DeserializeOwned>(
    fields: &Fields,
    key: &str,
) -> Result<Option<T>, String> {
    fields.get(key).map_or(Ok(None), |value| {
        serde_json::from_str(value.get()).map_err(|error| format!("{key}: {error}"))
    })
}

pub(crate) fn required<T: DeserializeOwned>(fields: &Fields, key: &str) -> Result<T, String> {
    optional(fields, key)?.ok_or_else(|| format!("{key} is missing"))
}

fn render(todo: &Todo, mut fields: Fields) -> Vec<u8> {
    let id = todo.id.hyphenated().to_string().to_uppercase();
    let completed_at = todo.completed_at.map(format_timestamp);
    set(&mut fields, "completedAt", completed_at);
    let created_at = format_timestamp(todo.created_at);
    set(&mut fields, "createdAt", Some(created_at));
    set(&mut fields, "due", todo.due.map(|due| due.to_string()));
    set(&mut fields, "id", Some(id));
    set(&mut fields, "sourceMemoID", todo.source_memo_id.as_ref());
    set(&mut fields, "title", Some(&todo.title));
    render_fields(&fields)
}

/// Removes the key if there is no value.
pub(crate) fn set(fields: &mut Fields, key: &str, value: Option<impl Serialize>) {
    match value {
        Some(value) => {
            let value = to_raw_value(&value).expect("the value is always valid JSON");
            fields.insert(key.to_owned(), value);
        }
        None => {
            fields.remove(key);
        }
    }
}

/// The layout of the Swift app's `JSONEncoder`: sorted keys, ` : ` between key and value, no
/// final newline, and no key for a missing value.
pub(crate) fn render_fields(fields: &Fields) -> Vec<u8> {
    let lines: Vec<_> = fields
        .iter()
        .map(|(key, value)| format!("  {} : {value}", serde_json::Value::from(key.as_str())))
        .collect();
    format!("{{\n{}\n}}", lines.join(",\n")).into_bytes()
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, FixedOffset};
    use tempfile::TempDir;

    use super::*;

    const ID: &str = "0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90";

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn t0() -> DateTime<Utc> {
        at("2026-03-10T00:00:00Z")
    }

    fn day(text: &str) -> Option<Day> {
        Some(Day::parse(text).unwrap())
    }

    fn id() -> Uuid {
        Uuid::parse_str(ID).unwrap()
    }

    fn file(title: &str) -> String {
        format!("{{\"id\":\"{ID}\",\"title\":\"{title}\",\"createdAt\":\"2026-03-10T00:00:00Z\"}}")
    }

    struct Root {
        folder: TempDir,
        store: TodoStore,
    }

    impl Root {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            fs::create_dir(folder.path().join("todos")).unwrap();
            let store = TodoStore::new(folder.path());
            Self { folder, store }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.folder.path().join("todos").join(name)
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.path(name);
            fs::write(&path, content).unwrap();
            path
        }

        fn only_todo(&self) -> Todo {
            let mut loaded = self.store.load().unwrap();
            assert_eq!(loaded.failures, []);
            assert_eq!(loaded.items.len(), 1);
            loaded.items.remove(0)
        }
    }

    fn text(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn a_todo_is_added_once_whatever_was_done_with_it() {
        let root = Root::new();
        let add = |title, due| root.store.add_once(title, due, Some("memo"), t0()).unwrap();
        assert!(add("치과", day("2026-03-13")));
        assert!(!add(" 치과 ", day("2026-03-13")));
        root.store.complete(root.only_todo().id(), t0()).unwrap();
        assert!(!add("치과", day("2026-03-13")));
        assert_eq!(root.only_todo().source_memo_id.as_deref(), Some("memo"));
        // Another day or another title is another todo.
        assert!(add("치과", day("2026-03-14")));
        assert!(add("안과", day("2026-03-13")));
        assert_eq!(root.store.load().unwrap().items.len(), 3);
    }

    #[test]
    fn of_two_adds_at_once_only_one_adds_the_todo() {
        let root = Root::new();
        let add = || root.store.add_once("치과", None, None, t0()).unwrap();
        let added = std::thread::scope(|scope| {
            let calls: Vec<_> = (0..8).map(|_| scope.spawn(add)).collect();
            calls
                .into_iter()
                .map(|call| call.join().unwrap())
                .filter(|&added| added)
                .count()
        });
        assert_eq!(added, 1);
        root.only_todo();
    }

    #[test]
    fn add_edit_complete_and_uncomplete_persist() {
        // The root and its todos folder do not exist yet.
        let folder = tempfile::tempdir().unwrap();
        let store = TodoStore::new(folder.path().join("new"));
        assert_eq!(store.load().unwrap().items, []);
        let now = at("2026-03-10T00:00:00.1236Z");
        let added = store.add("  a \n", None, Some("memo"), now).unwrap();
        assert_eq!(added.title, "a");
        assert_eq!(added.created_at(), at("2026-03-10T00:00:00.124Z"));
        assert_eq!(store.load().unwrap().items, std::slice::from_ref(&added));

        let due = day("2026-03-11");
        store.edit(added.id(), "\tb ", due).unwrap();
        let first = t0() + Duration::seconds(60);
        store.complete(added.id(), first).unwrap();
        let again = store.complete(added.id(), t0() + Duration::seconds(120));
        let saved = store.load().unwrap().items.remove(0);
        assert_eq!(again.unwrap(), saved);
        assert_eq!(saved.title, "b");
        assert_eq!(saved.due, due);
        assert_eq!(saved.completed_at, Some(first));
        assert_eq!(saved.source_memo_id.as_deref(), Some("memo"));

        let undone = store.uncomplete(added.id()).unwrap();
        assert_eq!(undone.completed_at, None);
        assert_eq!(store.load().unwrap().items, [undone]);
    }

    #[test]
    fn a_change_applies_to_what_is_on_disk_and_keeps_unknown_keys() {
        let root = Root::new();
        let added = root.store.add("old", None, None, t0()).unwrap();
        let path = root.path(&format!("{}.json", added.id().to_string().to_uppercase()));
        let unknown = r#"{"big":12345678901234567890123,"a":[1.10,null]}"#;
        let theirs = text(&path).replace("\"old\"", "\"theirs\"").replace(
            "\n}",
            &format!(",\n  \"zz\" : {unknown},\n  \"n\" : null\n}}"),
        );
        fs::write(&path, theirs).unwrap();

        let done = root.store.complete(added.id(), t0()).unwrap();

        assert_eq!(done.title, "theirs");
        let written = text(&path);
        assert!(
            written.contains(&format!("\"zz\" : {unknown}")),
            "{written}"
        );
        assert!(written.contains("\"n\" : null"), "{written}");
    }

    #[test]
    fn concurrent_changes_to_one_todo_are_all_kept() {
        let root = Root::new();
        for _ in 0..20 {
            let added = root.store.add("a", None, None, t0()).unwrap();
            let (completed, edited) = std::thread::scope(|scope| {
                let completed = scope.spawn(|| root.store.complete(added.id(), t0()));
                let edited = scope.spawn(|| root.store.edit(added.id(), "b", None));
                (completed.join().unwrap(), edited.join().unwrap())
            });
            completed.unwrap();
            edited.unwrap();
            let loaded = root.store.load().unwrap().items;
            let saved = loaded.iter().find(|todo| todo.id() == added.id()).unwrap();
            assert_eq!(
                (saved.title.as_str(), saved.completed_at),
                ("b", Some(t0()))
            );
        }
    }

    #[test]
    fn changing_one_todo_leaves_other_files_untouched() {
        let root = Root::new();
        let a = root.store.add("a", None, None, t0()).unwrap();
        let other = root.write(&format!("{ID}.json"), file("b"));
        root.store.complete(a.id(), t0()).unwrap();
        assert_eq!(text(&other), file("b"));
    }

    #[test]
    fn changing_a_missing_todo_is_not_found() {
        let root = Root::new();
        let missing = Err(TodoError::NotFound(id()));
        assert_eq!(root.store.complete(id(), t0()), missing);
        assert_eq!(root.store.uncomplete(id()), missing);
        assert_eq!(root.store.edit(id(), "a", None), missing);
        assert!(!root.path(&format!("{ID}.json")).exists());
    }

    #[test]
    fn empty_titles_are_rejected_without_writing() {
        let root = Root::new();
        let path = root.write(&format!("{ID}.json"), file("a"));
        for title in ["", " \n\t\u{3000}"] {
            let added = root.store.add(title, None, None, t0());
            assert_eq!(added, Err(TodoError::EmptyTitle), "{title:?}");
            let edited = root.store.edit(id(), title, None);
            assert_eq!(edited, Err(TodoError::EmptyTitle), "{title:?}");
        }
        assert_eq!(text(&path), file("a"));
        assert_eq!(root.only_todo().title, "a");
    }

    #[test]
    fn unreadable_todos_are_reported_and_the_others_load() {
        let root = Root::new();
        root.write(&format!("{ID}.json"), file("good"));
        let other = "11111111-2222-4333-8444-555555555555";
        let bad_day = file("a")
            .replace(ID, other)
            .replace('}', ",\"due\":\"2026-02-29\"}");
        root.write(&format!("{other}.json"), bad_day);
        root.write("bad.json", "{");
        root.write("latin.json", [0xff]);

        let loaded = root.store.load().unwrap();

        let titles: Vec<_> = loaded.items.iter().map(|todo| &todo.title).collect();
        assert_eq!(titles, ["good"]);
        let failures: Vec<_> = loaded
            .failures
            .iter()
            .map(|failure| (failure.path.file_name().unwrap(), failure.error.code))
            .collect();
        let bad_day = format!("{other}.json");
        assert_eq!(
            failures,
            [
                (bad_day.as_ref(), StorageErrorCode::Io),
                ("bad.json".as_ref(), StorageErrorCode::Io),
                ("latin.json".as_ref(), StorageErrorCode::NotUtf8),
            ]
        );
    }

    #[test]
    fn a_file_not_named_after_its_id_is_never_written() {
        let root = Root::new();
        let copy = root.write(&format!("{ID} 2.json"), file("copy"));
        let other = "11111111-2222-4333-8444-555555555555";
        let wrong = root.write(&format!("{other}.json"), file("wrong"));

        let loaded = root.store.load().unwrap();
        assert_eq!(loaded.items, []);
        let codes: Vec<_> = loaded.failures.iter().map(|f| f.error.code).collect();
        assert_eq!(codes, [StorageErrorCode::OutsideRoot; 2]);

        let by_inner_id = root.store.complete(id(), t0());
        assert_eq!(by_inner_id, Err(TodoError::NotFound(id())));
        let by_name = root.store.complete(Uuid::parse_str(other).unwrap(), t0());
        assert!(
            matches!(&by_name, Err(TodoError::Storage(error)) if error.code == StorageErrorCode::OutsideRoot),
            "{by_name:?}"
        );
        assert_eq!(text(&copy), file("copy"));
        assert_eq!(text(&wrong), file("wrong"));
        assert!(!root.path(&format!("{ID}.json")).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_todo_is_not_changed() {
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("target.json");
        fs::write(&target, file("theirs")).unwrap();
        let root = Root::new();
        std::os::unix::fs::symlink(&target, root.path(&format!("{ID}.json"))).unwrap();

        let result = root.store.complete(id(), t0());

        assert!(
            matches!(&result, Err(TodoError::Storage(error)) if error.code == StorageErrorCode::OutsideRoot),
            "{result:?}"
        );
        assert_eq!(text(&target), file("theirs"));
    }

    #[test]
    fn a_trashed_todo_can_be_restored_exactly_as_it_was() {
        let root = Root::new();
        // Not the layout that this app writes.
        let content = file("우유").replace('}', ",\r\n\"zz\":1.10}\n");
        let path = root.write(&format!("{ID}.json"), &content);
        let todo = root.only_todo();

        root.store
            .trash(&todo, at("2026-12-22T12:12:26.123Z"))
            .unwrap();

        assert_eq!(root.store.load().unwrap().items, []);
        let trashed = root.store.load_trash().unwrap().items.remove(0);
        assert_eq!(trashed.deleted_at(), Some(at("2026-12-22T12:12:26.123Z")));
        assert_eq!(trashed.todo(), &todo);
        let name = format!("trash/20261222T121226123Z-{ID}.json");
        assert_eq!(text(&root.folder.path().join(name)), content);

        assert_eq!(root.store.restore(&trashed).unwrap(), todo);
        assert_eq!(text(&path), content);
        assert_eq!(root.store.load_trash().unwrap().items, []);
    }

    #[test]
    fn only_the_newest_version_of_a_todo_is_trashed() {
        let root = Root::new();
        let added = root.store.add("a", None, None, t0()).unwrap();
        let edited = root.store.edit(added.id(), "b", None).unwrap();

        let stale = root.store.trash(&added, t0()).unwrap_err();
        assert_eq!(stale.code, StorageErrorCode::Conflict);
        assert_eq!(root.only_todo(), edited);

        root.store.trash(&edited, t0()).unwrap();
        let gone = root.store.trash(&edited, t0()).unwrap_err();
        assert_eq!(gone.code, StorageErrorCode::Conflict);
        assert_eq!(root.store.load_trash().unwrap().items.len(), 1);
    }

    #[test]
    fn a_todo_in_the_trash_that_changed_is_not_restored_or_discarded() {
        let root = Root::new();
        let added = root.store.add("mine", None, None, t0()).unwrap();
        let trashed = root.store.trash(&added, t0()).unwrap();
        let name = format!("trash/20260310T000000000Z-{}", file_name(added.id()));
        let path = root.folder.path().join(name);
        let theirs = text(&path).replace("mine", "theirs");
        fs::write(&path, &theirs).unwrap();

        let restored = root.store.restore(&trashed);
        assert!(
            matches!(&restored, Err(TodoError::Storage(error)) if error.code == StorageErrorCode::Conflict),
            "{restored:?}"
        );
        let discarded = root
            .store
            .discard(&trashed, |_| panic!("must not be moved"));
        assert_eq!(discarded.unwrap_err().code, StorageErrorCode::Conflict);
        assert_eq!(text(&path), theirs);
        assert_eq!(root.store.load().unwrap().items, []);
    }

    #[test]
    fn a_restore_never_replaces_a_todo() {
        let root = Root::new();
        let path = root.write(&format!("{ID}.json"), file("mine"));
        let trashed = root.store.trash(&root.only_todo(), t0()).unwrap();
        // One that cannot be read counts too.
        for theirs in [file("theirs"), "{".into()] {
            fs::write(&path, &theirs).unwrap();
            let restored = root.store.restore(&trashed);
            assert_eq!(restored, Err(TodoError::AlreadyExists(id())));
            assert_eq!(text(&path), theirs);
        }
        assert_eq!(root.store.load_trash().unwrap().items, [trashed]);
    }

    #[test]
    fn a_todo_moved_to_the_trash_by_hand_is_restored_under_its_own_name() {
        for name in [format!("{ID}.json"), format!("{ID} 2.json")] {
            let root = Root::new();
            let trash = root.folder.path().join("trash");
            fs::create_dir(&trash).unwrap();
            fs::write(trash.join(&name), file("a")).unwrap();

            let trashed = root.store.load_trash().unwrap().items.remove(0);

            assert_eq!(trashed.deleted_at(), None);
            root.store.restore(&trashed).unwrap();
            assert_eq!(text(&root.path(&format!("{ID}.json"))), file("a"), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_todo_does_not_leave_the_root_through_a_linked_trash() {
        let outside = tempfile::tempdir().unwrap();
        let root = Root::new();
        let added = root.store.add("a", None, None, t0()).unwrap();
        std::os::unix::fs::symlink(outside.path(), root.folder.path().join("trash")).unwrap();

        let error = root.store.trash(&added, t0()).unwrap_err();

        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        assert_eq!(root.only_todo(), added);
    }

    #[test]
    fn invalid_days_are_rejected() {
        for text in [
            "2026-02-29",
            "2026-13-01",
            "2026-3-1",
            "today",
            "0000-01-01",
            "+2026-1-01",
            "２０２６-01-01",
            "2026-01-01\n",
        ] {
            assert_eq!(Day::parse(text), None, "{text:?}");
        }
    }

    /// The fixtures are what the Swift `TodoStore` wrote.
    #[test]
    fn files_are_byte_for_byte_those_of_the_swift_app() {
        let full = include_str!("../tests/fixtures/swift-todo.json");
        let bare = include_str!("../tests/fixtures/swift-todo-bare.json");
        let root = Root::new();
        let added = root.store.add("bare", None, None, t0()).unwrap();
        let name = added.id().to_string().to_uppercase();
        let written = text(&root.path(&format!("{name}.json")));
        let swift_id = bare.split('"').nth(7).unwrap();
        assert_eq!(written, bare.replace(swift_id, &name));

        let root = Root::new();
        let swift_id = full.split('"').nth(15).unwrap();
        let path = root.write(&format!("{swift_id}.json"), full);
        let todo = root.only_todo();
        let title = "회의 \"준비\" a/b \\ \t\n\r\u{8}\u{c}\u{1}\u{1f}\u{7f}\u{2028}é 🎉 </x>";
        assert_eq!(todo.title, title);
        assert_eq!(todo.due, day("2026-03-11"));
        assert_eq!(todo.created_at(), at("2026-03-10T00:00:00.124Z"));
        assert_eq!(todo.completed_at, Some(at("2026-03-10T00:01:01.124Z")));
        assert_eq!(
            todo.source_memo_id.as_deref(),
            Some("F95A2652-655E-427F-A72C-9D7AEC66D4B2")
        );
        root.store.edit(todo.id(), title, todo.due).unwrap();
        assert_eq!(text(&path), full);
    }

    #[test]
    fn the_agenda_follows_seoul_days_and_group_order() {
        let seoul = FixedOffset::east_opt(9 * 3600).unwrap();
        // 2026-03-10 00:30 in Seoul is still 2026-03-09 in UTC.
        let now = at("2026-03-09T15:30:00Z");
        let midnight = at("2026-03-09T15:00:00Z");
        let root = Root::new();
        let add = |title, due: Option<&str>, seconds| {
            let due = due.map(|text| Day::parse(text).unwrap());
            let now = t0() + Duration::seconds(seconds);
            root.store.add(title, due, None, now).unwrap().id()
        };
        add("no due, newer", None, 1);
        add("no due, older", None, 0);
        add("due today", Some("2026-03-10"), 0);
        add("overdue yesterday", Some("2026-03-09"), 0);
        add("overdue long ago", Some("2026-01-01"), 9);
        add("next week, newer", Some("2026-03-17"), 1);
        add("next week, older", Some("2026-03-17"), 0);
        add("tomorrow", Some("2026-03-11"), 5);
        let done = add("done at 00:00", Some("2026-03-11"), 0);
        root.store.complete(done, midnight).unwrap();
        let old = add("done at 23:59 yesterday", None, 0);
        let before = midnight - Duration::seconds(1);
        root.store.complete(old, before).unwrap();

        let todos = root.store.load().unwrap().items;
        let titles: Vec<_> = agenda(todos, now, &seoul)
            .into_iter()
            .map(|todo| todo.title)
            .collect();

        assert_eq!(
            titles,
            [
                "overdue long ago",
                "overdue yesterday",
                "due today",
                "no due, older",
                "no due, newer",
                "done at 00:00",
                "tomorrow",
                "next week, older",
                "next week, newer",
            ]
        );
    }

    #[test]
    fn the_agenda_breaks_full_ties_by_id() {
        let todo = |id| Todo {
            id: Uuid::from_u128(id),
            created_at: t0(),
            title: "a".into(),
            due: None,
            completed_at: None,
            source_memo_id: None,
            disk_data: vec![],
        };
        let sorted = agenda(vec![todo(2), todo(1)], t0(), &Utc);
        assert_eq!(sorted, [todo(1), todo(2)]);
    }
}
