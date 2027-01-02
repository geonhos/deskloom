use std::cmp::Reverse;
use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use deskloom_core::goal::{GoalStore, TrashedGoal};
use deskloom_core::memo::{Memo, MemoStore, TrashedMemo};
use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::todo::{TodoStore, TrashedTodo};
use serde::{Deserialize, Serialize};
use tauri::{
    async_runtime::spawn_blocking,
    ipc::{CommandArg, CommandItem, InvokeError},
    Builder, Runtime, State,
};

use crate::{
    exam_commands, goal_commands, note_commands, picture_commands, search_commands,
    suggestion_commands, sync_commands, tidy_commands, todo_commands, trash, voice_commands,
};

/// Moves a file to the system trash, or deletes it on a device that has none.
pub type MoveToTrash = fn(&Path) -> io::Result<()>;

/// The memo commands also need a managed [`MemoStore`], [`TodoStore`], [`GoalStore`] and
/// [`MoveToTrash`]. The caller adds the stores once it knows the folder.
pub fn register<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        list_memos,
        create_memo,
        save_memo,
        move_memo,
        follow_title,
        name_by_title,
        set_memo_title,
        set_memo_pinned,
        delete_memo,
        restore_memo,
        list_trash,
        discard_memo,
        tidy_commands::tidy_state,
        tidy_commands::tidy_memo,
        tidy_commands::undo_tidy,
        tidy_commands::use_tidied_text,
        tidy_commands::set_excluded_from_ai,
        tidy_commands::set_ai_consent,
        tidy_commands::ai_state,
        suggestion_commands::list_suggestions,
        suggestion_commands::dismiss_suggestion,
        suggestion_commands::accept_event_suggestion,
        todo_commands::list_todos,
        todo_commands::add_todo,
        todo_commands::add_todo_once,
        todo_commands::edit_todo,
        todo_commands::complete_todo,
        todo_commands::uncomplete_todo,
        todo_commands::delete_todo,
        todo_commands::restore_todo,
        todo_commands::discard_todo,
        goal_commands::list_goals,
        goal_commands::list_today_goal_tasks,
        goal_commands::propose_goal,
        goal_commands::propose_goal_again,
        goal_commands::cancel_proposal,
        goal_commands::create_goal,
        goal_commands::approve_goal_plan,
        goal_commands::edit_goal,
        goal_commands::delete_goal,
        goal_commands::restore_goal,
        goal_commands::discard_goal,
        goal_commands::add_goal_task,
        goal_commands::edit_goal_task,
        goal_commands::delete_goal_task,
        goal_commands::complete_goal_task,
        goal_commands::uncomplete_goal_task,
        exam_commands::find_exam_dates,
        exam_commands::cancel_exam_search,
        exam_commands::open_web_page,
        note_commands::ask_notes,
        note_commands::cancel_question,
        picture_commands::add_picture,
        picture_commands::read_picture,
        search_commands::search_files,
        sync_commands::sync_status,
        sync_commands::turn_on_sync,
        sync_commands::turn_off_sync,
        voice_commands::voice_supported,
        voice_commands::start_voice,
        voice_commands::stop_voice,
        voice_commands::cancel_voice
    ])
}

#[tauri::command]
async fn list_memos(store: State<'_, MemoStore>) -> Result<MemoList, MemoError> {
    with_store(&store, |store| {
        let loaded = store.load()?;
        let mut ids = HashMap::new();
        for memo in &loaded.items {
            *ids.entry(memo.id()).or_insert(0) += 1;
        }
        let mut memos: Vec<_> = loaded
            .items
            .iter()
            .map(|memo| MemoView::new(memo, ids[memo.id()] > 1))
            .collect();
        memos.sort_by_key(|memo| Reverse(memo.updated_at));
        Ok(MemoList {
            memos,
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

#[tauri::command]
async fn create_memo(
    store: State<'_, MemoStore>,
    body: Arg<String>,
    folder: Arg<Option<String>>,
) -> Result<MemoView, MemoError> {
    let (body, folder) = (non_empty(body.0?)?, folder.0?.unwrap_or_default());
    with_store(&store, move |store| {
        let created = store.create_in(&folder, &body, SystemTime::now().into())?;
        Ok(MemoView::new(&created, false))
    })
    .await
}

/// Moves the memo's file to a folder, whose name the user chose or typed.
#[tauri::command]
async fn move_memo(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
    folder: Arg<String>,
) -> Result<MemoView, MemoError> {
    let (id, revision, folder) = (id.0?, revision.0?, folder.0?);
    with_store(&store, move |store| {
        let memo = find_only(store, &id, &revision)?;
        Ok(MemoView::new(&store.move_to(&memo, &folder)?, false))
    })
    .await
}

/// The title was `old` before the user changed it. See [`MemoStore::follow_title`].
#[tauri::command]
async fn follow_title(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
    old: Arg<String>,
    is_linked: Arg<bool>,
) -> Result<MemoView, MemoError> {
    let (id, revision, old, is_linked) = (id.0?, revision.0?, old.0?, is_linked.0?);
    with_store(&store, move |store| {
        let memo = find_only(store, &id, &revision)?;
        let memo = store.follow_title(&memo, &old, is_linked)?;
        Ok(MemoView::new(&memo, false))
    })
    .await
}

/// Renames the memo's file because the user asked for it.
#[tauri::command]
async fn name_by_title(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
) -> Result<MemoView, MemoError> {
    let (id, revision) = (id.0?, revision.0?);
    with_store(&store, move |store| {
        let memo = find_only(store, &id, &revision)?;
        Ok(MemoView::new(&store.name_by_title(&memo)?, false))
    })
    .await
}

/// Sets the title that the user typed. With a blank one, the first line is the title again.
#[tauri::command]
async fn set_memo_title(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
    title: Arg<String>,
) -> Result<MemoView, MemoError> {
    let (id, revision, title) = (id.0?, revision.0?, title.0?);
    with_store(&store, move |store| {
        let memo = find_only(store, &id, &revision)?;
        let memo = store.set_title(&memo, &title, SystemTime::now().into())?;
        Ok(MemoView::new(&memo, false))
    })
    .await
}

/// Keeps the memo at the top of the list, or no longer.
#[tauri::command]
async fn set_memo_pinned(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
    pinned: Arg<bool>,
) -> Result<MemoView, MemoError> {
    let (id, revision, pinned) = (id.0?, revision.0?, pinned.0?);
    with_store(&store, move |store| {
        let memo = find_only(store, &id, &revision)?;
        Ok(MemoView::new(&store.set_pinned(&memo, pinned)?, false))
    })
    .await
}

/// `revision` is the one the user started editing from. The memo is saved only to a file that still
/// has it.
#[tauri::command]
async fn save_memo(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
    body: Arg<String>,
) -> Result<MemoView, MemoError> {
    let (id, revision, body) = (id.0?, revision.0?, non_empty(body.0?)?);
    with_store(&store, move |store| {
        let mut memo = find_only(store, &id, &revision)?;
        // The UI edits with `\n` only.
        // A mixed file follows the majority, which changes the fewest lines the user did not touch.
        let breaks = memo.body.matches('\n').count();
        memo.body = if memo.body.matches("\r\n").count() * 2 > breaks {
            body.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            body
        };
        Ok(MemoView::new(
            &store.save(&memo, SystemTime::now().into())?,
            false,
        ))
    })
    .await
}

/// Moves a memo's file to the app's trash because the user asked for it. The AI must never get this
/// command. The revision covers the file name, so it also tells files with the same id apart.
/// Returns the revision that the memo has in the trash.
#[tauri::command]
async fn delete_memo(
    store: State<'_, MemoStore>,
    id: Arg<String>,
    revision: Arg<String>,
) -> Result<String, MemoError> {
    let (id, revision) = (id.0?, revision.0?);
    with_store(&store, move |store| {
        let found = store.load()?.items;
        let is_wanted = |memo: &&Memo| memo.id() == id && memo.revision() == revision;
        let Some(memo) = found.iter().find(is_wanted) else {
            let message = "the memo changed or disappeared since it was read";
            return Err(MemoError::new(MemoErrorCode::Conflict, message));
        };
        let trashed = store.trash(memo, SystemTime::now().into())?;
        Ok(trashed.memo().revision())
    })
    .await
}

/// Moves a memo out of the app's trash. `revision` is the one it has there. Returns the revision of
/// the restored memo, whose file and id can differ from before if the old file name is taken.
#[tauri::command]
async fn restore_memo(
    store: State<'_, MemoStore>,
    revision: Arg<String>,
) -> Result<String, MemoError> {
    let revision = revision.0?;
    with_store(&store, move |store| {
        let trashed = find_trashed(store, &revision)?;
        Ok(store.restore(&trashed)?.revision())
    })
    .await
}

/// Lists the memos, the todos and the goals in the app's trash together.
#[tauri::command]
async fn list_trash(
    store: State<'_, MemoStore>,
    todos: State<'_, TodoStore>,
    goals: State<'_, GoalStore>,
) -> Result<TrashList, MemoError> {
    let (todos, goals) = (todos.inner().clone(), goals.inner().clone());
    with_store(&store, move |store| {
        let (memos, todos) = (store.load_trash()?, todos.load_trash()?);
        let goals = goals.load_trash()?;
        let memo_views = memos.items.iter().map(TrashedView::of_memo);
        let todo_views = todos.items.iter().map(TrashedView::of_todo);
        let goal_views = goals.items.iter().map(TrashedView::of_goal);
        let mut items: Vec<_> = memo_views.chain(todo_views).chain(goal_views).collect();
        items.sort_by_key(|item| Reverse(item.deleted_at));
        Ok(TrashList {
            items,
            unreadable: memos.failures.len() + todos.failures.len() + goals.failures.len(),
            discard_is_final: trash::IS_FINAL,
        })
    })
    .await
}

/// Moves one memo from the app's trash to the system trash because the user asked for it. The AI
/// must never get this command.
#[tauri::command]
async fn discard_memo(
    store: State<'_, MemoStore>,
    move_to_trash: State<'_, MoveToTrash>,
    revision: Arg<String>,
) -> Result<(), MemoError> {
    let revision = revision.0?;
    let move_to_trash = *move_to_trash;
    with_store(&store, move |store| {
        let trashed = find_trashed(store, &revision)?;
        Ok(store.discard(&trashed, move_to_trash)?)
    })
    .await
}

/// The memo with this id, if only one file has it and that is as it was read.
fn find_only(store: &MemoStore, id: &str, revision: &str) -> Result<Memo, MemoError> {
    let mut found = store.load()?.items;
    found.retain(|memo| memo.id() == id);
    if found.len() > 1 {
        let message = "several files have this id";
        return Err(MemoError::new(MemoErrorCode::DuplicateId, message));
    }
    let is_same = |memo: &Memo| memo.revision() == revision;
    found.pop().filter(is_same).ok_or_else(|| {
        let message = "the memo changed or disappeared since it was read";
        MemoError::new(MemoErrorCode::Conflict, message)
    })
}

fn find_trashed(store: &MemoStore, revision: &str) -> Result<TrashedMemo, MemoError> {
    let mut found = store.load_trash()?.items.into_iter();
    found
        .find(|trashed| trashed.memo().revision() == revision)
        .ok_or_else(|| {
            let message = "the memo in the trash changed or disappeared since it was read";
            MemoError::new(MemoErrorCode::Conflict, message)
        })
}

#[derive(Debug, Serialize)]
struct MemoList {
    memos: Vec<MemoView>,
    /// How many memo files could not be read.
    unreadable: usize,
}

/// What the UI knows about a memo. The UI addresses memos by id, not by their place.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoView {
    id: String,
    revision: String,
    title: Option<String>,
    body: String,
    updated_at: DateTime<Utc>,
    duplicate_id: bool,
    /// Below the folder of the memos, with `/` between the names. Empty outside of all folders.
    folder: String,
    /// The name of the file without its extension.
    name: String,
    /// Whether the file is named by the title.
    is_named_by_title: bool,
    aliases: Vec<String>,
    is_pinned: bool,
}

impl MemoView {
    pub(crate) fn new(memo: &Memo, duplicate_id: bool) -> Self {
        Self {
            id: memo.id().to_owned(),
            revision: memo.revision(),
            title: memo.title.clone(),
            body: memo.body.replace("\r\n", "\n"),
            updated_at: memo.updated_at(),
            duplicate_id,
            folder: memo.folder().to_owned(),
            name: memo.name(),
            is_named_by_title: memo.is_named_by_title(),
            aliases: memo.aliases(),
            is_pinned: memo.is_pinned,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrashList {
    items: Vec<TrashedView>,
    /// How many files in the trash could not be read or are none of these.
    unreadable: usize,
    /// The device has no system trash, so discarding an item deletes it.
    discard_is_final: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrashedView {
    revision: String,
    deleted_at: Option<DateTime<Utc>>,
    #[serde(flatten)]
    content: TrashedContent,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum TrashedContent {
    Memo {
        title: Option<String>,
        body: String,
    },
    Todo {
        title: String,
        due: Option<String>,
        done: bool,
    },
    Goal {
        title: String,
        end: String,
        /// How many of the tasks are done.
        done: usize,
        total: usize,
    },
}

impl TrashedView {
    fn of_memo(trashed: &TrashedMemo) -> Self {
        let memo = trashed.memo();
        Self {
            revision: memo.revision(),
            deleted_at: trashed.deleted_at(),
            content: TrashedContent::Memo {
                title: memo.title.clone(),
                body: memo.body.replace("\r\n", "\n"),
            },
        }
    }

    fn of_todo(trashed: &TrashedTodo) -> Self {
        let todo = trashed.todo();
        Self {
            revision: trashed.revision(),
            deleted_at: trashed.deleted_at(),
            content: TrashedContent::Todo {
                title: todo.title.clone(),
                due: todo.due.map(|due| due.to_string()),
                done: todo.completed_at.is_some(),
            },
        }
    }

    fn of_goal(trashed: &TrashedGoal) -> Self {
        let goal = trashed.goal();
        let done = goal
            .tasks()
            .iter()
            .filter(|task| task.completed_at().is_some());
        Self {
            revision: trashed.revision(),
            deleted_at: trashed.deleted_at(),
            content: TrashedContent::Goal {
                title: goal.details().title.clone(),
                end: goal.details().end.to_string(),
                done: done.count(),
                total: goal.tasks().len(),
            },
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum MemoErrorCode {
    InvalidInput,
    Conflict,
    DuplicateId,
    NotUtf8,
    OutsideRoot,
    Io,
    Internal,
}

#[derive(Debug, Serialize)]
struct MemoError {
    code: MemoErrorCode,
    message: String,
}

impl MemoError {
    fn new(code: MemoErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<StorageError> for MemoError {
    fn from(error: StorageError) -> Self {
        let code = match error.code {
            StorageErrorCode::Conflict => MemoErrorCode::Conflict,
            StorageErrorCode::NotUtf8 => MemoErrorCode::NotUtf8,
            StorageErrorCode::OutsideRoot => MemoErrorCode::OutsideRoot,
            StorageErrorCode::Io => MemoErrorCode::Io,
        };
        Self::new(code, error.message)
    }
}

fn non_empty(body: String) -> Result<String, MemoError> {
    if body.trim().is_empty() {
        return Err(MemoError::new(
            MemoErrorCode::InvalidInput,
            "the memo is empty",
        ));
    }
    Ok(body)
}

/// A command argument that the command itself unwraps. Tauri would answer an unreadable one with a
/// plain string, and the UI expects a typed error.
pub(crate) struct Arg<T>(pub(crate) Result<T, BadArgument>);

pub(crate) struct BadArgument(pub(crate) String);

impl From<BadArgument> for MemoError {
    fn from(error: BadArgument) -> Self {
        Self::new(MemoErrorCode::InvalidInput, error.0)
    }
}

impl<'de, T: Deserialize<'de>, R: Runtime> CommandArg<'de, R> for Arg<T> {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(Self(
            T::deserialize(command).map_err(|error| BadArgument(error.to_string())),
        ))
    }
}

/// File access blocks, so it runs on a thread that is neither the main one nor an async worker.
async fn with_store<T: Send + 'static>(
    store: &MemoStore,
    call: impl FnOnce(&MemoStore) -> Result<T, MemoError> + Send + 'static,
) -> Result<T, MemoError> {
    let store = store.clone();
    spawn_blocking(move || call(&store))
        .await
        .unwrap_or_else(|error| Err(MemoError::new(MemoErrorCode::Internal, error.to_string())))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        Manager, WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;

    fn window() -> WebviewWindow<MockRuntime> {
        let app = register(mock_builder())
            .build(mock_context(noop_assets()))
            .unwrap();
        WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap()
    }

    /// Sends a command the way the UI does, and returns the JSON the UI receives.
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

    fn memo_window(root: &Path) -> WebviewWindow<MockRuntime> {
        let window = window();
        window.manage(MemoStore::new(root));
        window.manage(TodoStore::new(root));
        window.manage(GoalStore::new(root));
        window.manage::<MoveToTrash>(|path| {
            let trash = path.ancestors().nth(2).unwrap().join("system-trash");
            fs::create_dir_all(&trash)?;
            fs::rename(path, trash.join(path.file_name().unwrap()))
        });
        window
    }

    fn write_memo(root: &Path, name: &str, content: &[u8]) {
        fs::create_dir_all(root.join("memos")).unwrap();
        fs::write(root.join("memos").join(name), content).unwrap();
    }

    fn read_memo(root: &Path, name: &str) -> String {
        fs::read_to_string(root.join("memos").join(name)).unwrap()
    }

    fn list(window: &WebviewWindow<MockRuntime>) -> Value {
        invoke(window, "list_memos", json!({})).unwrap()
    }

    fn save(window: &WebviewWindow<MockRuntime>, memo: &Value, body: &str) -> Result<Value, Value> {
        let args = json!({ "id": memo["id"], "revision": memo["revision"], "body": body });
        invoke(window, "save_memo", args)
    }

    #[test]
    fn memos_are_created_saved_and_listed_newest_first() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        assert_eq!(list(&window), json!({ "memos": [], "unreadable": 0 }));
        write_memo(
            root.path(),
            "old.md",
            b"---\nid: old\nupdated: 2020-01-01T00:00:00Z\n---\nold",
        );

        let created = invoke(&window, "create_memo", json!({ "body": "new" })).unwrap();
        let listed = list(&window);
        assert_eq!(listed["memos"][0], created);
        assert_eq!(listed["memos"][1]["id"], "old");

        let saved = save(&window, &listed["memos"][1], "edited").unwrap();
        assert_eq!(saved["body"], "edited");
        assert_eq!(list(&window)["memos"][0], saved);
        assert!(read_memo(root.path(), "old.md").ends_with("---\nedited"));
    }

    #[test]
    fn a_memo_is_made_in_a_folder_moved_and_renamed() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        let call = |command: &str, memo: &Value, more: Value| {
            let mut args = json!({ "id": memo["id"], "revision": memo["revision"] });
            args.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            invoke(&window, command, args)
        };
        let args = json!({ "body": "# 치과", "folder": "일" });
        let memo = invoke(&window, "create_memo", args).unwrap();
        assert_eq!(
            [&memo["folder"], &memo["name"], &memo["isNamedByTitle"]],
            [&json!("일"), &json!("치과"), &json!(true)]
        );

        let saved = save(&window, &memo, "# 병원").unwrap();
        let more = json!({ "old": "치과", "isLinked": true });
        let followed = call("follow_title", &saved, more).unwrap();
        assert_eq!(followed["name"], "병원");
        assert_eq!(followed["aliases"], json!(["치과"]));

        let moved = call("move_memo", &followed, json!({ "folder": "" })).unwrap();
        assert_eq!(moved["folder"], "");
        assert_eq!(list(&window)["memos"], json!([moved]));
        let error = call("name_by_title", &followed, json!({})).unwrap_err();
        assert_eq!(error["code"], "conflict");
        assert_eq!(call("name_by_title", &moved, json!({})).unwrap(), moved);
    }

    #[test]
    fn a_memo_is_pinned_and_gets_another_title() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        write_memo(
            root.path(),
            "a.md",
            b"---\nid: a\ntitle: AI\nupdated: 2020-01-01T00:00:00Z\n---\nbody",
        );
        let memo = list(&window)["memos"][0].clone();
        let args = json!({ "id": "a", "revision": memo["revision"], "pinned": true });
        let pinned = invoke(&window, "set_memo_pinned", args.clone()).unwrap();
        assert_eq!(pinned["isPinned"], true);
        assert_eq!(pinned["updatedAt"], memo["updatedAt"]);
        let error = invoke(&window, "set_memo_pinned", args).unwrap_err();
        assert_eq!(error["code"], "conflict");

        let args = json!({ "id": "a", "revision": pinned["revision"], "title": " mine " });
        let titled = invoke(&window, "set_memo_title", args).unwrap();
        assert_eq!(titled["title"], "mine");
        assert_eq!(list(&window)["memos"], json!([titled]));
    }

    #[test]
    fn saving_from_an_old_version_is_a_conflict() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        write_memo(root.path(), "a.md", b"---\nid: a\n---\nmine");
        let started = list(&window)["memos"][0].clone();
        // Changed elsewhere, then listed again before the user saves.
        write_memo(root.path(), "a.md", b"---\nid: a\n---\ntheirs");
        list(&window);

        let error = save(&window, &started, "mine, edited").unwrap_err();

        assert_eq!(error["code"], "conflict");
        assert_eq!(read_memo(root.path(), "a.md"), "---\nid: a\n---\ntheirs");
        fs::remove_file(root.path().join("memos/a.md")).unwrap();
        let error = save(&window, &started, "mine, edited").unwrap_err();
        assert_eq!(error["code"], "conflict");
        assert_eq!(list(&window)["memos"], json!([]));
    }

    #[test]
    fn a_deleted_memo_goes_to_the_trash_and_can_be_restored_once() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        // Files that share an id are told apart by their revision.
        write_memo(root.path(), "a.md", b"---\nid: same\n---\nbody");
        write_memo(root.path(), "b.md", b"---\nid: same\n---\nbody");
        let before = list(&window);
        let revision = before["memos"][0]["revision"].clone();

        let args = json!({ "id": "same", "revision": revision });
        let trashed = invoke(&window, "delete_memo", args.clone()).unwrap();
        let left = list(&window);
        assert_eq!(left["memos"].as_array().unwrap().len(), 1);
        assert_eq!(left["memos"][0]["duplicateId"], false);
        assert_ne!(left["memos"][0]["revision"], revision);
        assert_eq!(fs::read_dir(root.path().join("trash")).unwrap().count(), 1);

        let again = invoke(&window, "delete_memo", args).unwrap_err();
        assert_eq!(again["code"], "conflict");
        // After a restart too.
        let window = memo_window(root.path());
        let restore = || invoke(&window, "restore_memo", json!({ "revision": trashed }));
        assert_eq!(restore().unwrap(), revision);
        assert_eq!(list(&window), before);
        assert_eq!(restore().unwrap_err()["code"], "conflict");
    }

    #[test]
    fn the_trash_lists_memos_and_todos_newest_first_and_one_memo_can_be_discarded() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        let trash = root.path().join("trash");
        let list_trash = || invoke(&window, "list_trash", json!({})).unwrap();
        assert_eq!(
            list_trash(),
            json!({ "items": [], "unreadable": 0, "discardIsFinal": false })
        );
        fs::create_dir(&trash).unwrap();
        for (name, content) in [
            ("20260310T000000000Z-old.md", b"old\r\ntext".as_slice()),
            ("20261222T121226123Z-new.md", b"---\ntitle: New\n---\nnew"),
            ("moved by hand.md", b"by hand"),
            (
                "20260601T000000000Z-0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90.json",
                br#"{"id":"0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90","title":"Todo","createdAt":"2026-03-10T00:00:00Z","due":"2026-03-11"}"#,
            ),
            ("bad.md", &[0xff, 0xfe]),
            ("bad.json", b"{"),
            (".hidden.json", b"{}"),
            ("notes.txt", b"text"),
        ] {
            fs::write(trash.join(name), content).unwrap();
        }

        let listed = list_trash();
        assert_eq!(listed["unreadable"], 4);
        let mut items = listed["items"].as_array().unwrap().clone();
        let revisions: Vec<_> = items
            .iter_mut()
            .map(|item| item.as_object_mut().unwrap().remove("revision").unwrap())
            .collect();
        assert_eq!(
            items,
            [
                json!({ "kind": "memo", "title": "New", "body": "new", "deletedAt": "2026-12-22T12:12:26.123Z" }),
                json!({ "kind": "todo", "title": "Todo", "due": "2026-03-11", "done": false, "deletedAt": "2026-06-01T00:00:00Z" }),
                json!({ "kind": "memo", "title": null, "body": "old\ntext", "deletedAt": "2026-03-10T00:00:00Z" }),
                json!({ "kind": "memo", "title": null, "body": "by hand", "deletedAt": null }),
            ]
        );

        let discard = || invoke(&window, "discard_memo", json!({ "revision": revisions[2] }));
        discard().unwrap();
        assert_eq!(list_trash()["items"].as_array().unwrap().len(), 3);
        let discarded = root.path().join("system-trash/20260310T000000000Z-old.md");
        assert_eq!(fs::read(discarded).unwrap(), b"old\r\ntext");
        assert_eq!(discard().unwrap_err()["code"], "conflict");
    }

    #[test]
    fn files_that_share_an_id_are_marked_and_never_saved_to() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        let content = b"---\nid: same\n---\nbody";
        write_memo(root.path(), "a.md", content);
        let only = list(&window)["memos"][0].clone();
        write_memo(root.path(), "b.md", content);

        let listed = list(&window);
        assert_eq!(listed["memos"][0]["duplicateId"], true);
        assert_eq!(listed["memos"][1]["duplicateId"], true);
        assert_ne!(
            listed["memos"][0]["revision"],
            listed["memos"][1]["revision"]
        );
        let error = save(&window, &only, "edited").unwrap_err();
        assert_eq!(error["code"], "duplicateId");
        for name in ["a.md", "b.md"] {
            assert_eq!(read_memo(root.path(), name).as_bytes(), content);
        }
    }

    #[test]
    fn windows_line_endings_are_hidden_from_the_ui_and_kept_in_the_file() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        write_memo(root.path(), "w.md", b"---\r\nid: w\r\n---\r\none\r\ntwo");
        let memo = list(&window)["memos"][0].clone();
        assert_eq!(memo["body"], "one\ntwo");

        save(&window, &memo, "one\nthree").unwrap();

        assert!(read_memo(root.path(), "w.md").ends_with("---\r\none\r\nthree"));
    }

    #[test]
    fn a_mixed_file_is_saved_with_the_line_ending_most_of_it_has() {
        let cases: [(&[u8], &str); 3] = [
            (b"---\nid: m\n---\na\r\nb\nc\nd", "a\nb\nc\nd"),
            (b"---\nid: m\n---\na\r\nb\nc", "a\nb\nc"),
            (b"---\nid: m\n---\na\r\nb\r\nc\nd", "a\r\nb\r\nc\r\nd"),
        ];
        for (content, expected) in cases {
            let root = tempfile::tempdir().unwrap();
            let window = memo_window(root.path());
            write_memo(root.path(), "m.md", content);
            let memo = list(&window)["memos"][0].clone();

            save(&window, &memo, memo["body"].as_str().unwrap()).unwrap();

            let saved = read_memo(root.path(), "m.md");
            let body = saved.split_once("\n---\n").unwrap().1;
            assert_eq!(body, expected);
        }
    }

    #[test]
    fn timestamps_that_the_ui_cannot_read_are_not_sent() {
        let cases = [
            ("2016-12-31T23:59:60Z", Some("2016-12-31T23:59:59Z")),
            ("+12345-01-01T00:00:00Z", None),
        ];
        for (written, sent) in cases {
            let root = tempfile::tempdir().unwrap();
            let window = memo_window(root.path());
            let content = format!("---\nid: t\ncreated: {written}\nupdated: {written}\n---\nbody");
            write_memo(root.path(), "t.md", content.as_bytes());

            let memo = list(&window)["memos"][0].clone();

            let updated = memo["updatedAt"].as_str().unwrap();
            match sent {
                Some(sent) => assert_eq!(updated, sent),
                // The time of the file instead.
                None => assert!(updated.starts_with("20"), "{updated}"),
            }
            save(&window, &memo, "edited").unwrap();
            let saved = read_memo(root.path(), "t.md");
            assert!(saved.contains(&format!("created: {written}\n")), "{saved}");
            assert!(!saved.contains(&format!("updated: {written}")), "{saved}");
        }
    }

    #[test]
    fn unreadable_memo_files_are_counted() {
        let root = tempfile::tempdir().unwrap();
        write_memo(root.path(), "bad.md", &[0xff, 0xfe]);
        write_memo(root.path(), "good.md", b"good");

        let listed = list(&memo_window(root.path()));

        assert_eq!(listed["unreadable"], 1);
        assert_eq!(listed["memos"][0]["body"], "good");
    }

    #[test]
    fn empty_and_unreadable_memo_arguments_are_invalid_input() {
        let root = tempfile::tempdir().unwrap();
        let window = memo_window(root.path());
        let cases = [
            ("create_memo", json!({ "body": " \n " })),
            ("create_memo", json!({})),
            ("create_memo", json!({ "body": 1 })),
            (
                "save_memo",
                json!({ "id": "a", "revision": "r", "body": "" }),
            ),
            ("save_memo", json!({ "id": "a", "body": "text" })),
            (
                "save_memo",
                json!({ "id": null, "revision": "r", "body": "text" }),
            ),
        ];
        for (command, args) in cases {
            let error = invoke(&window, command, args.clone()).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{command} {args}: {error}");
            assert!(error["message"].is_string(), "{command} {args}: {error}");
        }
        assert!(!root.path().join("memos").exists());
    }
}
