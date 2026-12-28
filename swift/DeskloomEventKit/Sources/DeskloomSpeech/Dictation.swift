import AVFAudio
import Speech
import os

/// Where the sound comes from. One for each session.
@available(macOS 26, iOS 26, *)
protocol AudioSource: Sendable {
    /// Asks the user if needed, and waits for the answer.
    func requestAccess() async -> Bool
    /// Turns the source on. The sound ends when it is closed, and when it stops by itself, which it
    /// tells `onEnd` first. Throws if it was closed before.
    func open(
        format: AVAudioFormat,
        onStart: @escaping @Sendable () -> Void,
        onEnd: @escaping @Sendable (EndReason) -> Void
    ) throws -> AsyncStream<AnalyzerInput>
    /// The source is off when this returns. Closing it again does nothing.
    func close()
}

enum Readiness {
    case ready(AVAudioFormat)
    /// The model was missing, and is installed now.
    case installed
}

@available(macOS 26, iOS 26, *)
protocol Transcriber: Sendable {
    /// Installs the model if it is missing.
    func prepare(onProgress: @escaping @Sendable (Double) -> Void) async throws -> Readiness
    /// Returns when the input has ended and `onText` got the final text. It gets all the text each time.
    func transcribe(
        _ input: AsyncStream<AnalyzerInput>, onText: @escaping @Sendable (String) -> Void
    ) async throws
}

/// One recording and its text. Nothing is written to a file, and the sound stays on the device.
@available(macOS 26, iOS 26, *)
public final class Dictation: Sendable {
    private struct State {
        /// Why the sound ended. The first reason counts.
        var end: EndReason?
        var isCancelled = false
        var task: Task<Void, Never>?
    }

    private let state = OSAllocatedUnfairLock(initialState: State())
    private let source: any AudioSource
    private let transcriber: any Transcriber
    /// How long the last words can take after the sound has ended.
    private let finalLimit: Duration
    private let send: @Sendable (SpeechEvent) -> Void
    /// The receiver can wait for a `cancel` that waits for the source, so nothing here waits for it.
    private let events = DispatchQueue(label: "deskloom.dictation.events")

    init(
        source: any AudioSource,
        transcriber: any Transcriber,
        finalLimit: Duration = .seconds(15),
        send: @escaping @Sendable (SpeechEvent) -> Void
    ) {
        self.source = source
        self.transcriber = transcriber
        self.finalLimit = finalLimit
        self.send = send
    }

    /// `send` gets the events in their order, on a thread of its own.
    public convenience init(send: @escaping @Sendable (SpeechEvent) -> Void) {
        self.init(source: Microphone(), transcriber: KoreanTranscriber(), send: send)
    }

    public static func isSupported() async -> Bool {
        await KoreanTranscriber.module() != nil
    }

    /// Call it once. Asks for the microphone if the user was never asked.
    public func start() {
        state.withLock { $0.task = Task { await run() } }
    }

    /// The user is done. The events go on until the text is complete.
    public func stop() {
        end(.finished)
        source.close()
    }

    /// Turns the microphone off and sends nothing more.
    public func cancel() {
        let task = state.withLock { state in
            state.isCancelled = true
            return state.task
        }
        source.close()
        task?.cancel()
    }

    private func end(_ reason: EndReason) {
        let task = state.withLock { state -> Task<Void, Never>? in
            guard state.end == nil else { return nil }
            state.end = reason
            return state.task
        }
        guard let task else { return }
        let limit = finalLimit
        Task {
            try? await Task.sleep(for: limit)
            task.cancel()
        }
    }

    private func report(_ event: SpeechEvent) {
        events.async {
            if !self.state.withLock({ $0.isCancelled }) { self.send(event) }
        }
    }

    private func run() async {
        let reason: EndReason
        do {
            reason = try await record()
        } catch {
            let end = state.withLock { $0.end }
            // The user ended it, but the last words can be missing.
            let isIncomplete = end == nil || end == .finished
            reason = isIncomplete ? error as? EndReason ?? .failed : end!
        }
        source.close()
        report(.ended(reason))
    }

    private func record() async throws -> EndReason {
        guard await source.requestAccess() else { return .denied }
        try Task.checkCancellation()
        let format: AVAudioFormat
        switch try await transcriber.prepare(onProgress: { self.report(.downloading(progress: $0)) }) {
        case .installed: return .modelReady
        case .ready(let compatible): format = compatible
        }
        try Task.checkCancellation()
        let input = try source.open(
            format: format, onStart: { self.report(.recording) }, onEnd: { self.end($0) }
        )
        try await transcriber.transcribe(input) { self.report(.text($0)) }
        try Task.checkCancellation()
        return state.withLock { $0.end } ?? .failed
    }
}
