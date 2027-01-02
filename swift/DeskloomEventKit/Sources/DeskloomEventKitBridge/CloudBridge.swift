import DeskloomCloud
import Foundation
import SwiftRs

// The C functions for the folder in iCloud Drive. Each reply is `{"ok": value}` or `{"error": problem}`. They
// wait for the system or the user, so not for the main thread.

@_cdecl("deskloom_cloud_choose")
public func chooseCloudFolder(name: SRString) -> SRString {
    reply { try CloudFolder.choose(name: name.toString()) }
}

@_cdecl("deskloom_cloud_open")
public func openCloudFolder(token: SRString) -> SRString {
    reply { try CloudFolder.open(token: token.toString()) }
}

@_cdecl("deskloom_cloud_files")
public func cloudFiles(path: SRString) -> SRString {
    reply { try CloudFolder.files(in: path.toString()) }
}

/// `callback` is called on any thread.
@_cdecl("deskloom_cloud_watch")
public func watchCloudFolder(path: SRString, callback: @escaping @convention(c) @Sendable () -> Void) {
    FolderWatch.start(path: path.toString()) { callback() }
}

private func reply(_ body: () throws -> some Encodable) -> SRString {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .withoutEscapingSlashes
    let data: Data
    do {
        data = try encoder.encode(["ok": body()])
    } catch {
        // A string always encodes.
        data = try! encoder.encode(["error": error as? CloudProblem ?? .cloudUnreadable])
    }
    return SRString(String(decoding: data, as: UTF8.self))
}
