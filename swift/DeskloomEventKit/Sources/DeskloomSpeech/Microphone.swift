import AVFoundation
import Speech

#if os(macOS)
    import AppKit
    import CoreAudio
#else
    import UIKit
#endif

/// The default microphone. It stops by itself when the sound can no longer be trusted to come from
/// it, and when the user can no longer see that it is on.
@available(macOS 26, iOS 26, *)
final class Microphone: AudioSource, @unchecked Sendable {
    /// A Bluetooth headset takes a second or two.
    private static let startLimit = DispatchTimeInterval.seconds(6)

    /// Guards all of the below. Never call `close` on it.
    private let queue = DispatchQueue(label: "deskloom.microphone")
    private var isClosed = false
    private var engine: AVAudioEngine?
    /// What the recogniser takes.
    private var format: AVAudioFormat?
    /// Which microphone it was turned on with.
    private var device: String?
    private var tap: Tap?
    private var output: AsyncStream<AnalyzerInput>.Continuation?
    private var observers: [(NotificationCenter, any NSObjectProtocol)] = []
    private var onStart: (@Sendable () -> Void)?
    private var onEnd: (@Sendable (EndReason) -> Void)?
    #if os(macOS)
        private var activity: (any NSObjectProtocol)?
    #endif

    func requestAccess() async -> Bool {
        await AVCaptureDevice.requestAccess(for: .audio)
    }

    func open(
        format: AVAudioFormat,
        onStart: @escaping @Sendable () -> Void,
        onEnd: @escaping @Sendable (EndReason) -> Void
    ) throws -> AsyncStream<AnalyzerInput> {
        try queue.sync {
            guard !isClosed else { throw CancellationError() }
            let (input, output) = AsyncStream.makeStream(of: AnalyzerInput.self)
            (self.format, self.output) = (format, output)
            (self.onStart, self.onEnd) = (onStart, onEnd)
            do {
                try takeAudio()
                let engine = AVAudioEngine()
                self.engine = engine
                observe(engine)
                try start(engine)
            } catch {
                tearDown()
                throw error
            }
            device = Self.currentDevice()
            keepAwake(true)
            queue.asyncAfter(deadline: .now() + Self.startLimit) { [weak self] in
                guard let self, self.onStart != nil else { return }
                stop(.noMicrophone)
            }
            return input
        }
    }

    func close() {
        queue.sync { tearDown() }
    }

    // MARK: - On the queue

    private func start(_ engine: AVAudioEngine) throws {
        let node = engine.inputNode
        let natural = node.outputFormat(forBus: 0)
        // Without a microphone the format is empty, and the tap would crash.
        guard natural.sampleRate > 0, natural.channelCount > 0, let output, let format,
            let converter = FormatConverter(from: natural, to: format)
        else { throw EndReason.noMicrophone }
        let tap = Tap(converter: converter, output: output) { [weak self] isFailed in
            self?.queue.async { [weak self] in self?.heard(isFailed: isFailed) }
        }
        self.tap = tap
        node.installTap(onBus: 0, bufferSize: 4096, format: natural) { @Sendable buffer, _ in
            tap.take(buffer)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            throw EndReason.noMicrophone
        }
    }

    private func heard(isFailed: Bool) {
        if isFailed { return stop(.failed) }
        guard !isClosed else { return }
        onStart?()
        onStart = nil
    }

    private func stop(_ reason: EndReason) {
        guard !isClosed else { return }
        // Before the sound ends, so that whoever waits for that knows why.
        onEnd?(reason)
        tearDown()
    }

    private func tearDown() {
        guard !isClosed else { return }
        isClosed = true
        for (center, observer) in observers { center.removeObserver(observer) }
        observers = []
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        tap?.finish()
        tap = nil
        output?.finish()
        (output, onStart, onEnd) = (nil, nil, nil)
        keepAwake(false)
        releaseAudio()
    }

    /// The sample rate can change with the same microphone, for example when a headset switches to
    /// its call mode. Then the recording goes on.
    private func configurationChanged() {
        guard !isClosed, let engine else { return }
        guard device == nil || Self.currentDevice() == device else { return stop(.noMicrophone) }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        tap?.finish()
        do {
            try start(engine)
        } catch {
            stop(.noMicrophone)
        }
    }

    private func observe(
        _ center: NotificationCenter, _ name: Notification.Name, object: Any? = nil,
        _ handle: @escaping @Sendable (Microphone, Notification) -> Void
    ) {
        let observer = center.addObserver(forName: name, object: object, queue: nil) { [weak self] in
            if let self { handle(self, $0) }
        }
        observers.append((center, observer))
    }

    private func observe(
        _ center: NotificationCenter, _ name: Notification.Name, endsWith reason: EndReason
    ) {
        observe(center, name) { microphone, _ in microphone.queue.async { microphone.stop(reason) } }
    }

    private func observe(_ engine: AVAudioEngine) {
        // Not in the callback itself, where stopping the engine can deadlock.
        observe(.default, .AVAudioEngineConfigurationChange, object: engine) { microphone, _ in
            microphone.queue.async { microphone.configurationChanged() }
        }
        observeSystem()
    }

    #if os(macOS)
        private func observeSystem() {
            let workspace = NSWorkspace.shared.notificationCenter
            observe(workspace, NSWorkspace.willSleepNotification, endsWith: .asleep)
            observe(workspace, NSWorkspace.screensDidSleepNotification, endsWith: .asleep)
            // Another user took over the screen.
            observe(workspace, NSWorkspace.sessionDidResignActiveNotification, endsWith: .background)
        }

        private func takeAudio() throws {}

        private func releaseAudio() {}

        private func keepAwake(_ isOn: Bool) {
            if let activity { ProcessInfo.processInfo.endActivity(activity) }
            activity =
                isOn
                ? ProcessInfo.processInfo.beginActivity(
                    options: [.userInitiated, .idleDisplaySleepDisabled], reason: "Recording a memo"
                ) : nil
        }

        /// The one that the engine uses. `nil` if there is none.
        private static func currentDevice() -> String? {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain
            )
            var device = AudioDeviceID(kAudioObjectUnknown)
            var size = UInt32(MemoryLayout.size(ofValue: device))
            let status = AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device
            )
            return status == noErr && device != kAudioObjectUnknown ? String(device) : nil
        }
    #else
        private func observeSystem() {
            let center = NotificationCenter.default
            observe(center, UIApplication.didEnterBackgroundNotification, endsWith: .background)
            observe(center, AVAudioSession.mediaServicesWereLostNotification, endsWith: .interrupted)
            observe(center, AVAudioSession.interruptionNotification) { microphone, notification in
                let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                guard type == AVAudioSession.InterruptionType.began.rawValue else { return }
                microphone.queue.async { microphone.stop(.interrupted) }
            }
            observe(center, AVAudioSession.routeChangeNotification) { microphone, notification in
                let reason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                guard reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else {
                    return
                }
                // The device that went away can be a speaker.
                microphone.queue.async {
                    if Self.currentDevice() != microphone.device { microphone.stop(.noMicrophone) }
                }
            }
        }

        /// Fails during a call.
        private func takeAudio() throws {
            let session = AVAudioSession.sharedInstance()
            do {
                try session.setCategory(.record, mode: .default, options: .allowBluetoothHFP)
                try session.setActive(true)
            } catch {
                throw EndReason.interrupted
            }
        }

        /// Lets the music of another app go on.
        private func releaseAudio() {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }

        private func keepAwake(_ isOn: Bool) {
            Task { @MainActor in UIApplication.shared.isIdleTimerDisabled = isOn }
        }

        private static func currentDevice() -> String? {
            AVAudioSession.sharedInstance().currentRoute.inputs.first?.uid
        }
    #endif
}

/// Converts the sound on the thread that delivers it.
@available(macOS 26, iOS 26, *)
private final class Tap: @unchecked Sendable {
    // `lock` guards `converter`, which is gone once the sound has ended.
    private let lock = NSLock()
    private var converter: FormatConverter?
    private let output: AsyncStream<AnalyzerInput>.Continuation
    private let onBuffer: @Sendable (_ isFailed: Bool) -> Void

    init(
        converter: FormatConverter, output: AsyncStream<AnalyzerInput>.Continuation,
        onBuffer: @escaping @Sendable (_ isFailed: Bool) -> Void
    ) {
        (self.converter, self.output, self.onBuffer) = (converter, output, onBuffer)
    }

    func take(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard let converter else { return }
            do {
                if let input = try converter.convert(buffer) { output.yield(input) }
                onBuffer(false)
            } catch {
                onBuffer(true)
            }
        }
    }

    func finish() {
        lock.withLock {
            if let input = try? converter?.flush() { output.yield(input) }
            converter = nil
        }
    }
}
