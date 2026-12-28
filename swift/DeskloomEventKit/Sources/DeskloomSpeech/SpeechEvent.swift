import Foundation

/// What happens in a session. `VoiceEvent` in crates/deskloom-core reads the same JSON.
public enum SpeechEvent: Equatable, Sendable {
    /// The model for Korean is on its way. From 0 to 1.
    case downloading(progress: Double)
    /// The microphone delivers sound.
    case recording
    /// All that was said so far. A later one replaces it.
    case text(String)
    /// The last one. The microphone is off.
    case ended(EndReason)
}

public enum EndReason: String, Error, Encodable, Sendable {
    /// The user ended it, and the text is complete.
    case finished
    /// The model was missing and is there now. Nothing was recorded.
    case modelReady
    case downloadFailed
    /// The user or a rule of the device does not allow the microphone.
    case denied
    /// There is none, or it changed or went away.
    case noMicrophone
    /// A call or another app took the audio.
    case interrupted
    case background
    case asleep
    case failed
}

extension SpeechEvent {
    private struct Message: Encodable {
        let id: String
        let kind: String
        var progress: Double?
        var text: String?
        var reason: EndReason?
    }

    /// The event of the session with this id.
    public func json(id: String) -> String {
        let message =
            switch self {
            case .downloading(let progress): Message(id: id, kind: "downloading", progress: progress)
            case .recording: Message(id: id, kind: "recording")
            case .text(let text): Message(id: id, kind: "text", text: text)
            case .ended(let reason): Message(id: id, kind: "ended", reason: reason)
            }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        // Strings and a finite number always encode.
        return String(decoding: try! encoder.encode(message), as: UTF8.self)
    }
}
