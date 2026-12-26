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
    var temporaryURL: URL { directory.appendingPathComponent("profile-status.json.tmp") }
    var fileURL: URL { directory.appendingPathComponent("profile-status.json") }
    var applyFileProtection: @Sendable (URL) throws -> Void = { url in
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete],
                                              ofItemAtPath: url.path)
    }
    var excludeFromBackup: @Sendable (URL) throws -> Void = { url in
        var mutable = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutable.setResourceValues(values)
    }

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
        removeTemporaryFile()
        guard let size = try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= Self.maximumBytes,
              let data = try? Data(contentsOf: fileURL), let file = try? JSONDecoder().decode(File.self, from: data),
              file.version == Self.version else { return [] }
        return file.machines
            .filter { ProfileStatusEntry.areReadable($0.profiles) }
            .map { record in
                Record(
                    machineID: record.machineID,
                    machineKey: record.machineKey,
                    observedAt: record.observedAt,
                    profiles: record.profiles.map(\.sanitizedForStorage)
                )
            }
    }

    /// Replaces the file. When that fails the old file is deleted, so that a machine that was forgotten
    /// is not left in it.
    func save(_ records: [Record]) {
        removeTemporaryFile()
        let manager = FileManager.default
        guard !records.isEmpty else {
            try? manager.removeItem(at: fileURL)
            return
        }
        let sanitized = records.map { record in
            Record(
                machineID: record.machineID,
                machineKey: record.machineKey,
                observedAt: record.observedAt,
                profiles: record.profiles.map(\.sanitizedForStorage)
            )
        }
        do {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
            try excludeFromBackup(directory)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            try writeTemporaryFile(encoder.encode(File(version: Self.version, machines: sanitized)))
            guard rename(temporaryURL.path, fileURL.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
        } catch {
            removeTemporaryFile()
            try? manager.removeItem(at: fileURL)
        }
    }

    /// A run that ended between the write and the rename leaves this file behind. Nothing reads it.
    private func removeTemporaryFile() {
        try? FileManager.default.removeItem(at: temporaryURL)
    }

    /// Gives the file its protection while it is still empty, so that the list never lies in an open one.
    func writeTemporaryFile(_ data: Data) throws {
        let descriptor = open(temporaryURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw CocoaError(.fileWriteUnknown) }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        try applyFileProtection(temporaryURL)
        try excludeFromBackup(temporaryURL)
        try handle.write(contentsOf: data)
        try handle.close()
    }
}
