//! [`Recognizer`] backed by the Speech framework of OS 26. The sound stays on the device.

use std::ffi::{c_char, CStr};
use std::sync::OnceLock;

use deskloom_core::voice::{Recognizer, VoiceEvent};
use serde::Deserialize;
use swift_rs::{autoreleasepool, swift, Bool, SRString};

swift!(fn deskloom_speech_is_supported() -> Bool);
swift!(fn deskloom_speech_start(id: &SRString));
swift!(fn deskloom_speech_stop(id: &SRString));
swift!(fn deskloom_speech_cancel(id: &SRString));

extern "C" {
    fn deskloom_speech_observe(callback: extern "C" fn(*const c_char));
}

pub struct SystemRecognizer;

impl Recognizer for SystemRecognizer {
    fn is_supported(&self) -> bool {
        autoreleasepool!(unsafe { deskloom_speech_is_supported() })
    }

    fn start(&self, id: &str) {
        autoreleasepool!(unsafe { deskloom_speech_start(&id.into()) })
    }

    fn stop(&self, id: &str) {
        autoreleasepool!(unsafe { deskloom_speech_stop(&id.into()) })
    }

    fn cancel(&self, id: &str) {
        autoreleasepool!(unsafe { deskloom_speech_cancel(&id.into()) })
    }
}

type Handler = Box<dyn Fn(&str, VoiceEvent) + Send + Sync>;

static ON_EVENT: OnceLock<Handler> = OnceLock::new();

/// Calls `handler` with the id of a recording and what happened in it, on whichever thread Swift uses.
/// Only the first call has an effect, and nothing can be recorded before it.
pub fn on_event(handler: impl Fn(&str, VoiceEvent) + Send + Sync + 'static) {
    extern "C" fn happened(json: *const c_char) {
        // Swift keeps the string until this returns.
        let json = unsafe { CStr::from_ptr(json) }.to_bytes();
        if let (Some(handler), Ok(message)) = (ON_EVENT.get(), decode(json)) {
            handler(&message.id, message.event);
        }
    }
    if ON_EVENT.set(Box::new(handler)).is_ok() {
        unsafe { deskloom_speech_observe(happened) };
    }
}

#[derive(Deserialize)]
struct Message {
    id: String,
    #[serde(flatten)]
    event: VoiceEvent,
}

fn decode(json: &[u8]) -> serde_json::Result<Message> {
    serde_json::from_slice(json)
}

#[cfg(test)]
mod tests {
    use deskloom_core::voice::EndReason;

    use super::*;

    #[test]
    fn decodes_the_events_that_swift_writes() {
        let text = |text: &str| VoiceEvent::Text { text: text.into() };
        for (json, expected) in [
            (
                r#"{"id":"a","kind":"downloading","progress":0.5}"#,
                VoiceEvent::Downloading { progress: 0.5 },
            ),
            (r#"{"id":"a","kind":"recording"}"#, VoiceEvent::Recording),
            (
                r#"{"id":"a","kind":"text","text":"금요일 \"3시\""}"#,
                text("금요일 \"3시\""),
            ),
        ] {
            let message = decode(json.as_bytes()).unwrap();
            assert_eq!((message.id.as_str(), message.event), ("a", expected));
        }
    }

    /// The names of `EndReason` in Swift.
    #[test]
    fn decodes_every_reason_of_an_end() {
        for (name, reason) in [
            ("finished", EndReason::Finished),
            ("modelReady", EndReason::ModelReady),
            ("downloadFailed", EndReason::DownloadFailed),
            ("denied", EndReason::Denied),
            ("noMicrophone", EndReason::NoMicrophone),
            ("interrupted", EndReason::Interrupted),
            ("background", EndReason::Background),
            ("asleep", EndReason::Asleep),
            ("failed", EndReason::Failed),
        ] {
            let json = format!(r#"{{"id":"a","kind":"ended","reason":"{name}"}}"#);
            let event = decode(json.as_bytes()).unwrap().event;
            assert_eq!(event, VoiceEvent::Ended { reason }, "{name}");
        }
    }

    /// Goes through the real Swift library, which has no recording to stop.
    #[test]
    fn swift_ignores_a_recording_that_it_does_not_know() {
        SystemRecognizer.stop("a");
        SystemRecognizer.cancel("a");
    }
}
