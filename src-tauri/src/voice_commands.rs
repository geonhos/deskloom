//! The commands that write down speech. They need a managed [`Voice`]. They save nothing: the UI does,
//! as with text that the user typed.

use deskloom_core::voice::{Busy, Voice, VoiceEvent};
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, ipc::Channel, State};

use crate::commands::{Arg, BadArgument};

/// Whether this device can write down Korean speech by itself. The UI asks when it starts, so a
/// recording that it lost sight of ends here.
#[tauri::command]
pub async fn voice_supported(voice: State<'_, Voice>) -> Result<bool, VoiceFailure> {
    with_voice(&voice, |voice| {
        voice.cancel_any();
        Ok(voice.is_supported())
    })
    .await
}

/// `id` is new for each recording. `on_event` gets everything that happens in it, also why it did not
/// start.
#[tauri::command]
pub async fn start_voice(
    voice: State<'_, Voice>,
    id: Arg<String>,
    on_event: Channel<VoiceEvent>,
) -> Result<(), VoiceFailure> {
    let id = id.0?;
    with_voice(&voice, move |voice| {
        // Sending fails only while the window is closing.
        voice.start(&id, move |event| drop(on_event.send(event)))?;
        Ok(())
    })
    .await
}

/// The final text and the end still come as events.
#[tauri::command]
pub async fn stop_voice(voice: State<'_, Voice>, id: Arg<String>) -> Result<(), VoiceFailure> {
    let id = id.0?;
    with_voice(&voice, move |voice| {
        voice.stop(&id);
        Ok(())
    })
    .await
}

/// The microphone is off when this answers, and no event comes after it.
#[tauri::command]
pub async fn cancel_voice(voice: State<'_, Voice>, id: Arg<String>) -> Result<(), VoiceFailure> {
    let id = id.0?;
    with_voice(&voice, move |voice| {
        voice.cancel(&id);
        Ok(())
    })
    .await
}

/// These calls can wait for the audio system, so they do not run on the main thread.
async fn with_voice<T: Send + 'static>(
    voice: &Voice,
    action: impl FnOnce(&Voice) -> Result<T, VoiceFailure> + Send + 'static,
) -> Result<T, VoiceFailure> {
    let voice = voice.clone();
    spawn_blocking(move || action(&voice))
        .await
        .unwrap_or_else(|_| {
            Err(VoiceFailure::new(
                VoiceFailureCode::Internal,
                "a voice task failed",
            ))
        })
}

#[derive(Debug, Serialize)]
pub struct VoiceFailure {
    code: VoiceFailureCode,
    message: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum VoiceFailureCode {
    InvalidInput,
    /// Another recording is still on.
    Busy,
    Internal,
}

impl VoiceFailure {
    fn new(code: VoiceFailureCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl From<BadArgument> for VoiceFailure {
    /// Without the error, which can quote the argument.
    fn from(_: BadArgument) -> Self {
        Self::new(VoiceFailureCode::InvalidInput, "an argument is missing")
    }
}

impl From<Busy> for VoiceFailure {
    fn from(_: Busy) -> Self {
        Self::new(VoiceFailureCode::Busy, "another recording is still on")
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use deskloom_core::calendar::{Access, AccessStatus};
    use deskloom_core::fake::FakeCalendar;
    use deskloom_core::voice::Recognizer;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };

    use super::*;

    #[derive(Default)]
    struct FakeRecognizer(Mutex<Vec<String>>);

    impl Recognizer for FakeRecognizer {
        fn is_supported(&self) -> bool {
            true
        }
        fn start(&self, id: &str) {
            self.0.lock().unwrap().push(format!("start {id}"));
        }
        fn stop(&self, id: &str) {
            self.0.lock().unwrap().push(format!("stop {id}"));
        }
        fn cancel(&self, id: &str) {
            self.0.lock().unwrap().push(format!("cancel {id}"));
        }
    }

    fn call(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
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
    fn the_commands_run_one_recording_at_a_time_and_a_new_page_ends_it() {
        let recognizer = Arc::new(FakeRecognizer::default());
        let denied = Access {
            events: AccessStatus::Denied,
            reminders: AccessStatus::Denied,
        };
        let calendar = Arc::new(FakeCalendar::new(denied, vec![]));
        let app = crate::commands::register(mock_builder(), calendar)
            .manage(Voice::new(recognizer.clone()))
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let start = |id| {
            let args = json!({ "id": id, "onEvent": "__CHANNEL__:1" });
            call(&window, "start_voice", args)
        };

        assert_eq!(start("a"), Ok(Value::Null));
        assert_eq!(start("b").unwrap_err()["code"], "busy");
        assert_eq!(
            call(&window, "stop_voice", json!({ "id": "a" })),
            Ok(Value::Null)
        );
        assert_eq!(
            call(&window, "cancel_voice", json!({ "id": "a" })),
            Ok(Value::Null)
        );
        assert_eq!(start("b"), Ok(Value::Null));
        assert_eq!(call(&window, "voice_supported", json!({})), Ok(json!(true)));
        assert_eq!(start("c"), Ok(Value::Null));
        assert_eq!(
            *recognizer.0.lock().unwrap(),
            ["start a", "stop a", "cancel a", "start b", "cancel b", "start c"]
        );

        let error = call(&window, "stop_voice", json!({ "id": ["금요일"] })).unwrap_err();
        assert_eq!(error["code"], "invalidInput");
        assert!(!error.to_string().contains("금요일"));
    }
}
