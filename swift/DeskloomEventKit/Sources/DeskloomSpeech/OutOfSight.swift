#if os(macOS)
    import AppKit

    /// Tells when the user can no longer see that the microphone is on. macOS has no public notification
    /// for a locked screen. A lock covers the windows of the app, puts the screens to sleep or closes the
    /// protected files, and each of these counts here.
    @available(macOS 26, *)
    final class OutOfSight: @unchecked Sendable {
        // Written only in `init`.
        private var observers: [(NotificationCenter, any NSObjectProtocol)] = []

        init(
            workspace: NotificationCenter = NSWorkspace.shared.notificationCenter,
            app: NotificationCenter = .default,
            // AppKit posts the notification that asks this on the main thread.
            isVisible: @escaping @Sendable () -> Bool = {
                MainActor.assumeIsolated { NSApplication.shared.occlusionState.contains(.visible) }
            },
            onEnd: @escaping @Sendable (EndReason) -> Void
        ) {
            func observe(
                _ center: NotificationCenter, _ name: Notification.Name, _ handle: @escaping @Sendable () -> Void
            ) {
                let observer = center.addObserver(forName: name, object: nil, queue: nil) { _ in handle() }
                observers.append((center, observer))
            }
            observe(workspace, NSWorkspace.willSleepNotification) { onEnd(.asleep) }
            observe(workspace, NSWorkspace.screensDidSleepNotification) { onEnd(.asleep) }
            // Another user took over the screen.
            observe(workspace, NSWorkspace.sessionDidResignActiveNotification) { onEnd(.background) }
            observe(app, Notification.Name.NSApplicationProtectedDataWillBecomeUnavailable) { onEnd(.background) }
            observe(app, NSApplication.didChangeOcclusionStateNotification) {
                if !isVisible() { onEnd(.background) }
            }
        }

        func stop() {
            for (center, observer) in observers { center.removeObserver(observer) }
        }
    }
#endif
