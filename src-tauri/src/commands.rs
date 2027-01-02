use std::cmp::Reverse;
use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use deskloom_core::calendar::{
    Access, AccessKind, AccessStatus, CalendarError, CalendarProvider, Due, ErrorCode, Event,
    EventCalendar, EventChanges, EventDeletion, EventDetails, EventEdit, EventRange, EventSpan,
    EventTime, NewEvent, NewReminder, Reminder, ReminderList, Repeat, Repeats,
};
use deskloom_core::goal::{GoalStore, TrashedGoal};
use deskloom_core::memo::{Memo, MemoStore, TrashedMemo};
use deskloom_core::reminders::TodayReminders;
use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::todo::{TodoStore, TrashedTodo};
use serde::{Deserialize, Serialize};
use tauri::{
    async_runtime::spawn_blocking,
    ipc::{CommandArg, CommandItem, InvokeError},
    Builder, Runtime, State,
};

use crate::{
    exam_commands, goal_commands, reminder_commands, search_commands, suggestion_commands,
    sync_commands, tidy_commands, todo_commands, trash, voice_commands,
};

pub(crate) type Provider = Arc<dyn CalendarProvider>;

/// Moves a file to the system trash, or deletes it on a device that has none.
pub type MoveToTrash = fn(&Path) -> io::Result<()>;

/// The memo commands also need a managed [`MemoStore`], [`TodoStore`], [`GoalStore`] and
/// [`MoveToTrash`]. The caller adds the stores once it knows the folder.
pub fn register<R: Runtime>(builder: Builder<R>, provider: Provider) -> Builder<R> {
    builder
        .manage(provider)
        .manage(Arc::new(TodayReminders::default()))
        .invoke_handler(tauri::generate_handler![
            calendar_access,
            request_calendar_access,
            list_events,
            event_details,
            first_weekday,
            list_event_calendars,
            add_event,
            edit_event,
            delete_event,
            list_reminder_lists,
            add_reminder,
            reminder_commands::list_today_reminders,
            reminder_commands::complete_reminder,
            reminder_commands::uncomplete_reminder,
            reminder_commands::delete_reminder,
            list_memos,
            create_memo,
            save_memo,
            delete_memo,
            restore_memo,
            list_trash,
            discard_memo,
            tidy_commands::tidy_state,
            tidy_commands::tidy_memo,
            tidy_commands::undo_tidy,
            tidy_commands::set_excluded_from_ai,
            tidy_commands::set_ai_consent,
            tidy_commands::ai_state,
            suggestion_commands::list_suggestions,
            suggestion_commands::dismiss_suggestion,
            suggestion_commands::accept_event_suggestion,
            todo_commands::list_todos,
            todo_commands::add_todo,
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
            exam_commands::add_exam_event,
            search_commands::search_files,
            search_commands::search_calendar,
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
async fn calendar_access(provider: State<'_, Provider>) -> Result<Access, CalendarError> {
    blocking(&provider, |provider| provider.access()).await
}

#[tauri::command]
async fn request_calendar_access(
    provider: State<'_, Provider>,
    kind: Arg<AccessKind>,
) -> Result<AccessStatus, CalendarError> {
    let kind = kind.0?;
    blocking(&provider, move |provider| provider.request_access(kind)).await
}

#[tauri::command]
async fn list_events(
    provider: State<'_, Provider>,
    start: Arg<DateTime<Utc>>,
    end: Arg<DateTime<Utc>>,
) -> Result<Vec<Event>, CalendarError> {
    let range = EventRange::new(start.0?, end.0?)?;
    blocking(&provider, move |provider| provider.events(&range)).await
}

/// `event` is the version on screen.
#[tauri::command]
async fn event_details(
    provider: State<'_, Provider>,
    event: Arg<Event>,
) -> Result<EventDetails, CalendarError> {
    let event = event.0?;
    blocking(&provider, move |provider| provider.event_details(&event)).await
}

#[tauri::command]
async fn first_weekday(provider: State<'_, Provider>) -> Result<u8, CalendarError> {
    blocking(&provider, |provider| provider.first_weekday()).await
}

#[tauri::command]
async fn list_event_calendars(
    provider: State<'_, Provider>,
) -> Result<Vec<EventCalendar>, CalendarError> {
    blocking(&provider, |provider| provider.event_calendars()).await
}

/// Without `calendar_id`, the event goes to the default calendar.
#[expect(
    clippy::too_many_arguments,
    reason = "each is a field of the event that the UI sends"
)]
#[tauri::command]
async fn add_event(
    provider: State<'_, Provider>,
    title: Arg<String>,
    time: Arg<EventTime>,
    calendar_id: Arg<Option<String>>,
    location: Arg<Option<String>>,
    notes: Arg<Option<String>>,
    url: Arg<Option<String>>,
    repeats: Arg<Option<Repeats>>,
    alert: Arg<Option<i64>>,
) -> Result<Event, CalendarError> {
    let event = NewEvent::new(&title.0?, time.0?)?
        .in_calendar(calendar_id.0?)
        .with_location(location.0?)
        .with_notes(notes.0?)
        .with_url(url.0?)?
        .repeating(repeats.0?)?
        .with_alert(alert.0?);
    blocking(&provider, move |provider| provider.add_event(&event)).await
}

/// Changes an event because the user saved it. The AI must never get this command. `seen` is what
/// was on screen when the user began.
#[tauri::command]
async fn edit_event(
    provider: State<'_, Provider>,
    seen: Arg<EventDetails>,
    span: Arg<EventSpan>,
    changes: Arg<EventChanges>,
) -> Result<(), CalendarError> {
    let edit = EventEdit::new(seen.0?, span.0?, changes.0?)?;
    blocking(&provider, move |provider| provider.edit_event(&edit)).await
}

/// Deletes an event because the user confirmed it. The AI must never get this command. `seen` is
/// what is on screen.
#[tauri::command]
async fn delete_event(
    provider: State<'_, Provider>,
    seen: Arg<EventDetails>,
    span: Arg<EventSpan>,
) -> Result<(), CalendarError> {
    let deletion = EventDeletion::new(seen.0?, span.0?)?;
    blocking(&provider, move |provider| provider.delete_event(&deletion)).await
}

#[tauri::command]
async fn list_reminder_lists(
    provider: State<'_, Provider>,
) -> Result<Vec<ReminderList>, CalendarError> {
    blocking(&provider, |provider| provider.reminder_lists()).await
}

/// Without `list_id`, the reminder goes to the default list.
#[tauri::command]
async fn add_reminder(
    provider: State<'_, Provider>,
    title: Arg<String>,
    due: Arg<Option<Due>>,
    list_id: Arg<Option<String>>,
    repeats: Arg<Option<Repeat>>,
) -> Result<Reminder, CalendarError> {
    let reminder = NewReminder::new(&title.0?, due.0?)?
        .in_list(list_id.0?)
        .repeating(repeats.0?)?;
    blocking(&provider, move |provider| provider.add_reminder(&reminder)).await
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
) -> Result<MemoView, MemoError> {
    let body = non_empty(body.0?)?;
    with_store(&store, move |store| {
        Ok(MemoView::new(
            &store.create(&body, SystemTime::now().into())?,
            false,
        ))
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
        let mut found = store.load()?.items;
        found.retain(|memo| memo.id() == id);
        if found.len() > 1 {
            let message = "several files have this id";
            return Err(MemoError::new(MemoErrorCode::DuplicateId, message));
        }
        let Some(mut memo) = found.pop().filter(|memo| memo.revision() == revision) else {
            let message = "the memo changed or disappeared since it was read";
            return Err(MemoError::new(MemoErrorCode::Conflict, message));
        };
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

/// What the UI knows about a memo. It has no path: the UI addresses memos by id.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoView {
    id: String,
    revision: String,
    title: Option<String>,
    body: String,
    updated_at: DateTime<Utc>,
    duplicate_id: bool,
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

impl From<BadArgument> for CalendarError {
    fn from(error: BadArgument) -> Self {
        Self::new(ErrorCode::InvalidInput, error.0)
    }
}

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

/// Provider calls block, so they run on a thread that is neither the main one nor an async worker.
pub(crate) async fn blocking<T: Send + 'static>(
    provider: &Provider,
    call: impl FnOnce(&dyn CalendarProvider) -> Result<T, CalendarError> + Send + 'static,
) -> Result<T, CalendarError> {
    let provider = provider.clone();
    spawn_blocking(move || call(provider.as_ref()))
        .await
        .unwrap_or_else(|error| Err(CalendarError::new(ErrorCode::Internal, error.to_string())))
}

/// File access blocks too.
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

    use deskloom_core::fake::FakeCalendar;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        Manager, WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;
    use crate::todo_commands::Clock;

    fn window(events: Vec<Event>) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::FullAccess,
            reminders: AccessStatus::NotDetermined,
        };
        window_on(Arc::new(FakeCalendar::new(access, events)))
    }

    fn window_on(calendar: Arc<FakeCalendar>) -> WebviewWindow<MockRuntime> {
        let app = register(mock_builder(), calendar)
            .build(mock_context(noop_assets()))
            .unwrap();
        app.manage::<Clock>(|| "2026-03-10T09:00:00+09:00".parse().unwrap());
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

    #[test]
    fn a_reminder_can_be_added_after_access_is_requested() {
        let window = window(vec![]);
        let add = |due| {
            invoke(
                &window,
                "add_reminder",
                json!({ "title": " 우유 ", "due": due }),
            )
        };
        let due =
            json!({ "kind": "dateTime", "at": "2026-03-10T00:00:00Z", "timeZone": "Asia/Seoul" });

        assert_eq!(add(due.clone()).unwrap_err()["code"], "notAuthorized");
        assert_eq!(
            invoke(
                &window,
                "request_calendar_access",
                json!({ "kind": "reminders" })
            ),
            Ok(json!("fullAccess"))
        );
        add(due.clone()).unwrap();
        assert_eq!(
            invoke(&window, "list_today_reminders", json!({})).unwrap()["reminders"],
            json!([{
                "id": "fake-1", "externalId": "fake-1", "title": "우유", "listName": "미리 알림",
                "due": due, "isRecurring": false,
                "day": "2026-03-10", "done": false, "overdue": false, "later": false,
            }])
        );
    }

    #[test]
    fn a_reminder_goes_to_the_chosen_list_and_not_elsewhere_if_that_is_gone() {
        let window = window(vec![]);
        let access = json!({ "kind": "reminders" });
        invoke(&window, "request_calendar_access", access).unwrap();
        assert_eq!(
            invoke(&window, "list_reminder_lists", json!({})),
            Ok(json!([
                { "id": "list-1", "name": "미리 알림", "account": "iCloud", "isDefault": true },
                { "id": "list-2", "name": "회사", "account": "iCloud", "isDefault": false },
            ]))
        );
        let add = |list_id: &str| {
            let args = json!({ "title": "우유", "due": null, "listId": list_id });
            invoke(&window, "add_reminder", args)
        };

        assert_eq!(add("list-2").unwrap()["listName"], "회사");
        assert_eq!(add("gone").unwrap_err()["code"], "noReminderList");
        let all = invoke(&window, "list_today_reminders", json!({})).unwrap();
        assert_eq!(all["reminders"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_reminder_can_be_added_as_a_recurring_one() {
        let window = window(vec![]);
        let access = json!({ "kind": "reminders" });
        invoke(&window, "request_calendar_access", access).unwrap();
        let due = json!({ "kind": "date", "date": "2026-03-10" });
        let args = json!({ "title": "물", "due": due, "repeats": "daily" });

        let added = invoke(&window, "add_reminder", args).unwrap();

        assert_eq!(added["isRecurring"], true);
    }

    #[test]
    fn an_event_is_added_to_the_chosen_calendar_and_not_elsewhere_if_that_is_gone() {
        let window = window(vec![]);
        let time = json!({ "kind": "allDay", "firstDay": "2026-03-10", "lastDay": "2026-03-12" });
        let add = |calendar_id: Value| {
            let args = json!({ "title": " 휴가 ", "time": time, "calendarId": calendar_id });
            invoke(&window, "add_event", args)
        };
        let list = || {
            let range = json!({ "start": "2026-03-12T00:00:00Z", "end": "2026-03-19T00:00:00Z" });
            invoke(&window, "list_events", range).unwrap()
        };
        assert_eq!(
            invoke(&window, "list_event_calendars", json!({})),
            Ok(json!([
                { "id": "calendar-1", "name": "개인", "account": "iCloud", "isDefault": true },
                { "id": "calendar-2", "name": "업무", "account": "iCloud", "isDefault": false },
            ]))
        );

        assert_eq!(add(json!("gone")).unwrap_err()["code"], "noCalendar");
        assert_eq!(list(), json!([]));
        let added = add(Value::Null).unwrap();

        assert_eq!(
            added,
            json!({
                "id": "fake-event-1", "externalId": "fake-event-1", "title": "휴가", "calendarName": "개인", "time": time,
                "occurrenceDate": "2026-03-10", "isDetached": false, "isRecurring": false
            })
        );
        assert_eq!(list(), json!([added]));
        assert_eq!(add(json!("calendar-2")).unwrap()["calendarName"], "업무");
    }

    #[test]
    fn repeats_and_an_alert_are_added_changed_and_taken_away() {
        let window = window_with(json!([]));
        let time = json!({ "kind": "allDay", "firstDay": "2026-03-10", "lastDay": "2026-03-10" });
        let args = json!({
            "title": "운동", "time": time, "repeats": { "every": "weekly", "until": "2026-06-30" }, "alert": -600
        });
        invoke(&window, "add_event", args).unwrap();
        let details = || {
            let event = march(&window)[0].clone();
            invoke(&window, "event_details", json!({ "event": event })).unwrap()
        };
        let edit = |span: &str, changes: Value| {
            let args = json!({ "seen": details(), "span": span, "changes": changes });
            invoke(&window, "edit_event", args)
        };
        let added = details();
        assert_eq!(added["event"]["isRecurring"], true);
        assert_eq!(added["recurrence"]["every"], "weekly");
        assert_eq!(added["recurrence"]["until"], "2026-06-30");
        assert_eq!(
            added["alerts"],
            json!([{ "kind": "offset", "seconds": -600 }])
        );

        let title = json!({ "title": "달리기" });
        assert_eq!(edit("future", title), Ok(Value::Null));
        let mut expected = added.clone();
        expected["event"]["title"] = json!("달리기");
        assert_eq!(details(), expected);

        let error = edit("this", json!({ "repeats": { "to": null } })).unwrap_err();
        assert_eq!(error["code"], "invalidInput");
        let changes = json!({ "repeats": { "to": null }, "alert": { "to": null } });
        assert_eq!(edit("future", changes), Ok(Value::Null));
        assert_eq!(details()["recurrence"], Value::Null);
        assert_eq!(details()["alerts"], json!([]));

        let changes = json!({ "repeats": { "to": { "every": "daily", "until": null } } });
        assert_eq!(edit("this", changes), Ok(Value::Null));
        assert_eq!(details()["recurrence"]["every"], "daily");
    }

    /// Every day at 09:00 in UTC, from 10 to 12 March.
    fn daily() -> Value {
        let occurrence = |day: u32| {
            let start = format!("2026-03-{day}T09:00:00Z");
            let time = json!({
                "kind": "timed", "start": start, "end": format!("2026-03-{day}T10:00:00Z"), "timeZone": "Asia/Seoul"
            });
            let event = json!({
                "id": "s", "externalId": "s", "title": "운동", "calendarName": "개인", "time": time,
                "occurrenceDate": start, "isDetached": false, "isRecurring": true
            });
            let rule = json!({
                "every": "daily", "interval": 1, "weekdays": [], "monthDays": [], "months": [],
                "hasMore": false, "until": null, "count": null
            });
            json!({
                "event": event, "calendarId": "calendar-1", "location": null, "notes": "물 챙기기", "link": null,
                "recurrence": rule, "alerts": [], "readOnly": null
            })
        };
        json!([occurrence(10), occurrence(11), occurrence(12)])
    }

    fn window_with(details: Value) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::FullAccess,
            reminders: AccessStatus::NotDetermined,
        };
        let calendar = FakeCalendar::new(access, vec![]);
        calendar.set_details(serde_json::from_value(details).unwrap());
        window_on(Arc::new(calendar))
    }

    fn march(window: &WebviewWindow<MockRuntime>) -> Vec<Value> {
        let range = json!({ "start": "2026-03-01T00:00:00Z", "end": "2026-04-01T00:00:00Z" });
        let events = invoke(window, "list_events", range).unwrap();
        events.as_array().unwrap().clone()
    }

    #[test]
    fn an_event_on_screen_is_changed_and_deleted_by_sending_it_back() {
        let window = window_with(daily());
        let event = march(&window)[1].clone();
        let details = || invoke(&window, "event_details", json!({ "event": event })).unwrap();
        let seen = details();
        assert_eq!(seen, daily()[1]);
        let edit = |seen: &Value, span: &str, changes: Value| {
            let args = json!({ "seen": seen, "span": span, "changes": changes });
            invoke(&window, "edit_event", args)
        };
        let titles = || -> Vec<Value> {
            let events = march(&window);
            events.iter().map(|event| event["title"].clone()).collect()
        };

        let changes = json!({ "title": " 달리기 ", "location": "공원", "notes": "" });
        assert_eq!(edit(&seen, "this", changes), Ok(Value::Null));
        assert_eq!(titles(), ["운동", "달리기", "운동"]);
        let changed = details();
        assert_eq!(changed["location"], "공원");
        assert_eq!(changed["notes"], Value::Null);

        // What is on another screen is old now.
        let title = json!({ "title": "수영" });
        let error = edit(&seen, "this", title.clone()).unwrap_err();
        assert_eq!(error["code"], "conflict");
        let old = json!({ "seen": seen, "span": "this" });
        let error = invoke(&window, "delete_event", old).unwrap_err();
        assert_eq!(error["code"], "conflict");
        assert_eq!(titles(), ["운동", "달리기", "운동"]);

        assert_eq!(edit(&changed, "future", title), Ok(Value::Null));
        assert_eq!(titles(), ["운동", "수영", "수영"]);
        let delete = json!({ "seen": details(), "span": "future" });
        assert_eq!(invoke(&window, "delete_event", delete), Ok(Value::Null));
        assert_eq!(titles(), ["운동"]);
    }

    #[test]
    fn a_read_only_event_and_a_wrong_change_are_refused() {
        let mut details = daily();
        details[0]["readOnly"] = json!("attendees");
        let window = window_with(details.clone());
        let title = json!({ "title": "수영" });
        let cases = [
            (&details[0], "this", title.clone(), "readOnly"),
            (&details[1], "this", json!({ "title": " " }), "invalidInput"),
            (&details[1], "all", title, "invalidInput"),
            (
                &details[1],
                "future",
                json!({ "calendarId": "gone" }),
                "noCalendar",
            ),
        ];
        for (seen, span, changes, code) in cases {
            let args = json!({ "seen": seen, "span": span, "changes": changes });
            let error = invoke(&window, "edit_event", args.clone()).unwrap_err();
            assert_eq!(error["code"], code, "{args}");
        }
        // The occurrence before one with attendees.
        details[0]["readOnly"] = Value::Null;
        details[1]["readOnly"] = json!("attendees");
        let later = window_with(details.clone());
        let title = json!({ "title": "수영" });
        let args = json!({ "seen": details[0], "span": "future", "changes": title });
        let error = invoke(&later, "edit_event", args).unwrap_err();
        assert_eq!(error["code"], "attendees");
        let args = json!({ "seen": details[0], "span": "future" });
        let error = invoke(&later, "delete_event", args).unwrap_err();
        assert_eq!(error["code"], "attendees");
        assert_eq!(march(&later).len(), 3);
        details[0]["readOnly"] = json!("attendees");
        let args = json!({ "seen": details[0], "span": "future" });
        let error = invoke(&window, "delete_event", args).unwrap_err();
        assert_eq!(error["code"], "readOnly");
        assert!(march(&window).iter().all(|event| event["title"] == "운동"));
        assert_eq!(march(&window).len(), 3);
    }

    #[test]
    fn an_event_with_a_wrong_order_or_address_is_not_added() {
        let window = window(vec![]);
        let timed = |start: &str, end: &str| json!({ "kind": "timed", "start": start, "end": end, "timeZone": "Asia/Seoul" });
        let (start, end) = ("2026-03-10T14:00:00Z", "2026-03-10T15:00:00Z");
        let cases = [
            json!({ "title": "회의", "time": timed(start, start) }),
            json!({ "title": "회의", "time": timed(end, start) }),
            json!({ "title": "회의", "time": { "kind": "allDay", "firstDay": "2026-03-10", "lastDay": "2026-03-09" } }),
            json!({ "title": " ", "time": timed(start, end) }),
            json!({ "title": "회의", "time": timed(start, end), "url": "file:///tmp" }),
            json!({ "title": "회의", "time": timed(start, end), "repeats": { "every": "hourly" } }),
            json!({ "title": "회의", "time": timed(start, end), "repeats": { "every": "daily", "until": "+10000-01-01" } }),
            json!({ "title": "회의" }),
        ];
        for args in cases {
            let error = invoke(&window, "add_event", args.clone()).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{args}: {error}");
        }
        let range = json!({ "start": "2026-03-01T00:00:00Z", "end": "2026-04-01T00:00:00Z" });
        assert_eq!(invoke(&window, "list_events", range), Ok(json!([])));
    }

    #[test]
    fn unreadable_arguments_are_answered_with_a_typed_error() {
        let window = window(vec![]);
        let cases = [
            ("request_calendar_access", json!({ "kind": "contacts" })),
            ("request_calendar_access", json!({})),
            (
                "list_events",
                json!({ "start": "어제", "end": "2026-03-20T00:00:00Z" }),
            ),
            ("list_events", json!({ "start": "2026-03-13T00:00:00Z" })),
            ("add_reminder", json!({ "title": 1, "due": null })),
            (
                "add_reminder",
                json!({ "title": "물", "due": null, "repeats": "daily" }),
            ),
            (
                "add_reminder",
                json!({ "title": "물", "due": { "kind": "date", "date": "2026-03-10" }, "repeats": "often" }),
            ),
            (
                "add_reminder",
                json!({ "title": "우유", "due": { "kind": "date", "date": "2026-02-30" } }),
            ),
        ];
        for (command, args) in cases {
            let error = invoke(&window, command, args.clone()).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{command} {args}: {error}");
            assert!(error["message"].is_string(), "{command} {args}: {error}");
        }
    }

    #[test]
    fn events_are_listed_for_the_requested_range_and_one_is_opened_as_it_was_listed() {
        let event = json!({
            "id": "1", "externalId": "a", "title": "휴가", "calendarName": "개인",
            "time": { "kind": "allDay", "firstDay": "2026-03-10", "lastDay": "2026-03-12" },
            "occurrenceDate": "2026-03-10", "isDetached": false, "isRecurring": false
        });
        let window = window(vec![serde_json::from_value(event.clone()).unwrap()]);
        let list = |start: &str, end: &str| {
            invoke(
                &window,
                "list_events",
                json!({ "start": start, "end": end }),
            )
        };

        assert_eq!(
            list("2026-03-12T00:00:00.000Z", "2026-03-19T00:00:00.000Z"),
            Ok(json!([event]))
        );
        assert_eq!(
            list("2026-03-13T00:00:00.000Z", "2026-03-20T00:00:00.000Z"),
            Ok(json!([]))
        );
        assert_eq!(
            list("2026-03-20T00:00:00.000Z", "2026-03-13T00:00:00.000Z").unwrap_err()["code"],
            "invalidRange"
        );

        let details = invoke(&window, "event_details", json!({ "event": event })).unwrap();
        assert_eq!(details["event"], event);
        assert_eq!(details["calendarId"], "calendar-1");
        let mut moved = event.clone();
        moved["time"]["lastDay"] = json!("2026-03-13");
        let error = invoke(&window, "event_details", json!({ "event": moved })).unwrap_err();
        assert_eq!(error["code"], "conflict");
        assert_eq!(invoke(&window, "first_weekday", json!({})), Ok(json!(0)));
    }

    fn memo_window(root: &Path) -> WebviewWindow<MockRuntime> {
        let window = window(vec![]);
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
