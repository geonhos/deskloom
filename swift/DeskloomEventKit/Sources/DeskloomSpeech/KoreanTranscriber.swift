import AVFAudio
import Speech

/// Writes down Korean speech with the models of the system, on the device.
@available(macOS 26, iOS 26, *)
struct KoreanTranscriber: Transcriber {
    enum Module {
        case speech(SpeechTranscriber)
        /// For a device that cannot run the model above.
        case dictation(DictationTranscriber)

        var module: any SpeechModule {
            switch self {
            case .speech(let module): module
            case .dictation(let module): module
            }
        }
    }

    /// `nil` if this device has no Korean speech recognition of its own.
    static func module(prefersSpeech: Bool = true) async -> Module? {
        let korean = Locale(identifier: "ko-KR")
        if prefersSpeech, SpeechTranscriber.isAvailable,
            let locale = await SpeechTranscriber.supportedLocale(equivalentTo: korean)
        {
            return .speech(
                SpeechTranscriber(
                    locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults],
                    attributeOptions: []
                )
            )
        }
        guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: korean) else {
            return nil
        }
        return .dictation(DictationTranscriber(locale: locale, preset: .progressiveLongDictation))
    }

    var prefersSpeech = true

    private func module() async throws -> Module {
        guard let module = await Self.module(prefersSpeech: prefersSpeech) else { throw EndReason.failed }
        return module
    }

    func prepare(onProgress: @escaping @Sendable (Double) -> Void) async throws -> Readiness {
        let modules = [try await module().module]
        do {
            // The request also reserves the model for this app. Before that it counts as missing, even
            // if the system has it.
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules),
                await AssetInventory.status(forModules: modules) != .installed
            {
                let progress = request.progress
                let reports = Task {
                    while !Task.isCancelled {
                        onProgress(progress.fractionCompleted)
                        try await Task.sleep(for: .milliseconds(250))
                    }
                }
                defer { reports.cancel() }
                try await withTaskCancellationHandler {
                    try await request.downloadAndInstall()
                } onCancel: {
                    progress.cancel()
                }
                // It also returns when the first attempt failed and the system will try again later.
                guard await AssetInventory.status(forModules: modules) == .installed else {
                    throw EndReason.downloadFailed
                }
                return .installed
            }
        } catch {
            throw EndReason.downloadFailed
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else {
            throw EndReason.failed
        }
        return .ready(format)
    }

    func transcribe(
        _ input: AsyncStream<AnalyzerInput>, onText: @escaping @Sendable (String) -> Void
    ) async throws {
        let module = try await module()
        let analyzer = SpeechAnalyzer(modules: [module.module])
        try await withTaskCancellationHandler {
            async let texts: Void = collect(from: module, onText: onText)
            do {
                if let last = try await analyzer.analyzeSequence(input) {
                    try await analyzer.finalizeAndFinish(through: last)
                } else {
                    // There was no sound at all.
                    await analyzer.cancelAndFinishNow()
                }
            } catch {
                // So that `texts` ends too.
                await analyzer.cancelAndFinishNow()
                throw error
            }
            try await texts
        } onCancel: {
            Task { await analyzer.cancelAndFinishNow() }
        }
    }

    private func collect(from module: Module, onText: (String) -> Void) async throws {
        switch module {
        case .speech(let module): try await collect(module, text: \.text, onText: onText)
        case .dictation(let module): try await collect(module, text: \.text, onText: onText)
        }
    }

    private func collect<Source: SpeechModule>(
        _ module: Source, text: (Source.Result) -> AttributedString, onText: (String) -> Void
    ) async throws {
        var final = ""
        for try await result in module.results {
            let new = String(text(result).characters)
            if result.isFinal { final += new }
            // What is not final is replaced by the next result.
            onText(result.isFinal ? final : final + new)
        }
    }
}
