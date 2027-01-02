//! The commands that ask the AI about all memos. They need a managed [`NoteSearch`] and [`Clock`].
//! They save nothing.

use std::path::Path;
use std::sync::Arc;

use deskloom_core::ai::{AiError, Permission};
use deskloom_core::gate::AiGate;
use deskloom_core::memo::MemoStore;
use deskloom_core::note_ai::{NoteAnswer, NoteQuestion};
use serde::Serialize;
use tauri::State;

use crate::commands::Arg;
use crate::goal_commands::{blocking, not_available, Calls, GoalFailure, GoalFailureCode};
use crate::todo_commands::Clock;

/// Sends the question with its memos while the permission lasts, and waits for the answer.
type AskAi =
    Arc<dyn Fn(&NoteQuestion, &dyn Permission) -> Result<NoteAnswer, AiError> + Send + Sync>;

#[cfg(not(target_os = "ios"))]
fn claude() -> Option<AskAi> {
    use deskloom_core::claude::ClaudeCli;
    Some(Arc::new(|question, permission| {
        ClaudeCli::find()?.ask_notes(question, permission)
    }))
}

/// iOS cannot start the CLI.
#[cfg(target_os = "ios")]
fn claude() -> Option<AskAi> {
    None
}

/// Sends the question and the memos that may be sent, or those of them that it is about. Only for a
/// request of the user, who was told so. `request_id` is new for each call, and lets
/// [`cancel_question`] stop it.
#[tauri::command]
pub async fn ask_notes(
    search: State<'_, NoteSearch>,
    clock: State<'_, Clock>,
    request_id: Arg<String>,
    question: Arg<String>,
) -> Result<AnswerView, GoalFailure> {
    let (request_id, question) = (request_id.0?, question.0?);
    let today = clock().date_naive();
    let search = search.inner().clone();
    blocking(move || {
        let ask = search.ask.as_ref().ok_or_else(not_available)?;
        if !search.gate.has_consent() {
            return Err(AiError::NoConsent.into());
        }
        let loaded = search.memos.load()?;
        let question = NoteQuestion::new(&question, &loaded.items, today).ok_or_else(|| {
            GoalFailure::new(GoalFailureCode::InvalidInput, "the question is empty")
        })?;
        if question.memos().is_empty() {
            return Err(AiError::EmptyMemo.into());
        }
        let allowed = search.gate.start_question(question.memos());
        let answer = search.calls.run(request_id, |cancellable| {
            let both = Both(&allowed, cancellable);
            let answer = ask(&question, &both)?;
            // The user can have taken a memo back after the AI has answered.
            both.check()?;
            Ok(answer)
        })?;
        Ok(AnswerView {
            text: answer.text,
            is_found: answer.is_found,
            memo_ids: question
                .memos()
                .iter()
                .map(|memo| memo.id().to_owned())
                .collect(),
            total: question.total(),
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

/// Stops the question with this id and its process, also if it has not started yet.
#[tauri::command]
pub async fn cancel_question(
    search: State<'_, NoteSearch>,
    request_id: Arg<String>,
) -> Result<(), GoalFailure> {
    search.calls.cancel(request_id.0?);
    Ok(())
}

/// Lasts as long as both do.
struct Both<'a>(&'a dyn Permission, &'a dyn Permission);

impl Permission for Both<'_> {
    fn send(&self, start: &mut dyn FnMut()) -> Result<(), AiError> {
        let mut inner = Ok(());
        self.0.send(&mut || inner = self.1.send(start))?;
        inner
    }

    fn check(&self) -> Result<(), AiError> {
        self.0.check().and_then(|()| self.1.check())
    }
}

/// Clones share the calls.
#[derive(Clone)]
pub struct NoteSearch {
    memos: MemoStore,
    gate: AiGate,
    /// `None` where no AI can run.
    ask: Option<AskAi>,
    calls: Calls,
}

impl NoteSearch {
    /// `gate` is the one of the tidies, so that the user takes back both at once.
    pub fn new(root: impl AsRef<Path>, gate: AiGate) -> Self {
        Self::with(root, gate, claude())
    }

    fn with(root: impl AsRef<Path>, gate: AiGate, ask: Option<AskAi>) -> Self {
        Self {
            memos: MemoStore::new(root),
            gate,
            ask,
            calls: Calls::default(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerView {
    /// Markdown. `[[2]]` leads to the memo with the second of `memo_ids`.
    text: String,
    is_found: bool,
    /// Those that were sent.
    memo_ids: Vec<String>,
    /// How many could have been sent, if there was room.
    total: usize,
    unreadable: usize,
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, OnceLock};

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
        _root: TempDir,
        memos: MemoStore,
        gate: AiGate,
        window: WebviewWindow<MockRuntime>,
        /// The input of each question.
        asked: Arc<Mutex<Vec<Value>>>,
    }

    /// `ask` can use the window, as the user can while the AI thinks.
    fn app(
        ask: impl Fn(&WebviewWindow<MockRuntime>, &AiGate, &dyn Permission) + Send + Sync + 'static,
    ) -> App {
        let root = tempfile::tempdir().unwrap();
        let memos = MemoStore::new(root.path());
        for (body, time) in [
            ("치과 금요일", "2026-03-10T00:00:00Z"),
            ("장보기", "2026-03-10T01:00:00Z"),
        ] {
            memos.create(body, time.parse().unwrap()).unwrap();
        }
        let gate = AiGate::new(root.path());
        gate.set_consent(true).unwrap();
        let asked = Arc::<Mutex<Vec<_>>>::default();
        let shared = Arc::new(OnceLock::<WebviewWindow<MockRuntime>>::new());
        let (inputs, inner, own) = (asked.clone(), shared.clone(), gate.clone());
        let ask: AskAi = Arc::new(move |question, permission| {
            permission.send(&mut || {
                let input = serde_json::from_str(question.input()).unwrap();
                inputs.lock().unwrap().push(input);
            })?;
            ask(inner.get().unwrap(), &own, permission);
            question.parse_answer(&json!({ "isFound": true, "answer": "금요일 [[2]]" }))
        });
        let app = crate::commands::register(mock_builder())
            .manage(NoteSearch::with(root.path(), gate.clone(), Some(ask)))
            .manage::<Clock>(|| "2026-03-11T08:00:00+09:00".parse().unwrap())
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        assert!(shared.set(window.clone()).is_ok());
        App {
            _root: root,
            memos,
            gate,
            window,
            asked,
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

    fn ask(app: &App, question: &str) -> Result<Value, Value> {
        let args = json!({ "requestId": "1", "question": question });
        invoke(&app.window, "ask_notes", args)
    }

    #[test]
    fn an_answer_names_the_memos_that_were_sent() {
        let app = app(|_, _, _| {});
        let answer = ask(&app, "치과는 언제?").unwrap();

        let memos = app.memos.load().unwrap().items;
        let id = |body: &str| memos.iter().find(|memo| memo.body == body).unwrap().id();
        assert_eq!(
            answer,
            json!({
                "text": "금요일 [[2]]",
                "isFound": true,
                "memoIds": [id("장보기"), id("치과 금요일")],
                "total": 2,
                "unreadable": 0,
            })
        );
        let asked = app.asked.lock().unwrap();
        assert_eq!(asked[0]["question"], "치과는 언제?");
        assert_eq!(asked[0]["today"], "2026-03-11");
    }

    #[test]
    fn nothing_is_sent_without_consent_a_question_or_a_memo() {
        let app = app(|_, _, _| {});
        assert_eq!(ask(&app, " ").unwrap_err()["code"], "invalidInput");
        app.gate.set_consent(false).unwrap();
        assert_eq!(ask(&app, "a").unwrap_err()["code"], "noConsent");
        app.gate.set_consent(true).unwrap();
        for memo in app.memos.load().unwrap().items {
            app.gate.set_excluded(&memo, true).unwrap();
        }
        assert_eq!(ask(&app, "a").unwrap_err()["code"], "noMemos");
        assert!(app.asked.lock().unwrap().is_empty());
    }

    #[test]
    fn the_user_can_cancel_a_question_or_take_back_the_consent_while_it_runs() {
        let cancelled = app(|window, _, permission| {
            invoke(window, "cancel_question", json!({ "requestId": "1" })).unwrap();
            assert_eq!(permission.check(), Err(AiError::Cancelled));
        });
        assert_eq!(ask(&cancelled, "a").unwrap_err()["code"], "cancelled");
        // Blocks until the limit, because the call goes on.
        let withdrawn = app(|_, gate, _| gate.set_consent(false).unwrap());
        assert_eq!(ask(&withdrawn, "a").unwrap_err()["code"], "noConsent");
    }

    #[test]
    fn a_device_without_the_cli_says_so() {
        let root = tempfile::tempdir().unwrap();
        let search = NoteSearch::with(root.path(), AiGate::new(root.path()), None);
        let app = crate::commands::register(mock_builder())
            .manage(search)
            .manage::<Clock>(|| "2026-03-11T08:00:00+09:00".parse().unwrap())
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let args = json!({ "requestId": "1", "question": "a" });
        let failure = invoke(&window, "ask_notes", args).unwrap_err();
        assert_eq!(failure["code"], "notAvailable");
    }
}
