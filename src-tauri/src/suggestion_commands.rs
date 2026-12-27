//! The commands for what a tidy suggests: events and goals. They need a managed [`Suggestions`],
//! [`Clock`] and [`Provider`]. Nothing goes to the calendar unless the user asks for it.

use std::path::Path;

use deskloom_core::calendar::{CalendarError, ErrorCode, Event, EventTime, NewEvent};
use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::suggestion::{Answer, Content, Suggestion, SuggestionStore};
use deskloom_core::tidy::TidyStore;
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, State};
use uuid::Uuid;

use crate::commands::{Arg, Provider};
use crate::exam_commands::{add_once, read, AddOutcome, TimeView};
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
    let (id, now) = (read(id)?, clock().to_utc());
    blocking(&suggestions, move |suggestions| {
        Ok(suggestions.store.answer(id, Answer::Dismissed, now)?)
    })
    .await
}

/// Puts a suggested event into the calendar like `add_exam_event`. `anyway` says that the user has
/// seen what is [`Accepted::PossiblyThere`] and wants the event all the same.
#[tauri::command]
pub async fn accept_event_suggestion(
    suggestions: State<'_, Suggestions>,
    provider: State<'_, Provider>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
    calendar_id: Arg<Option<String>>,
    anyway: Arg<bool>,
) -> Result<Accepted, SuggestionFailure> {
    let (id, calendar_id, anyway) = (read(id)?, read(calendar_id)?, read(anyway)?);
    let (provider, now) = (provider.inner().clone(), clock().to_utc());
    blocking(&suggestions, move |suggestions| {
        let conflict = || CalendarError::new(ErrorCode::Conflict, "dismissed or gone");
        let suggestion = suggestions.store.find(id)?.ok_or_else(conflict)?;
        match suggestion.answer() {
            // Another call was faster.
            Some(Answer::Accepted) => return Ok(Accepted::AlreadyThere),
            Some(Answer::Dismissed) => return Err(conflict().into()),
            None => {}
        }
        let Content::Event(event) = suggestion.content() else {
            return Err(CalendarError::new(ErrorCode::InvalidInput, "not an event").into());
        };
        let time = (suggestions.zone)().and_then(|zone| event.event_time(&zone));
        let time = time.ok_or_else(|| {
            let message = "the time zone of this device is unknown";
            CalendarError::new(ErrorCode::Internal, message)
        })?;
        let event = NewEvent::new(&event.title, time)?.in_calendar(calendar_id);
        let is_similar = |other: &Event| !anyway && starts_together(event.time(), &other.time);
        let outcome = add_once(provider.as_ref(), &event, is_similar)?;
        if !matches!(outcome, AddOutcome::PossiblyThere { .. }) {
            // If this fails, the next try finds the event in the calendar.
            suggestions.store.answer(id, Answer::Accepted, now)?;
        }
        Ok(outcome.into())
    })
    .await
}

/// The end is often only a guess, so it does not count.
fn starts_together(one: &EventTime, other: &EventTime) -> bool {
    match (one, other) {
        (EventTime::Timed { start, .. }, EventTime::Timed { start: other, .. }) => start == other,
        (
            EventTime::AllDay { first_day, .. },
            EventTime::AllDay {
                first_day: other, ..
            },
        ) => first_day == other,
        _ => false,
    }
}

#[derive(Clone)]
pub struct Suggestions {
    tidies: TidyStore,
    store: SuggestionStore,
    /// The IANA name of the device's time zone, which the times of a memo are in.
    zone: fn() -> Option<String>,
}

impl Suggestions {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self::with(root, || iana_time_zone::get_timezone().ok())
    }

    fn with(root: impl AsRef<Path>, zone: fn() -> Option<String>) -> Self {
        Self {
            tidies: TidyStore::new(&root),
            store: SuggestionStore::new(&root),
            zone,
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
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum Accepted {
    Added,
    /// An event has the same time and title, or the suggestion was accepted before.
    AlreadyThere,
    /// An event starts at the same time, but has this title or another end. Nothing was saved, and the
    /// suggestion stays.
    PossiblyThere {
        title: String,
    },
}

impl From<AddOutcome> for Accepted {
    fn from(outcome: AddOutcome) -> Self {
        match outcome {
            AddOutcome::Added => Self::Added,
            AddOutcome::AlreadyThere => Self::AlreadyThere,
            AddOutcome::PossiblyThere { title } => Self::PossiblyThere { title },
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum FailureCode {
    Calendar(ErrorCode),
    Storage(StorageErrorCode),
}

/// `message` is for developers. It never has a path or text of a memo.
#[derive(Debug, Serialize)]
pub struct SuggestionFailure {
    code: FailureCode,
    message: String,
}

impl From<CalendarError> for SuggestionFailure {
    fn from(error: CalendarError) -> Self {
        Self {
            code: FailureCode::Calendar(error.code),
            message: error.message,
        }
    }
}

impl From<StorageError> for SuggestionFailure {
    fn from(error: StorageError) -> Self {
        Self {
            code: FailureCode::Storage(error.code),
            message: storage_message(error.code).into(),
        }
    }
}

/// File access and the calendar block.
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
            Err(CalendarError::new(ErrorCode::Internal, message).into())
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;

    use deskloom_core::ai;
    use deskloom_core::calendar::{Access, AccessStatus};
    use deskloom_core::fake::FakeCalendar;
    use deskloom_core::memo::MemoStore;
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
        calendar: Arc<FakeCalendar>,
        memo_id: String,
    }

    impl App {
        /// After a tidy whose answer had these events and this goal.
        fn new(events: Value, goal: Value) -> Self {
            let clock = || "2026-03-10T09:00:00+09:00".parse().unwrap();
            Self::with(events, goal, || Some("Asia/Seoul".into()), clock)
        }

        fn with(events: Value, goal: Value, zone: fn() -> Option<String>, clock: Clock) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let now = "2026-03-10T00:00:00Z".parse().unwrap();
            let memo = MemoStore::new(folder.path()).create("a", now).unwrap();
            let answer = json!({ "title": "a", "events": events, "goal": goal });
            let result = ai::parse_answer(&answer, now.date_naive()).unwrap();
            let suggestions = Suggestions::with(folder.path(), zone);
            suggestions.tidies.apply(&result, &memo, now).unwrap();

            let access = Access {
                events: AccessStatus::FullAccess,
                reminders: AccessStatus::NotDetermined,
            };
            let calendar = Arc::new(FakeCalendar::new(access, vec![]));
            let app = crate::commands::register(mock_builder(), calendar.clone())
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
                calendar,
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

        fn accept(&self, id: &Value, anyway: bool) -> Result<Value, Value> {
            invoke(&self.window, "accept_event_suggestion", accept(id, anyway))
        }

        /// Something that the user entered.
        fn add(&self, title: &str, time: Value) {
            let args = json!({ "title": title, "time": time, "calendarId": null, "notes": null, "url": null });
            invoke(&self.window, "add_event", args).unwrap();
        }

        /// The title, the calendar and the time of what is in the calendar.
        fn events(&self) -> Vec<Value> {
            let year = json!({ "start": "2026-01-01T00:00:00Z", "end": "2027-01-01T00:00:00Z" });
            let events = invoke(&self.window, "list_events", year).unwrap();
            let events = events.as_array().unwrap().iter();
            events
                .map(|event| json!([event["title"], event["calendarName"], event["time"]]))
                .collect()
        }
    }

    fn accept(id: &Value, anyway: bool) -> Value {
        json!({ "id": id, "calendarId": "calendar-2", "anyway": anyway })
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

    fn timed(start: &str, end: &str) -> Value {
        json!({ "kind": "timed", "start": start, "end": end, "timeZone": "Asia/Seoul" })
    }

    fn outcome(outcome: &str) -> Result<Value, Value> {
        Ok(json!({ "outcome": outcome }))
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
            assert_eq!(app.accept(id, false).unwrap_err()["code"], "conflict");
        }
        assert_eq!(app.events(), [] as [Value; 0]);
    }

    #[test]
    fn an_event_is_listed_until_its_local_day_ends() {
        let listed = |clock| {
            let zone = || Some("Asia/Seoul".into());
            App::with(dentist(), json!(null), zone, clock).list().len()
        };
        assert_eq!(listed(|| "2026-03-13T23:59:00+09:00".parse().unwrap()), 1);
        // Still 13 March in UTC.
        assert_eq!(listed(|| "2026-03-14T00:00:00+09:00".parse().unwrap()), 0);
    }

    #[test]
    fn an_accepted_event_goes_to_the_chosen_calendar_at_its_local_time() {
        for (start, end, time) in [
            // Without an end it lasts for an hour.
            (
                json!("2026-03-13T15:00"),
                json!(null),
                timed("2026-03-13T06:00:00Z", "2026-03-13T07:00:00Z"),
            ),
            (
                json!("2026-03-13T22:00"),
                json!("2026-03-14T02:00"),
                timed("2026-03-13T13:00:00Z", "2026-03-13T17:00:00Z"),
            ),
            (
                json!("2026-04-01"),
                json!("2026-04-03"),
                json!({ "kind": "allDay", "firstDay": "2026-04-01", "lastDay": "2026-04-03" }),
            ),
        ] {
            let events = json!([{ "title": "치과", "start": start, "end": end }]);
            let app = App::new(events, json!(null));
            let id = app.id();
            assert_eq!(app.accept(&id, false), outcome("added"));
            assert_eq!(app.events(), [json!(["치과", "업무", time])]);
            assert_eq!(app.list(), [] as [Value; 0]);
            // A click that comes too late, also if the user moved the event since.
            app.calendar.set_events(vec![]);
            assert_eq!(app.accept(&id, false), outcome("alreadyThere"));
            assert_eq!(app.events(), [] as [Value; 0]);
        }
    }

    #[test]
    fn an_event_that_may_be_there_is_added_only_if_the_user_insists() {
        let half = timed("2026-03-13T06:00:00Z", "2026-03-13T06:30:00Z");
        let hour = timed("2026-03-13T06:00:00Z", "2026-03-13T07:00:00Z");
        for (title, time) in [("치과", &half), ("이 치료", &hour)] {
            let app = App::new(dentist(), json!(null));
            app.add(title, time.clone());
            let id = app.id();
            let possibly = json!({ "outcome": "possiblyThere", "title": title });
            assert_eq!(app.accept(&id, false), Ok(possibly));
            assert_eq!(app.events().len(), 1);
            assert_eq!(app.id(), id);
            assert_eq!(app.accept(&id, true), outcome("added"));
            assert_eq!(app.events().len(), 2);
            assert_eq!(app.list(), [] as [Value; 0]);
        }

        let app = App::new(dentist(), json!(null));
        app.add("치과", hour);
        assert_eq!(app.accept(&app.id(), true), outcome("alreadyThere"));
        assert_eq!(app.events().len(), 1);
        assert_eq!(app.list(), [] as [Value; 0]);
    }

    #[test]
    fn of_two_quick_calls_only_one_adds_the_event() {
        for anyway in [false, true] {
            let app = App::new(dentist(), json!(null));
            let id = app.id();
            let (window, args) = (app.window.clone(), accept(&id, anyway));
            let (done, second) = mpsc::channel();
            // The second call comes when the first one has read the calendar and not saved yet. It
            // has to wait for the first one, so this goes on after the limit.
            app.calendar.during_next_read(move || {
                let (answered, answer) = mpsc::channel();
                thread::spawn(move || {
                    let answer = invoke(&window, "accept_event_suggestion", args);
                    let _ = answered.send(());
                    done.send(answer).unwrap();
                });
                let _ = answer.recv_timeout(Duration::from_millis(300));
                Ok(())
            });

            assert_eq!(app.accept(&id, anyway), outcome("added"));
            assert_eq!(second.recv().unwrap(), outcome("alreadyThere"));
            assert_eq!(app.events().len(), 1);
        }
    }

    #[test]
    fn a_suggestion_stays_after_a_failure_and_a_retry_finds_what_was_saved() {
        let app = App::new(dentist(), json!(null));
        let id = app.id();
        let error = |code| Err(CalendarError::new(code, "no"));
        app.calendar
            .during_next_read(move || error(ErrorCode::EventKit));
        assert_eq!(app.accept(&id, false).unwrap_err()["code"], "eventKit");
        assert_eq!(app.events(), [] as [Value; 0]);
        app.calendar
            .after_next_add(move || error(ErrorCode::Internal));
        assert_eq!(app.accept(&id, false).unwrap_err()["code"], "internal");
        assert_eq!(app.id(), id);
        assert_eq!(app.accept(&id, false), outcome("alreadyThere"));
        assert_eq!(app.events().len(), 1);
        assert_eq!(app.list(), [] as [Value; 0]);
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
            (
                "accept_event_suggestion",
                json!({ "id": id }),
                "invalidInput",
            ),
            // Only an event goes into the calendar.
            (
                "accept_event_suggestion",
                accept(&id, false),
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
            app.accept(&id, false),
            Err(json!({ "code": "io", "message": message }))
        );

        let clock = || "2026-03-10T09:00:00+09:00".parse().unwrap();
        let app = App::with(dentist(), json!(null), || None, clock);
        assert_eq!(
            app.accept(&app.id(), false).unwrap_err()["code"],
            "internal"
        );
        assert_eq!(app.events(), [] as [Value; 0]);
    }
}
