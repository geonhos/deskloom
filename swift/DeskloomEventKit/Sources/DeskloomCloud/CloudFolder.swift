import Foundation

/// Why there is no cloud folder. The names are those of `Problem` in Rust.
public enum CloudProblem: String, Error, Encodable {
    case noDrive, notInCloud, otherFolder, folderMissing, cloudUnreadable, `internal`
}

/// A folder in the user's iCloud Drive. `token` finds it again after a restart.
public struct CloudFolder: Encodable, Equatable, Sendable {
    public let token: String
    public let path: String
}

public struct CloudFile: Encodable, Equatable, Sendable {
    /// `<folder>/<file>`, below the cloud folder.
    public let name: String
    /// Changes whenever the content does.
    public let stamp: String
    /// The content is on this device.
    public let isReady: Bool
}

extension CloudFolder {
    /// In each cloud folder of this app, so that no other folder is taken for one.
    static let marker = "deskloom.json"

    /// The files one folder down. Asks the system for those that are not on this device yet.
    public static func files(in path: String) throws -> [CloudFile] {
        let manager = FileManager.default
        let keys: Set<URLResourceKey> = [
            .isDirectoryKey, .contentModificationDateKey, .fileSizeKey, .ubiquitousItemDownloadingStatusKey,
        ]
        func list(_ folder: URL) throws -> [(URL, URLResourceValues)] {
            try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys)).compactMap {
                // One that went away after the listing.
                guard let values = try? $0.resourceValues(forKeys: keys) else { return nil }
                return ($0, values)
            }
        }
        var files: [CloudFile] = []
        for (folder, values) in try list(URL(filePath: path, directoryHint: .isDirectory))
        where values.isDirectory == true {
            guard let content = try? list(folder) else { continue }
            for (file, values) in content where values.isDirectory != true {
                let status = values.ubiquitousItemDownloadingStatus
                // An older system keeps `.a.json.icloud` in place of a file that is only in the cloud.
                let placeholder = file.lastPathComponent.wholeMatch(of: /\.(.+)\.icloud/)
                if status == .notDownloaded || status == .downloaded || placeholder != nil {
                    try? manager.startDownloadingUbiquitousItem(at: file)
                }
                let name = placeholder.map { String($0.1) } ?? file.lastPathComponent
                let modified = values.contentModificationDate?.timeIntervalSinceReferenceDate ?? 0
                files.append(
                    CloudFile(
                        name: "\(folder.lastPathComponent)/\(name)",
                        stamp: "\(modified) \(values.fileSize ?? 0)",
                        isReady: status != .notDownloaded && placeholder == nil
                    ))
            }
        }
        return files
    }

    /// Makes the folder one of this app, if it is one or still empty.
    static func claim(_ folder: URL) throws(CloudProblem) {
        let names: [String]
        do {
            names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        } catch {
            throw .cloudUnreadable
        }
        if names.contains(marker) || names.contains(".\(marker).icloud") { return }
        guard names.allSatisfy({ $0 == ".DS_Store" }) else { throw .otherFolder }
        do {
            try Data(#"{"format":1}"#.utf8).write(to: folder.appending(path: marker), options: .atomic)
        } catch {
            throw .cloudUnreadable
        }
    }
}

#if os(macOS)
extension CloudFolder {
    /// The Mac can reach iCloud Drive without asking for a folder. `name` is that of the folder there.
    public static func choose(name: String) throws(CloudProblem) -> CloudFolder? {
        let folder = try drive().appending(path: name, directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        } catch CocoaError.fileWriteFileExists {
        } catch {
            throw .cloudUnreadable
        }
        try claim(folder)
        return CloudFolder(token: name, path: folder.path)
    }

    public static func open(token: String) throws(CloudProblem) -> CloudFolder {
        let folder = try drive().appending(path: token, directoryHint: .isDirectory)
        guard FileManager.default.fileExists(atPath: folder.path) else { throw .folderMissing }
        return CloudFolder(token: token, path: folder.path)
    }

    private static func drive() throws(CloudProblem) -> URL {
        let drive = FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/Mobile Documents/com~apple~CloudDocs", directoryHint: .isDirectory)
        // The folder can stay behind after iCloud was turned off.
        guard FileManager.default.ubiquityIdentityToken != nil || isInCloud(drive),
            FileManager.default.fileExists(atPath: drive.path)
        else { throw .noDrive }
        return drive
    }
}
#endif

func isInCloud(_ url: URL) -> Bool {
    FileManager.default.isUbiquitousItem(at: url)
}
