//! The commands that find the dates of an exam on the web. They need a managed [`ExamSearch`],
//! [`Browser`] and [`Clock`]. Only [`add_exam_event`] saves something, when the user asks for it.

use std::io;
use std::sync::{Arc, Mutex, PoisonError};

use chrono::{DateTime, NaiveTime, TimeDelta, Utc};
use deskloom_core::ai::{AiError, Permission};
use deskloom_core::calendar::{
    CalendarError, CalendarProvider, ErrorCode, Event, EventRange, EventTime, LocalTime, NewEvent,
};
use deskloom_core::exam_ai::{ExamDates, ExamEntry, ExamEntryKind, ExamRequest};
use deskloom_core::web::{is_same_page, web_page, WebSource};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::commands::{self, Arg, Provider};
use crate::goal_commands::{blocking, not_available, Calls, GoalFailure, GoalFailureCode};
use crate::todo_commands::Clock;

/// Has the AI search the web while the permission lasts, and waits for the dates.
type AskAi = Arc<dyn Fn(&ExamRequest, &dyn Permission) -> Result<ExamDates, AiError> + Send + Sync>;

#[cfg(not(target_os = "ios"))]
fn claude() -> Option<AskAi> {
    use deskloom_core::claude::ClaudeCli;
    Some(Arc::new(|request, permission| {
        ClaudeCli::find()?.find_exam_dates(request, permission)
    }))
}

/// iOS cannot start the CLI.
#[cfg(target_os = "ios")]
fn claude() -> Option<AskAi> {
    None
}

/// Sends only the name and the day to the AI, which searches the web with them. `request_id` is new
/// for each call, and lets [`cancel_exam_search`] stop it.
#[tauri::command]
pub async fn find_exam_dates(
    search: State<'_, ExamSearch>,
    clock: State<'_, Clock>,
    request_id: Arg<String>,
    name: Arg<String>,
) -> Result<ExamDatesView, GoalFailure> {
    let (request_id, name) = (request_id.0?, name.0?);
    let request = ExamRequest::new(&name, &clock())?;
    let search = search.inner().clone();
    blocking(move || {
        let ask = search.ask.as_ref().ok_or_else(not_available)?;
        let answer = |permission: &dyn Permission| ask(&request, permission);
        Ok(search.calls.run(request_id, answer)?.into())
    })
    .await
}

/// Stops the search with this id and its process, also if it has not started yet.
#[tauri::command]
pub async fn cancel_exam_search(
    search: State<'_, ExamSearch>,
    request_id: Arg<String>,
) -> Result<(), GoalFailure> {
    search.calls.cancel(request_id.0?);
    Ok(())
}

/// Shows the source of a date or a plan in the default browser. Refuses what [`web_page`] refuses, so that no
/// address can open a file or another app's own scheme.
#[tauri::command]
pub async fn open_web_page(
    browser: State<'_, Browser>,
    url: Arg<String>,
) -> Result<(), GoalFailure> {
    let url = web_page(&url.0?).ok_or_else(|| {
        let message = "not the address of a web page";
        GoalFailure::new(GoalFailureCode::InvalidInput, message)
    })?;
    let browser = browser.inner().clone();
    blocking(move || {
        browser.0(url.as_str()).map_err(|_| {
            let message = "the browser did not open";
            GoalFailure::new(GoalFailureCode::BrowserFailed, message)
        })
    })
    .await
}

/// Puts a date of an exam into the calendar, unless it is there already. The calendar itself is asked,
/// because only it knows what an earlier call saved without an answer, and what the user moved or
/// deleted since. Takes what `add_event` takes, and the event titles of the other dates at this time
/// in the same search result. Without `other_titles`, the user has seen what is
/// [`AddOutcome::PossiblyThere`] and wants the event all the same.
#[tauri::command]
pub async fn add_exam_event(
    provider: State<'_, Provider>,
    title: Arg<String>,
    time: Arg<EventTime>,
    calendar_id: Arg<Option<String>>,
    notes: Arg<Option<String>>,
    url: Arg<Option<String>>,
    other_titles: Arg<Option<Vec<String>>>,
) -> Result<AddOutcome, CalendarError> {
    let event = NewEvent::new(&read(title)?, read(time)?)?
        .in_calendar(read(calendar_id)?)
        .with_notes(read(notes)?)
        .with_url(read(url)?)?;
    let other_titles = read(other_titles)?;
    commands::blocking(&provider, move |provider| {
        add_once(provider, &event, |other| {
            let is_other = |title: &String| title.trim() == other.title.trim();
            other_titles
                .as_ref()
                .is_some_and(|titles| !titles.iter().any(is_other))
                && is_same_time(&event, other)
                && is_same_source(&event, other)
        })
    })
    .await
}

/// Without the error of the argument, which can quote it.
pub(crate) fn read<T>(argument: Arg<T>) -> Result<T, CalendarError> {
    argument.0.map_err(|_| {
        let message = "an argument is missing or not of its type";
        CalendarError::new(ErrorCode::InvalidInput, message)
    })
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AddOutcome {
    Added,
    /// An event has the same time and title. Nothing was saved.
    AlreadyThere,
    /// An event with this title is similar. For an exam, it has the same time and source, and can be
    /// the same date or that of another exam on the page. Nothing was saved, and the user decides.
    PossiblyThere {
        title: String,
    },
}

/// `is_similar` tells whether an event that starts within a day or two of the new one may be the same.
pub(crate) fn add_once(
    provider: &dyn CalendarProvider,
    event: &NewEvent,
    is_similar: impl Fn(&Event) -> bool,
) -> Result<AddOutcome, CalendarError> {
    /// From the check to the save, so that of two calls at once one sees the event of the other.
    static ADDING: Mutex<()> = Mutex::new(());
    let _guard = ADDING.lock().unwrap_or_else(PoisonError::into_inner);
    let events = provider.events(&around_start(event.time())?)?;
    let is_same = |other: &Event| is_same_time(event, other) && other.title.trim() == event.title();
    if events.iter().any(is_same) {
        return Ok(AddOutcome::AlreadyThere);
    }
    if let Some(similar) = events.iter().find(|other| is_similar(other)) {
        let title = similar.title.clone();
        return Ok(AddOutcome::PossiblyThere { title });
    }
    provider.add_event(event)?;
    Ok(AddOutcome::Added)
}

/// A range that any event with this time overlaps. Its start is enough, and a long event could be
/// longer than a range. An all-day event starts up to 14 hours before or 12 hours after midnight in
/// UTC, depending on the time zone of the device.
fn around_start(time: &EventTime) -> Result<EventRange, CalendarError> {
    let start: DateTime<Utc> = match time {
        EventTime::Timed { start, .. } => *start,
        EventTime::AllDay { first_day, .. } => first_day.and_time(NaiveTime::MIN).and_utc(),
    };
    EventRange::new(start - TimeDelta::days(1), start + TimeDelta::days(2))
}

fn is_same_time(new: &NewEvent, event: &Event) -> bool {
    match (new.time(), &event.time) {
        // The zone only says how the time is shown.
        (
            EventTime::Timed { start, end, .. },
            EventTime::Timed {
                start: other_start,
                end: other_end,
                ..
            },
        ) => (start, end) == (other_start, other_end),
        (days @ EventTime::AllDay { .. }, other) => days == other,
        _ => false,
    }
}

fn is_same_source(new: &NewEvent, event: &Event) -> bool {
    let urls = new.url().zip(event.url.as_deref());
    urls.is_some_and(|(one, other)| is_same_page(one, other))
}

/// Clones share the calls.
#[derive(Clone)]
pub struct ExamSearch {
    /// `None` where no AI can run.
    ask: Option<AskAi>,
    calls: Calls,
}

impl ExamSearch {
    pub fn new() -> Self {
        Self::with(claude())
    }

    fn with(ask: Option<AskAi>) -> Self {
        Self {
            ask,
            calls: Calls::default(),
        }
    }
}

type OpenPage = Arc<dyn Fn(&str) -> io::Result<()> + Send + Sync>;

/// Opens the address of a web page.
#[derive(Clone)]
pub struct Browser(OpenPage);

impl Browser {
    /// The default browser of the device.
    pub fn new(app: AppHandle) -> Self {
        Self(Arc::new(move |url| open_page(&app, url)))
    }
}

#[cfg(not(target_os = "ios"))]
fn open_page(_: &AppHandle, url: &str) -> io::Result<()> {
    // Without a shell, and the address begins with its scheme, so it cannot be an option.
    let status = std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()?;
    match status.success() {
        true => Ok(()),
        false => Err(io::Error::other("open failed")),
    }
}

/// Succeeds once iOS has the address. Whether a browser opened is only known later.
#[cfg(target_os = "ios")]
fn open_page(app: &AppHandle, url: &str) -> io::Result<()> {
    use objc2::MainThreadMarker;
    use objc2_foundation::{NSDictionary, NSString, NSURL};
    use objc2_ui_kit::UIApplication;

    let url = url.to_owned();
    let (send, opened) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let main = MainThreadMarker::new();
        let address = NSURL::URLWithString(&NSString::from_str(&url));
        let is_handed_over = match (main, address) {
            (Some(main), Some(address)) => {
                let options = NSDictionary::new();
                // Safe, because the options are empty.
                unsafe {
                    UIApplication::sharedApplication(main)
                        .openURL_options_completionHandler(&address, &options, None);
                }
                true
            }
            _ => false,
        };
        let _ = send.send(is_handed_over);
    })
    .map_err(io::Error::other)?;
    match opened.recv() {
        Ok(true) => Ok(()),
        _ => Err(io::Error::other("the address could not be opened")),
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ExamDatesView {
    Found {
        exam: String,
        entries: Vec<EntryView>,
    },
    NotAnnounced {
        exam: String,
    },
    NotFound,
    Ambiguous {
        candidates: Vec<String>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryView {
    kind: &'static str,
    title: String,
    start: TimeView,
    end: Option<TimeView>,
    time_zone: Option<String>,
    source: SourceView,
    /// What `add_exam_event` takes.
    event_time: EventTime,
}

#[derive(Debug, Serialize)]
pub(crate) struct TimeView {
    day: String,
    /// `HH:MM`
    time: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceView {
    url: String,
    title: String,
    is_official: bool,
}

impl From<WebSource> for SourceView {
    fn from(source: WebSource) -> Self {
        Self {
            url: source.url,
            title: source.title,
            is_official: source.is_official,
        }
    }
}

impl From<ExamDates> for ExamDatesView {
    fn from(dates: ExamDates) -> Self {
        match dates {
            ExamDates::Found { exam, entries } => Self::Found {
                exam,
                entries: entries.into_iter().map(EntryView::from).collect(),
            },
            ExamDates::NotAnnounced { exam } => Self::NotAnnounced { exam },
            ExamDates::NotFound => Self::NotFound,
            ExamDates::Ambiguous { candidates } => Self::Ambiguous { candidates },
        }
    }
}

impl From<ExamEntry> for EntryView {
    fn from(entry: ExamEntry) -> Self {
        let event_time = entry.event_time();
        Self {
            kind: match entry.kind {
                ExamEntryKind::Application => "application",
                ExamEntryKind::Exam => "exam",
                ExamEntryKind::Result => "result",
                ExamEntryKind::Other => "other",
            },
            title: entry.title,
            start: entry.start.into(),
            end: entry.end.map(TimeView::from),
            time_zone: entry.time_zone,
            source: entry.source.into(),
            event_time,
        }
    }
}

impl From<LocalTime> for TimeView {
    fn from(at: LocalTime) -> Self {
        let time = |time: NaiveTime| time.format("%H:%M").to_string();
        Self {
            day: at.day.to_string(),
            time: at.time.map(time),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{mpsc, OnceLock};
    use std::thread;
    use std::time::Duration;

    use deskloom_core::calendar::{Access, AccessStatus};
    use deskloom_core::fake::FakeCalendar;
    use deskloom_core::todo::Day;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;

    type Answer = Result<ExamDates, AiError>;
    type Log<T> = Arc<Mutex<Vec<T>>>;

    struct App {
        window: WebviewWindow<MockRuntime>,
        calendar: Arc<FakeCalendar>,
        /// The input of each search.
        asked: Log<Value>,
        /// The addresses that the browser got.
        opened: Log<String>,
    }

    impl App {
        /// `ask` can use the window, as the user can during a search.
        fn new(
            ask: impl Fn(&WebviewWindow<MockRuntime>, &dyn Permission) -> Answer + Send + Sync + 'static,
        ) -> Self {
            let asked = Log::default();
            let shared = Arc::new(OnceLock::new());
            let (inputs, inner) = (asked.clone(), shared.clone());
            let ask: AskAi = Arc::new(move |request, permission| {
                let input = serde_json::from_str(request.input()).unwrap();
                inputs.lock().unwrap().push(input);
                ask(inner.get().unwrap(), permission)
            });
            let app = Self::with(Some(ask), asked);
            assert!(shared.set(app.window.clone()).is_ok());
            app
        }

        fn with(ask: Option<AskAi>, asked: Log<Value>) -> Self {
            let access = Access {
                events: AccessStatus::FullAccess,
                reminders: AccessStatus::NotDetermined,
            };
            let calendar = Arc::new(FakeCalendar::new(access, vec![]));
            let opened = Log::default();
            let log = opened.clone();
            let browser = Browser(Arc::new(move |url| {
                if url.contains("fails") {
                    return Err(io::Error::other(url));
                }
                log.lock().unwrap().push(url.to_owned());
                Ok(())
            }));
            let app = crate::commands::register(mock_builder(), calendar.clone())
                .manage(ExamSearch::with(ask))
                .manage(browser)
                // Still 10 March in UTC.
                .manage::<Clock>(|| "2026-03-11T08:00:00+09:00".parse().unwrap())
                .build(mock_context(noop_assets()))
                .unwrap();
            let window = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            Self {
                window,
                calendar,
                asked,
                opened,
            }
        }

        fn call(&self, command: &str, args: Value) -> Result<Value, Value> {
            invoke(&self.window, command, args)
        }

        fn add(&self, title: &str, time: &Value, url: &str) -> Result<Value, Value> {
            self.call("add_exam_event", event(title, time, url))
        }

        /// The title and the time of what is in the calendar.
        fn events(&self) -> Vec<(String, Value)> {
            let year = json!({ "start": "2026-01-01T00:00:00Z", "end": "2027-01-01T00:00:00Z" });
            let events = self.call("list_events", year).unwrap();
            let events = events.as_array().unwrap().iter();
            events
                .map(|event| {
                    (
                        event["title"].as_str().unwrap().into(),
                        event["time"].clone(),
                    )
                })
                .collect()
        }

        fn find(&self, request_id: &str) -> Result<Value, Value> {
            let args = json!({ "requestId": request_id, "name": " 정보처리기사 " });
            self.call("find_exam_dates", args)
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

    fn event(title: &str, time: &Value, url: &str) -> Value {
        json!({ "title": title, "time": time, "calendarId": null, "notes": null, "url": url, "otherTitles": [] })
    }

    const PAGE: &str = "https://www.exam.example/a";
    const OTHER_PAGE: &str = "https://www.exam.example/b";

    fn days(first: &str, last: &str) -> Value {
        json!({ "kind": "allDay", "firstDay": first, "lastDay": last })
    }

    fn timed(start: &str, end: &str) -> Value {
        json!({ "kind": "timed", "start": start, "end": end, "timeZone": "Asia/Seoul" })
    }

    fn cancel(window: &WebviewWindow<MockRuntime>, request_id: &str) {
        let args = json!({ "requestId": request_id });
        invoke(window, "cancel_exam_search", args).unwrap();
    }

    fn at(day: &str, time: Option<&str>) -> LocalTime {
        LocalTime {
            day: Day::parse(day).unwrap(),
            time: time.map(|time| time.parse().unwrap()),
        }
    }

    /// The period to apply, and the exam at nine o'clock without an end.
    fn found() -> Answer {
        let entry = |kind, title: &str, start, end| ExamEntry {
            kind,
            title: title.into(),
            start,
            end,
            time_zone: Some("Asia/Seoul".into()),
            source: WebSource {
                url: "https://www.exam.example/a".into(),
                title: "시험일정".into(),
                is_official: true,
            },
        };
        Ok(ExamDates::Found {
            exam: "정보처리기사".into(),
            entries: vec![
                entry(
                    ExamEntryKind::Application,
                    "원서접수",
                    at("2026-03-23", Some("10:00:00")),
                    Some(at("2026-03-26", Some("18:00:00"))),
                ),
                entry(
                    ExamEntryKind::Exam,
                    "필기시험",
                    at("2026-04-18", Some("09:00:00")),
                    None,
                ),
            ],
        })
    }

    #[test]
    fn a_search_sends_the_name_and_the_day_and_adds_nothing_to_the_calendar() {
        let app = App::new(|_, _| found());

        let answer = app.find("1").unwrap();

        let source =
            json!({ "url": "https://www.exam.example/a", "title": "시험일정", "isOfficial": true });
        assert_eq!(
            answer,
            json!({
                "status": "found",
                "exam": "정보처리기사",
                "entries": [
                    {
                        "kind": "application",
                        "title": "원서접수",
                        "start": { "day": "2026-03-23", "time": "10:00" },
                        "end": { "day": "2026-03-26", "time": "18:00" },
                        "timeZone": "Asia/Seoul",
                        "source": source,
                        "eventTime": {
                            "kind": "allDay", "firstDay": "2026-03-23", "lastDay": "2026-03-26",
                        },
                    },
                    {
                        "kind": "exam",
                        "title": "필기시험",
                        "start": { "day": "2026-04-18", "time": "09:00" },
                        "end": null,
                        "timeZone": "Asia/Seoul",
                        "source": source,
                        "eventTime": {
                            "kind": "timed",
                            "start": "2026-04-18T00:00:00Z",
                            "end": "2026-04-18T01:00:00Z",
                            "timeZone": "Asia/Seoul",
                        },
                    },
                ],
            })
        );
        assert_eq!(
            *app.asked.lock().unwrap(),
            [json!({ "exam": "정보처리기사", "today": "2026-03-11" })]
        );
        let year = json!({ "start": "2026-01-01T00:00:00Z", "end": "2027-01-01T00:00:00Z" });
        assert_eq!(app.call("list_events", year.clone()), Ok(json!([])));

        // `add_exam_event` takes the time as it is.
        for entry in answer["entries"].as_array().unwrap() {
            let title = entry["title"].as_str().unwrap();
            let added = app.add(title, &entry["eventTime"], PAGE);
            assert_eq!(added, Ok(json!({ "status": "added" })));
        }
        let events = app.call("list_events", year).unwrap();
        assert_eq!(events[0]["time"], answer["entries"][0]["eventTime"]);
        assert_eq!(events[1]["time"], answer["entries"][1]["eventTime"]);
    }

    #[test]
    fn a_search_without_dates_says_why() {
        for (dates, expected) in [
            (
                ExamDates::NotAnnounced {
                    exam: "정보처리기사".into(),
                },
                json!({ "status": "notAnnounced", "exam": "정보처리기사" }),
            ),
            (ExamDates::NotFound, json!({ "status": "notFound" })),
            (
                ExamDates::Ambiguous {
                    candidates: vec!["1급".into(), "2급".into()],
                },
                json!({ "status": "ambiguous", "candidates": ["1급", "2급"] }),
            ),
        ] {
            let app = App::new(move |_, _| Ok(dates.clone()));
            assert_eq!(app.find("1"), Ok(expected));
        }
    }

    #[test]
    fn a_cancel_ends_the_permission_of_its_search_and_drops_a_late_answer() {
        let app = App::new(|window, permission| {
            cancel(window, "other");
            assert_eq!(permission.check(), Ok(()));
            cancel(window, "1");
            assert_eq!(permission.check(), Err(AiError::Cancelled));
            found()
        });
        assert_eq!(app.find("1").unwrap_err()["code"], "cancelled");
    }

    #[test]
    fn a_cancel_that_comes_before_its_search_stops_only_that_search() {
        let app = App::new(|_, _| found());
        cancel(&app.window, "1");
        assert_eq!(app.find("1").unwrap_err()["code"], "cancelled");
        assert_eq!(app.asked.lock().unwrap().len(), 0);
        app.find("2").unwrap();
    }

    #[test]
    fn a_failure_has_a_code_and_tells_neither_a_path_nor_text_of_the_user() {
        let app = App::new(|_, _| Err(AiError::CliFailed("start: /home/someone/claude".into())));
        let failure = app.find("1").unwrap_err();
        assert_eq!(failure["code"], "cliFailed");
        assert!(!failure.to_string().contains("someone"), "{failure}");

        for (command, args, code) in [
            (
                "find_exam_dates",
                json!({ "requestId": "1", "name": " " }),
                "emptyTitle",
            ),
            (
                "find_exam_dates",
                json!({ "requestId": "1", "name": ["비밀"] }),
                "invalidInput",
            ),
            ("cancel_exam_search", json!({}), "invalidInput"),
            (
                "add_exam_event",
                event("a", &json!("비밀"), PAGE),
                "invalidInput",
            ),
            (
                "add_exam_event",
                event("a", &days("2026-04-18", "2026-04-18"), "비밀"),
                "invalidInput",
            ),
            (
                "open_web_page",
                json!({ "url": "file:///비밀" }),
                "invalidInput",
            ),
            (
                "open_web_page",
                json!({ "url": "https://fails.example/비밀" }),
                "browserFailed",
            ),
        ] {
            let failure = app.call(command, args).unwrap_err();
            assert_eq!(failure["code"], code, "{command}");
            assert!(!failure.to_string().contains("비밀"), "{failure}");
        }
        assert_eq!(app.asked.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_device_without_the_cli_says_so() {
        let app = App::with(None, Log::default());
        assert_eq!(app.find("1").unwrap_err()["code"], "notAvailable");
    }

    #[test]
    fn only_the_address_of_a_web_page_is_opened() {
        let app = App::new(|_, _| found());
        for url in [
            "https://www.exam.example/a?b=1",
            "http://exam.example/시험",
            "javascript:alert(1)",
            "file:///Applications/Calculator.app",
            "/Applications/Calculator.app",
            "-a Calculator",
            "ftp://exam.example/a",
            "tel:112",
            "https://user:secret@exam.example/",
            "https://localhost/a",
            "",
        ] {
            let _ = app.call("open_web_page", json!({ "url": url }));
        }
        assert_eq!(
            *app.opened.lock().unwrap(),
            [
                "https://www.exam.example/a?b=1",
                "http://exam.example/%EC%8B%9C%ED%97%98",
            ]
        );
    }

    #[test]
    fn only_a_date_with_the_same_time_and_title_is_already_there() {
        let morning = timed("2026-04-18T00:00:00Z", "2026-04-18T01:00:00Z");
        let period = days("2026-03-23", "2026-03-26");
        // The same instants, shown in another zone.
        let mut elsewhere = morning.clone();
        elsewhere["timeZone"] = json!("Asia/Tokyo");
        // Another app can spell the address in another way.
        let spelled = "https://WWW.exam.example/%61/";
        for (time, title, url, expected) in [
            (&morning, "필기", OTHER_PAGE, "alreadyThere"),
            (&morning, "다른 제목", PAGE, "possiblyThere"),
            (&elsewhere, "다른 제목", spelled, "possiblyThere"),
            (&period, "다른 제목", PAGE, "possiblyThere"),
            (&period, " 필기 ", OTHER_PAGE, "alreadyThere"),
            (&morning, "다른 제목", OTHER_PAGE, "added"),
            // Another time on the same day, another length, and another kind.
            (
                &timed("2026-04-18T04:00:00Z", "2026-04-18T05:00:00Z"),
                "필기",
                PAGE,
                "added",
            ),
            (
                &timed("2026-04-18T00:00:00Z", "2026-04-18T02:00:00Z"),
                "필기",
                PAGE,
                "added",
            ),
            (&days("2026-04-18", "2026-04-18"), "필기", PAGE, "added"),
            (&days("2026-03-23", "2026-03-27"), "필기", PAGE, "added"),
            (&days("2026-03-24", "2026-03-26"), "필기", PAGE, "added"),
        ] {
            let app = App::new(|_, _| found());
            for time in [&morning, &period] {
                assert_eq!(
                    app.add("필기", time, PAGE),
                    Ok(json!({ "status": "added" }))
                );
            }
            let mut answer = json!({ "status": expected });
            if expected == "possiblyThere" {
                answer["title"] = json!("필기");
            }
            assert_eq!(app.add(title, time, url), Ok(answer), "{title} {time}");
            let count = if expected == "added" { 3 } else { 2 };
            assert_eq!(app.events().len(), count, "{title} {time}");
        }
    }

    #[test]
    fn two_dates_at_one_time_from_one_page_are_both_added() {
        let time = days("2026-05-08", "2026-05-08");
        let (result, application) = ("합격자 발표", "원서접수 (5월 8일 18:00까지)");
        for (first, second) in [(result, application), (application, result)] {
            let app = App::new(|_, _| found());
            let add = |title: &str, other: &str| {
                let mut args = event(title, &time, PAGE);
                args["otherTitles"] = json!([other]);
                app.call("add_exam_event", args)
            };
            // The answer of the second one is lost, so the user tries again.
            assert_eq!(add(first, second), Ok(json!({ "status": "added" })));
            app.calendar
                .after_next_add(|| Err(CalendarError::new(ErrorCode::Internal, "lost")));
            assert_eq!(add(second, first).unwrap_err()["code"], "internal");
            assert_eq!(app.events().len(), 2, "{first}");
            for (title, other) in [(first, second), (second, first)] {
                assert_eq!(
                    add(title, other),
                    Ok(json!({ "status": "alreadyThere" })),
                    "{title}"
                );
            }
            // A new search gives one of them another title.
            let answer = add("발표와 접수", "면접").unwrap();
            assert_eq!(answer["status"], "possiblyThere");
            assert_eq!(app.events().len(), 2, "{first}");
        }
    }

    #[test]
    fn another_exam_on_the_page_is_added_once_when_the_user_wants_it() {
        let app = App::new(|_, _| found());
        let time = days("2026-03-23", "2026-03-26");
        app.add("정보처리기사 원서접수", &time, PAGE).unwrap();
        let add = |even_if_similar: bool| {
            let mut args = event("정보처리산업기사 원서접수", &time, PAGE);
            args["otherTitles"] = if even_if_similar {
                json!(null)
            } else {
                json!([])
            };
            app.call("add_exam_event", args)
        };
        let similar = json!({ "status": "possiblyThere", "title": "정보처리기사 원서접수" });
        assert_eq!(add(false), Ok(similar));
        assert_eq!(app.events().len(), 1);

        app.calendar
            .after_next_add(|| Err(CalendarError::new(ErrorCode::Internal, "lost")));
        assert_eq!(add(true).unwrap_err()["code"], "internal");
        assert_eq!(add(true), Ok(json!({ "status": "alreadyThere" })));
        assert_eq!(add(false), Ok(json!({ "status": "alreadyThere" })));
        let titles: Vec<_> = app.events().into_iter().map(|(title, _)| title).collect();
        assert_eq!(
            titles,
            ["정보처리기사 원서접수", "정보처리산업기사 원서접수"]
        );
    }

    #[test]
    fn the_calendar_is_read_wherever_the_event_can_start() {
        let range = |time: Value| {
            let range = around_start(&serde_json::from_value(time).unwrap()).unwrap();
            json!(range)
        };
        // From before midnight in UTC+14 to after it in UTC-12, also for an endless period.
        assert_eq!(
            range(days("2026-03-23", "2036-03-26")),
            json!({ "start": "2026-03-22T00:00:00Z", "end": "2026-03-25T00:00:00Z" })
        );
        assert_eq!(
            range(timed("2026-03-23T15:00:00Z", "2026-03-23T16:00:00Z")),
            json!({ "start": "2026-03-22T15:00:00Z", "end": "2026-03-25T15:00:00Z" })
        );
    }

    #[test]
    fn a_date_that_the_user_moved_or_deleted_can_be_added_again() {
        let app = App::new(|_, _| found());
        let time = days("2026-04-18", "2026-04-18");
        app.add("필기", &time, PAGE).unwrap();
        let year = EventRange::new(
            "2026-01-01T00:00:00Z".parse().unwrap(),
            "2027-01-01T00:00:00Z".parse().unwrap(),
        );
        let mut moved = app.calendar.events(&year.unwrap()).unwrap();
        moved[0].time = serde_json::from_value(days("2026-04-19", "2026-04-19")).unwrap();
        app.calendar.set_events(moved);
        assert_eq!(
            app.add("필기", &time, PAGE),
            Ok(json!({ "status": "added" }))
        );
        assert_eq!(app.events().len(), 2);

        app.calendar.set_events(vec![]);
        assert_eq!(
            app.add("필기", &time, PAGE),
            Ok(json!({ "status": "added" }))
        );
        assert_eq!(app.events(), [("필기".into(), time)]);
    }

    #[test]
    fn nothing_is_added_if_the_calendar_cannot_be_read() {
        let app = App::new(|_, _| found());
        app.calendar
            .during_next_read(|| Err(CalendarError::new(ErrorCode::EventKit, "no")));
        let time = days("2026-04-18", "2026-04-18");
        assert_eq!(
            app.add("필기", &time, PAGE).unwrap_err()["code"],
            "eventKit"
        );
        assert_eq!(app.events(), []);
    }

    #[test]
    fn a_retry_finds_the_event_of_a_save_whose_answer_was_lost() {
        let app = App::new(|_, _| found());
        app.calendar
            .after_next_add(|| Err(CalendarError::new(ErrorCode::Internal, "lost")));
        let time = days("2026-04-18", "2026-04-18");
        assert_eq!(
            app.add("필기", &time, PAGE).unwrap_err()["code"],
            "internal"
        );
        assert_eq!(
            app.add("필기", &time, PAGE),
            Ok(json!({ "status": "alreadyThere" }))
        );
        assert_eq!(app.events().len(), 1);
    }

    #[test]
    fn of_two_adds_at_once_one_sees_the_event_of_the_other() {
        let app = App::new(|_, _| found());
        let time = days("2026-04-18", "2026-04-18");
        let (window, args) = (app.window.clone(), event("필기", &time, PAGE));
        let (done, second) = mpsc::channel();
        // The second call comes when the first one has read the calendar and not saved yet. It has to
        // wait for the first one, so this goes on after the limit. If it did not have to, it would be
        // done long before that.
        app.calendar.during_next_read(move || {
            let (answered, answer) = mpsc::channel();
            thread::spawn(move || {
                let answer = invoke(&window, "add_exam_event", args);
                let _ = answered.send(());
                done.send(answer).unwrap();
            });
            let _ = answer.recv_timeout(Duration::from_millis(300));
            Ok(())
        });

        assert_eq!(
            app.add("필기", &time, PAGE),
            Ok(json!({ "status": "added" }))
        );
        assert_eq!(
            second.recv().unwrap(),
            Ok(json!({ "status": "alreadyThere" }))
        );
        assert_eq!(app.events().len(), 1);
    }
}
