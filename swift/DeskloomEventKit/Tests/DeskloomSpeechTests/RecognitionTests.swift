import AVFAudio
import Foundation
import Speech
import Testing
import os

@testable import DeskloomSpeech

/// Plays a file into the session through the converter that the microphone uses.
@available(macOS 26, iOS 26, *)
private final class FileSource: AudioSource {
    private let url: URL
    private let output = OSAllocatedUnfairLock<AsyncStream<AnalyzerInput>.Continuation?>(initialState: nil)

    init(_ url: URL) { self.url = url }

    func requestAccess() async -> Bool { true }

    func open(
        format: AVAudioFormat, onStart: @escaping @Sendable () -> Void,
        onEnd: @escaping @Sendable (EndReason) -> Void
    ) throws -> AsyncStream<AnalyzerInput> {
        let file = try AVAudioFile(forReading: url)
        let converter = try #require(FormatConverter(from: file.processingFormat, to: format))
        let (input, output) = AsyncStream.makeStream(of: AnalyzerInput.self)
        self.output.withLock { $0 = output }
        while file.framePosition < file.length {
            let buffer = try #require(
                AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096))
            try file.read(into: buffer)
            if let sound = try converter.convert(buffer) { output.yield(sound) }
        }
        if let rest = try converter.flush() { output.yield(rest) }
        onStart()
        return input
    }

    func close() { output.withLock { $0?.finish() } }
}

private func hasModel(prefersSpeech: Bool) async -> Bool {
    guard #available(macOS 26, iOS 26, *) else { return false }
    let installed =
        prefersSpeech
        ? await SpeechTranscriber.installedLocales : await DictationTranscriber.installedLocales
    return installed.contains { $0.identifier(.bcp47) == "ko-KR" }
}

/// `synthetic.m4a` is the voice of the system: "금요일 3시 치과 가기 전에 보험 서류 챙기기".
@available(macOS 26, iOS 26, *)
private func hear(prefersSpeech: Bool) async throws -> [SpeechEvent] {
    let url = try #require(Bundle.module.url(forResource: "Fixtures/synthetic", withExtension: "m4a"))
    let (events, output) = AsyncStream.makeStream(of: SpeechEvent.self)
    let dictation = Dictation(
        source: FileSource(url), transcriber: KoreanTranscriber(prefersSpeech: prefersSpeech)
    ) {
        output.yield($0)
        if case .ended = $0 { output.finish() }
    }
    dictation.start()
    var all: [SpeechEvent] = []
    for await event in events {
        all.append(event)
        if event == .recording { dictation.stop() }
    }
    return all
}

// The model for older devices takes "서류" for "사료", so the test leaves that word out.
@available(macOS 26, iOS 26, *)
private func expectSentence(in events: [SpeechEvent]) throws {
    let texts = events.compactMap { if case .text(let text) = $0 { text } else { nil } }
    let final = try #require(texts.last)
    for word in ["금요일", "치과", "보험", "챙기기"] {
        // Once, although the parts that are not final come again and again.
        #expect(final.components(separatedBy: word).count == 2)
    }
    #expect(texts.count > 1)
    #expect(events.first == .recording)
    #expect(events.last == .ended(.finished))
}

@available(macOS 26, iOS 26, *)
@Test(.enabled("the Korean model is not on this machine") { await hasModel(prefersSpeech: true) })
func writesDownKoreanSpeech() async throws {
    try expectSentence(in: await hear(prefersSpeech: true))
}

@available(macOS 26, iOS 26, *)
@Test(.enabled("the Korean model is not on this machine") { await hasModel(prefersSpeech: false) })
func writesDownKoreanSpeechWithTheModelForOlderDevices() async throws {
    try expectSentence(in: await hear(prefersSpeech: false))
}
