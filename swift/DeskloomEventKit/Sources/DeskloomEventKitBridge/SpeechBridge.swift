import DeskloomSpeech
import Foundation
import SwiftRs
import os

// The C functions for speech. One session at a time, which the caller sees to. Below OS 26 nothing is
// supported, and the caller does not start a session.

private typealias Callback = @convention(c) @Sendable (UnsafePointer<CChar>) -> Void

private struct Speech: Sendable {
    var callback: Callback?
    /// The `Dictation` of the session, which does not exist before OS 26.
    var session: (id: String, dictation: any Sendable)?
}

private let speech = OSAllocatedUnfairLock(initialState: Speech())

/// Waits for the system's answer, so not for the main thread.
@_cdecl("deskloom_speech_is_supported")
public func speechIsSupported() -> Bool {
    guard #available(macOS 26, iOS 26, *), !Thread.isMainThread else { return false }
    let answer = OSAllocatedUnfairLock(initialState: false)
    let ready = DispatchSemaphore(value: 0)
    Task.detached {
        let isSupported = await Dictation.isSupported()
        answer.withLock { $0 = isSupported }
        ready.signal()
    }
    _ = ready.wait(timeout: .now() + 10)
    return answer.withLock { $0 }
}

/// `callback` gets the events of all sessions as JSON, on any thread. The string is gone when it returns.
@_cdecl("deskloom_speech_observe")
public func observeSpeech(callback: @escaping @convention(c) @Sendable (UnsafePointer<CChar>) -> Void) {
    speech.withLock { $0.callback = callback }
}

@_cdecl("deskloom_speech_start")
public func startSpeech(id: SRString) {
    guard #available(macOS 26, iOS 26, *), let callback = speech.withLock({ $0.callback }) else { return }
    let id = id.toString()
    let dictation = Dictation { event in event.json(id: id).withCString { callback($0) } }
    speech.withLock { $0.session = (id, dictation) }
    dictation.start()
}

@_cdecl("deskloom_speech_stop")
public func stopSpeech(id: SRString) {
    guard #available(macOS 26, iOS 26, *) else { return }
    dictation(id.toString())?.stop()
}

@_cdecl("deskloom_speech_cancel")
public func cancelSpeech(id: SRString) {
    guard #available(macOS 26, iOS 26, *) else { return }
    dictation(id.toString())?.cancel()
}

@available(macOS 26, iOS 26, *)
private func dictation(_ id: String) -> Dictation? {
    speech.withLock { $0.session?.id == id ? $0.session?.dictation as? Dictation : nil }
}
