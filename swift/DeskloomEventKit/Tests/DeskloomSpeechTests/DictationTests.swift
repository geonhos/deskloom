import AVFAudio
import Foundation
import Speech
import Testing
import os

@testable import DeskloomSpeech

/// Sound without a microphone. It goes on until something ends it.
@available(macOS 26, iOS 26, *)
private final class FakeSource: AudioSource {
    struct State {
        var output: AsyncStream<AnalyzerInput>.Continuation?
        var onEnd: (@Sendable (EndReason) -> Void)?
        var isOpened = false
        var isClosed = false
    }

    let state = OSAllocatedUnfairLock(initialState: State())
    let hasAccess: Bool
    let failure: EndReason?

    init(hasAccess: Bool = true, failure: EndReason? = nil) {
        self.hasAccess = hasAccess
        self.failure = failure
    }

    func requestAccess() async -> Bool { hasAccess }

    func open(
        format: AVAudioFormat, onStart: @escaping @Sendable () -> Void,
        onEnd: @escaping @Sendable (EndReason) -> Void
    ) throws -> AsyncStream<AnalyzerInput> {
        if let failure { throw failure }
        let (input, output) = AsyncStream.makeStream(of: AnalyzerInput.self)
        state.withLock { ($0.output, $0.onEnd, $0.isOpened) = (output, onEnd, true) }
        onStart()
        return input
    }

    func close() {
        state.withLock { state in
            state.isClosed = true
            state.output?.finish()
        }
    }

    /// As when a call comes in.
    func breakOff(_ reason: EndReason) {
        state.withLock { $0.onEnd }?(reason)
        close()
    }
}

/// Hears "가" while there is sound, and "가나" when it has ended.
@available(macOS 26, iOS 26, *)
private struct FakeTranscriber: Transcriber {
    enum Ending { case complete, fails, hangs }

    var ending = Ending.complete
    var needsModel = false

    func prepare(onProgress: @escaping @Sendable (Double) -> Void) async throws -> Readiness {
        if needsModel {
            onProgress(0.5)
            return .installed
        }
        return .ready(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!)
    }

    func transcribe(
        _ input: AsyncStream<AnalyzerInput>, onText: @escaping @Sendable (String) -> Void
    ) async throws {
        onText("가")
        for await _ in input {}
        try Task.checkCancellation()
        switch ending {
        case .complete: onText("가나")
        case .fails: throw EndReason.failed
        case .hangs: try await Task.sleep(for: .seconds(3600))
        }
    }
}

/// Runs a session, calls `act` when the first text is there, and returns all events.
@available(macOS 26, iOS 26, *)
private func events(
    source: any AudioSource, transcriber: any Transcriber, finalLimit: Duration = .seconds(60),
    act: (Dictation) -> Void = { _ in }
) async -> [SpeechEvent] {
    let (events, output) = AsyncStream.makeStream(of: SpeechEvent.self)
    let dictation = Dictation(source: source, transcriber: transcriber, finalLimit: finalLimit) {
        output.yield($0)
        if case .ended = $0 { output.finish() }
    }
    dictation.start()
    var all: [SpeechEvent] = []
    var hasText = false
    for await event in events {
        all.append(event)
        if case .text = event, !hasText {
            hasText = true
            act(dictation)
        }
    }
    return all
}

@available(macOS 26, iOS 26, *)
@Test func theUsersEndWaitsForTheFinalText() async {
    let source = FakeSource()
    let all = await events(source: source, transcriber: FakeTranscriber()) { $0.stop() }
    #expect(all == [.recording, .text("가"), .text("가나"), .ended(.finished)])
    #expect(source.state.withLock { $0.isClosed })
}

@available(macOS 26, iOS 26, *)
@Test(arguments: [EndReason.interrupted, .noMicrophone, .background, .asleep])
func anotherEndKeepsTheTextAndTellsWhyAlsoWhenTheUserEndsItToo(reason: EndReason) async {
    let source = FakeSource()
    let all = await events(source: source, transcriber: FakeTranscriber()) {
        source.breakOff(reason)
        $0.stop()
    }
    #expect(all == [.recording, .text("가"), .text("가나"), .ended(reason)])
}

@available(macOS 26, iOS 26, *)
@Test(arguments: [true, false])
func lastWordsThatDoNotComeMakeTheEndAFailure(hangs: Bool) async {
    let transcriber = FakeTranscriber(ending: hangs ? .hangs : .fails)
    let limit = Duration.milliseconds(hangs ? 10 : 60_000)
    let all = await events(source: FakeSource(), transcriber: transcriber, finalLimit: limit) {
        $0.stop()
    }
    #expect(all == [.recording, .text("가"), .ended(.failed)])
}

@available(macOS 26, iOS 26, *)
@Test func nothingIsRecordedWithoutAccessOrWithoutTheModelOrWithoutAMicrophone() async {
    let denied = FakeSource(hasAccess: false)
    #expect(await events(source: denied, transcriber: FakeTranscriber()) == [.ended(.denied)])
    #expect(!denied.state.withLock { $0.isOpened })

    let waiting = FakeSource()
    let installed = await events(source: waiting, transcriber: FakeTranscriber(needsModel: true))
    #expect(installed == [.downloading(progress: 0.5), .ended(.modelReady)])
    #expect(!waiting.state.withLock { $0.isOpened })

    let missing = FakeSource(failure: .noMicrophone)
    #expect(await events(source: missing, transcriber: FakeTranscriber()) == [.ended(.noMicrophone)])
}

@available(macOS 26, iOS 26, *)
@Test func aCancelClosesTheSourceAtOnceAndNothingComesAfterIt() async throws {
    let source = FakeSource()
    let (events, output) = AsyncStream.makeStream(of: SpeechEvent.self)
    let isDone = OSAllocatedUnfairLock(initialState: false)
    let transcriber = NotifyingTranscriber { isDone.withLock { $0 = true } }
    let dictation = Dictation(source: source, transcriber: transcriber) { output.yield($0) }
    dictation.start()
    var iterator = events.makeAsyncIterator()
    while let event = await iterator.next(), event != .text("가") {}

    dictation.cancel()
    #expect(source.state.withLock { $0.isClosed })
    let deadline = ContinuousClock.now + .seconds(10)
    while !isDone.withLock({ $0 }), .now < deadline { await Task.yield() }
    #expect(isDone.withLock { $0 })
    output.finish()
    #expect(await iterator.next() == nil)
}

/// Still sends its last text after a cancel.
@available(macOS 26, iOS 26, *)
private struct NotifyingTranscriber: Transcriber {
    let onDone: @Sendable () -> Void

    func prepare(onProgress: @escaping @Sendable (Double) -> Void) async throws -> Readiness {
        try await FakeTranscriber().prepare(onProgress: onProgress)
    }

    func transcribe(
        _ input: AsyncStream<AnalyzerInput>, onText: @escaping @Sendable (String) -> Void
    ) async throws {
        onText("가")
        for await _ in input {}
        onText("늦은 글")
        onDone()
    }
}

/// Tells about its start on the queue that its end waits for, as the microphone does.
@available(macOS 26, iOS 26, *)
private final class QueueSource: AudioSource {
    private let queue = DispatchQueue(label: "test")

    func requestAccess() async -> Bool { true }

    func open(
        format: AVAudioFormat, onStart: @escaping @Sendable () -> Void,
        onEnd: @escaping @Sendable (EndReason) -> Void
    ) throws -> AsyncStream<AnalyzerInput> {
        queue.sync { onStart() }
        return AsyncStream { $0.finish() }
    }

    func close() { queue.sync {} }
}

/// The receiver holds its own lock during a cancel, and its events wait for that lock.
@available(macOS 26, iOS 26, *)
@Test func aCancelDoesNotWaitForTheReceiverOfTheEvents() async {
    let isBlocked = DispatchSemaphore(value: 0)
    let mayGoOn = DispatchSemaphore(value: 0)
    let dictation = Dictation(source: QueueSource(), transcriber: FakeTranscriber()) { _ in
        isBlocked.signal()
        mayGoOn.wait()
    }
    let result = await withCheckedContinuation { continuation in
        Thread.detachNewThread {
            dictation.start()
            isBlocked.wait()
            let isDone = DispatchSemaphore(value: 0)
            Thread.detachNewThread {
                dictation.cancel()
                isDone.signal()
            }
            let result = isDone.wait(timeout: .now() + 5)
            mayGoOn.signal()
            continuation.resume(returning: result)
        }
    }
    #expect(result == .success)
}

@Test func eventsHaveTheJSONShapeTheRustSideReads() {
    #expect(SpeechEvent.recording.json(id: "a") == #"{"id":"a","kind":"recording"}"#)
    #expect(
        SpeechEvent.downloading(progress: 0.5).json(id: "a")
            == #"{"id":"a","kind":"downloading","progress":0.5}"#)
    #expect(
        SpeechEvent.text("금요일 \"3시\"").json(id: "a")
            == #"{"id":"a","kind":"text","text":"금요일 \"3시\""}"#)
    #expect(
        SpeechEvent.ended(.noMicrophone).json(id: "a")
            == #"{"id":"a","kind":"ended","reason":"noMicrophone"}"#)
}
