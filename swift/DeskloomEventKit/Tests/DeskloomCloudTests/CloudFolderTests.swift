import Foundation
import Testing

@testable import DeskloomCloud

private func withFolder(_ body: (URL) throws -> Void) throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try body(folder)
}

@Test func listsTheFilesOneFolderDownWithANewStampForNewContent() throws {
    try withFolder { folder in
        let device = folder.appending(path: "device")
        try FileManager.default.createDirectory(at: device, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: folder.appending(path: "deskloom.json"))
        try Data("1".utf8).write(to: device.appending(path: "a.json"))
        let first = try CloudFolder.files(in: folder.path)
        #expect(first.map(\.name) == ["device/a.json"])
        #expect(first.allSatisfy { $0.isReady })
        #expect(try CloudFolder.files(in: folder.path) == first)
        try Data("12".utf8).write(to: device.appending(path: "a.json"))
        #expect(try CloudFolder.files(in: folder.path) != first)
    }
}

@Test func waitsForAFileThatIsOnlyInTheCloud() throws {
    try withFolder { folder in
        let device = folder.appending(path: "device")
        try FileManager.default.createDirectory(at: device, withIntermediateDirectories: true)
        try Data().write(to: device.appending(path: ".a.json.icloud"))
        let files = try CloudFolder.files(in: folder.path)
        #expect(files.map(\.name) == ["device/a.json"])
        #expect(files.map(\.isReady) == [false])
    }
}

@Test func takesAnEmptyFolderAndItsOwnButNoOther() throws {
    try withFolder { folder in
        try CloudFolder.claim(folder)
        try Data().write(to: folder.appending(path: "more"))
        try CloudFolder.claim(folder)
    }
    try withFolder { folder in
        try Data().write(to: folder.appending(path: "photo.jpg"))
        #expect(throws: CloudProblem.otherFolder) { try CloudFolder.claim(folder) }
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["photo.jpg"])
    }
}
