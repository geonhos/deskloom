use std::sync::Arc;

use chrono::{DateTime, Utc};
use deskloom_core::calendar::{
    Access, AccessKind, AccessStatus, CalendarError, CalendarProvider, Due, ErrorCode, Event,
    EventRange, NewReminder, Reminder,
};
use serde::Deserialize;
use tauri::{
    async_runtime::spawn_blocking,
    ipc::{CommandArg, CommandItem, InvokeError},
    Builder, Runtime, State,
};

type Provider = Arc<dyn CalendarProvider>;

pub fn register<R: Runtime>(builder: Builder<R>, provider: Provider) -> Builder<R> {
    builder
        .manage(provider)
        .invoke_handler(tauri::generate_handler![
            calendar_access,
            request_calendar_access,
            list_events,
            list_reminders,
            add_reminder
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

#[tauri::command]
async fn list_reminders(provider: State<'_, Provider>) -> Result<Vec<Reminder>, CalendarError> {
    blocking(&provider, |provider| provider.incomplete_reminders()).await
}

#[tauri::command]
async fn add_reminder(
    provider: State<'_, Provider>,
    title: Arg<String>,
    due: Arg<Option<Due>>,
) -> Result<Reminder, CalendarError> {
    let reminder = NewReminder::new(&title.0?, due.0?)?;
    blocking(&provider, move |provider| provider.add_reminder(&reminder)).await
}

/// A command argument that the command itself unwraps. Tauri would answer an unreadable one with a
/// plain string, and the UI expects a [`CalendarError`].
struct Arg<T>(Result<T, CalendarError>);

impl<'de, T: Deserialize<'de>, R: Runtime> CommandArg<'de, R> for Arg<T> {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(Self(T::deserialize(command).map_err(|error| {
            CalendarError::new(ErrorCode::InvalidInput, error.to_string())
        })))
    }
}

/// Provider calls block, so they run on a thread that is neither the main one nor an async worker.
async fn blocking<T: Send + 'static>(
    provider: &Provider,
    call: impl FnOnce(&dyn CalendarProvider) -> Result<T, CalendarError> + Send + 'static,
) -> Result<T, CalendarError> {
    let provider = provider.clone();
    spawn_blocking(move || call(provider.as_ref()))
        .await
        .unwrap_or_else(|error| Err(CalendarError::new(ErrorCode::Internal, error.to_string())))
}

#[cfg(test)]
mod tests {
    use deskloom_core::fake::FakeCalendar;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;

    fn window(events: Vec<Event>) -> WebviewWindow<MockRuntime> {
        let access = Access {
            events: AccessStatus::FullAccess,
            reminders: AccessStatus::NotDetermined,
        };
        let app = register(mock_builder(), Arc::new(FakeCalendar::new(access, events)))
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
            invoke(&window, "list_reminders", json!({})),
            Ok(
                json!([{ "externalId": "fake-1", "title": "우유", "listName": "미리 알림", "due": due }])
            )
        );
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
    fn events_are_listed_for_the_requested_range_and_bad_ranges_are_rejected() {
        let event = json!({
            "externalId": "a", "title": "휴가", "calendarName": "개인",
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
    }
}
