//! The commands for what a tidy suggests: events and goals. They need a managed [`Suggestions`]
//! and [`Clock`]. Nothing becomes a todo unless the user asks for it.

use std::path::Path;

use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::suggestion::{Answer, Content, Suggestion, SuggestionStore};
use deskloom_core::tidy::TidyStore;
use deskloom_core::todo::{TodoError, TodoStore};
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, State};
use uuid::Uuid;

use crate::commands::{Arg, BadArgument};
use crate::exam_commands::TimeView;
use crate::tidy_commands::storage_message;
use crate::todo_commands::Clock;

/// Those that wait for the user, oldest first, without what is over or of a memo that is not there.
#[tauri::command]
pub async fn list_suggestions(
    suggestions: State<'_, Suggestions>,
    clock: State<'_, Clock>,
) -> Result<SuggestionList, SuggestionFailure> {
    let today = clock().date_naive();
    blocking(&suggestions, move |suggestions| {
        let loaded = suggestions.tidies.suggestions(today)?;
        Ok(SuggestionList {
            suggestions: loaded.items.iter().map(SuggestionView::new).collect(),
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

/// Does nothing if the suggestion has an answer already or is gone.
#[tauri::command]
pub async fn dismiss_suggestion(
    suggestions: State<'_, Suggestions>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
) -> Result<(), SuggestionFailure> {
    let (id, now) = (id.0?, clock().to_utc());
    blocking(&suggestions, move |suggestions| {
        Ok(suggestions.store.answer(id, Answer::Dismissed, now)?)
    })
    .await
}

/// Makes a todo of a suggested event, on the day it starts, unless there is one already.
#[tauri::command]
pub async fn accept_event_suggestion(
    suggestions: State<'_, Suggestions>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
) -> Result<Accepted, SuggestionFailure> {
    let (id, now) = (id.0?, clock().to_utc());
    blocking(&suggestions, move |suggestions| {
        let conflict = || SuggestionFailure::new(FailureCode::Conflict, "dismissed or gone");
        let suggestion = suggestions.store.find(id)?.ok_or_else(conflict)?;
        match suggestion.answer() {
            // Another call was faster.
            Some(Answer::Accepted) => return Ok(Accepted::AlreadyThere),
            Some(Answer::Dismissed) => return Err(conflict()),
            None => {}
        }
        let Content::Event(event) = suggestion.content() else {
            let message = "not an event";
            return Err(SuggestionFailure::new(FailureCode::InvalidInput, message));
        };
        let (title, day) = (event.todo_title(), Some(event.start.day));
        let memo_id = Some(suggestion.memo_id());
        let is_added = suggestions.todos.add_once(&title, day, memo_id, now)?;
        // If this fails, the next try finds the todo.
        suggestions.store.answer(id, Answer::Accepted, now)?;
        Ok(match is_added {
            true => Accepted::Added,
            false => Accepted::AlreadyThere,
        })
    })
    .await
}

#[derive(Clone)]
pub struct Suggestions {
    tidies: TidyStore,
    store: SuggestionStore,
    todos: TodoStore,
}

impl Suggestions {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            tidies: TidyStore::new(&root),
            store: SuggestionStore::new(&root),
            todos: TodoStore::new(&root),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct SuggestionList {
    suggestions: Vec<SuggestionView>,
    /// How many files could not be read that are or can hide a suggestion.
    unreadable: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SuggestionView {
    id: Uuid,
    memo_id: String,
    #[serde(flatten)]
    content: ContentView,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ContentView {
    Event {
        title: String,
        start: TimeView,
        end: Option<TimeView>,
    },
    Goal {
        title: String,
        end_date: Option<String>,
        exam: Option<String>,
    },
}

impl SuggestionView {
    fn new(suggestion: &Suggestion) -> Self {
        let content = match suggestion.content().clone() {
            Content::Event(event) => ContentView::Event {
                title: event.title,
                start: event.start.into(),
                end: event.end.map(TimeView::from),
            },
            Content::Goal(goal) => ContentView::Goal {
                title: goal.title,
                end_date: goal.end.map(|end| end.to_string()),
                exam: goal.exam,
            },
        };
        Self {
            id: suggestion.id(),
            memo_id: suggestion.memo_id().to_owned(),
            content,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Accepted {
    Added,
    /// A todo has the same title and day, or the suggestion was accepted before.
    AlreadyThere,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum FailureCode {
    InvalidInput,
    Conflict,
    NotUtf8,
    OutsideRoot,
    Io,
    Internal,
}

/// `message` is for developers. It never has a path or text of a memo.
#[derive(Debug, Serialize)]
pub struct SuggestionFailure {
    code: FailureCode,
    message: String,
}

impl SuggestionFailure {
    fn new(code: FailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<BadArgument> for SuggestionFailure {
    /// Without the error, which can quote the argument.
    fn from(_: BadArgument) -> Self {
        let message = "an argument is missing or not of its type";
        Self::new(FailureCode::InvalidInput, message)
    }
}

impl From<StorageError> for SuggestionFailure {
    fn from(error: StorageError) -> Self {
        let code = match error.code {
            StorageErrorCode::Conflict => FailureCode::Conflict,
            StorageErrorCode::NotUtf8 => FailureCode::NotUtf8,
            StorageErrorCode::OutsideRoot => FailureCode::OutsideRoot,
            StorageErrorCode::Io => FailureCode::Io,
        };
        Self::new(code, storage_message(error.code))
    }
}

impl From<TodoError> for SuggestionFailure {
    fn from(error: TodoError) -> Self {
        match error {
            TodoError::Storage(error) => error.into(),
            _ => Self::new(FailureCode::Internal, "the todo could not be added"),
        }
    }
}

/// File access blocks.
async fn blocking<T: Send + 'static>(
    suggestions: &Suggestions,
    call: impl FnOnce(&Suggestions) -> Result<T, SuggestionFailure> + Send + 'static,
) -> Result<T, SuggestionFailure> {
    let suggestions = suggestions.clone();
    spawn_blocking(move || call(&suggestions))
        .await
        .unwrap_or_else(|_| {
            // The error itself could quote what a panic said.
            let message = "the command stopped unexpectedly";
            Err(SuggestionFailure::new(FailureCode::Internal, message))
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::thread;

    use deskloom_core::ai;
    use deskloom_core::memo::MemoStore;
    use deskloom_core::suggestion::SuggestedGoal;
    use deskloom_core::todo::{Day, Todo};
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };
    use tempfile::TempDir;

    use super::*;

    struct App {
        folder: TempDir,
        window: WebviewWindow<MockRuntime>,
        memo_id: String,
    }

    impl App {
        /// After a tidy whose answer had these events and this goal.
        fn new(events: Value, goal: Value) -> Self {
            let clock = || "2026-03-10T09:00:00+09:00".parse().unwrap();
            Self::with(events, goal, clock)
        }

        fn with(events: Value, goal: Value, clock: Clock) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let now = "2026-03-10T00:00:00Z".parse().unwrap();
            let memo = MemoStore::new(folder.path()).create("a", now).unwrap();
            let answer = json!({ "title": "a", "events": events });
            let mut result = ai::parse_answer(&answer, now.date_naive()).unwrap();
            // Of older versions, whose files are still there.
            result.goal = goal["title"].as_str().map(|title| SuggestedGoal {
                title: title.into(),
                end: None,
                exam: goal["exam"].as_str().map(Into::into),
            });
            let suggestions = Suggestions::new(folder.path());
            suggestions.tidies.apply(&result, &memo, now).unwrap();

            let app = crate::commands::register(mock_builder())
                .manage(suggestions)
                .manage(clock)
                .build(mock_context(noop_assets()))
                .unwrap();
            let window = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            Self {
                folder,
                window,
                memo_id: memo.id().to_owned(),
            }
        }

        fn list(&self) -> Vec<Value> {
            let listed = invoke(&self.window, "list_suggestions", json!({})).unwrap();
            assert_eq!(listed["unreadable"], 0);
            listed["suggestions"].as_array().unwrap().clone()
        }

        /// The id of the only suggestion.
        fn id(&self) -> Value {
            let list = self.list();
            assert_eq!(list.len(), 1);
            list[0]["id"].clone()
        }

        fn accept(&self, id: &Value) -> Result<Value, Value> {
            invoke(&self.window, "accept_event_suggestion", json!({ "id": id }))
        }

        /// The title, the day and the memo of each todo.
        fn todos(&self) -> Vec<Value> {
            let todos = TodoStore::new(self.folder.path()).load().unwrap().items;
            let view = |todo: &Todo| {
                json!([
                    todo.title,
                    todo.due.map(|due| due.to_string()),
                    todo.source_memo_id
                ])
            };
            todos.iter().map(view).collect()
        }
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

    fn dentist() -> Value {
        json!([{ "title": "치과", "start": "2026-03-13T15:00", "end": null }])
    }

    #[test]
    fn suggestions_are_listed_until_they_are_dismissed() {
        let events = json!([
            { "title": "여행", "start": "2026-04-01", "end": "2026-04-03" },
            { "title": "치과", "start": "2026-03-13T15:00", "end": "2026-03-13T16:30" },
        ]);
        let goal = json!({ "title": "정보처리기사 따기", "endDate": null, "exam": "정보처리기사" });
        let app = App::new(events, goal);

        let list = app.list();
        let ids: Vec<_> = list.iter().map(|item| item["id"].clone()).collect();
        assert_eq!(
            list,
            [
                json!({
                    "id": ids[0], "memoId": app.memo_id, "kind": "event", "title": "치과",
                    "start": { "day": "2026-03-13", "time": "15:00" },
                    "end": { "day": "2026-03-13", "time": "16:30" },
                }),
                json!({
                    "id": ids[1], "memoId": app.memo_id, "kind": "event", "title": "여행",
                    "start": { "day": "2026-04-01", "time": null },
                    "end": { "day": "2026-04-03", "time": null },
                }),
                json!({
                    "id": ids[2], "memoId": app.memo_id, "kind": "goal",
                    "title": "정보처리기사 따기", "endDate": null, "exam": "정보처리기사",
                }),
            ]
        );

        let unknown = json!("0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90");
        for id in [&ids[0], &ids[0], &ids[2], &unknown] {
            let dismissed = invoke(&app.window, "dismiss_suggestion", json!({ "id": id }));
            assert_eq!(dismissed, Ok(json!(null)));
        }
        assert_eq!(app.list(), [list[1].clone()]);
        for id in [&ids[0], &unknown] {
            assert_eq!(app.accept(id).unwrap_err()["code"], "conflict");
        }
        assert_eq!(app.todos(), [] as [Value; 0]);
    }

    #[test]
    fn an_event_is_listed_until_its_local_day_ends() {
        let listed = |clock| App::with(dentist(), json!(null), clock).list().len();
        assert_eq!(listed(|| "2026-03-13T23:59:00+09:00".parse().unwrap()), 1);
        // Still 13 March in UTC.
        assert_eq!(listed(|| "2026-03-14T00:00:00+09:00".parse().unwrap()), 0);
    }

    #[test]
    fn an_accepted_event_becomes_a_todo_of_its_first_day_once() {
        for (start, end, title, day) in [
            (
                "2026-03-13T15:00",
                json!(null),
                "치과 (15:00)",
                "2026-03-13",
            ),
            (
                "2026-04-01",
                json!("2026-04-03"),
                "치과 (4월 1일~4월 3일)",
                "2026-04-01",
            ),
        ] {
            let events = json!([{ "title": "치과", "start": start, "end": end }]);
            let app = App::new(events, json!(null));
            let id = app.id();
            assert_eq!(app.accept(&id), Ok(json!("added")));
            assert_eq!(app.todos(), [json!([title, day, app.memo_id])]);
            assert_eq!(app.list(), [] as [Value; 0]);
            // A click that comes too late.
            assert_eq!(app.accept(&id), Ok(json!("alreadyThere")));
            assert_eq!(app.todos().len(), 1);
        }
    }

    #[test]
    fn an_event_that_is_a_todo_already_is_not_added_again() {
        let app = App::new(dentist(), json!(null));
        let day = Day::parse("2026-03-13");
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let todos = TodoStore::new(app.folder.path());
        todos.add("치과 (15:00)", day, None, now).unwrap();
        assert_eq!(app.accept(&app.id()), Ok(json!("alreadyThere")));
        assert_eq!(app.todos().len(), 1);
        assert_eq!(app.list(), [] as [Value; 0]);
    }

    #[test]
    fn of_two_quick_calls_only_one_adds_the_todo() {
        let app = App::new(dentist(), json!(null));
        let id = app.id();
        let (window, args) = (app.window.clone(), json!({ "id": id }));
        let second = thread::spawn(move || invoke(&window, "accept_event_suggestion", args));
        let mut answers = [app.accept(&id).unwrap(), second.join().unwrap().unwrap()];
        answers.sort_by_key(Value::to_string);
        assert_eq!(answers, [json!("added"), json!("alreadyThere")]);
        assert_eq!(app.todos().len(), 1);
    }

    #[test]
    fn a_failure_has_a_code_and_tells_neither_a_path_nor_text_of_the_user() {
        let goal = json!({ "title": "비밀", "endDate": null, "exam": null });
        let app = App::new(json!([]), goal);
        let id = app.id();
        for (command, args, code) in [
            (
                "dismiss_suggestion",
                json!({ "id": "비밀" }),
                "invalidInput",
            ),
            ("accept_event_suggestion", json!({}), "invalidInput"),
            // Only an event becomes a todo.
            (
                "accept_event_suggestion",
                json!({ "id": id }),
                "invalidInput",
            ),
        ] {
            let failure = invoke(&app.window, command, args).unwrap_err();
            assert_eq!(failure["code"], code, "{command}");
            assert!(!failure.to_string().contains("비밀"), "{failure}");
        }

        let name = format!("{}.json", id.as_str().unwrap().to_uppercase());
        let path = app.folder.path().join("suggestions").join(name);
        fs::write(path, "\"비밀\"").unwrap();
        let listed = invoke(&app.window, "list_suggestions", json!({}));
        assert_eq!(listed, Ok(json!({ "suggestions": [], "unreadable": 1 })));
        let message = "a file could not be read or written";
        assert_eq!(
            app.accept(&id),
            Err(json!({ "code": "io", "message": message }))
        );
    }
}
