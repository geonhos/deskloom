//! Applies what an AI made of a memo, and undoes it later. Each applied tidy has a record in the
//! `tidy` folder of the root, named `<id>.json` after the `id` inside it, until it is undone.
//!
//! The record does not name the suggestions of its tidy. They name the record, and count only while
//! it is the newest one of the memo. So a new tidy replaces the open suggestions of an older one
//! without a change to their files, and its undo brings them back.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use chrono::{DateTime, Duration, NaiveDate, SubsecRound, Utc};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use uuid::Uuid;

use crate::ai::KeptText;
use crate::memo::{is_same_name, Memo, MemoStore};
use crate::storage::{
    self, format_timestamp, parse_timestamp, Loaded, StorageError, StorageErrorCode,
};
use crate::suggestion::{Content, SuggestedEvent, SuggestedGoal, Suggestion, SuggestionStore};
use crate::todo::{self, Day, Todo, TodoError, TodoStore};

/// What an AI extracted from a memo. A missing or blank field leaves the memo's value as it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TidyResult {
    pub title: Option<String>,
    pub category: Option<String>,
    pub summary: Option<String>,
    pub todos: Vec<NewTodo>,
    /// Only suggested to the user.
    pub events: Vec<SuggestedEvent>,
    /// Of older versions. The AI is no longer asked for one.
    pub goal: Option<SuggestedGoal>,
    /// Where the memo belongs. Only for one that is in no folder.
    pub folder: Option<String>,
    /// The body, easier to read. It replaces that of the memo only when the user says so.
    pub text: Option<String>,
    /// Why there is none.
    pub kept_text: Option<KeptText>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTodo {
    pub title: String,
    pub due: Option<Day>,
}

/// What one applied tidy changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TidyRecord {
    id: Uuid,
    memo_id: String,
    memo_file: String,
    applied_at: DateTime<Utc>,
    before: Metadata,
    after: Metadata,
    todos: Vec<Todo>,
    /// The folder that the memo went to.
    folder: Option<String>,
    texts: Option<Texts>,
}

/// The body of a memo when it was tidied, and what the AI made of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Texts {
    pub original: String,
    pub tidied: String,
}

impl TidyRecord {
    /// The one that the memo went to, if it was in none.
    pub fn folder(&self) -> Option<&str> {
        self.folder.as_deref()
    }

    pub fn texts(&self) -> Option<&Texts> {
        self.texts.as_ref()
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn applied_at(&self) -> DateTime<Utc> {
        self.applied_at
    }

    /// The added todos as they were created.
    pub fn todos(&self) -> &[Todo] {
        &self.todos
    }

    /// Records are undone from the last to the first in this order. The id decides between two that
    /// different devices applied at the same time.
    fn order(&self) -> (DateTime<Utc>, Uuid) {
        (self.applied_at, self.id)
    }

    fn parse(path: &Path, data: &[u8]) -> Result<Self, StorageError> {
        let record = Self::parse_under_any_name(path, data)?;
        if path.file_name() != Some(todo::file_name(record.id).as_ref()) {
            let message = "the file is not named after its id";
            return Err(StorageError::new(
                StorageErrorCode::OutsideRoot,
                path,
                message,
            ));
        }
        Ok(record)
    }

    fn parse_under_any_name(path: &Path, data: &[u8]) -> Result<Self, StorageError> {
        let invalid = |message: String| StorageError::new(StorageErrorCode::Io, path, message);
        let file: RecordFile =
            serde_json::from_slice(data).map_err(|error| invalid(error.to_string()))?;
        Ok(Self {
            id: Uuid::parse_str(&file.id).map_err(|error| invalid(error.to_string()))?,
            memo_id: file.memo_id,
            memo_file: file.memo_file,
            applied_at: parse_timestamp(&file.applied_at)
                .ok_or_else(|| invalid("invalid time".into()))?,
            before: file.before,
            after: file.after,
            todos: file
                .todos
                .iter()
                .map(|json| Todo::from_json(path, json.get()))
                .collect::<Result<_, _>>()?,
            folder: file.folder,
            texts: file.texts,
        })
    }

    fn render(&self) -> Vec<u8> {
        let raw = |todo: &Todo| {
            let json = String::from_utf8(todo.to_json()).expect("JSON is always UTF-8");
            RawValue::from_string(json).expect("a rendered todo is always valid JSON")
        };
        let file = RecordFile {
            after: self.after.clone(),
            applied_at: format_timestamp(self.applied_at),
            before: self.before.clone(),
            id: self.id.hyphenated().to_string().to_uppercase(),
            memo_file: self.memo_file.clone(),
            memo_id: self.memo_id.clone(),
            todos: self.todos.iter().map(raw).collect(),
            folder: self.folder.clone(),
            texts: self.texts.clone(),
        };
        serde_json::to_vec_pretty(&file).expect("a record is always valid JSON")
    }
}

/// The keys are those of the Swift app.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordFile {
    after: Metadata,
    applied_at: String,
    before: Metadata,
    id: String,
    memo_file: String,
    #[serde(rename = "memoID")]
    memo_id: String,
    todos: Vec<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    texts: Option<Texts>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
}

impl Metadata {
    fn of(memo: &Memo) -> Self {
        Self {
            title: memo.title.clone(),
            category: memo.category.clone(),
            summary: memo.summary.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoOutcome {
    /// Added todos that stay, because they changed since or cannot be read.
    pub kept_todo_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TidyError {
    ExcludedFromAi,
    /// There is no such record. The tidy may be undone already.
    NotFound(Uuid),
    /// The tidied memo is not there. It may come back, so the record stays.
    MemoMissing,
    /// The memo was tidied again later. That tidy, with this record id, must be undone first.
    NewerRecord(Uuid),
    /// Several memos have this id, and none of them is in the file that was tidied.
    AmbiguousMemo(String),
    /// The memo has no such text from a tidy, or changed since.
    NoText,
    Todo(TodoError),
    Storage(StorageError),
}

impl fmt::Display for TidyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ExcludedFromAi => f.write_str("the memo is excluded from AI"),
            Self::NotFound(id) => write!(f, "no tidy record with id {id}"),
            Self::MemoMissing => f.write_str("the tidied memo is missing"),
            Self::NewerRecord(id) => write!(f, "the newer tidy {id} must be undone first"),
            Self::AmbiguousMemo(id) => write!(f, "several memos have the id {id}"),
            Self::NoText => f.write_str("the memo has no such text from a tidy"),
            Self::Todo(error) => error.fmt(f),
            Self::Storage(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for TidyError {}

impl From<TodoError> for TidyError {
    fn from(error: TodoError) -> Self {
        Self::Todo(error)
    }
}

impl From<StorageError> for TidyError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct TidyStore {
    folder: PathBuf,
    memos: MemoStore,
    todos: TodoStore,
    suggestions: SuggestionStore,
}

impl TidyStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("tidy"),
            memos: MemoStore::new(&root),
            todos: TodoStore::new(&root),
            suggestions: SuggestionStore::new(&root),
        }
    }

    /// Changes the memo's metadata and adds todos and suggestions. The body and updated time stay: a
    /// tidied text waits in the record for [`Self::use_text`]. Unsaved changes in `memo` are
    /// ignored: the returned memo is what the file holds.
    ///
    /// If adding one of them fails, the changes made so far stay, and so does the record to undo them.
    pub fn apply(
        &self,
        result: &TidyResult,
        memo: &Memo,
        now: DateTime<Utc>,
    ) -> Result<(Memo, TidyRecord), TidyError> {
        let _guard = lock();
        let memo = self.memos.saved(memo)?;
        if memo.excluded_from_ai {
            return Err(TidyError::ExcludedFromAi);
        }
        let mut tidied = memo.clone();
        for (field, value) in [
            (&mut tidied.title, &result.title),
            (&mut tidied.category, &result.category),
            (&mut tidied.summary, &result.summary),
        ] {
            if value.as_ref().is_some_and(|value| !value.trim().is_empty()) {
                field.clone_from(value);
            }
        }
        // After every record that can be read, even if the clock went back, so that undos run in the
        // right order.
        let known = self.records(memo.id())?.items;
        let earliest = known
            .last()
            .map(|last| last.applied_at + Duration::milliseconds(1));
        let applied_at = earliest.map_or(now, |at| at.max(now)).round_subsecs(3);
        let record = TidyRecord {
            id: Uuid::new_v4(),
            memo_id: memo.id().to_owned(),
            memo_file: file_name(memo.path()),
            applied_at,
            before: Metadata::of(&memo),
            after: Metadata::of(&tidied),
            todos: result
                .todos
                .iter()
                .map(|todo| Todo::new(&todo.title, todo.due, Some(memo.id()), now))
                .collect::<Result<_, _>>()?,
            // The user's own choice stays.
            folder: result.folder.clone().filter(|_| memo.folder().is_empty()),
            texts: result.text.as_ref().map(|tidied| Texts {
                original: memo.body.clone(),
                tidied: tidied.clone(),
            }),
        };
        // The record goes first, so that an interrupted apply can still be undone.
        let path = self.path(record.id);
        let data = record.render();
        // One that cannot be read back, as with a time past the year 9999, would block every undo.
        TidyRecord::parse(&path, &data)?;
        storage::create(&path, &data)?;
        let mut tidied = match self.memos.save(&tidied, tidied.updated_at()) {
            Ok(tidied) => tidied,
            Err(error) => {
                // Nothing was applied. A record that cannot be erased does no harm.
                let _ = storage::erase(&path, &data);
                return Err(error.into());
            }
        };
        for todo in &record.todos {
            self.todos.create(todo)?;
        }
        let events = result.events.iter().cloned().map(Content::Event);
        let goal = result.goal.iter().cloned().map(Content::Goal);
        for content in events.chain(goal) {
            self.suggestions
                .create(content, memo.id(), record.id, record.applied_at)?;
        }
        if let Some(folder) = &record.folder {
            // A memo that cannot be moved is tidied all the same.
            if let Ok(moved) = self.memos.move_to(&tidied, folder) {
                tidied = moved;
            }
        }
        Ok((tidied, record))
    }

    /// The applied tidies of a memo, oldest first. The failures are those of all records, because
    /// the memo of an unreadable one is unknown.
    pub fn records(&self, memo_id: &str) -> Result<Loaded<TidyRecord>, StorageError> {
        let mut loaded = self.all_records()?;
        loaded.items.retain(|record| record.memo_id == memo_id);
        Ok(loaded)
    }

    /// Those of every memo, oldest first.
    fn all_records(&self) -> Result<Loaded<TidyRecord>, StorageError> {
        let mut loaded = storage::load(&self.folder, Some("json"), |path| {
            TidyRecord::parse(path, &storage::read(path)?)
        })?;
        loaded.items.sort_by_key(TidyRecord::order);
        Ok(loaded)
    }

    /// The suggestions that wait for the user's answer, oldest first. Of each memo, these are only
    /// those of its newest tidy, and none that the user answered already, be it for another memo. Of
    /// several that mean the same, only the newest one. Leaves out what is over on `today`, the
    /// user's local date, and what is of a memo that is not there, because it can come back from the
    /// trash. The failures are also those of the records and the
    /// memos, because an unreadable one can hide a suggestion.
    pub fn suggestions(&self, today: NaiveDate) -> Result<Loaded<Suggestion>, StorageError> {
        // Not in the middle of an apply or an undo.
        let _guard = lock();
        let records = self.all_records()?;
        let newest: HashMap<_, _> = records
            .items
            .iter()
            .map(|record| (record.memo_id.as_str(), record.id))
            .collect();
        let Loaded {
            items,
            mut failures,
        } = self.suggestions.load()?;
        failures.extend(records.failures);
        let memos = self.memos.load()?;
        failures.extend(memos.failures);
        let memo_ids: HashSet<_> = memos.items.iter().map(Memo::id).collect();
        let (answered, mut open): (Vec<_>, Vec<_>) = items
            .into_iter()
            .partition(|suggestion| suggestion.answer().is_some());
        open.retain(|suggestion| {
            newest.get(suggestion.memo_id()) == Some(&suggestion.tidy_id())
                && memo_ids.contains(suggestion.memo_id())
                && !suggestion.content().is_over(today)
                && !answered.iter().any(|other| other.is_same(suggestion))
        });
        open.sort_by_key(Suggestion::order);
        // The newest one stays, because it is of the memo that the user has just tidied.
        let mut shown: Vec<Suggestion> = Vec::new();
        for suggestion in open.into_iter().rev() {
            if !shown.iter().any(|other| other.is_same(&suggestion)) {
                shown.push(suggestion);
            }
        }
        shown.reverse();
        Ok(Loaded {
            items: shown,
            failures,
        })
    }

    /// Gives the memo one of the texts of its newest tidy, because the user chose it. The tidied one
    /// only replaces the text that it was made of. Unsaved changes in `memo` are ignored.
    pub fn use_text(
        &self,
        memo: &Memo,
        is_tidied: bool,
        now: DateTime<Utc>,
    ) -> Result<Memo, TidyError> {
        let _guard = lock();
        let mut memo = self.memos.saved(memo)?;
        let newest = self.records(memo.id())?.items.pop();
        let Some(Texts { original, tidied }) = newest.and_then(|record| record.texts) else {
            return Err(TidyError::NoText);
        };
        if is_tidied && memo.body != original {
            return Err(TidyError::NoText);
        }
        memo.body = if is_tidied { tidied } else { original };
        Ok(self.memos.save(&memo, now)?)
    }

    /// Restores each metadata field that still holds the tidied value, and the text and the folder if
    /// they are still the tidied ones. Erases the added todos
    /// that are unchanged and the suggestions that are open. Only the newest record of a memo can be undone, because an older one no
    /// longer finds its values in the memo.
    ///
    /// The record goes last, so after an error or an interruption the undo can be tried again.
    pub fn undo(&self, id: Uuid) -> Result<UndoOutcome, TidyError> {
        let (_, outcome) = self.undo_with(id, |record| self.find_memo(record))?;
        Ok(outcome)
    }

    /// Undoes the newest tidy of `memo` like [`Self::undo`], but only while the file is as it was
    /// loaded. Also returns the memo as it is now. `None` if there is nothing to undo.
    pub fn undo_newest(&self, memo: &Memo) -> Result<Option<(Memo, UndoOutcome)>, TidyError> {
        let Some(newest) = self.records(memo.id())?.items.pop() else {
            return Ok(None);
        };
        self.undo_with(newest.id, |_| Ok(self.memos.saved(memo)?))
            .map(Some)
    }

    fn undo_with(
        &self,
        id: Uuid,
        find_memo: impl FnOnce(&TidyRecord) -> Result<Memo, TidyError>,
    ) -> Result<(Memo, UndoOutcome), TidyError> {
        let _guard = lock();
        let path = self.path(id);
        storage::reject_symlink(&self.folder)?;
        if fs::symlink_metadata(&path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
            return Err(TidyError::NotFound(id));
        }
        let data = storage::read(&path)?;
        let record = TidyRecord::parse(&path, &data)?;
        self.check_newest(&record)?;

        let memo = find_memo(&record)?;
        let (before, after) = (&record.before, &record.after);
        let mut restored = memo.clone();
        for (field, before, after) in [
            (&mut restored.title, &before.title, &after.title),
            (&mut restored.category, &before.category, &after.category),
            (&mut restored.summary, &before.summary, &after.summary),
        ] {
            if field == after {
                field.clone_from(before);
            }
        }
        if let Some(texts) = record.texts.filter(|texts| restored.body == texts.tidied) {
            restored.body = texts.original;
        }
        if restored != memo {
            restored = self.memos.save(&restored, restored.updated_at())?;
        }
        let is_moved = |folder: &String| is_same_name(folder, restored.folder());
        if record.folder.as_ref().is_some_and(is_moved) {
            restored = self.memos.move_to(&restored, "")?;
        }
        let mut kept_todo_ids = Vec::new();
        for todo in &record.todos {
            if !self.todos.erase(todo)? {
                kept_todo_ids.push(todo.id());
            }
        }
        // An unreadable one is not shown without its record anyway.
        for suggestion in self.suggestions.load()?.items {
            if suggestion.tidy_id() == id && suggestion.answer().is_none() {
                self.suggestions.erase(&suggestion)?;
            }
        }
        if !storage::erase(&path, &data)? {
            return Err(storage::changed(&path).into());
        }
        Ok((restored, UndoOutcome { kept_todo_ids }))
    }

    /// Fails if the memo has a newer record, or a file in the folder that may be one.
    fn check_newest(&self, record: &TidyRecord) -> Result<(), TidyError> {
        let is_newer =
            |other: &TidyRecord| other.memo_id == record.memo_id && other.order() > record.order();
        let Loaded { items, failures } = self.records(&record.memo_id)?;
        if let Some(newest) = items.last().filter(|other| is_newer(other)) {
            return Err(TidyError::NewerRecord(newest.id));
        }
        for failure in failures {
            // A sync conflict copy can still be read, and seldom is a newer record.
            let other = storage::read(&failure.path)
                .and_then(|data| TidyRecord::parse_under_any_name(&failure.path, &data));
            if other.map_or(true, |other| is_newer(&other)) {
                return Err(failure.error.into());
            }
        }
        Ok(())
    }

    /// The memo that was tidied, also if its file was renamed.
    fn find_memo(&self, record: &TidyRecord) -> Result<Memo, TidyError> {
        let Loaded { items, failures } = self.memos.load()?;
        let is_tidied_file = |path: &Path| file_name(path) == record.memo_file;
        let mut matches: Vec<_> = items
            .into_iter()
            .filter(|memo| memo.id() == record.memo_id)
            .collect();
        // A copy of a memo has the same id.
        if let Some(index) = matches.iter().position(|memo| is_tidied_file(memo.path())) {
            return Ok(matches.swap_remove(index));
        }
        // Any unreadable file may be the memo, also under a new name.
        if let Some(failure) = failures.into_iter().next() {
            return Err(failure.error.into());
        }
        if matches.len() > 1 {
            return Err(TidyError::AmbiguousMemo(record.memo_id.clone()));
        }
        matches.pop().ok_or(TidyError::MemoMissing)
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.folder.join(todo::file_name(id))
    }
}

fn file_name(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default();
    name.to_string_lossy().into_owned()
}

/// So that an undo cannot erase the record of an apply that is still running.
fn lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::local_time::LocalTime;
    use crate::suggestion::Answer;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn t0() -> DateTime<Utc> {
        at("2026-03-10T00:00:00Z")
    }

    fn later() -> DateTime<Utc> {
        at("2026-03-10T00:01:00Z")
    }

    fn new_todo(title: &str) -> NewTodo {
        NewTodo {
            title: title.into(),
            due: None,
        }
    }

    fn ai_result() -> TidyResult {
        TidyResult {
            title: Some("AI title".into()),
            category: Some("AI category".into()),
            summary: Some("AI summary".into()),
            todos: ["one", "two", "three"].map(new_todo).into(),
            ..TidyResult::default()
        }
    }

    struct Root {
        folder: TempDir,
        memos: MemoStore,
        todos: TodoStore,
        tidy: TidyStore,
    }

    impl Root {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            Self {
                memos: MemoStore::new(folder.path()),
                todos: TodoStore::new(folder.path()),
                tidy: TidyStore::new(folder.path()),
                folder,
            }
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.folder.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content).unwrap();
            path
        }

        fn memo(&self, name: &str) -> Memo {
            let loaded = self.memos.load().unwrap().items;
            let is_named = |memo: &Memo| memo.path().file_name() == Some(name.as_ref());
            loaded.into_iter().find(is_named).unwrap()
        }

        /// The file of an added todo or a record.
        fn file(&self, folder: &str, id: Uuid) -> PathBuf {
            let name = format!("{}.json", id.to_string().to_uppercase());
            self.folder.path().join(folder).join(name)
        }

        fn todo_titles(&self) -> Vec<String> {
            let loaded = self.todos.load().unwrap().items;
            let mut titles: Vec<_> = loaded.into_iter().map(|todo| todo.title).collect();
            titles.sort();
            titles
        }

        fn record_ids(&self, memo_id: &str) -> Vec<Uuid> {
            let loaded = self.tidy.records(memo_id).unwrap();
            assert_eq!(loaded.failures, []);
            loaded.items.iter().map(TidyRecord::id).collect()
        }
    }

    fn metadata(memo: &Memo) -> [Option<&str>; 3] {
        [&memo.title, &memo.category, &memo.summary].map(|value| value.as_deref())
    }

    fn text(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    fn storage_code<T: fmt::Debug>(result: Result<T, TidyError>) -> StorageErrorCode {
        match result {
            Err(TidyError::Storage(error)) => error.code,
            other => panic!("{other:?}"),
        }
    }

    /// The file of a record that changed nothing.
    fn record_json(id: &str, memo_id: &str, applied_at: &str) -> String {
        format!(
            r#"{{"after":{{}},"appliedAt":"{applied_at}","before":{{}},"id":"{id}","memoFile":"{memo_id}.md","memoID":"{memo_id}","todos":[]}}"#
        )
    }

    #[test]
    fn a_memo_goes_to_its_folder_and_back_unless_the_user_chose_one() {
        let root = Root::new();
        let in_folder = |folder: &str| TidyResult {
            folder: Some(folder.into()),
            ..ai_result()
        };
        let memo = root.memos.create("치과", t0()).unwrap();
        let (tidied, record) = root.tidy.apply(&in_folder("건강"), &memo, t0()).unwrap();
        assert_eq!((tidied.folder(), tidied.id()), ("건강", memo.id()));
        assert_eq!(tidied.updated_at(), memo.updated_at());
        let (restored, _) = root.tidy.undo_newest(&tidied).unwrap().unwrap();
        assert_eq!((restored.folder(), restored.id()), ("", memo.id()));
        assert!(!root.folder.path().join("memos/건강").exists());
        assert!(root.tidy.records(memo.id()).unwrap().items.is_empty());
        assert_eq!(record.folder(), Some("건강"));

        // One that the user moved on stays there.
        let (tidied, _) = root
            .tidy
            .apply(&in_folder("건강"), &restored, t0())
            .unwrap();
        let moved = root.memos.move_to(&tidied, "가족").unwrap();
        let (undone, _) = root.tidy.undo_newest(&moved).unwrap().unwrap();
        assert_eq!(undone.folder(), "가족");

        let (kept, record) = root.tidy.apply(&in_folder("건강"), &undone, t0()).unwrap();
        assert_eq!((kept.folder(), record.folder()), ("가족", None));
    }

    #[test]
    fn a_tidied_text_replaces_the_body_only_on_request_and_goes_back() {
        let root = Root::new();
        let memo = root.memos.create("raw", t0()).unwrap();
        let result = TidyResult {
            text: Some("Raw.\n".into()),
            ..ai_result()
        };
        let (memo, record) = root.tidy.apply(&result, &memo, t0()).unwrap();
        assert_eq!(memo.body, "raw");
        let read = root.tidy.records(memo.id()).unwrap().items.remove(0);
        assert_eq!(read, record);

        let used = root.tidy.use_text(&memo, true, later()).unwrap();
        assert_eq!((used.body.as_str(), used.updated_at()), ("Raw.\n", later()));
        // The older version is no longer there.
        assert_eq!(
            storage_code(root.tidy.use_text(&memo, true, later())),
            StorageErrorCode::Conflict
        );
        assert_eq!(
            root.tidy.use_text(&used, true, later()),
            Err(TidyError::NoText)
        );
        let back = root.tidy.use_text(&used, false, later()).unwrap();
        assert_eq!(back.body, "raw");

        // An undo takes back the text too, but not what the user wrote after that.
        let used = root.tidy.use_text(&back, true, later()).unwrap();
        let (undone, _) = root.tidy.undo_newest(&used).unwrap().unwrap();
        assert_eq!(undone.body, "raw");
        let (memo, _) = root.tidy.apply(&result, &undone, later()).unwrap();
        let mut used = root.tidy.use_text(&memo, true, later()).unwrap();
        used.body.push_str("more");
        let edited = root.memos.save(&used, later()).unwrap();
        let (undone, _) = root.tidy.undo_newest(&edited).unwrap().unwrap();
        assert_eq!(undone.body, "Raw.\nmore");
    }

    const ID_1: &str = "11111111-2222-4333-8444-555555555555";
    const ID_2: &str = "22222222-2222-4333-8444-555555555555";
    const MEMO: &str = "---\nid: a\ntitle: mine\n---\nraw\n";

    #[test]
    fn apply_changes_the_metadata_and_adds_todos_but_leaves_the_body_and_updated_time() {
        let root = Root::new();
        let mut memo = root.memos.create("raw\n", t0()).unwrap();
        memo.body = "not saved yet".into();
        let mut result = ai_result();
        result.todos[0].due = Day::parse("2026-03-11");

        let (returned, _) = root.tidy.apply(&result, &memo, later()).unwrap();

        let saved = root.memos.load().unwrap().items.remove(0);
        assert_eq!(returned.revision(), saved.revision());
        assert_eq!(saved.body, "raw\n");
        assert_eq!(saved.updated_at(), t0());
        assert_eq!(
            metadata(&saved),
            [Some("AI title"), Some("AI category"), Some("AI summary")]
        );
        let mut todos = root.todos.load().unwrap().items;
        todos.sort_by(|a, b| a.title.cmp(&b.title));
        let added: Vec<_> = todos
            .iter()
            .map(|todo| (todo.title.as_str(), todo.due, todo.created_at()))
            .collect();
        assert_eq!(
            added,
            [
                ("one", Day::parse("2026-03-11"), later()),
                ("three", None, later()),
                ("two", None, later()),
            ]
        );
        for todo in &todos {
            assert_eq!(todo.source_memo_id.as_deref(), Some(memo.id()));
        }
    }

    #[test]
    fn a_missing_or_blank_field_leaves_the_value() {
        for value in [None, Some(""), Some(" \n")] {
            let root = Root::new();
            root.write("memos/a.md", MEMO);
            let result = TidyResult {
                title: value.map(str::to_owned),
                category: Some("AI category".into()),
                ..TidyResult::default()
            };
            root.tidy.apply(&result, &root.memo("a.md"), t0()).unwrap();
            assert_eq!(
                metadata(&root.memo("a.md")),
                [Some("mine"), Some("AI category"), None],
                "{value:?}"
            );
        }
    }

    #[test]
    fn a_todo_without_a_title_is_refused_before_anything_is_written() {
        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        let mut result = ai_result();
        result.todos.push(new_todo(" "));

        let applied = root.tidy.apply(&result, &root.memo("a.md"), t0());

        assert_eq!(applied, Err(TidyError::Todo(TodoError::EmptyTitle)));
        assert_eq!(text(&path), MEMO);
        assert_eq!(root.todo_titles(), [""; 0]);
        assert!(root.record_ids("a").is_empty());
    }

    #[test]
    fn a_memo_excluded_from_ai_is_refused() {
        let root = Root::new();
        let excluded = "---\nid: a\nexcludedFromAI: true\n---\nprivate";
        let path = root.write("memos/a.md", excluded);
        let mut memo = root.memo("a.md");
        let refused = Err(TidyError::ExcludedFromAi);
        assert_eq!(root.tidy.apply(&ai_result(), &memo, t0()), refused);
        // What counts is the saved flag.
        memo.excluded_from_ai = false;
        assert_eq!(root.tidy.apply(&ai_result(), &memo, t0()), refused);

        assert_eq!(text(&path), excluded);
        assert_eq!(root.todo_titles(), [""; 0]);
        assert!(root.record_ids("a").is_empty());
    }

    #[test]
    fn applying_to_a_stale_memo_is_a_conflict_and_adds_nothing() {
        for theirs in [Some("---\nid: a\nexcludedFromAI: true\n---\n"), None] {
            let root = Root::new();
            let path = root.write("memos/a.md", MEMO);
            let memo = root.memo("a.md");
            match theirs {
                Some(content) => fs::write(&path, content).unwrap(),
                None => fs::remove_file(&path).unwrap(),
            }

            let applied = root.tidy.apply(&ai_result(), &memo, t0());

            assert_eq!(storage_code(applied), StorageErrorCode::Conflict);
            assert_eq!(fs::read_to_string(&path).ok().as_deref(), theirs);
            assert_eq!(root.todo_titles(), [""; 0]);
            assert!(root.record_ids("a").is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_memo_that_cannot_be_written_leaves_no_record() {
        use std::os::unix::fs::PermissionsExt;

        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        let memo = root.memo("a.md");
        let set_mode = |mode| {
            let permissions = fs::Permissions::from_mode(mode);
            fs::set_permissions(path.parent().unwrap(), permissions).unwrap();
        };
        set_mode(0o555);
        // Modes do not stop root, and nothing else makes only this write fail.
        if tempfile::tempfile_in(path.parent().unwrap()).is_ok() {
            set_mode(0o755);
            eprintln!("skipped: this user can write to a read-only folder");
            return;
        }
        let applied = root.tidy.apply(&ai_result(), &memo, t0());
        set_mode(0o755);

        assert_eq!(storage_code(applied), StorageErrorCode::Io);
        assert_eq!(text(&path), MEMO);
        assert_eq!(root.todo_titles(), [""; 0]);
        assert!(root.record_ids("a").is_empty());
    }

    #[test]
    fn a_record_that_cannot_be_written_leaves_the_memo_and_todos_alone() {
        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        root.write("tidy", "not a folder");

        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());

        assert_eq!(storage_code(applied), StorageErrorCode::Io);
        assert_eq!(text(&path), MEMO);
        assert_eq!(root.todo_titles(), [""; 0]);
    }

    #[test]
    fn a_record_that_could_not_be_read_back_is_not_written() {
        let root = Root::new();
        let file = root.write("memos/a.md", "raw");
        root.write(
            &format!("tidy/{ID_1}.json"),
            record_json(ID_1, "a", "9999-12-31T23:59:59.999Z"),
        );

        let result = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());

        assert_eq!(storage_code(result), StorageErrorCode::Io);
        assert_eq!(text(&file), "raw");
        assert_eq!(root.record_ids("a").len(), 1);
        assert_eq!(root.todo_titles(), [""; 0]);
    }

    #[test]
    fn undo_after_a_restart_restores_the_metadata_and_removes_only_the_added_todos() {
        let root = Root::new();
        let mut memo = root.memos.create("raw", t0()).unwrap();
        memo.title = Some("mine".into());
        let memo = root.memos.save(&memo, t0()).unwrap();
        root.todos
            .add("existing", None, Some(memo.id()), t0())
            .unwrap();
        root.tidy.apply(&ai_result(), &memo, later()).unwrap();

        let restarted = TidyStore::new(root.folder.path());
        let record = restarted.records(memo.id()).unwrap().items.remove(0);
        assert_eq!(record.applied_at(), later());
        let outcome = restarted.undo(record.id()).unwrap();

        assert!(outcome.kept_todo_ids.is_empty());
        let saved = root.memos.load().unwrap().items.remove(0);
        assert_eq!(metadata(&saved), [Some("mine"), None, None]);
        assert_eq!(saved.body, "raw");
        assert_eq!(saved.updated_at(), t0());
        assert_eq!(root.todo_titles(), ["existing"]);
        assert!(root.record_ids(memo.id()).is_empty());
        let again = restarted.undo(record.id());
        assert_eq!(again, Err(TidyError::NotFound(record.id())));
    }

    #[test]
    fn the_newest_tidy_is_undone_only_while_the_memo_is_as_it_was_loaded() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let titled = |title: &str| TidyResult {
            title: Some(title.into()),
            ..TidyResult::default()
        };
        let stale = root.memo("a.md");
        for title in ["first", "second"] {
            let memo = root.memo("a.md");
            root.tidy.apply(&titled(title), &memo, t0()).unwrap();
        }
        let refused = root.tidy.undo_newest(&stale);
        assert_eq!(storage_code(refused), StorageErrorCode::Conflict);

        for expected in ["first", "mine"] {
            let undone = root.tidy.undo_newest(&root.memo("a.md")).unwrap();
            let (memo, _) = undone.unwrap();
            assert_eq!(memo.title.as_deref(), Some(expected));
            assert_eq!(memo.revision(), root.memo("a.md").revision());
        }
        assert_eq!(root.tidy.undo_newest(&root.memo("a.md")), Ok(None));
    }

    fn event(title: &str, start: &str) -> SuggestedEvent {
        SuggestedEvent {
            title: title.into(),
            start: LocalTime::parse(start).unwrap(),
            end: None,
        }
    }

    fn goal(title: &str, exam: Option<&str>) -> SuggestedGoal {
        SuggestedGoal {
            title: title.into(),
            end: Day::parse("2026-06-30"),
            exam: exam.map(str::to_owned),
        }
    }

    fn suggesting(events: &[SuggestedEvent], goal: Option<SuggestedGoal>) -> TidyResult {
        TidyResult {
            title: Some("AI title".into()),
            events: events.into(),
            goal,
            ..TidyResult::default()
        }
    }

    fn titles(suggestions: &[Suggestion]) -> Vec<String> {
        let contents = suggestions.iter().map(Suggestion::content);
        contents
            .map(|content| match content {
                Content::Event(event) => event.title.clone(),
                Content::Goal(goal) => goal.title.clone(),
            })
            .collect()
    }

    const FRIDAY_15: &str = "2026-03-13T15:00";

    impl Root {
        /// Tidies `a.md` and returns the id of the record.
        fn tidy(&self, result: &TidyResult) -> Uuid {
            let applied = self.tidy.apply(result, &self.memo("a.md"), t0());
            applied.unwrap().1.id()
        }

        fn suggestions(&self) -> Vec<Suggestion> {
            let loaded = self.tidy.suggestions(t0().date_naive()).unwrap();
            assert_eq!(loaded.failures, []);
            loaded.items
        }

        fn suggested(&self) -> Vec<String> {
            titles(&self.suggestions())
        }

        fn answer(&self, title: &str, answer: Answer) {
            let index = self.suggested().iter().position(|other| other == title);
            let id = self.suggestions()[index.unwrap()].id();
            let store = SuggestionStore::new(self.folder.path());
            store.answer(id, answer, later()).unwrap();
        }
    }

    #[test]
    fn a_tidy_suggests_events_and_a_goal_which_its_undo_takes_back() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let mut dentist = event("치과", FRIDAY_15);
        dentist.end = LocalTime::parse("2026-03-13T16:00");
        let birthday = event("생신", "2026-03-12");
        let exam = goal("정보처리기사 따기", Some("정보처리기사"));
        let result = suggesting(&[dentist.clone(), birthday.clone()], Some(exam.clone()));
        let id = root.tidy(&result);

        let suggestions = root.suggestions();
        let contents: Vec<_> = suggestions.iter().map(|s| s.content().clone()).collect();
        assert_eq!(
            contents,
            [
                Content::Event(birthday),
                Content::Event(dentist),
                Content::Goal(exam)
            ]
        );
        assert!(suggestions.iter().all(|s| s.memo_id() == "a"));

        root.tidy.undo(id).unwrap();
        assert_eq!(root.suggested(), [""; 0]);
        let folder = root.folder.path().join("suggestions");
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
    }

    #[test]
    fn a_second_tidy_replaces_the_open_suggestions_until_it_is_undone() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        root.write("memos/b.md", "---\nid: b\n---\nraw");
        root.tidy(&suggesting(
            &[event("치과", FRIDAY_15)],
            Some(goal("운동하기", None)),
        ));
        let other = suggesting(&[event("회의", FRIDAY_15)], None);
        root.tidy
            .apply(&other, &root.memo("b.md"), later())
            .unwrap();

        // The AI words both in another way.
        let second = root.tidy(&suggesting(
            &[event("이 치료", FRIDAY_15)],
            Some(goal("매주 헬스장 가기", None)),
        ));
        assert_eq!(root.suggested(), ["이 치료", "매주 헬스장 가기", "회의"]);

        root.tidy.undo(second).unwrap();
        assert_eq!(root.suggested(), ["치과", "운동하기", "회의"]);
        root.tidy(&suggesting(&[], None));
        assert_eq!(root.suggested(), ["회의"]);
    }

    #[test]
    fn what_the_user_answered_is_not_suggested_again() {
        let all = |events: &[SuggestedEvent], goal| suggesting(events, Some(goal));
        let first = all(
            &[event("치과", FRIDAY_15), event("생신", "2026-03-14")],
            goal("정보처리기사 따기", Some("정보처리기사")),
        );
        for (events, second_goal, expected) in [
            (first.events.clone(), first.goal.clone().unwrap(), vec![]),
            // The same things in another spelling, and a goal with the same exam.
            (
                vec![event("치 과", FRIDAY_15), event("생신", "2026-03-14")],
                goal("자격증 취득", Some("정보 처리기사")),
                vec![],
            ),
            // Other things.
            (
                vec![
                    event("치과", "2026-03-20T15:00"),
                    event("회의", "2026-03-13T17:00"),
                    event("결혼식", "2026-03-14"),
                ],
                goal("마라톤 완주", None),
                vec!["회의", "결혼식", "치과", "마라톤 완주"],
            ),
        ] {
            for answer in [Answer::Accepted, Answer::Dismissed] {
                let root = Root::new();
                root.write("memos/a.md", MEMO);
                root.tidy(&first);
                for title in ["치과", "생신", "정보처리기사 따기"] {
                    root.answer(title, answer);
                }
                assert_eq!(root.suggested(), [""; 0]);

                let id = root.tidy(&all(&events, second_goal.clone()));
                assert_eq!(root.suggested(), expected);
                root.tidy.undo(id).unwrap();
                assert_eq!(root.suggested(), [""; 0]);
            }
        }
    }

    #[test]
    fn one_answer_counts_for_every_memo_that_says_the_same() {
        let exam = |title| goal(title, Some("정보처리기사"));
        for answer in [Answer::Accepted, Answer::Dismissed] {
            let root = Root::new();
            root.write("memos/a.md", MEMO);
            root.write("memos/b.md", "---\nid: b\n---\nraw");
            root.write("memos/c.md", "---\nid: c\n---\nraw");
            let dentist = [event("치과", FRIDAY_15)];
            root.tidy(&suggesting(&dentist, Some(exam("정보처리기사 따기"))));
            let tidy = |name: &str, goal| {
                let result = suggesting(&dentist, Some(goal));
                root.tidy.apply(&result, &root.memo(name), later()).unwrap()
            };
            // Only those of the newer memo are shown while none has an answer.
            let (_, second) = tidy("b.md", exam("자격증 취득"));
            assert_eq!(root.suggested(), ["치과", "자격증 취득"]);
            assert!(root.suggestions().iter().all(|s| s.memo_id() == "b"));
            root.tidy.undo(second.id()).unwrap();
            assert_eq!(root.suggested(), ["치과", "정보처리기사 따기"]);

            tidy("b.md", exam("자격증 취득"));
            root.answer("치과", answer);
            root.answer("자격증 취득", answer);
            assert_eq!(root.suggested(), [""; 0]);
            // Neither does another memo bring them back, also once those memos are gone.
            root.memos.trash(&root.memo("a.md"), later()).unwrap();
            root.memos.trash(&root.memo("b.md"), later()).unwrap();
            tidy("c.md", exam("정보처리기사 합격"));
            assert_eq!(root.suggested(), [""; 0]);
            // Another exam is something new.
            tidy("c.md", goal("토익 900점", Some("토익")));
            assert_eq!(root.suggested(), ["토익 900점"]);
        }
    }

    #[test]
    fn something_that_the_user_never_answered_is_not_hidden_by_something_similar() {
        let at = |title: &str, time: &str| event(title, &format!("2026-03-13{time}"));
        let events = |events: &[SuggestedEvent]| suggesting(events, None);
        let goals = |title: &str, exam| suggesting(&[], Some(goal(title, exam)));
        // The first event or the goal of the first tidy is answered, and then the second one comes.
        for (first, second, expected) in [
            (
                events(&[at("회의", "T10:00"), at("디자인 회의", "T16:00")]),
                events(&[at("회의", "T10:00"), at("디자인 회의", "T16:00")]),
                vec!["디자인 회의"],
            ),
            (
                events(&[at("치과", "T15:00")]),
                events(&[at("설명회", "T15:00")]),
                vec!["설명회"],
            ),
            (
                events(&[at("치과", "T15:00")]),
                events(&[at("치과", "T17:00")]),
                vec!["치과"],
            ),
            (
                events(&[at("치과", "")]),
                events(&[at("치과", "T15:00")]),
                vec!["치과"],
            ),
            (
                goals("토익", Some("토익")),
                goals("토익 스피킹", Some("토익 스피킹")),
                vec!["토익 스피킹"],
            ),
            (
                goals("토익", Some("토익")),
                goals("토익", None),
                vec!["토익"],
            ),
            (
                goals("운동", None),
                goals("운동 매일", None),
                vec!["운동 매일"],
            ),
            (
                events(&[at("시험", ""), at("시험 접수", "")]),
                events(&[at("시험 접수", "")]),
                vec!["시험 접수"],
            ),
            (
                events(&[at("회의", "T10:00")]),
                events(&[
                    at("팀 회의", "T10:00"),
                    at("회의", "T10:00"),
                    at("회의 준비", "T10:00"),
                ]),
                vec!["팀 회의", "회의 준비"],
            ),
        ] {
            for answer in [Answer::Accepted, Answer::Dismissed] {
                let root = Root::new();
                root.write("memos/a.md", MEMO);
                root.tidy(&first);
                let event = first.events.first().map(|event| &event.title);
                let goal = first.goal.as_ref().map(|goal| &goal.title);
                root.answer(event.or(goal).unwrap(), answer);
                root.tidy(&second);
                let mut suggested = root.suggested();
                // Those at the same time have no fixed order.
                suggested.sort();
                assert_eq!(suggested, expected);
            }
        }
    }

    #[test]
    fn an_answer_lasts_for_every_later_tidy() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let tidy = |titles: &[&str]| {
            let events: Vec<_> = titles.iter().map(|title| event(title, FRIDAY_15)).collect();
            root.tidy(&suggesting(&events, None));
            root.suggested()
        };
        tidy(&["치과"]);
        root.answer("치과", Answer::Dismissed);
        for titles in [["치과"], ["치과 "], ["치과"]] {
            assert_eq!(tidy(&titles), [""; 0]);
        }
        // Both answers of two tidies count, each for its own title.
        assert_eq!(tidy(&["치과", "치과 결제"]), ["치과 결제"]);
        root.answer("치과 결제", Answer::Accepted);
        for _ in 0..2 {
            assert_eq!(tidy(&["치과 결제", "치과"]), [""; 0]);
        }
    }

    #[test]
    fn an_answer_counts_for_one_suggestion_of_its_tidy_and_outlives_undos() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let result = suggesting(
            &[event("치과", FRIDAY_15), event("치과 결제", FRIDAY_15)],
            None,
        );
        let first = root.tidy(&result);
        let second = root.tidy(&suggesting(&[event("치과", FRIDAY_15)], None));
        root.answer("치과", Answer::Dismissed);
        root.tidy.undo(second).unwrap();
        // The older copy does not come back either, but the other one was never answered.
        assert_eq!(root.suggested(), ["치과 결제"]);
        root.tidy.undo(first).unwrap();
        root.tidy(&suggesting(&[event("치과", FRIDAY_15)], None));
        assert_eq!(root.suggested(), [""; 0]);

        let root = Root::new();
        root.write("memos/a.md", MEMO);
        root.tidy(&result);
        root.answer("치과", Answer::Dismissed);
        assert_eq!(root.suggested(), ["치과 결제"]);
    }

    #[test]
    fn an_apply_that_failed_to_add_a_suggestion_can_be_undone() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        root.tidy(&suggesting(&[event("치과", FRIDAY_15)], None));
        let folder = root.folder.path().join("suggestions");
        let moved = root.folder.path().join("moved");
        fs::rename(&folder, &moved).unwrap();
        fs::write(&folder, "not a folder").unwrap();
        let mut result = suggesting(&[event("회의", FRIDAY_15)], None);
        result.todos = vec![new_todo("one")];

        let applied = root.tidy.apply(&result, &root.memo("a.md"), later());

        assert_eq!(storage_code(applied), StorageErrorCode::Io);
        assert_eq!(root.todo_titles(), ["one"]);
        fs::remove_file(&folder).unwrap();
        fs::rename(&moved, &folder).unwrap();
        assert_eq!(root.suggested(), [""; 0]);
        root.tidy.undo_newest(&root.memo("a.md")).unwrap();
        assert_eq!(root.todo_titles(), [""; 0]);
        assert_eq!(root.suggested(), ["치과"]);
    }

    #[test]
    fn an_undo_that_stopped_before_the_record_was_erased_can_be_tried_again() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let events = [event("치과", FRIDAY_15), event("생신", "2026-03-14")];
        let id = root.tidy(&suggesting(&events, None));
        let left = [
            root.file("tidy", id),
            root.file("suggestions", root.suggestions()[1].id()),
        ]
        .map(|path| (text(&path), path));
        root.tidy.undo(id).unwrap();
        for (content, path) in left {
            fs::write(path, content).unwrap();
        }
        assert_eq!(root.suggested(), ["생신"]);
        root.tidy.undo(id).unwrap();
        assert_eq!(root.suggested(), [""; 0]);
    }

    #[test]
    fn a_suggestion_is_left_out_once_its_last_day_is_over() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let mut trip = event("여행", "2026-03-12");
        trip.end = LocalTime::parse("2026-03-14");
        let mut exam = goal("토익", None);
        exam.end = Day::parse("2026-03-15");
        root.tidy(&suggesting(&[event("치과", FRIDAY_15), trip], Some(exam)));
        for (today, expected) in [
            ("2026-03-13", vec!["여행", "치과", "토익"]),
            ("2026-03-14", vec!["여행", "토익"]),
            ("2026-03-15", vec!["토익"]),
            ("2026-03-16", vec![]),
        ] {
            let suggestions = root.tidy.suggestions(today.parse().unwrap());
            assert_eq!(titles(&suggestions.unwrap().items), expected, "{today}");
        }

        root.tidy(&suggesting(
            &[],
            Some(SuggestedGoal {
                end: None,
                ..goal("토익", None)
            }),
        ));
        let suggestions = root.tidy.suggestions("2036-03-16".parse().unwrap());
        assert_eq!(suggestions.unwrap().items.len(), 1);
    }

    #[test]
    fn suggestions_of_a_memo_in_the_trash_wait_for_its_return() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        root.write("memos/b.md", "---\nid: b\n---\nraw");
        root.tidy(&suggesting(&[event("치과", FRIDAY_15)], None));
        let other = suggesting(&[event("회의", FRIDAY_15)], None);
        root.tidy
            .apply(&other, &root.memo("b.md"), later())
            .unwrap();

        let trashed = root.memos.trash(&root.memo("a.md"), later()).unwrap();
        assert_eq!(root.suggested(), ["회의"]);
        root.memos.restore(&trashed).unwrap();
        assert_eq!(root.suggested(), ["치과", "회의"]);

        // The others are still listed if a memo cannot be read.
        root.write("memos/b.md", [0xff]);
        let loaded = root.tidy.suggestions(t0().date_naive()).unwrap();
        assert_eq!(loaded.items.len(), 1);
        assert_eq!(loaded.items[0].memo_id(), "a");
        let codes: Vec<_> = loaded.failures.iter().map(|f| f.error.code).collect();
        assert_eq!(codes, [StorageErrorCode::NotUtf8]);
    }

    #[test]
    fn unreadable_files_are_told_and_an_answer_keeps_unknown_keys() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        root.tidy(&suggesting(&[event("치과", FRIDAY_15)], None));
        let id = root.suggestions()[0].id();
        let path = root.file("suggestions", id);
        let content = text(&path).replace("\n}", ",\n  \"zz\" : 1\n}");
        fs::write(&path, &content).unwrap();
        root.write("suggestions/copy.json", &content);
        root.write("suggestions/bad.json", "{");
        // Named after their ids, but with a blank title and an unreadable time.
        let own_id = id.to_string().to_uppercase();
        for (id, from, to) in [
            (ID_1, "\"치과\"", "\" \""),
            (ID_2, FRIDAY_15, "2026-03-13T25:00"),
        ] {
            let damaged = content.replace(&own_id, id).replace(from, to);
            root.write(&format!("suggestions/{id}.json"), damaged);
        }
        let today = t0().date_naive();
        let loaded = root.tidy.suggestions(today).unwrap();
        assert_eq!(loaded.items.len(), 1);
        let codes: Vec<_> = loaded.failures.iter().map(|f| f.error.code).collect();
        let (io, outside) = (StorageErrorCode::Io, StorageErrorCode::OutsideRoot);
        assert_eq!(codes, [io, io, io, outside]);

        let store = SuggestionStore::new(root.folder.path());
        store.answer(id, Answer::Accepted, later()).unwrap();
        // The first answer stays.
        store.answer(id, Answer::Dismissed, later()).unwrap();
        assert!(text(&path).contains("\"zz\" : 1"));
        let answer = store.find(id).unwrap().unwrap().answer();
        assert_eq!(answer, Some(Answer::Accepted));
        assert_eq!(root.tidy.suggestions(today).unwrap().items, []);
    }

    #[test]
    fn undo_keeps_what_the_user_changed() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let mut result = ai_result();
        result.todos.extend(["four", "five"].map(new_todo));
        let (mut tidied, record) = root.tidy.apply(&result, &root.memo("a.md"), t0()).unwrap();
        tidied.title = Some("my title".into());
        tidied.body = "raw, continued".into();
        root.memos.save(&tidied, later()).unwrap();
        let ids: Vec<_> = record.todos().iter().map(Todo::id).collect();
        root.todos.edit(ids[0], "one, edited", None).unwrap();
        root.todos.complete(ids[1], later()).unwrap();
        fs::remove_file(root.file("todos", ids[2])).unwrap();
        fs::write(root.file("todos", ids[3]), "{").unwrap();
        // A key that this version does not know is a change too.
        let fifth = root.file("todos", ids[4]);
        let annotated = text(&fifth).replace("\n}", ",\n  \"zz\" : 1\n}");
        fs::write(&fifth, &annotated).unwrap();

        let outcome = root.tidy.undo(record.id()).unwrap();

        assert_eq!(outcome.kept_todo_ids, [ids[0], ids[1], ids[3], ids[4]]);
        let saved = root.memo("a.md");
        assert_eq!(metadata(&saved), [Some("my title"), None, None]);
        assert_eq!(saved.body, "raw, continued");
        assert_eq!(saved.updated_at(), later());
        assert_eq!(root.todo_titles(), ["five", "one, edited", "two"]);
        assert_eq!(text(&root.file("todos", ids[3])), "{");
        assert_eq!(text(&fifth), annotated);
    }

    #[test]
    fn an_apply_that_stopped_before_the_memo_can_be_undone() {
        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        let (_, record) = applied.unwrap();
        // Only the record was written.
        fs::write(&path, MEMO).unwrap();
        fs::remove_dir_all(root.folder.path().join("todos")).unwrap();

        let outcome = root.tidy.undo(record.id()).unwrap();

        assert!(outcome.kept_todo_ids.is_empty());
        assert_eq!(text(&path), MEMO);
        assert!(root.record_ids("a").is_empty());
    }

    #[test]
    fn an_apply_that_failed_to_add_a_todo_can_be_undone() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let blocker = root.write("todos", "not a folder");
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        assert_eq!(storage_code(applied), StorageErrorCode::Io);
        assert_eq!(root.memo("a.md").title.as_deref(), Some("AI title"));
        fs::remove_file(blocker).unwrap();

        let id = root.record_ids("a")[0];
        root.tidy.undo(id).unwrap();

        assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
    }

    #[test]
    fn an_interrupted_undo_can_be_tried_again() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        let (_, record) = applied.unwrap();
        let left = [
            root.file("tidy", record.id()),
            root.file("todos", record.todos()[2].id()),
        ]
        .map(|path| (text(&path), path));
        root.tidy.undo(record.id()).unwrap();
        // As if it stopped before the last todo and the record were erased.
        for (content, path) in left {
            fs::write(path, content).unwrap();
        }

        let outcome = root.tidy.undo(record.id()).unwrap();

        assert!(outcome.kept_todo_ids.is_empty());
        assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
        assert_eq!(root.todo_titles(), [""; 0]);
        assert!(root.record_ids("a").is_empty());
    }

    /// The memo is restored first and the record erased last, whatever fails in between.
    #[cfg(unix)]
    #[test]
    fn an_undo_that_fails_partway_keeps_the_record_and_can_be_tried_again() {
        use std::os::unix::fs::symlink;

        for (linked, title) in [("memos", "AI title"), ("todos", "mine")] {
            let outside = tempfile::tempdir().unwrap();
            let root = Root::new();
            root.write("memos/a.md", MEMO);
            let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
            let id = applied.unwrap().1.id();
            // Everything in the folder is as it was, but a link leads there.
            let folder = root.folder.path().join(linked);
            let target = outside.path().join(linked);
            fs::rename(&folder, &target).unwrap();
            symlink(&target, &folder).unwrap();

            let error = storage_code(root.tidy.undo(id));

            assert_eq!(error, StorageErrorCode::OutsideRoot, "{linked}");
            assert_eq!(root.record_ids("a"), [id], "{linked}");
            fs::remove_file(&folder).unwrap();
            fs::rename(&target, &folder).unwrap();
            // The files behind the link are still there.
            assert_eq!(root.memo("a.md").title.as_deref(), Some(title));
            assert_eq!(root.todo_titles(), ["one", "three", "two"], "{linked}");

            let outcome = root.tidy.undo(id).unwrap();
            assert!(outcome.kept_todo_ids.is_empty());
            assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
            assert_eq!(root.todo_titles(), [""; 0]);
            assert!(root.record_ids("a").is_empty());
        }
    }

    #[test]
    fn undo_is_refused_while_the_memo_is_missing_and_works_when_it_is_back() {
        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        let id = applied.unwrap().1.id();
        let tidied = text(&path);
        fs::remove_file(&path).unwrap();

        assert_eq!(root.tidy.undo(id), Err(TidyError::MemoMissing));
        assert!(!path.exists());
        assert_eq!(root.todo_titles(), ["one", "three", "two"]);
        assert_eq!(root.record_ids("a"), [id]);

        fs::write(&path, tidied).unwrap();
        root.tidy.undo(id).unwrap();
        assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
        assert_eq!(root.todo_titles(), [""; 0]);
    }

    #[test]
    fn a_tidy_can_be_undone_after_the_memo_comes_back_from_the_trash() {
        let root = Root::new();
        root.write("memos/a.md", "---\nid: a\ntitle: mine\n---\nraw");
        let (tidied, record) = root
            .tidy
            .apply(&ai_result(), &root.memo("a.md"), t0())
            .unwrap();

        let trashed = root.memos.trash(&tidied, later()).unwrap();
        let refused = root.tidy.undo(record.id());
        assert_eq!(refused, Err(TidyError::MemoMissing));
        root.memos.restore(&trashed).unwrap();
        root.tidy.undo(record.id()).unwrap();

        assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
        assert_eq!(root.todo_titles(), [""; 0]);
    }

    #[test]
    fn undo_leaves_a_deleted_todo_in_the_trash() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        let (_, record) = applied.unwrap();
        let [one, two, three] = record.todos() else {
            panic!("{record:?}");
        };
        let edited = root.todos.edit(one.id(), "one, edited", None).unwrap();
        let edited = root.todos.trash(&edited, later()).unwrap();
        let unchanged = root.todos.trash(two, later()).unwrap();
        // This one is back before the undo.
        let restored = root.todos.trash(three, later()).unwrap();
        root.todos.restore(&restored).unwrap();

        let outcome = root.tidy.undo(record.id()).unwrap();

        assert!(outcome.kept_todo_ids.is_empty());
        assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
        assert_eq!(root.todo_titles(), [""; 0]);
        assert!(root.record_ids("a").is_empty());
        assert_eq!(root.todos.load_trash().unwrap().items.len(), 2);
        // They come back only when the user asks for them.
        root.todos.restore(&edited).unwrap();
        root.todos.restore(&unchanged).unwrap();
        assert_eq!(root.todo_titles(), ["one, edited", "two"]);
    }

    #[test]
    fn undo_fails_and_keeps_the_record_while_the_memo_cannot_be_read() {
        // Under its own name or a new one, with or without a readable copy that has the same id.
        for (file, copy) in [("a.md", true), ("renamed.md", true), ("renamed.md", false)] {
            let root = Root::new();
            let path = root.write("memos/a.md", MEMO);
            let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
            let id = applied.unwrap().1.id();
            let tidied = text(&path);
            if copy {
                root.write("memos/copy.md", &tidied);
            }
            fs::remove_file(&path).unwrap();
            let unreadable = root.write(&format!("memos/{file}"), [0xff]);

            let error = storage_code(root.tidy.undo(id));

            assert_eq!(error, StorageErrorCode::NotUtf8, "{file} {copy}");
            assert_eq!(root.todo_titles(), ["one", "three", "two"]);
            assert_eq!(root.record_ids("a"), [id]);
            if copy {
                assert_eq!(root.memo("copy.md").title.as_deref(), Some("AI title"));
            }
            fs::remove_file(unreadable).unwrap();
            fs::write(&path, tidied).unwrap();
            root.tidy.undo(id).unwrap();
            assert_eq!(root.memo("a.md").title.as_deref(), Some("mine"));
        }
    }

    #[test]
    fn tidies_of_a_memo_are_undone_newest_first() {
        // The second one runs later, at the same time, or after the clock went back.
        for second_at in [later(), t0(), at("2026-03-09T00:00:00Z")] {
            let root = Root::new();
            let path = root.write("memos/a.md", MEMO);
            let first = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
            let result = TidyResult {
                title: Some("AI title 2".into()),
                ..TidyResult::default()
            };
            let second = root.tidy.apply(&result, &root.memo("a.md"), second_at);
            let (first, second) = (first.unwrap().1.id(), second.unwrap().1.id());
            let tidied = text(&path);

            let undone = root.tidy.undo(first);

            assert_eq!(undone, Err(TidyError::NewerRecord(second)), "{second_at}");
            assert_eq!(text(&path), tidied);
            assert_eq!(root.todo_titles(), ["one", "three", "two"]);
            assert_eq!(root.record_ids("a"), [first, second]);

            root.tidy.undo(second).unwrap();
            root.tidy.undo(first).unwrap();
            assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
        }
    }

    #[test]
    fn of_two_records_with_the_same_time_the_one_with_the_greater_id_is_undone_first() {
        let root = Root::new();
        root.write("memos/a.md", MEMO);
        for id in [ID_1, ID_2] {
            let json = record_json(id, "a", "2026-03-10T00:00:00.000Z");
            root.write(&format!("tidy/{id}.json"), json);
        }
        let [first, second] = [ID_1, ID_2].map(|id| Uuid::parse_str(id).unwrap());

        let undone = root.tidy.undo(first);

        assert_eq!(undone, Err(TidyError::NewerRecord(second)));
        root.tidy.undo(second).unwrap();
        root.tidy.undo(first).unwrap();
    }

    #[test]
    fn undo_is_refused_only_while_another_record_file_may_be_a_newer_one() {
        let (older, newer) = ("2026-03-09T00:00:00.000Z", "2026-03-11T00:00:00.000Z");
        for (content, refused) in [
            ("{".to_owned(), Some(StorageErrorCode::Io)),
            // Sync conflict copies, which are not named after their id.
            (
                record_json(ID_1, "a", newer),
                Some(StorageErrorCode::OutsideRoot),
            ),
            (record_json(ID_1, "a", older), None),
            (record_json(ID_1, "b", newer), None),
        ] {
            let root = Root::new();
            let path = root.write("memos/a.md", MEMO);
            let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
            let record = applied.unwrap().1;
            let tidied = text(&path);
            let other = root.write("tidy/copy.json", &content);

            if let Some(code) = refused {
                let error = storage_code(root.tidy.undo(record.id()));
                assert_eq!(error, code, "{content}");
                assert_eq!(text(&path), tidied);
                assert_eq!(root.todo_titles(), ["one", "three", "two"]);
                assert!(root.file("tidy", record.id()).exists());
                fs::remove_file(&other).unwrap();
            }
            root.tidy.undo(record.id()).unwrap();
            assert_eq!(metadata(&root.memo("a.md")), [Some("mine"), None, None]);
            assert_eq!(other.exists(), refused.is_none(), "{content}");
        }
    }

    #[test]
    fn undo_changes_only_the_tidied_one_of_two_memos_with_the_same_id() {
        let root = Root::new();
        let path = root.write("memos/b.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("b.md"), t0());
        let id = applied.unwrap().1.id();
        let tidied = text(&path);
        let copy = root.write("memos/a.md", &tidied);
        let renamed = path.with_file_name("c.md");
        fs::rename(&path, &renamed).unwrap();

        // Neither file has the name of the tidied one, so either could be the copy.
        let undone = root.tidy.undo(id);
        assert_eq!(undone, Err(TidyError::AmbiguousMemo("a".into())));
        assert_eq!([text(&copy), text(&renamed)], [&*tidied, &*tidied]);
        assert_eq!(root.todo_titles(), ["one", "three", "two"]);

        fs::rename(&renamed, &path).unwrap();
        root.tidy.undo(id).unwrap();
        assert_eq!(root.memo("b.md").title.as_deref(), Some("mine"));
        assert_eq!(text(&copy), tidied);
    }

    #[test]
    fn undo_finds_a_renamed_memo() {
        let root = Root::new();
        let path = root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        fs::rename(&path, path.with_file_name("renamed.md")).unwrap();

        root.tidy.undo(applied.unwrap().1.id()).unwrap();

        let saved = root.memo("renamed.md");
        assert_eq!(metadata(&saved), [Some("mine"), None, None]);
    }

    #[test]
    fn records_of_a_memo_are_listed_oldest_first_with_the_failures() {
        let root = Root::new();
        let other = "33333333-2222-4333-8444-555555555555";
        let write = |name: &str, id: &str, memo_id: &str, applied_at: &str| {
            let json = record_json(id, memo_id, applied_at);
            root.write(&format!("tidy/{name}.json"), json);
        };
        write(ID_1, ID_1, "a", "2026-03-10T00:01:00.000Z");
        write(ID_2, ID_2, "a", "2026-03-10T00:00:00.000Z");
        write(other, other, "b", "2026-03-10T00:00:00.000Z");
        let copy = format!("{ID_2} 2");
        write(&copy, ID_2, "a", "2026-03-10T00:00:00.000Z");
        root.write("tidy/bad.json", "{");

        let loaded = root.tidy.records("a").unwrap();

        let ids: Vec<_> = loaded.items.iter().map(|r| r.id().to_string()).collect();
        assert_eq!(ids, [ID_2, ID_1]);
        let codes: Vec<_> = loaded.failures.iter().map(|f| f.error.code).collect();
        assert_eq!(codes, [StorageErrorCode::OutsideRoot, StorageErrorCode::Io]);
    }

    #[cfg(unix)]
    #[test]
    fn undo_does_not_follow_links() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let root = Root::new();
        let memo = root.write("memos/a.md", MEMO);
        let applied = root.tidy.apply(&ai_result(), &root.memo("a.md"), t0());
        let (_, record) = applied.unwrap();
        let tidied = text(&memo);

        // The record's folder.
        let folder = root.folder.path().join("tidy");
        let moved = outside.path().join("tidy");
        fs::rename(&folder, &moved).unwrap();
        symlink(&moved, &folder).unwrap();
        let error = storage_code(root.tidy.undo(record.id()));
        assert_eq!(error, StorageErrorCode::OutsideRoot);
        assert_eq!(text(&memo), tidied);
        assert_eq!(fs::read_dir(&moved).unwrap().count(), 1);
        fs::remove_file(&folder).unwrap();
        fs::rename(&moved, &folder).unwrap();

        // A todo with the very bytes that were written.
        let id = record.todos()[0].id();
        let link = root.file("todos", id);
        let target = outside.path().join("target.json");
        fs::rename(&link, &target).unwrap();
        symlink(&target, &link).unwrap();
        assert_eq!(root.tidy.undo(record.id()).unwrap().kept_todo_ids, [id]);
        assert!(link.is_symlink());
        assert!(target.exists());
    }
}
