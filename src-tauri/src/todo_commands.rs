//! The commands of the today screen. They need a managed [`TodoStore`] and [`Clock`].

use chrono::{DateTime, FixedOffset};
use deskloom_core::storage::StorageErrorCode;
use deskloom_core::todo::{today_list, Day, Todo, TodoError, TodoStore};
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, State};
use uuid::Uuid;

use crate::commands::{Arg, BadArgument};

/// The current time, with the offset of the local time zone, which decides what day it is.
pub type Clock = fn() -> DateTime<FixedOffset>;

#[tauri::command]
pub async fn list_todos(
    store: State<'_, TodoStore>,
    clock: State<'_, Clock>,
) -> Result<TodoList, TodoFailure> {
    let now = clock();
    with_store(&store, move |store| {
        let loaded = store.load().map_err(TodoError::from)?;
        Ok(TodoList {
            todos: today_list(loaded.items, now.to_utc(), now.offset())
                .iter()
                .map(|todo| TodoView::new(todo, now))
                .collect(),
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

#[tauri::command]
pub async fn add_todo(
    store: State<'_, TodoStore>,
    clock: State<'_, Clock>,
    title: Arg<String>,
    due: Arg<Option<String>>,
) -> Result<TodoView, TodoFailure> {
    let (title, due) = (title.0?, parse_due(due.0?)?);
    let now = clock();
    with_store(&store, move |store| {
        Ok(TodoView::new(
            &store.add(&title, due, None, now.to_utc())?,
            now,
        ))
    })
    .await
}

#[tauri::command]
pub async fn edit_todo(
    store: State<'_, TodoStore>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
    title: Arg<String>,
    due: Arg<Option<String>>,
) -> Result<TodoView, TodoFailure> {
    let (id, title, due) = (id.0?, title.0?, parse_due(due.0?)?);
    let now = clock();
    with_store(&store, move |store| {
        Ok(TodoView::new(&store.edit(id, &title, due)?, now))
    })
    .await
}

#[tauri::command]
pub async fn complete_todo(
    store: State<'_, TodoStore>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
) -> Result<TodoView, TodoFailure> {
    let id = id.0?;
    let now = clock();
    with_store(&store, move |store| {
        Ok(TodoView::new(&store.complete(id, now.to_utc())?, now))
    })
    .await
}

#[tauri::command]
pub async fn uncomplete_todo(
    store: State<'_, TodoStore>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
) -> Result<TodoView, TodoFailure> {
    let id = id.0?;
    let now = clock();
    with_store(&store, move |store| {
        Ok(TodoView::new(&store.uncomplete(id)?, now))
    })
    .await
}

#[derive(Debug, Serialize)]
pub struct TodoList {
    todos: Vec<TodoView>,
    /// How many todo files could not be read.
    unreadable: usize,
}

#[derive(Debug, Serialize)]
pub struct TodoView {
    id: Uuid,
    title: String,
    due: Option<String>,
    done: bool,
    /// The due day has passed and the todo is not done.
    overdue: bool,
    /// The due day is after today, so today's list leaves the todo out unless it is done.
    later: bool,
}

impl TodoView {
    fn new(todo: &Todo, now: DateTime<FixedOffset>) -> Self {
        // `YYYY-MM-DD` sorts as text.
        let today = now.format("%Y-%m-%d").to_string();
        let due = todo.due.map(|due| due.to_string());
        let done = todo.completed_at.is_some();
        Self {
            id: todo.id(),
            title: todo.title.clone(),
            done,
            overdue: !done && due.as_ref().is_some_and(|due| *due < today),
            later: due.as_ref().is_some_and(|due| *due > today),
            due,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum TodoFailureCode {
    InvalidInput,
    NotFound,
    Conflict,
    NotUtf8,
    OutsideRoot,
    Io,
    Internal,
}

#[derive(Debug, Serialize)]
pub struct TodoFailure {
    code: TodoFailureCode,
    message: String,
}

impl TodoFailure {
    fn new(code: TodoFailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<TodoError> for TodoFailure {
    fn from(error: TodoError) -> Self {
        let code = match &error {
            TodoError::NotFound(_) => TodoFailureCode::NotFound,
            TodoError::EmptyTitle => TodoFailureCode::InvalidInput,
            TodoError::Storage(error) => match error.code {
                StorageErrorCode::Conflict => TodoFailureCode::Conflict,
                StorageErrorCode::NotUtf8 => TodoFailureCode::NotUtf8,
                StorageErrorCode::OutsideRoot => TodoFailureCode::OutsideRoot,
                StorageErrorCode::Io => TodoFailureCode::Io,
            },
        };
        Self::new(code, error.to_string())
    }
}

impl From<BadArgument> for TodoFailure {
    fn from(error: BadArgument) -> Self {
        Self::new(TodoFailureCode::InvalidInput, error.0)
    }
}

fn parse_due(due: Option<String>) -> Result<Option<Day>, TodoFailure> {
    due.map(|text| {
        Day::parse(&text).ok_or_else(|| {
            TodoFailure::new(TodoFailureCode::InvalidInput, "the due day is not a date")
        })
    })
    .transpose()
}

/// File access blocks.
async fn with_store<T: Send + 'static>(
    store: &TodoStore,
    call: impl FnOnce(&TodoStore) -> Result<T, TodoFailure> + Send + 'static,
) -> Result<T, TodoFailure> {
    let store = store.clone();
    spawn_blocking(move || call(&store))
        .await
        .unwrap_or_else(|error| {
            Err(TodoFailure::new(
                TodoFailureCode::Internal,
                error.to_string(),
            ))
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;

    use deskloom_core::calendar::{Access, AccessStatus};
    use deskloom_core::fake::FakeCalendar;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        Manager, WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;

    const ID: &str = "0b8e6c1a-3d52-4f0b-9c77-5a1e2f4d8b90";
    const FILE: &str = "0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90.json";

    fn window(root: &Path) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::NotDetermined,
            reminders: AccessStatus::NotDetermined,
        };
        let calendar = Arc::new(FakeCalendar::new(access, vec![]));
        let app = crate::commands::register(mock_builder(), calendar)
            .build(mock_context(noop_assets()))
            .unwrap();
        app.manage(TodoStore::new(root));
        // 2026-03-09T15:30:00Z, so that the day here is not the day in UTC.
        app.manage::<Clock>(|| "2026-03-10T00:30:00+09:00".parse().unwrap());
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

    fn add(window: &WebviewWindow<MockRuntime>, title: &str, due: Value) -> Value {
        invoke(window, "add_todo", json!({ "title": title, "due": due })).unwrap()
    }

    fn list(window: &WebviewWindow<MockRuntime>) -> Value {
        invoke(window, "list_todos", json!({})).unwrap()
    }

    fn write_todo(root: &Path, name: &str, content: &str) {
        fs::create_dir_all(root.join("todos")).unwrap();
        fs::write(root.join("todos").join(name), content).unwrap();
    }

    #[test]
    fn todays_list_marks_overdue_todos_and_leaves_later_ones_out() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let none = add(&window, " 언제든 ", json!(null));
        let today = add(&window, "오늘", json!("2026-03-10"));
        let overdue = add(&window, "밀린 일", json!("2026-03-08"));
        let later = add(&window, "나중", json!("2026-03-20"));

        assert_eq!(none["title"], "언제든");
        assert_eq!(later["later"], true);
        assert_eq!(overdue["overdue"], true);
        assert_eq!(today["overdue"], false);
        assert_eq!(today["later"], false);
        assert_eq!(
            list(&window),
            json!({ "todos": [overdue, today, none], "unreadable": 0 })
        );
    }

    #[test]
    fn the_day_is_that_of_the_local_time_zone() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        // Completed at 23:00 on the 9th here, which is still the 9th in UTC.
        write_todo(
            root.path(),
            FILE,
            &format!(
                r#"{{"id":"{ID}","title":"어제 끝낸 일","createdAt":"2026-03-09T00:00:00Z","completedAt":"2026-03-09T14:00:00Z"}}"#
            ),
        );
        let yesterday = add(&window, "어제", json!("2026-03-09"));
        let today = add(&window, "오늘", json!("2026-03-10"));
        let tomorrow = add(&window, "내일", json!("2026-03-11"));

        assert_eq!(yesterday["overdue"], true);
        assert_eq!(today["overdue"], false);
        assert_eq!(today["later"], false);
        assert_eq!(tomorrow["later"], true);
        assert_eq!(list(&window)["todos"], json!([yesterday, today]));
    }

    #[test]
    fn a_todo_can_be_edited_completed_and_uncompleted() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let id = add(&window, "우유", json!("2026-03-08"))["id"].clone();
        let change = |command| invoke(&window, command, json!({ "id": id })).unwrap();

        let done = change("complete_todo");
        assert_eq!(done["done"], true);
        assert_eq!(done["overdue"], false);
        assert_eq!(list(&window)["todos"], json!([done]));
        assert_eq!(change("uncomplete_todo")["overdue"], true);

        let args = json!({ "id": id, "title": "두유", "due": null });
        let edited = invoke(&window, "edit_todo", args).unwrap();
        assert_eq!(edited["title"], "두유");
        assert_eq!(edited["due"], json!(null));
        assert_eq!(list(&window)["todos"], json!([edited]));
    }

    #[test]
    fn unreadable_todo_files_are_counted() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let good = add(&window, "우유", json!(null));
        write_todo(root.path(), FILE, "{");
        write_todo(
            root.path(),
            "copy.json",
            &format!(
                "{{\"id\":\"{ID}\",\"title\":\"사본\",\"createdAt\":\"2026-03-10T00:00:00Z\"}}"
            ),
        );

        assert_eq!(list(&window), json!({ "todos": [good], "unreadable": 2 }));
    }

    #[test]
    fn failures_are_answered_with_a_typed_error() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let code = |command: &str, args: Value| {
            let error = invoke(&window, command, args).unwrap_err();
            assert!(error["message"].is_string(), "{error}");
            error["code"].clone()
        };

        for args in [
            json!({ "title": "  ", "due": null }),
            json!({ "title": "우유", "due": "2026-02-30" }),
            json!({ "due": null }),
        ] {
            assert_eq!(code("add_todo", args), "invalidInput");
        }
        assert_eq!(code("complete_todo", json!({ "id": "x" })), "invalidInput");
        assert_eq!(code("complete_todo", json!({ "id": ID })), "notFound");

        write_todo(root.path(), FILE, "{");
        assert_eq!(code("complete_todo", json!({ "id": ID })), "io");
        write_todo(
            root.path(),
            FILE,
            r#"{"id":"11111111-1111-1111-1111-111111111111","title":"a","createdAt":"2026-03-10T00:00:00Z"}"#,
        );
        assert_eq!(code("uncomplete_todo", json!({ "id": ID })), "outsideRoot");
    }
}
