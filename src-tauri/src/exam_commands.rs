//! The commands that find the dates of an exam on the web. They need a managed [`ExamSearch`],
//! [`Browser`] and [`Clock`]. They save nothing.

use std::io;
use std::sync::Arc;

use chrono::NaiveTime;
use deskloom_core::ai::{AiError, Permission};
use deskloom_core::exam_ai::{ExamDates, ExamEntry, ExamEntryKind, ExamRequest};
use deskloom_core::local_time::LocalTime;
use deskloom_core::web::{web_page, WebSource};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::commands::Arg;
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
    todo: TodoOffer,
}

/// What `add_todo_once` takes.
#[derive(Debug, Serialize)]
struct TodoOffer {
    title: String,
    due: String,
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
                entries: entries
                    .into_iter()
                    .map(|entry| EntryView::new(&exam, entry))
                    .collect(),
                exam,
            },
            ExamDates::NotAnnounced { exam } => Self::NotAnnounced { exam },
            ExamDates::NotFound => Self::NotFound,
            ExamDates::Ambiguous { candidates } => Self::Ambiguous { candidates },
        }
    }
}

impl EntryView {
    fn new(exam: &str, entry: ExamEntry) -> Self {
        let todo = TodoOffer {
            title: entry.todo_title(exam),
            due: entry.todo_day().to_string(),
        };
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
            todo,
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
    use std::sync::{Mutex, OnceLock};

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
            let opened = Log::default();
            let log = opened.clone();
            let browser = Browser(Arc::new(move |url| {
                if url.contains("fails") {
                    return Err(io::Error::other(url));
                }
                log.lock().unwrap().push(url.to_owned());
                Ok(())
            }));
            let app = crate::commands::register(mock_builder())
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
                asked,
                opened,
            }
        }

        fn call(&self, command: &str, args: Value) -> Result<Value, Value> {
            invoke(&self.window, command, args)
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
    fn a_search_sends_the_name_and_the_day_and_answers_with_todos_to_add() {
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
                        "todo": {
                            "title": "정보처리기사 원서접수 (3월 23일 10:00~3월 26일 18:00)", "due": "2026-03-26",
                        },
                    },
                    {
                        "kind": "exam",
                        "title": "필기시험",
                        "start": { "day": "2026-04-18", "time": "09:00" },
                        "end": null,
                        "timeZone": "Asia/Seoul",
                        "source": source,
                        "todo": { "title": "정보처리기사 필기시험 (09:00)", "due": "2026-04-18" },
                    },
                ],
            })
        );
        assert_eq!(
            *app.asked.lock().unwrap(),
            [json!({ "exam": "정보처리기사", "today": "2026-03-11" })]
        );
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
}
