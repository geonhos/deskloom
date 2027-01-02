//! The command of the search screen. It needs a managed [`MemoStore`], [`TodoStore`] and
//! [`GoalStore`].

use deskloom_core::goal::GoalStore;
use deskloom_core::memo::MemoStore;
use deskloom_core::search::{self, FileResults};
use deskloom_core::todo::TodoStore;
use tauri::{async_runtime::spawn_blocking, State};

#[tauri::command]
pub async fn search_files(
    memos: State<'_, MemoStore>,
    todos: State<'_, TodoStore>,
    goals: State<'_, GoalStore>,
    query: String,
) -> Result<FileResults, String> {
    let (memos, todos) = (memos.inner().clone(), todos.inner().clone());
    let goals = goals.inner().clone();
    spawn_blocking(move || search::search_files(&query, &memos, &todos, &goals))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        Manager, WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;
    use crate::todo_commands::Clock;

    fn window(root: &Path) -> WebviewWindow<MockRuntime> {
        let app = crate::commands::register(mock_builder())
            .build(mock_context(noop_assets()))
            .unwrap();
        app.manage(MemoStore::new(root));
        app.manage(TodoStore::new(root));
        app.manage(GoalStore::new(root));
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
    fn the_screen_gets_memos_and_todos() {
        let root = tempfile::tempdir().unwrap();
        let window = window(root.path());
        let memo = invoke(&window, "create_memo", json!({ "body": "우유\n두 팩" }));
        let todo = invoke(&window, "add_todo", json!({ "title": "우유", "due": null }));
        let query = json!({ "query": "우유" });

        let group = |hits: Value, total| json!({ "hits": hits, "total": total, "unreadable": 0, "failed": false });
        assert_eq!(
            invoke(&window, "search_files", query),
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
                "goals": group(json!([]), 0),
            })
        );
    }
}
