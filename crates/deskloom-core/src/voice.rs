//! The rules of a voice recording: one at a time, and nothing after its end. What the user said goes
//! to the UI as it is recognised. Errors never quote it.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

/// Listens to the microphone and turns speech into text. It tells [`Voice::receive`] what happens, on
/// a thread of its own, because `Voice` holds its lock during these calls. They return at once, but
/// for `is_supported`.
pub trait Recognizer: Send + Sync {
    /// Whether this device can write down Korean speech by itself. Waits for the system's answer.
    fn is_supported(&self) -> bool;
    /// Asks for the microphone if the user was never asked.
    fn start(&self, id: &str);
    /// The user is done. The final text is still to come, and then the end.
    fn stop(&self, id: &str);
    /// The microphone is off when this returns.
    fn cancel(&self, id: &str);
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VoiceEvent {
    /// The model for Korean is on its way. From 0 to 1.
    Downloading { progress: f64 },
    /// The microphone is on.
    Recording,
    /// All that was said so far. A later one replaces it.
    Text { text: String },
    /// The last one. The microphone is off.
    Ended { reason: EndReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    /// The user ended it, and the text is complete. Only this one may lead to a save.
    Finished,
    /// The model was missing and is there now. Nothing was recorded.
    ModelReady,
    DownloadFailed,
    /// The user or a rule of the device does not allow the microphone.
    Denied,
    /// There is none, or it changed or went away.
    NoMicrophone,
    /// A call or another app took the audio.
    Interrupted,
    /// The app went out of sight.
    Background,
    Asleep,
    Failed,
}

/// Another recording is still on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Busy;

type OnEvent = Box<dyn Fn(VoiceEvent) + Send>;

struct Session {
    id: String,
    /// The user ended it.
    is_stopping: bool,
    send: OnEvent,
}

/// Clones share their session. Its calls can wait for the audio system, so never use it on the UI
/// thread.
#[derive(Clone)]
pub struct Voice {
    recognizer: Arc<dyn Recognizer>,
    session: Arc<Mutex<Option<Session>>>,
}

impl Voice {
    pub fn new(recognizer: Arc<dyn Recognizer>) -> Self {
        Self {
            recognizer,
            session: Arc::default(),
        }
    }

    pub fn is_supported(&self) -> bool {
        self.recognizer.is_supported()
    }

    /// `id` is new for each recording. `send` gets its events, and must not use this `Voice`.
    pub fn start(&self, id: &str, send: impl Fn(VoiceEvent) + Send + 'static) -> Result<(), Busy> {
        let mut session = self.lock();
        if session.is_some() {
            return Err(Busy);
        }
        *session = Some(Session {
            id: id.to_owned(),
            is_stopping: false,
            send: Box::new(send),
        });
        self.recognizer.start(id);
        Ok(())
    }

    /// The events go on until [`VoiceEvent::Ended`]. A second call, or one for a recording that has
    /// ended, does nothing.
    pub fn stop(&self, id: &str) {
        let mut session = self.lock();
        if let Some(session) = session.as_mut().filter(|session| session.id == id) {
            if !session.is_stopping {
                session.is_stopping = true;
                self.recognizer.stop(id);
            }
        }
    }

    /// Nothing comes after this, also if the text was on its way.
    pub fn cancel(&self, id: &str) {
        let mut session = self.lock();
        if session.take_if(|session| session.id == id).is_some() {
            self.recognizer.cancel(id);
        }
    }

    /// For a UI that starts anew and knows of no recording.
    pub fn cancel_any(&self) {
        if let Some(session) = self.lock().take() {
            self.recognizer.cancel(&session.id);
        }
    }

    /// For the recogniser. Drops what comes after the end.
    pub fn receive(&self, id: &str, event: VoiceEvent) {
        let mut current = self.lock();
        let Some(session) = current.as_ref().filter(|session| session.id == id) else {
            return;
        };
        let VoiceEvent::Ended { reason } = event else {
            return (session.send)(event);
        };
        // A recogniser that stops by itself must not look like the user's own end.
        let is_users = session.is_stopping || reason != EndReason::Finished;
        let reason = if is_users { reason } else { EndReason::Failed };
        (session.send)(VoiceEvent::Ended { reason });
        *current = None;
    }

    fn lock(&self) -> MutexGuard<'_, Option<Session>> {
        self.session.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct FakeRecognizer(Mutex<Vec<String>>);

    impl FakeRecognizer {
        fn add(&self, call: &str, id: &str) {
            self.0.lock().unwrap().push(format!("{call} {id}"));
        }
    }

    impl Recognizer for FakeRecognizer {
        fn is_supported(&self) -> bool {
            true
        }
        fn start(&self, id: &str) {
            self.add("start", id);
        }
        fn stop(&self, id: &str) {
            self.add("stop", id);
        }
        fn cancel(&self, id: &str) {
            self.add("cancel", id);
        }
    }

    struct Fixture {
        voice: Voice,
        recognizer: Arc<FakeRecognizer>,
        events: Arc<Mutex<Vec<VoiceEvent>>>,
    }

    impl Fixture {
        fn new() -> Self {
            let recognizer = Arc::new(FakeRecognizer::default());
            Self {
                voice: Voice::new(recognizer.clone()),
                recognizer,
                events: Arc::default(),
            }
        }

        fn start(&self, id: &str) -> Result<(), Busy> {
            let events = self.events.clone();
            self.voice
                .start(id, move |event| events.lock().unwrap().push(event))
        }

        fn calls(&self) -> Vec<String> {
            self.recognizer.0.lock().unwrap().clone()
        }

        fn events(&self) -> Vec<VoiceEvent> {
            self.events.lock().unwrap().clone()
        }
    }

    fn text(text: &str) -> VoiceEvent {
        VoiceEvent::Text { text: text.into() }
    }

    fn ended(reason: EndReason) -> VoiceEvent {
        VoiceEvent::Ended { reason }
    }

    #[test]
    fn the_users_end_waits_for_the_final_text_and_a_second_press_changes_nothing() {
        let fixture = Fixture::new();
        fixture.start("a").unwrap();
        fixture.voice.receive("a", VoiceEvent::Recording);
        fixture.voice.receive("a", text("금요"));
        fixture.voice.stop("a");
        fixture.voice.stop("a");
        assert_eq!(fixture.start("b"), Err(Busy));
        fixture.voice.receive("a", text("금요일 치과"));
        fixture.voice.receive("a", ended(EndReason::Finished));
        fixture.voice.receive("a", ended(EndReason::Finished));
        fixture.voice.receive("a", text("늦은 글"));
        fixture.voice.stop("a");

        assert_eq!(fixture.calls(), ["start a", "stop a"]);
        assert_eq!(
            fixture.events(),
            [
                VoiceEvent::Recording,
                text("금요"),
                text("금요일 치과"),
                ended(EndReason::Finished)
            ]
        );
        assert_eq!(fixture.start("b"), Ok(()));
    }

    #[test]
    fn an_end_without_the_user_is_never_finished() {
        for (reason, expected) in [
            (EndReason::Finished, EndReason::Failed),
            (EndReason::NoMicrophone, EndReason::NoMicrophone),
        ] {
            let fixture = Fixture::new();
            fixture.start("a").unwrap();
            fixture.voice.receive("a", ended(reason));
            assert_eq!(fixture.events(), [ended(expected)]);
        }
        // The reason stays also if the user ended it a moment later.
        let fixture = Fixture::new();
        fixture.start("a").unwrap();
        fixture.voice.stop("a");
        fixture.voice.receive("a", ended(EndReason::Interrupted));
        assert_eq!(fixture.events(), [ended(EndReason::Interrupted)]);
    }

    #[test]
    fn nothing_comes_after_a_cancel_and_the_next_recording_gets_only_its_own_text() {
        let fixture = Fixture::new();
        fixture.start("a").unwrap();
        fixture.voice.stop("a");
        fixture.voice.cancel("a");
        fixture.voice.cancel("a");
        fixture.voice.receive("a", ended(EndReason::Finished));
        fixture.start("b").unwrap();
        fixture.voice.receive("a", text("앞 녹음"));
        fixture.voice.cancel("a");
        fixture.voice.receive("b", text("뒤 녹음"));

        assert_eq!(
            fixture.calls(),
            ["start a", "stop a", "cancel a", "start b"]
        );
        assert_eq!(fixture.events(), [text("뒤 녹음")]);
        fixture.voice.cancel_any();
        fixture.voice.cancel_any();
        assert_eq!(fixture.calls()[4..], ["cancel b"]);
    }
}
