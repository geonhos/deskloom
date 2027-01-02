#if os(iOS)
import UIKit
import UniformTypeIdentifiers

extension CloudFolder {
    /// Has the user choose the folder, which gives the app access to it. `nil` if they cancelled. Waits for
    /// the user, so not for the main thread.
    public static func choose(name: String) throws(CloudProblem) -> CloudFolder? {
        guard !Thread.isMainThread else { throw .internal }
        let answer = Answer()
        DispatchQueue.main.async { MainActor.assumeIsolated { FolderPicker.show(answer) } }
        answer.ready.wait()
        guard let result = answer.result else { throw .internal }
        guard let folder = try result.get() else { return nil }

        guard folder.startAccessingSecurityScopedResource() else { throw .folderMissing }
        var isAccepted = false
        defer { if !isAccepted { folder.stopAccessingSecurityScopedResource() } }
        guard isInCloud(folder) else { throw .notInCloud }
        try claim(folder)
        let token = try token(of: folder)
        isAccepted = true
        return CloudFolder(token: token, path: folder.path)
    }

    /// The access lasts until the app ends.
    public static func open(token: String) throws(CloudProblem) -> CloudFolder {
        var isStale = false
        guard let bookmark = Data(base64Encoded: token),
            let folder = try? URL(resolvingBookmarkData: bookmark, bookmarkDataIsStale: &isStale),
            // The folder can be among those that were deleted recently.
            !folder.pathComponents.contains(".Trash"),
            folder.startAccessingSecurityScopedResource()
        else { throw .folderMissing }
        guard FileManager.default.fileExists(atPath: folder.path) else {
            folder.stopAccessingSecurityScopedResource()
            throw .folderMissing
        }
        let current = isStale ? try self.token(of: folder) : token
        return CloudFolder(token: current, path: folder.path)
    }

    private static func token(of folder: URL) throws(CloudProblem) -> String {
        do {
            return try folder.bookmarkData().base64EncodedString()
        } catch {
            throw .internal
        }
    }
}

/// Written on the main thread before `ready` is signalled, and read after it.
private final class Answer: @unchecked Sendable {
    let ready = DispatchSemaphore(value: 0)
    var result: Result<URL?, CloudProblem>?

    func give(_ result: Result<URL?, CloudProblem>) {
        guard self.result == nil else { return }
        self.result = result
        ready.signal()
    }
}

@MainActor
private final class FolderPicker: NSObject, UIDocumentPickerDelegate {
    private static var current: FolderPicker?
    private let answer: Answer

    private init(_ answer: Answer) {
        self.answer = answer
    }

    static func show(_ answer: Answer) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var parent = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController
        while let next = parent?.presentedViewController { parent = next }
        guard let parent, current == nil else { return answer.give(.failure(.internal)) }
        let delegate = FolderPicker(answer)
        current = delegate
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
        picker.delegate = delegate
        parent.present(picker, animated: true)
    }

    private func finish(_ folder: URL?) {
        Self.current = nil
        answer.give(.success(folder))
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finish(urls.first)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finish(nil)
    }
}
#endif
