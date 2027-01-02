//! The commands that tidy memos. They need a managed [`Tidier`]. Nothing is sent unless the user asks
//! for it.

use std::path::Path;
use std::sync::Arc;

use chrono::{DateTime, FixedOffset, Local, NaiveDate};
use deskloom_core::ai::{AiError, KeptText, Known, Permission};
use deskloom_core::assistant::SharedAssistant;
use deskloom_core::gate::AiGate;
use deskloom_core::memo::{Memo, MemoStore};
use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::tidy::{TidyError, TidyRecord, TidyResult, TidyStore};
use deskloom_core::todo::TodoError;
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, State};

use crate::commands::{Arg, BadArgument, MemoView};

/// Sends a memo to the AI with the local date and what is known of the others while the permission lasts,
/// and waits for the answer.
type AskAi = Arc<
    dyn Fn(&Memo, NaiveDate, &Known, &dyn Permission) -> Result<TidyResult, AiError> + Send + Sync,
>;

fn ask_with(assistant: SharedAssistant) -> AskAi {
    Arc::new(move |memo, today, known, permission| assistant.tidy(memo, today, known, permission))
}

#[tauri::command]
pub async fn tidy_state(
    tidier: State<'_, Tidier>,
    id: Arg<String>,
) -> Result<TidyState, TidyFailure> {
    let id = id.0?;
    blocking(&tidier, move |tidier| tidier.state(&id)).await
}

/// Sends the memo to the AI and applies the answer, both only to the file that has `revision`. Only for
/// a request of the user.
#[tauri::command]
pub async fn tidy_memo(
    tidier: State<'_, Tidier>,
    id: Arg<String>,
    revision: Arg<String>,
) -> Result<Tidied, TidyFailure> {
    let (id, revision) = (id.0?, revision.0?);
    blocking(&tidier, move |tidier| tidier.tidy(&id, &revision)).await
}

/// Undoes the newest tidy of the memo.
#[tauri::command]
pub async fn undo_tidy(
    tidier: State<'_, Tidier>,
    id: Arg<String>,
    revision: Arg<String>,
) -> Result<Undone, TidyFailure> {
    let (id, revision) = (id.0?, revision.0?);
    blocking(&tidier, move |tidier| tidier.undo(&id, &revision)).await
}

/// Gives the memo the text that its newest tidy made, or the one from before. Only for a request of the
/// user. Returns the memo as it is now.
#[tauri::command]
pub async fn use_tidied_text(
    tidier: State<'_, Tidier>,
    id: Arg<String>,
    revision: Arg<String>,
    tidied: Arg<bool>,
) -> Result<MemoView, TidyFailure> {
    let (id, revision, tidied) = (id.0?, revision.0?, tidied.0?);
    blocking(&tidier, move |tidier| {
        tidier.use_text(&id, &revision, tidied)
    })
    .await
}

/// Returns the memo as it is now. An exclusion also stops a tidy that has the memo.
#[tauri::command]
pub async fn set_excluded_from_ai(
    tidier: State<'_, Tidier>,
    id: Arg<String>,
    revision: Arg<String>,
    excluded: Arg<bool>,
) -> Result<MemoView, TidyFailure> {
    let (id, revision, excluded) = (id.0?, revision.0?, excluded.0?);
    blocking(&tidier, move |tidier| {
        tidier.set_excluded(&id, &revision, excluded)
    })
    .await
}

/// Gives or withdraws the user's consent that memos are sent to the AI. A withdrawal also stops every
/// tidy that runs, but cannot take back a memo that was sent already. It cannot be given where no AI can
/// run.
#[tauri::command]
pub async fn set_ai_consent(
    tidier: State<'_, Tidier>,
    consent: Arg<bool>,
) -> Result<(), TidyFailure> {
    let consent = consent.0?;
    blocking(&tidier, move |tidier| {
        if consent {
            tidier.ask()?;
        }
        Ok(tidier.gate.set_consent(consent)?)
    })
    .await
}

/// What a request needs that is not about one memo.
#[tauri::command]
pub async fn ai_state(tidier: State<'_, Tidier>) -> Result<AiState, TidyFailure> {
    blocking(&tidier, |tidier| {
        Ok(AiState {
            available: tidier.ask.is_some() && (tidier.is_available)(),
            consent: tidier.gate.has_consent(),
        })
    })
    .await
}

#[derive(Clone)]
pub struct Tidier {
    memos: MemoStore,
    tidies: TidyStore,
    gate: AiGate,
    /// `None` where no AI can run.
    ask: Option<AskAi>,
    /// Whether an AI that could run can be reached now.
    is_available: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The current time, with the offset of the local time zone, which decides what day it is.
    clock: fn() -> DateTime<FixedOffset>,
}

impl Tidier {
    pub fn new(root: impl AsRef<Path>, assistant: SharedAssistant) -> Self {
        let ask = ask_with(assistant.clone());
        Self {
            is_available: Arc::new(move || assistant.is_available()),
            ..Self::with(root, Some(ask), || Local::now().fixed_offset())
        }
    }

    fn with(
        root: impl AsRef<Path>,
        ask: Option<AskAi>,
        clock: fn() -> DateTime<FixedOffset>,
    ) -> Self {
        Self {
            memos: MemoStore::new(&root),
            tidies: TidyStore::new(&root),
            gate: AiGate::new(&root),
            is_available: Arc::new(|| true),
            ask,
            clock,
        }
    }

    /// Decides for every call that sends memos.
    pub fn gate(&self) -> AiGate {
        self.gate.clone()
    }

    fn ask(&self) -> Result<&AskAi, TidyFailure> {
        self.ask.as_ref().ok_or_else(|| {
            let message = "this device cannot run the AI CLI";
            TidyFailure::new(TidyFailureCode::NotAvailable, message)
        })
    }

    fn state(&self, id: &str) -> Result<TidyState, TidyFailure> {
        let memos = self.memos.load()?.items;
        let memo = find(&memos, id)?;
        let newest = self.tidies.records(id)?.items.pop();
        Ok(TidyState {
            category: memo.category.clone(),
            summary: memo.summary.clone(),
            excluded: memo.excluded_from_ai,
            can_undo: newest.is_some(),
            body: newest.and_then(|record| TidiedBody::of(&record, memo)),
            consent: self.gate.has_consent(),
        })
    }

    fn tidy(&self, id: &str, revision: &str) -> Result<Tidied, TidyFailure> {
        let ask = self.ask()?;
        let memos = self.memos.load()?.items;
        let memo = find_revision(&memos, id, revision)?;
        let call = self.gate.start(memo).ok_or_else(|| {
            let message = "the memo is being tidied already";
            TidyFailure::new(TidyFailureCode::AlreadyRunning, message)
        })?;
        // The CLI asks for all of it too, but only once it is found.
        call.while_allowed(|| ())?;
        if memo.body.trim().is_empty() {
            return Err(AiError::EmptyMemo.into());
        }
        let known = self.record_count(id)?;
        let today = (self.clock)().date_naive();
        let result = ask(memo, today, &Known::of(&memos, memo), &call)?;

        let now = (self.clock)().to_utc();
        let applied = call.while_allowed(|| self.tidies.apply(&result, memo, now))?;
        let (tidied, record) = applied.map_err(|error| {
            // The record goes first, and stays only if the memo was changed after it.
            let failure = if self.record_count(id).is_ok_and(|count| count > known) {
                let message = "not every todo and suggestion could be added";
                TidyFailure::new(TidyFailureCode::PartlyApplied, message)
            } else {
                error.into()
            };
            self.with_changed(failure, memo)
        })?;
        let todos = record.todos().iter().map(|todo| AddedTodo {
            title: todo.title.clone(),
            due: todo.due.map(|due| due.to_string()),
        });
        Ok(Tidied {
            memo: MemoView::new(&tidied, false),
            todos: todos.collect(),
            body: TidiedBody::of(&record, &tidied),
            kept_body: result.kept_text,
            folder: Some(tidied.folder())
                .filter(|folder| *folder != memo.folder())
                .map(str::to_owned),
            category: tidied.category,
            summary: tidied.summary,
        })
    }

    fn undo(&self, id: &str, revision: &str) -> Result<Undone, TidyFailure> {
        let memos = self.memos.load()?.items;
        let memo = find_revision(&memos, id, revision)?;
        let undone = self.tidies.undo_newest(memo);
        let undone = undone.map_err(|error| self.with_changed(error.into(), memo))?;
        let (undone, outcome) = undone.ok_or_else(nothing_to_undo)?;
        Ok(Undone {
            memo: MemoView::new(&undone, false),
            kept_todos: outcome.kept_todo_ids.len(),
        })
    }

    fn use_text(&self, id: &str, revision: &str, tidied: bool) -> Result<MemoView, TidyFailure> {
        let memos = self.memos.load()?.items;
        let memo = find_revision(&memos, id, revision)?;
        let now = (self.clock)().to_utc();
        let memo = self.tidies.use_text(memo, tidied, now)?;
        Ok(MemoView::new(&memo, false))
    }

    fn set_excluded(
        &self,
        id: &str,
        revision: &str,
        excluded: bool,
    ) -> Result<MemoView, TidyFailure> {
        let memos = self.memos.load()?.items;
        let memo = find_revision(&memos, id, revision)?;
        let memo = self.gate.set_excluded(memo, excluded)?;
        Ok(MemoView::new(&memo, false))
    }

    /// Adds the memo as it is now, if the failed action changed the file of `before`. A file with
    /// another text is left out, because the user has not seen that text.
    fn with_changed(&self, failure: TidyFailure, before: &Memo) -> TidyFailure {
        let memos = self.memos.load().map(|loaded| loaded.items);
        let memos = memos.unwrap_or_default();
        let changed = find(&memos, before.id())
            .ok()
            .filter(|now| now.revision() != before.revision() && now.body == before.body);
        TidyFailure {
            memo: changed.map(|memo| Box::new(MemoView::new(memo, false))),
            ..failure
        }
    }

    fn record_count(&self, memo_id: &str) -> Result<usize, StorageError> {
        Ok(self.tidies.records(memo_id)?.items.len())
    }
}

/// Refuses an id that several files have, because tidy records know a memo by its id.
fn find<'a>(memos: &'a [Memo], id: &str) -> Result<&'a Memo, TidyFailure> {
    let mut found = memos.iter().filter(|memo| memo.id() == id);
    match (found.next(), found.next()) {
        (Some(memo), None) => Ok(memo),
        (Some(_), Some(_)) => Err(duplicate_id()),
        (None, _) => Err(memo_missing()),
    }
}

fn find_revision<'a>(memos: &'a [Memo], id: &str, revision: &str) -> Result<&'a Memo, TidyFailure> {
    let memo = find(memos, id)?;
    if memo.revision() != revision {
        return Err(AiError::MemoChanged.into());
    }
    Ok(memo)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TidyState {
    category: Option<String>,
    summary: Option<String>,
    excluded: bool,
    can_undo: bool,
    consent: bool,
    body: Option<TidiedBody>,
}

/// The text that the newest tidy made of the memo, while the memo has that one or the one from before.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TidiedBody {
    original: String,
    text: String,
    is_used: bool,
}

impl TidiedBody {
    fn of(record: &TidyRecord, memo: &Memo) -> Option<Self> {
        let texts = record.texts()?;
        let is_used = memo.body == texts.tidied;
        (is_used || memo.body == texts.original).then(|| Self {
            original: texts.original.clone(),
            text: texts.tidied.clone(),
            is_used,
        })
    }
}

#[derive(Debug, Serialize)]
pub struct AiState {
    /// Whether this device can run the AI at all.
    available: bool,
    consent: bool,
}

/// The memo's category and summary after a tidy, and what it added.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tidied {
    /// As it is now.
    memo: MemoView,
    category: Option<String>,
    summary: Option<String>,
    todos: Vec<AddedTodo>,
    body: Option<TidiedBody>,
    /// Why there is no tidied text.
    kept_body: Option<KeptText>,
    /// The one that the memo went to.
    folder: Option<String>,
}

#[derive(Debug, Serialize)]
struct AddedTodo {
    title: String,
    due: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Undone {
    /// As it is now.
    memo: MemoView,
    /// How many of the added todos stay, because they changed since.
    kept_todos: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum TidyFailureCode {
    InvalidInput,
    NotAvailable,
    NoConsent,
    Excluded,
    Empty,
    CliNotInstalled,
    NotLoggedIn,
    NotSubscription,
    CustomEnvironment,
    UsageLimit,
    Timeout,
    CliFailed,
    UnusableAnswer,
    NoHelper,
    HelperNoConsent,
    AlreadyRunning,
    /// The memo changed, but not every todo and suggestion was added. An undo takes it back.
    PartlyApplied,
    Conflict,
    NewerRecord,
    NothingToUndo,
    MemoMissing,
    DuplicateId,
    NotUtf8,
    OutsideRoot,
    Io,
    Internal,
}

/// `message` is for developers. It never has a path or text of a memo.
#[derive(Debug, Serialize)]
pub struct TidyFailure {
    code: TidyFailureCode,
    message: String,
    /// As it is now, if the action changed the memo's file, but not its text, before it failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    memo: Option<Box<MemoView>>,
}

impl TidyFailure {
    fn new(code: TidyFailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            memo: None,
        }
    }
}

fn memo_missing() -> TidyFailure {
    TidyFailure::new(TidyFailureCode::MemoMissing, "no memo has this id")
}

fn duplicate_id() -> TidyFailure {
    let message = "several files have this id";
    TidyFailure::new(TidyFailureCode::DuplicateId, message)
}

fn nothing_to_undo() -> TidyFailure {
    let message = "the memo has no tidy to undo";
    TidyFailure::new(TidyFailureCode::NothingToUndo, message)
}

impl From<AiError> for TidyFailure {
    fn from(error: AiError) -> Self {
        let code = match &error {
            // A tidy is stopped by a withdrawal, not cancelled.
            AiError::NoConsent | AiError::Cancelled => TidyFailureCode::NoConsent,
            AiError::MemoChanged => TidyFailureCode::Conflict,
            AiError::ExcludedFromAi => TidyFailureCode::Excluded,
            AiError::EmptyMemo => TidyFailureCode::Empty,
            AiError::CliNotInstalled => TidyFailureCode::CliNotInstalled,
            AiError::NotLoggedIn => TidyFailureCode::NotLoggedIn,
            AiError::NotSubscription => TidyFailureCode::NotSubscription,
            AiError::CustomEnvironment(_) => TidyFailureCode::CustomEnvironment,
            AiError::UsageLimit => TidyFailureCode::UsageLimit,
            AiError::Timeout => TidyFailureCode::Timeout,
            AiError::CliFailed(_) => TidyFailureCode::CliFailed,
            AiError::UnusableAnswer => TidyFailureCode::UnusableAnswer,
            AiError::NotAvailable => TidyFailureCode::NotAvailable,
            AiError::NoHelper => TidyFailureCode::NoHelper,
            AiError::HelperNoConsent => TidyFailureCode::HelperNoConsent,
        };
        Self::new(code, ai_message(&error))
    }
}

impl From<StorageError> for TidyFailure {
    fn from(error: StorageError) -> Self {
        let code = match error.code {
            StorageErrorCode::Conflict => TidyFailureCode::Conflict,
            StorageErrorCode::NotUtf8 => TidyFailureCode::NotUtf8,
            StorageErrorCode::OutsideRoot => TidyFailureCode::OutsideRoot,
            StorageErrorCode::Io => TidyFailureCode::Io,
        };
        Self::new(code, storage_message(error.code))
    }
}

/// The error's own message, but without a path.
pub(crate) fn ai_message(error: &AiError) -> String {
    match error {
        AiError::CustomEnvironment(_) => {
            "the configuration of the AI CLI sets variables or cannot be read".into()
        }
        // What it holds can name a path too.
        AiError::CliFailed(_) => "the AI CLI failed".into(),
        error => error.to_string(),
    }
}

/// In place of the error's own message, because that of an unreadable file can quote the file.
pub(crate) fn storage_message(code: StorageErrorCode) -> &'static str {
    match code {
        StorageErrorCode::Conflict => "a file changed",
        StorageErrorCode::NotUtf8 => "a file is not UTF-8",
        StorageErrorCode::OutsideRoot => "a file is a symbolic link or has an unexpected name",
        StorageErrorCode::Io => "a file could not be read or written",
    }
}

impl From<TidyError> for TidyFailure {
    fn from(error: TidyError) -> Self {
        match error {
            TidyError::ExcludedFromAi => AiError::ExcludedFromAi.into(),
            TidyError::NotFound(_) => nothing_to_undo(),
            TidyError::MemoMissing => memo_missing(),
            TidyError::NewerRecord(_) => {
                let message = "a newer tidy must be undone first";
                Self::new(TidyFailureCode::NewerRecord, message)
            }
            TidyError::AmbiguousMemo(_) => duplicate_id(),
            TidyError::NoText => AiError::MemoChanged.into(),
            TidyError::Todo(TodoError::Storage(error)) | TidyError::Storage(error) => error.into(),
            TidyError::Todo(_) => AiError::UnusableAnswer.into(),
        }
    }
}

impl From<BadArgument> for TidyFailure {
    fn from(error: BadArgument) -> Self {
        Self::new(TidyFailureCode::InvalidInput, error.0)
    }
}

/// The CLI and file access block.
async fn blocking<T: Send + 'static>(
    tidier: &Tidier,
    call: impl FnOnce(&Tidier) -> Result<T, TidyFailure> + Send + 'static,
) -> Result<T, TidyFailure> {
    let tidier = tidier.clone();
    spawn_blocking(move || call(&tidier))
        .await
        .unwrap_or_else(|_| {
            // The error itself could quote what a panic said.
            let message = "the command stopped unexpectedly";
            Err(TidyFailure::new(TidyFailureCode::Internal, message))
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::{Mutex, OnceLock};

    use deskloom_core::tidy::NewTodo;
    use deskloom_core::todo::Day;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };
    use tempfile::TempDir;

    use super::*;

    const MEMO: &str = "---\nid: a\ntitle: mine\n---\n내일 치과\r\n";

    /// The id and the body of the memo, the date and the categories that the AI got.
    type Asked = (String, String, String, Vec<String>);

    /// A root with `MEMO` in the file `a.md`.
    struct Root {
        folder: TempDir,
        window: WebviewWindow<MockRuntime>,
        asked: Arc<Mutex<Vec<Asked>>>,
    }

    impl Root {
        fn new(ask: impl Fn(&Path) -> Result<TidyResult, AiError> + Send + Sync + 'static) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let asked = Arc::<Mutex<Vec<_>>>::default();
            let (root, calls) = (folder.path().to_owned(), asked.clone());
            let ask: AskAi = Arc::new(move |memo, today, known, _| {
                let call = (
                    memo.id().to_owned(),
                    memo.body.clone(),
                    today.to_string(),
                    known.categories.clone(),
                );
                calls.lock().unwrap().push(call);
                ask(&root)
            });
            // The day before in UTC.
            let clock = || "2026-03-11T08:00:00+09:00".parse().unwrap();
            let window = window(Tidier::with(folder.path(), Some(ask), clock));
            let root = Self {
                folder,
                window,
                asked,
            };
            root.write("memos/a.md", MEMO);
            root
        }

        fn with_consent(
            ask: impl Fn(&Path) -> Result<TidyResult, AiError> + Send + Sync + 'static,
        ) -> Self {
            let root = Self::new(ask);
            root.set_consent(true);
            root
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) {
            write(self.folder.path(), name, content);
        }

        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.folder.path().join(name)).unwrap()
        }

        fn has(&self, name: &str) -> bool {
            self.folder.path().join(name).exists()
        }

        fn revision(&self) -> String {
            let memos = MemoStore::new(self.folder.path()).load().unwrap().items;
            memos
                .iter()
                .find(|memo| memo.id() == "a")
                .unwrap()
                .revision()
        }

        /// The memo as `list_memos` answers it.
        fn listed(&self) -> Value {
            let listed = invoke(&self.window, "list_memos", json!({})).unwrap();
            let memos = listed["memos"].as_array().unwrap();
            memos.iter().find(|memo| memo["id"] == "a").unwrap().clone()
        }

        fn call(&self, command: &str) -> Result<Value, Value> {
            let args = json!({ "id": "a", "revision": self.revision() });
            invoke(&self.window, command, args)
        }

        fn state(&self) -> Value {
            invoke(&self.window, "tidy_state", json!({ "id": "a" })).unwrap()
        }

        fn set_consent(&self, consent: bool) {
            let args = json!({ "consent": consent });
            invoke(&self.window, "set_ai_consent", args).unwrap();
        }

        /// The names of the todo files.
        fn todos(&self) -> Vec<String> {
            let Ok(entries) = fs::read_dir(self.folder.path().join("todos")) else {
                return Vec::new();
            };
            let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
            names.collect()
        }
    }

    fn write(root: &Path, name: &str, content: impl AsRef<[u8]>) {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn window(tidier: Tidier) -> WebviewWindow<MockRuntime> {
        let app = crate::commands::register(mock_builder())
            .manage(tidier.memos.clone())
            .manage(tidier)
            .build(mock_context(noop_assets()))
            .unwrap();
        WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap()
    }

    fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
        let request = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        get_ipc_response(window, request).map(|body| body.deserialize().unwrap())
    }

    fn answer() -> TidyResult {
        let todo = |title: &str, due| NewTodo {
            title: title.into(),
            due,
        };
        TidyResult {
            title: Some("치과 예약".into()),
            category: Some("건강".into()),
            summary: Some("내일 치과에 간다.".into()),
            todos: vec![
                todo("치과 가기", Day::parse("2026-03-12")),
                todo("보험 확인", None),
            ],
            ..TidyResult::default()
        }
    }

    #[test]
    fn nothing_starts_without_consent() {
        let root = Root::new(|_| Ok(answer()));
        let refused = || {
            assert_eq!(root.state()["consent"], false);
            assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "noConsent");
        };
        refused();
        root.set_consent(true);
        root.set_consent(false);
        refused();
        root.write("settings.json", r#"{"aiStructureConsent":true"#);
        refused();
        assert_eq!(*root.asked.lock().unwrap(), []);
        assert_eq!(root.read("memos/a.md"), MEMO);
    }

    #[test]
    fn nothing_starts_for_a_memo_that_must_not_or_cannot_be_tidied() {
        let root = Root::with_consent(|_| Ok(answer()));
        let read = root.revision();
        for (content, code) in [
            ("---\nid: a\nexcludedFromAI: true\n---\n비밀", "excluded"),
            ("---\nid: a\n---\n \n", "empty"),
        ] {
            root.write("memos/a.md", content);
            assert_eq!(root.call("tidy_memo").unwrap_err()["code"], code);
            assert_eq!(root.read("memos/a.md"), content);
        }

        let tidy = |id| {
            let args = json!({ "id": id, "revision": read });
            invoke(&root.window, "tidy_memo", args).unwrap_err()["code"].clone()
        };
        assert_eq!(tidy("a"), "conflict");
        assert_eq!(tidy("b"), "memoMissing");
        root.write("memos/copy.md", MEMO);
        assert_eq!(tidy("a"), "duplicateId");
        assert_eq!(*root.asked.lock().unwrap(), []);
    }

    #[test]
    fn a_tidy_is_applied_told_and_undone_without_the_todos_the_user_changed() {
        let root = Root::with_consent(|_| Ok(answer()));
        assert_eq!(
            root.state(),
            json!({
                "category": null, "summary": null,
                "excluded": false, "canUndo": false, "consent": true, "body": null,
            })
        );

        let tidied = root.call("tidy_memo").unwrap();
        assert_eq!(
            tidied,
            json!({
                "memo": root.listed(),
                "category": "건강",
                "summary": "내일 치과에 간다.",
                "todos": [
                    { "title": "치과 가기", "due": "2026-03-12" },
                    { "title": "보험 확인", "due": null },
                ],
                "body": null,
                "keptBody": null,
                "folder": null,
            })
        );
        assert!(root.read("memos/a.md").ends_with("---\n내일 치과\r\n"));
        assert_eq!(
            root.state(),
            json!({
                "category": "건강", "summary": "내일 치과에 간다.",
                "excluded": false, "canUndo": true, "consent": true, "body": null,
            })
        );

        let kept = root.todos().remove(0);
        root.write(&format!("todos/{kept}"), "changed by the user");
        let undone = root.call("undo_tidy").unwrap();
        assert_eq!(undone, json!({ "memo": root.listed(), "keptTodos": 1 }));
        assert_eq!(root.todos(), [kept]);
        let state = root.state();
        assert_eq!(state["category"], Value::Null);
        assert_eq!(state["canUndo"], false);
        assert_eq!(root.call("undo_tidy").unwrap_err()["code"], "nothingToUndo");
    }

    #[test]
    fn a_tidied_text_waits_for_the_user_and_can_go_back() {
        let root = Root::with_consent(|_| {
            Ok(TidyResult {
                text: Some("내일 치과.\n".into()),
                ..answer()
            })
        });
        let use_text = |tidied: bool| {
            let args = json!({ "id": "a", "revision": root.revision(), "tidied": tidied });
            invoke(&root.window, "use_tidied_text", args)
        };
        assert_eq!(use_text(true).unwrap_err()["code"], "conflict");
        let tidied = root.call("tidy_memo").unwrap();
        let waiting =
            json!({ "original": "내일 치과\r\n", "text": "내일 치과.\n", "isUsed": false });
        assert_eq!(tidied["body"], waiting);
        assert_eq!(root.state()["body"], waiting);
        assert!(root.read("memos/a.md").ends_with("---\n내일 치과\r\n"));

        assert_eq!(use_text(true).unwrap(), root.listed());
        assert!(root.read("memos/a.md").ends_with("---\n내일 치과.\n"));
        assert_eq!(root.state()["body"]["isUsed"], true);
        use_text(false).unwrap();
        assert!(root.read("memos/a.md").ends_with("---\n내일 치과\r\n"));
        assert_eq!(root.state()["body"], waiting);

        root.write("memos/a.md", "---\nid: a\n---\n다시 쓴 글");
        assert_eq!(root.state()["body"], Value::Null);
        assert_eq!(use_text(true).unwrap_err()["code"], "conflict");
    }

    #[test]
    fn the_ai_gets_the_chosen_memo_the_local_date_and_no_category_that_only_excluded_memos_have() {
        let root = Root::with_consent(|_| Ok(answer()));
        for (name, category, excluded) in [
            ("0", "집", "false"),
            ("c", "비밀", "true"),
            ("d", "집", "true"),
            ("e", "가계", "false"),
        ] {
            let content =
                format!("---\ncategory: {category}\nexcludedFromAI: {excluded}\n---\ntext");
            root.write(&format!("memos/{name}.md"), content);
        }
        root.call("tidy_memo").unwrap();
        let expected = (
            "a".into(),
            "내일 치과\r\n".into(),
            "2026-03-11".into(),
            vec!["가계".into(), "집".into()],
        );
        assert_eq!(*root.asked.lock().unwrap(), [expected]);
    }

    #[test]
    fn a_memo_that_changed_during_the_call_is_not_touched() {
        for changed in [
            "---\nid: a\ntitle: mine\n---\n다시 쓴 글",
            "---\nid: a\ntitle: mine\nexcludedFromAI: true\n---\n내일 치과\r\n",
        ] {
            let root = Root::with_consent(move |root| {
                write(root, "memos/a.md", changed);
                Ok(answer())
            });
            assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "conflict");
            assert_eq!(root.read("memos/a.md"), changed);
            assert_eq!(root.todos(), [""; 0]);
            assert_eq!(root.state()["canUndo"], false);
        }
    }

    #[test]
    fn a_memo_is_tidied_only_once_at_a_time() {
        let window = Arc::new(OnceLock::<WebviewWindow<MockRuntime>>::new());
        let second = Arc::new(OnceLock::new());
        let is_first = Mutex::new(true);
        let (inner_window, inner_second) = (window.clone(), second.clone());
        let root = Root::with_consent(move |root| {
            if !std::mem::take(&mut *is_first.lock().unwrap()) {
                return Ok(answer());
            }
            let memo = MemoStore::new(root).load().unwrap().items.remove(0);
            let args = json!({ "id": "a", "revision": memo.revision() });
            let window = inner_window.get().unwrap();
            let answered = inner_second.set(invoke(window, "tidy_memo", args));
            answered.unwrap();
            Err(AiError::Timeout)
        });
        assert!(window.set(root.window.clone()).is_ok());

        assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "timeout");
        let second = second.get().unwrap().as_ref().unwrap_err();
        assert_eq!(second["code"], "alreadyRunning");
        assert_eq!(root.asked.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_failed_tidy_can_be_tried_again() {
        let has_failed = Mutex::new(false);
        let root = Root::with_consent(move |_| {
            let mut has_failed = has_failed.lock().unwrap();
            match std::mem::replace(&mut *has_failed, true) {
                false => Err(AiError::Timeout),
                true => Ok(answer()),
            }
        });
        assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "timeout");
        root.call("tidy_memo").unwrap();
    }

    #[test]
    fn each_failure_of_the_ai_has_a_code_and_changes_nothing() {
        for (error, code) in [
            (AiError::CliNotInstalled, "cliNotInstalled"),
            (AiError::NotLoggedIn, "notLoggedIn"),
            (AiError::NotSubscription, "notSubscription"),
            (
                AiError::CustomEnvironment("/home/someone/.claude.json".into()),
                "customEnvironment",
            ),
            (AiError::UsageLimit, "usageLimit"),
            (AiError::Timeout, "timeout"),
            (
                AiError::CliFailed("start: /home/someone/claude".into()),
                "cliFailed",
            ),
            (AiError::UnusableAnswer, "unusableAnswer"),
        ] {
            let root = Root::with_consent(move |_| Err(error.clone()));
            let failure = root.call("tidy_memo").unwrap_err();
            assert_eq!(failure["code"], code);
            assert!(!failure.to_string().contains("someone"), "{failure}");
            assert_eq!(root.read("memos/a.md"), MEMO);
            assert!(!root.has("todos") && !root.has("tidy"));
        }
    }

    #[test]
    fn a_tidy_that_could_not_add_every_todo_can_be_undone() {
        let root = Root::with_consent(|_| Ok(answer()));
        root.write("todos", "not a folder");
        let failure = root.call("tidy_memo").unwrap_err();
        assert_eq!(failure["code"], "partlyApplied");
        assert_eq!(failure["memo"], root.listed());
        assert_eq!(failure["memo"]["title"], "치과 예약");
        fs::remove_file(root.folder.path().join("todos")).unwrap();
        assert_eq!(root.state()["canUndo"], true);
        root.call("undo_tidy").unwrap();
        assert!(root.read("memos/a.md").contains("\ntitle: \"mine\"\n"));
    }

    #[test]
    fn an_undo_that_fails_after_it_restored_the_memo_tells_the_memo() {
        let root = Root::with_consent(|_| Ok(answer()));
        root.call("tidy_memo").unwrap();
        // The todos cannot be reached through a link, so none of them can be removed.
        let todos = root.folder.path().join("todos");
        let moved = root.folder.path().join("moved");
        fs::rename(&todos, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &todos).unwrap();

        let failure = root.call("undo_tidy").unwrap_err();
        assert_eq!(failure["code"], "outsideRoot");
        assert_eq!(failure["memo"], root.listed());
        assert_eq!(failure["memo"]["title"], "mine");

        fs::remove_file(&todos).unwrap();
        fs::rename(&moved, &todos).unwrap();
        root.call("undo_tidy").unwrap();
        assert_eq!(root.todos(), [""; 0]);
    }

    #[test]
    fn an_answer_is_not_applied_after_consent_is_withdrawn() {
        let window = Arc::new(OnceLock::<WebviewWindow<MockRuntime>>::new());
        let inner_window = window.clone();
        let root = Root::with_consent(move |_| {
            for consent in [false, true] {
                let args = json!({ "consent": consent });
                invoke(inner_window.get().unwrap(), "set_ai_consent", args).unwrap();
            }
            Ok(answer())
        });
        assert!(window.set(root.window.clone()).is_ok());
        assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "noConsent");
        assert_eq!(root.read("memos/a.md"), MEMO);
        assert!(!root.has("todos") && !root.has("tidy"));
    }

    #[test]
    fn a_crashed_tidy_is_an_error_and_can_be_tried_again() {
        let has_crashed = OnceLock::new();
        let root = Root::with_consent(move |_| {
            assert!(has_crashed.set(()).is_err(), "비밀");
            Ok(answer())
        });
        let failure = root.call("tidy_memo").unwrap_err();
        let message = "the command stopped unexpectedly";
        assert_eq!(failure, json!({ "code": "internal", "message": message }));
        root.call("tidy_memo").unwrap();
    }

    #[test]
    fn an_undo_from_an_old_version_is_a_conflict() {
        let root = Root::with_consent(|_| Ok(answer()));
        let old = root.revision();
        root.call("tidy_memo").unwrap();
        let tidied = root.read("memos/a.md");
        let args = json!({ "id": "a", "revision": old });
        let error = invoke(&root.window, "undo_tidy", args).unwrap_err();
        assert_eq!(error["code"], "conflict");
        assert_eq!(root.read("memos/a.md"), tidied);
        assert_eq!(root.todos().len(), 2);
    }

    #[test]
    fn a_memo_is_excluded_and_included_without_changing_its_text() {
        let root = Root::with_consent(|_| Ok(answer()));
        let set = |revision: &str, excluded: bool| {
            let args = json!({ "id": "a", "revision": revision, "excluded": excluded });
            invoke(&root.window, "set_excluded_from_ai", args)
        };
        let old = root.revision();
        for excluded in [true, false] {
            let memo = set(&root.revision(), excluded).unwrap();
            assert_eq!(memo, root.listed());
            assert_eq!(root.state()["excluded"], excluded);
            assert!(root.read("memos/a.md").ends_with("---\n내일 치과\r\n"));
        }
        assert_eq!(set(&old, true).unwrap_err()["code"], "conflict");
        assert_eq!(root.state()["excluded"], false);
    }

    #[test]
    fn a_storage_error_never_quotes_the_file() {
        let root = Root::with_consent(|_| Ok(answer()));
        root.call("tidy_memo").unwrap();
        // The parser names the text that it did not expect.
        root.write("tidy/damaged.json", "\"비밀\"");
        let error = root.call("undo_tidy").unwrap_err();
        let message = "a file could not be read or written";
        assert_eq!(error, json!({ "code": "io", "message": message }));
    }

    #[test]
    fn a_device_without_the_cli_says_so() {
        let folder = tempfile::tempdir().unwrap();
        let window = window(Tidier::with(folder.path(), None, || {
            "2026-03-11T08:00:00+09:00".parse().unwrap()
        }));
        let args = json!({ "id": "a", "revision": "r" });
        let error = invoke(&window, "tidy_memo", args).unwrap_err();
        assert_eq!(error["code"], "notAvailable");
        let state = invoke(&window, "ai_state", json!({})).unwrap();
        assert_eq!(state, json!({ "available": false, "consent": false }));

        // It could not be about anything, but one from another device can be withdrawn.
        let consent = |consent: bool| {
            invoke(&window, "set_ai_consent", json!({ "consent": consent }))
                .map_err(|error| error["code"].clone())
        };
        assert_eq!(consent(true), Err(json!("notAvailable")));
        assert!(!folder.path().join("settings.json").exists());
        write(
            folder.path(),
            "settings.json",
            r#"{"aiStructureConsent":true}"#,
        );
        consent(false).unwrap();
        let state = invoke(&window, "ai_state", json!({})).unwrap();
        assert_eq!(state["consent"], false);
    }

    #[test]
    fn the_old_setting_for_automatic_tidies_allows_nothing() {
        let root = Root::new(|_| Ok(answer()));
        let state = || invoke(&root.window, "ai_state", json!({})).unwrap();
        root.write(
            "settings.json",
            r#"{"aiStructureConsent":false,"autoTidy":true}"#,
        );
        assert_eq!(state(), json!({ "available": true, "consent": false }));
        assert_eq!(root.call("tidy_memo").unwrap_err()["code"], "noConsent");
        assert_eq!(*root.asked.lock().unwrap(), []);

        root.write(
            "settings.json",
            r#"{"aiStructureConsent":true,"autoTidy":false}"#,
        );
        assert_eq!(state(), json!({ "available": true, "consent": true }));
        root.call("tidy_memo").unwrap();
    }

    #[test]
    fn unreadable_arguments_are_invalid_input() {
        let root = Root::with_consent(|_| Ok(answer()));
        for (command, args) in [
            ("tidy_state", json!({})),
            ("tidy_memo", json!({ "id": "a" })),
            ("undo_tidy", json!({ "id": 1, "revision": "r" })),
            (
                "set_excluded_from_ai",
                json!({ "id": "a", "revision": "r", "excluded": null }),
            ),
            ("set_ai_consent", json!({ "consent": "true" })),
        ] {
            let error = invoke(&root.window, command, args).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{command}: {error}");
        }
    }
}
