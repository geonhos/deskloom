import AVFAudio
import Speech

/// Turns the sound of the source into the format of the recogniser. Not safe to share between threads.
@available(macOS 26, iOS 26, *)
final class FormatConverter {
    private let converter: AVAudioConverter

    init?(from input: AVAudioFormat, to output: AVAudioFormat) {
        guard let converter = AVAudioConverter(from: input, to: output) else { return nil }
        // Otherwise the first samples shift the time of the others.
        converter.primeMethod = .none
        converter.downmix = input.channelCount == 2
        self.converter = converter
    }

    func convert(_ buffer: AVAudioPCMBuffer) throws -> AnalyzerInput? {
        try run(buffer)
    }

    /// What the converter still holds. It takes no more sound after this.
    func flush() throws -> AnalyzerInput? {
        try run(nil)
    }

    private func run(_ buffer: AVAudioPCMBuffer?) throws -> AnalyzerInput? {
        let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer?.frameLength ?? 0) * ratio) + 1024
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
        else { throw EndReason.failed }
        // The converter calls the block only before `convert` returns, on this thread.
        nonisolated(unsafe) var next = buffer
        let isLast = buffer == nil
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, status in
            defer { next = nil }
            status.pointee = next != nil ? .haveData : isLast ? .endOfStream : .noDataNow
            return next
        }
        guard status != .error else { throw EndReason.failed }
        return output.frameLength > 0 ? AnalyzerInput(buffer: output) : nil
    }
}
