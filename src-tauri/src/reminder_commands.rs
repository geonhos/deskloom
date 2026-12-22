//! The commands for Apple's reminders on the today screen. They need a managed [`Clock`]. Todos have
//! their own commands, so that slow or failing reminders do not hold them back.

use std::sync::Arc;

use deskloom_core::calendar::{CalendarError, Reminder};
use deskloom_core::reminders::{TodayList, TodayReminders};
use tauri::State;

use crate::commands::{blocking, Arg, Provider};
use crate::todo_commands::Clock;

#[tauri::command]
pub async fn list_today_reminders(
    provider: State<'_, Provider>,
    today: State<'_, Arc<TodayReminders>>,
    clock: State<'_, Clock>,
) -> Result<TodayList, CalendarError> {
    let (today, now) = (today.inner().clone(), clock());
    blocking(&provider, move |provider| today.list(provider, now)).await
}

/// Completes a reminder because the user checked it. The AI must never get this command. `reminder`
/// is the version on screen.
#[tauri::command]
pub async fn complete_reminder(
    provider: State<'_, Provider>,
    today: State<'_, Arc<TodayReminders>>,
    clock: State<'_, Clock>,
    reminder: Arg<Reminder>,
) -> Result<(), CalendarError> {
    let (reminder, today, now) = (reminder.0?, today.inner().clone(), clock());
    blocking(&provider, move |provider| {
        today.complete(provider, reminder, now)
    })
    .await
}

/// Takes back a completion because the user unchecked it. The AI must never get this command.
#[tauri::command]
pub async fn uncomplete_reminder(
    provider: State<'_, Provider>,
    today: State<'_, Arc<TodayReminders>>,
    reminder: Arg<Reminder>,
) -> Result<(), CalendarError> {
    let (reminder, today) = (reminder.0?, today.inner().clone());
    blocking(&provider, move |provider| {
        today.uncomplete(provider, &reminder)
    })
    .await
}

/// Deletes a reminder because the user confirmed it. The AI must never get this command. `reminder`
/// and `done` are as on screen.
#[tauri::command]
pub async fn delete_reminder(
    provider: State<'_, Provider>,
    today: State<'_, Arc<TodayReminders>>,
    reminder: Arg<Reminder>,
    done: Arg<bool>,
) -> Result<(), CalendarError> {
    let (reminder, done, today) = (reminder.0?, done.0?, today.inner().clone());
    blocking(&provider, move |provider| {
        today.delete(provider, &reminder, done)
    })
    .await
}

#[cfg(test)]
mod tests {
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

    fn window(reminders: AccessStatus) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::NotDetermined,
            reminders,
        };
        let calendar = Arc::new(FakeCalendar::new(access, vec![]));
        let app = crate::commands::register(mock_builder(), calendar)
            .build(mock_context(noop_assets()))
            .unwrap();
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

    #[test]
    fn a_listed_reminder_is_checked_unchecked_and_deleted_by_sending_it_back() {
        let window = window(AccessStatus::FullAccess);
        let due = json!({ "kind": "dateTime", "at": "2026-03-10T00:00:00Z", "timeZone": null });
        invoke(
            &window,
            "add_reminder",
            json!({ "title": "우유", "due": due }),
        )
        .unwrap();
        let list = || invoke(&window, "list_today_reminders", json!({})).unwrap();
        let item = |done| {
            json!({
                "id": "fake-1", "externalId": "fake-1", "title": "우유", "listName": "미리 알림",
                "due": due, "isRecurring": false,
                "day": "2026-03-10", "done": done, "overdue": false, "later": false,
            })
        };
        let listed = |done| json!({ "access": "fullAccess", "reminders": [item(done)] });
        let set = |command, done| invoke(&window, command, json!({ "reminder": item(done) }));

        assert_eq!(list(), listed(false));
        assert_eq!(set("complete_reminder", false), Ok(Value::Null));
        assert_eq!(list(), listed(true));
        let again = set("complete_reminder", false).unwrap_err();
        assert_eq!(again["code"], "conflict");
        assert_eq!(set("uncomplete_reminder", true), Ok(Value::Null));
        assert_eq!(list(), listed(false));

        let delete = |done| {
            let args = json!({ "reminder": item(false), "done": done });
            invoke(&window, "delete_reminder", args)
        };
        assert_eq!(delete(true).unwrap_err()["code"], "conflict");
        assert_eq!(delete(false), Ok(Value::Null));
        assert_eq!(list()["reminders"], json!([]));
    }

    #[test]
    fn the_list_says_that_there_is_no_access_and_does_not_ask_for_it() {
        let window = window(AccessStatus::NotDetermined);
        for _ in 0..2 {
            assert_eq!(
                invoke(&window, "list_today_reminders", json!({})),
                Ok(json!({ "access": "notDetermined", "reminders": [] }))
            );
        }
    }

    #[test]
    fn an_unreadable_reminder_is_answered_with_a_typed_error() {
        let window = window(AccessStatus::FullAccess);
        for command in [
            "complete_reminder",
            "uncomplete_reminder",
            "delete_reminder",
        ] {
            let error = invoke(&window, command, json!({ "reminder": { "id": 1 } })).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{command}");
        }
    }
}
