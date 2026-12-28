#if os(macOS)
    import AppKit
    import Testing
    import os

    @testable import DeskloomSpeech

    /// The centres are the test's own, so nothing here sleeps or locks.
    @available(macOS 26, *)
    private struct Fixture {
        let workspace = NotificationCenter()
        let app = NotificationCenter()
        let isVisible = OSAllocatedUnfairLock(initialState: true)
        let reasons = OSAllocatedUnfairLock<[EndReason]>(initialState: [])

        func watch() -> OutOfSight {
            OutOfSight(
                workspace: workspace, app: app, isVisible: { [isVisible] in isVisible.withLock { $0 } }
            ) { [reasons] reason in reasons.withLock { $0.append(reason) } }
        }
    }

    @available(macOS 26, *)
    @Test func sleepAnotherUserAndALockEndARecording() {
        for (name, isOfTheApp, reason) in [
            (NSWorkspace.willSleepNotification, false, EndReason.asleep),
            (NSWorkspace.screensDidSleepNotification, false, .asleep),
            (NSWorkspace.sessionDidResignActiveNotification, false, .background),
            (Notification.Name.NSApplicationProtectedDataWillBecomeUnavailable, true, .background),
        ] {
            let fixture = Fixture()
            let watch = fixture.watch()
            (isOfTheApp ? fixture.app : fixture.workspace).post(name: name, object: nil)
            #expect(fixture.reasons.withLock { $0 } == [reason], "\(name.rawValue)")
            watch.stop()
            (isOfTheApp ? fixture.app : fixture.workspace).post(name: name, object: nil)
            #expect(fixture.reasons.withLock { $0 }.count == 1)
        }
    }

    /// As when the lock screen covers all windows.
    @available(macOS 26, *)
    @Test func onlyAnAppWithoutAVisibleWindowEndsARecording() {
        let fixture = Fixture()
        let watch = fixture.watch()
        defer { watch.stop() }
        let name = NSApplication.didChangeOcclusionStateNotification
        fixture.app.post(name: name, object: nil)
        #expect(fixture.reasons.withLock { $0 } == [])
        fixture.isVisible.withLock { $0 = false }
        fixture.app.post(name: name, object: nil)
        #expect(fixture.reasons.withLock { $0 } == [.background])
    }
#endif
