import Darwin
import Foundation

/// The last-known profile lists on disk, for an offline machine after a restart (#1789, ADR 0051).
/// For display only: ids, labels and sign-in states with their ages. No setting, guide, path or
/// credential is in it. A file that cannot be read counts as empty and is replaced by the next save.
public struct ProfileStatusCache: Sendable {
    struct Record: Codable, Sendable, Equatable {
        /// `MachineState.id`: a secure and a plain entry for one machine are two records.
        let machineID: String
        /// The key the machine proved when it sent the list.
        let machineKey: String
        /// Milliseconds since 1970, on this device's clock.
        let observedAt: Int64
        let profiles: [ProfileStatusEntry]
    }

    private struct File: Codable {
        let version: Int
        let machines: [Record]
    }

    private static let version = 1
    private static let maximumBytes = 4 * 1_048_576

    public let directory: URL
    var fileURL: URL { directory.appendingPathComponent("profile-status.json") }

    public init(directory: URL) {
        self.directory = directory
    }

    /// The app container's cache. Not shared with an extension or an app group.
    public static var shared: ProfileStatusCache {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return ProfileStatusCache(directory: base.appendingPathComponent("RemiProfileStatus", isDirectory: true))
    }

    func load() -> [Record] {
        guard let size = try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= Self.maximumBytes,
              let data = try? Data(contentsOf: fileURL), let file = try? JSONDecoder().decode(File.self, from: data),
              file.version == Self.version else { return [] }
        return file.machines.filter { ProfileStatusEntry.areReadable($0.profiles) }
    }

    /// Replaces the file. When that fails the old file is deleted, so that a machine that was forgotten
    /// is not left in it.
    func save(_ records: [Record]) {
        let manager = FileManager.default
        guard !records.isEmpty else {
            try? manager.removeItem(at: fileURL)
            return
        }
        let temporary = directory.appendingPathComponent("profile-status.json.tmp")
        do {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            let data = try encoder.encode(File(version: Self.version, machines: records))
            var attributes: [FileAttributeKey: Any] = [.posixPermissions: 0o600]
            #if os(iOS)
            attributes[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
            #endif
            guard manager.createFile(atPath: temporary.path, contents: data, attributes: attributes),
                  rename(temporary.path, fileURL.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
            var file = fileURL
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? file.setResourceValues(values)
        } catch {
            try? manager.removeItem(at: temporary)
            try? manager.removeItem(at: fileURL)
        }
    }
}
