//! The commands of the search screen. They need a managed [`MemoStore`], [`TodoStore`] and [`Clock`].
//! Files and the calendar have their own command, so that a slow calendar does not hold back memos.

use std::sync::Arc;

use deskloom_core::calendar::CalendarProvider;
use deskloom_core::memo::MemoStore;
use deskloom_core::search::{self, CalendarResults, FileResults};
use deskloom_core::todo::TodoStore;
use tauri::{async_runtime::spawn_blocking, State};

use crate::todo_commands::Clock;

#[tauri::command]
pub async fn search_files(
    memos: State<'_, MemoStore>,
    todos: State<'_, TodoStore>,
    query: String,
) -> Result<FileResults, String> {
    let (memos, todos) = (memos.inner().clone(), todos.inner().clone());
    spawn_blocking(move || search::search_files(&query, &memos, &todos))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn search_calendar(
    provider: State<'_, Arc<dyn CalendarProvider>>,
    clock: State<'_, Clock>,
    query: String,
) -> Result<CalendarResults, String> {
    let provider = provider.inner().clone();
    let now = clock();
    spawn_blocking(move || search::search_calendar(&query, provider.as_ref(), now))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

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

    fn window(root: &Path) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::NotDetermined,
            reminders: AccessStatus::NotDetermined,
        };
        let calendar = Arc::new(FakeCalendar::new(access, vec![]));
        let app = crate::commands::register(mock_builder(), calendar)
            .build(mock_context(noop_assets()))
            .unwrap();
        app.manage(MemoStore::new(root));
        app.manage(TodoStore::new(root));
        app.manage::<Clock>(|| "2026-03-10T09:00:00+09:00".parse().unwrap());
        WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap()
    }

    fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Value {
        let request = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        get_ipc_response(window, request)
            .unwrap()
            .deserialize()
            .unwrap()
    }

    #[test]
    fn the_screen_gets_hits_of_both_commands() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let memo = invoke(&window, "create_memo", json!({ "body": "우유\n두 팩" }));
        let todo = invoke(&window, "add_todo", json!({ "title": "우유", "due": null }));
        let query = json!({ "query": "우유" });

        let group = |hits: Value, total| json!({ "hits": hits, "total": total, "unreadable": 0, "failed": false });
        assert_eq!(
            invoke(&window, "search_files", query.clone()),
            json!({
                "memos": group(json!([{
                    "id": memo["id"],
                    "revision": memo["revision"],
                    "duplicateId": false,
                    "title": "우유",
                    "snippet": "우유 두 팩",
                    "category": null,
                    "updatedAt": memo["updatedAt"],
                }]), 1),
                "todos": group(json!([
                    { "id": todo["id"], "title": "우유", "due": null, "done": false }
                ]), 1),
            })
        );
        assert_eq!(
            invoke(&window, "search_calendar", query),
            json!({ "events": group(json!([]), 0), "reminders": group(json!([]), 0) })
        );
    }
}
