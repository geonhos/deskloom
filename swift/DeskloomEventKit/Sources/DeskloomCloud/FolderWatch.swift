import Foundation
import os

#if os(iOS)
import UIKit
#endif

/// Tells when something in a folder changes, on any thread. The system also brings the changes of other
/// devices sooner to a folder that someone watches.
public final class FolderWatch: NSObject, NSFilePresenter, Sendable {
    public let presentedItemURL: URL?
    public let presentedItemOperationQueue = OperationQueue()
    private let onChange: @Sendable () -> Void

    private init(_ path: String, _ onChange: @escaping @Sendable () -> Void) {
        presentedItemURL = URL(filePath: path, directoryHint: .isDirectory)
        self.onChange = onChange
    }

    public func presentedSubitemDidChange(at url: URL) { onChange() }
    public func presentedSubitemDidAppear(at url: URL) { onChange() }
    public func presentedItemDidChange() { onChange() }

    private static let current = OSAllocatedUnfairLock<FolderWatch?>(initialState: nil)
    private static let setUp: Void = {
        #if os(iOS)
        // A watcher that cannot answer would hold up the other apps.
        let center = NotificationCenter.default
        _ = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
        ) { _ in
            if let watch = current.withLock({ $0 }) { NSFileCoordinator.removeFilePresenter(watch) }
        }
        _ = center.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil
        ) { _ in
            guard let watch = current.withLock({ $0 }) else { return }
            NSFileCoordinator.addFilePresenter(watch)
            watch.onChange()
        }
        #else
        // A Mac slows down an app without a visible window, but other devices wait for this one.
        activity.withLock {
            $0 = ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep, reason: "Syncing with other devices")
        }
        #endif
    }()
    #if os(macOS)
    private static let activity = OSAllocatedUnfairLock<(any NSObjectProtocol)?>(uncheckedState: nil)
    #endif

    /// Ends the watch before it.
    public static func start(path: String, onChange: @escaping @Sendable () -> Void) {
        _ = setUp
        let watch = FolderWatch(path, onChange)
        let old = current.withLock { current in
            defer { current = watch }
            return current
        }
        if let old { NSFileCoordinator.removeFilePresenter(old) }
        NSFileCoordinator.addFilePresenter(watch)
    }
}
