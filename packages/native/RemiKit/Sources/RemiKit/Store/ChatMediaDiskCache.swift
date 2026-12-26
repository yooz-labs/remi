import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import os

/// Bounded 48 MiB `NSCache` of small ImageIO previews for on-screen chat images (ADR 0054).
public final class ChatMediaPreviewCache: @unchecked Sendable {
    public static let defaultMaxBytes = 48 * 1024 * 1024

    public let maxBytes: Int
    private let cache = NSCache<NSString, CGImage>()
    // NSCache also responds to memory pressure, but its cost limit is advisory.
    // Account for every insertion and evict explicitly to make the byte ceiling strict.
    private struct Budget: Sendable {
        var cost: [String: Int] = [:]
        var recency: [String] = []
        var bytes = 0

        mutating func remove(_ key: String) {
            bytes -= cost.removeValue(forKey: key) ?? 0
            recency.removeAll { $0 == key }
        }
    }
    private let budget = OSAllocatedUnfairLock(initialState: Budget())

    public init(maxBytes: Int = defaultMaxBytes) {
        self.maxBytes = max(0, maxBytes)
        cache.totalCostLimit = self.maxBytes
    }

    var accountedBytes: Int { budget.withLock { $0.bytes } }

    public func preview(machineID: String, sessionID: String, ref: String) -> CGImage? {
        let key = Self.key(machineID, sessionID, ref)
        return budget.withLock { budget in
            let image = cache.object(forKey: key as NSString)
            if image != nil {
                budget.recency.removeAll { $0 == key }
                budget.recency.append(key)
            } else {
                budget.remove(key)
            }
            return image
        }
    }

    public func store(_ image: CGImage, machineID: String, sessionID: String, ref: String) {
        let key = Self.key(machineID, sessionID, ref)
        let (cost, overflow) = image.bytesPerRow.multipliedReportingOverflow(by: image.height)
        budget.withLock { budget in
            budget.remove(key)
            cache.removeObject(forKey: key as NSString)
            guard !overflow, cost <= maxBytes else { return }
            while budget.bytes > maxBytes - cost, let oldest = budget.recency.first {
                budget.remove(oldest)
                cache.removeObject(forKey: oldest as NSString)
            }
            cache.setObject(image, forKey: key as NSString, cost: cost)
            budget.cost[key] = cost
            budget.bytes += cost
            budget.recency.append(key)
        }
    }

    public func remove(machineID: String, sessionID: String, ref: String) {
        let key = Self.key(machineID, sessionID, ref)
        budget.withLock { budget in
            budget.remove(key)
            cache.removeObject(forKey: key as NSString)
        }
    }

    func removeAll() {
        budget.withLock { budget in
            budget = Budget()
            cache.removeAllObjects()
        }
    }

    private static func key(_ machineID: String, _ sessionID: String, _ ref: String) -> String {
        "\(machineID)\0\(sessionID)\0\(ref)"
    }
}

/// Protected image cache (ADR 0054). The app owns the directory in one process and
/// keeps one actor for it. Admission inventories the whole tree before allocating a
/// temporary, so a failed listing or deletion cannot leave a usable partial count.
public actor ChatMediaDiskCache {
    public static let defaultMaxBytes = 200 * 1024 * 1024
    private static let headerBytes = 34
    private static let openFlags = O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC
    private static let directoryFlags = O_RDONLY | O_DIRECTORY | openFlags
    private struct MissingRoot: Error {}
    private static let backupAttribute = "com.apple.metadata:com_apple_backup_excludeItem"

    public struct ProtectedItem: Sendable, Hashable {
        public let machineKey: Data
        public let sessionId: String
        public let binding: ChatMediaBinding
        public let ref: String
        public init(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
            self.machineKey = machineKey; self.sessionId = sessionId; self.binding = binding; self.ref = ref
        }
    }

    public struct WriteTicket: Sendable {
        fileprivate let machineKey: Data
        fileprivate let generation: UUID
    }

    public struct LoadedPreview: @unchecked Sendable {
        public let preview: CGImage
        public let width: Int
        public let height: Int
        public let mediaType: ChatMediaType
    }

    public struct FileOps: Sendable {
        public var createDirectory: @Sendable (Int32, String) throws -> Void
        public var openTempFile: @Sendable (Int32, String) throws -> Int32
        public var protectEmptyFile: @Sendable (Int32) throws -> Void
        public var excludeFromBackup: @Sendable (Int32) throws -> Void
        public var writeAll: @Sendable (Int32, Data) throws -> Void
        public var renameFile: @Sendable (Int32, String, String) throws -> Void
        public var unlinkFile: @Sendable (Int32, String, Int32) -> Bool
        public var touchFile: @Sendable (Int32) -> Void
        public var list: @Sendable (Int32) throws -> [String]

        public static let live = FileOps(
            createDirectory: { parent, name in
                guard mkdirat(parent, name, 0o700) == 0 || errno == EEXIST else { throw posixError() }
            },
            openTempFile: { parent, name in
                let fd = openat(parent, name, O_WRONLY | O_CREAT | O_EXCL | openFlags, 0o600)
                guard fd >= 0 else { throw posixError() }
                return fd
            },
            protectEmptyFile: { fd in
                #if os(iOS)
                guard fcntl(fd, F_SETPROTECTIONCLASS, Int32(1)) == 0,
                      fcntl(fd, F_GETPROTECTIONCLASS) == 1 else { throw posixError() }
                #endif
            },
            excludeFromBackup: { fd in
                // Same inode attribute as URLResourceValues.isExcludedFromBackup.
                let value = try PropertyListSerialization.data(
                    fromPropertyList: "com.apple.backupd", format: .binary, options: 0
                )
                guard value.withUnsafeBytes({ fsetxattr(fd, backupAttribute, $0.baseAddress, $0.count, 0, 0) }) == 0
                else { throw posixError() }
            },
            writeAll: { fd, data in
                try data.withUnsafeBytes { raw in
                    var offset = 0
                    while offset < raw.count {
                        let n = write(fd, raw.baseAddress?.advanced(by: offset), raw.count - offset)
                        if n > 0 { offset += n }
                        else if n == 0 || errno != EINTR { throw posixError() }
                    }
                }
                guard fsync(fd) == 0 else { throw posixError() }
            },
            renameFile: { parent, from, to in
                guard renameat(parent, from, parent, to) == 0 else { throw posixError() }
            },
            unlinkFile: { parent, name, flags in unlinkat(parent, name, flags) == 0 || errno == ENOENT },
            touchFile: { _ = futimens($0, nil) },
            list: { fd in
                // A new open has its own enumeration offset.
                let copy = openat(fd, ".", directoryFlags)
                guard copy >= 0 else { throw posixError() }
                guard let stream = fdopendir(copy) else {
                    let error = posixError()
                    close(copy)
                    throw error
                }
                defer { closedir(stream) }
                var names: [String] = []
                while true {
                    errno = 0
                    guard let entry = readdir(stream) else {
                        if errno != 0 { throw posixError() }
                        return names
                    }
                    let name = withUnsafeBytes(of: &entry.pointee.d_name) { raw in
                        String(validatingCString: raw.baseAddress!.assumingMemoryBound(to: CChar.self))
                    }
                    guard let name else { throw POSIXError(.EILSEQ) }
                    if name != "." && name != ".." { names.append(name) }
                }
            }
        )
    }

    public let directory: URL
    public let maxBytes: Int
    private let ops: FileOps
    private let logSink: ChatMediaLogSink?
    private nonisolated let tickets = OSAllocatedUnfairLock(initialState: [Data: UUID]())

    public init(directory: URL, maxBytes: Int = defaultMaxBytes, fileOps: FileOps = .live, log: ChatMediaLogSink? = nil) {
        self.directory = directory; self.maxBytes = maxBytes; self.ops = fileOps; self.logSink = log
    }

    static func appCache() -> ChatMediaDiskCache {
        let base = URL.applicationSupportDirectory
        return ChatMediaDiskCache(directory: base.appendingPathComponent("RemiChatMedia", isDirectory: true))
    }

    public nonisolated func issueTicket(machineKey: Data) -> WriteTicket {
        tickets.withLock { generations in
            let generation = generations[machineKey] ?? UUID()
            generations[machineKey] = generation
            return WriteTicket(machineKey: machineKey, generation: generation)
        }
    }

    public nonisolated func invalidateMachine(machineKey: Data) {
        tickets.withLock { $0[machineKey] = nil }
    }

    public nonisolated static func machineHash(_ machineKey: Data) -> String { sha256Hex([Data("m1".utf8), machineKey]) }

    public nonisolated static func conversationHash(sessionId: String, binding: ChatMediaBinding) -> String {
        sha256Hex([Data("c1".utf8), Data(sessionId.utf8), Data(binding.harness.utf8), Data(binding.harnessSessionId.utf8)])
    }

    public nonisolated static func refHash(_ ref: String) -> String { sha256Hex([Data("r1".utf8), Data(ref.utf8)]) }

    nonisolated func fileURL(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> URL {
        directory
            .appendingPathComponent(Self.machineHash(machineKey), isDirectory: true)
            .appendingPathComponent(Self.conversationHash(sessionId: sessionId, binding: binding), isDirectory: true)
            .appendingPathComponent(Self.refHash(ref), isDirectory: false)
    }

    private nonisolated static func relativePath(_ m: Data, _ sid: String, _ b: ChatMediaBinding, _ ref: String) -> String {
        "\(machineHash(m))/\(conversationHash(sessionId: sid, binding: b))/\(refHash(ref))"
    }

    private nonisolated static func sha256Hex(_ parts: [Data]) -> String {
        var hasher = SHA256()
        for part in parts {
            var countBE = UInt32(part.count).bigEndian
            withUnsafeBytes(of: &countBE) { hasher.update(bufferPointer: $0) }
            hasher.update(data: part)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private struct FileEntry {
        let path: [String]
        let bytes: Int
        let age: timespec
        let regular: Bool

        var relativePath: String { path.joined(separator: "/") }

        func isOlder(than other: Self) -> Bool {
            if age.tv_sec != other.age.tv_sec { return age.tv_sec < other.age.tv_sec }
            if age.tv_nsec != other.age.tv_nsec { return age.tv_nsec < other.age.tv_nsec }
            return relativePath < other.relativePath
        }
    }

    func totalBytes() -> Int? {
        try? inventory().reduce(0) { $0 + $1.bytes }
    }

    func entryCount() -> Int? {
        try? inventory().filter { $0.regular && $0.path.count == 3 && !$0.path[2].hasPrefix(".tmp-") }.count
    }

    public func store(
        machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String,
        bytes: Data, mediaType: ChatMediaType, digest: String,
        ticket: WriteTicket, protectedItems: Set<ProtectedItem> = []
    ) -> Bool {
        guard (1...ChatMediaLimits.imageBytes).contains(bytes.count),
              let digestBytes = WireGuards.decodeBase64URL(digest), digestBytes.count == 32,
              ticket.machineKey == machineKey,
              tickets.withLock({ $0[machineKey] == ticket.generation }) else { return false }

        let path = Self.relativePath(machineKey, sessionId, binding, ref)
        let components = path.split(separator: "/").map(String.init)
        let size = Self.headerBytes + bytes.count
        do {
            let protected = Set(protectedItems.map { Self.relativePath($0.machineKey, $0.sessionId, $0.binding, $0.ref) })
            guard try makeRoom(for: size, keeping: protected.union([path])) else {
                logSink?("chat_media cache_full bytes=\(bytes.count)")
                return false
            }
            let stored = try withDirectory(Array(components.dropLast()), create: true) { parent in
                let temp = ".tmp-\(UUID().uuidString)"
                let fd = try ops.openTempFile(parent, temp)
                var renamed = false
                defer {
                    close(fd)
                    if !renamed { _ = ops.unlinkFile(parent, temp, 0) }
                }
                guard fchmod(fd, 0o600) == 0 else { throw Self.posixError() }
                try ops.protectEmptyFile(fd)
                try ops.excludeFromBackup(fd)
                var payload = Data([1, mediaType == .png ? 1 : 2])
                payload.append(digestBytes)
                payload.append(bytes)
                try ops.writeAll(fd, payload)
                renamed = try tickets.withLock { generations in
                    guard generations[machineKey] == ticket.generation else { return false }
                    try ops.renameFile(parent, temp, components[2])
                    return true
                }
                return renamed
            }
            if stored { logSink?("chat_media cache_stored bytes=\(bytes.count)") }
            return stored
        } catch {
            logSink?("chat_media cache_write_failed bytes=\(bytes.count)")
            return false
        }
    }

    public func loadPreview(
        machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String,
        maxPreviewPixelSize: Int = ChatMediaVerifier.defaultPreviewMaxPixelSize
    ) -> LoadedPreview? {
        guard let (bytes, mediaType) = readVerified(machineKey, sessionId, binding, ref),
              let decoded = try? ChatMediaVerifier.decodeAndPreview(
                bytes: bytes, mediaType: mediaType, maxPreviewPixelSize: maxPreviewPixelSize
              ) else { return nil }
        return LoadedPreview(preview: decoded.preview, width: decoded.decodedWidth,
                             height: decoded.decodedHeight, mediaType: mediaType)
    }

    public func loadBytes(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> Data? {
        readVerified(machineKey, sessionId, binding, ref)?.0
    }

    public func touch(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        let path = Self.relativePath(machineKey, sessionId, binding, ref)
        try? withFile(path) { _, _, fd, _ in ops.touchFile(fd) }
    }

    private func readVerified(_ machineKey: Data, _ session: String, _ binding: ChatMediaBinding, _ ref: String)
        -> (Data, ChatMediaType)? {
        let path = Self.relativePath(machineKey, session, binding, ref)
        return try? withFile(path) { parent, name, fd, info in
            let size = Int(info.st_size)
            guard (Self.headerBytes + 1...Self.headerBytes + ChatMediaLimits.imageBytes).contains(size) else {
                _ = ops.unlinkFile(parent, name, 0)
                return nil
            }
            var raw = Data(count: size)
            let didRead = raw.withUnsafeMutableBytes { buffer in
                var offset = 0
                while offset < size {
                    let n = read(fd, buffer.baseAddress?.advanced(by: offset), size - offset)
                    if n > 0 { offset += n }
                    else if n == 0 || errno != EINTR { return false }
                }
                return true
            }
            guard didRead else { return nil }
            let bytes = raw.subdata(in: Self.headerBytes..<size)
            guard raw[0] == 1, raw[1] == 1 || raw[1] == 2,
                  Data(SHA256.hash(data: bytes)) == raw.subdata(in: 2..<Self.headerBytes) else {
                _ = ops.unlinkFile(parent, name, 0)
                logSink?("chat_media cache_damaged")
                return nil
            }
            ops.touchFile(fd)
            logSink?("chat_media cache_hit bytes=\(bytes.count)")
            return (bytes, raw[1] == 1 ? .png : .jpeg)
        }
    }

    public func remove(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        let path = Self.relativePath(machineKey, sessionId, binding, ref).split(separator: "/").map(String.init)
        _ = try? unlink(path)
    }

    /// Ticket invalidation belongs to the caller, before this work is queued.
    func removeMachine(machineKey: Data) {
        _ = try? withDirectory([]) { try removeTree(parent: $0, name: Self.machineHash(machineKey)) }
    }

    func pruneAtStartup(knownKeys: @MainActor @Sendable () -> Set<Data>?) async {
        guard let root = try? withDirectory([], missingRootIsEmpty: true, { dup($0) }), root >= 0 else { return }
        defer { close(root) }
        guard let names = try? ops.list(root) else { return }
        for name in names {
            guard let keys = await knownKeys() else { return }
            if keys.contains(where: { Self.machineHash($0) == name }) { continue }
            try? removeTree(parent: root, name: name)
        }
        guard let files = try? inventory() else { return }
        for file in files where file.path.count == 3 && file.path[2].hasPrefix(".tmp-") {
            _ = try? unlink(file.path)
        }
    }

    private func makeRoom(for bytes: Int, keeping protected: Set<String>) throws -> Bool {
        guard bytes <= maxBytes else { return false }
        let files = try inventory()
        var used = files.reduce(0) { $0 + $1.bytes }
        if used <= maxBytes - bytes { return true }
        for file in files.filter({ !protected.contains($0.relativePath) }).sorted(by: { $0.isOlder(than: $1) }) {
            if used <= maxBytes - bytes { break }
            guard try unlink(file.path) else { return false }
            used -= file.bytes
        }
        return used <= maxBytes - bytes
    }

    private func inventory() throws -> [FileEntry] {
        do { return try withDirectory([], missingRootIsEmpty: true) { try scan($0, path: []) } }
        catch is MissingRoot { return [] }
    }

    private func scan(_ parent: Int32, path: [String]) throws -> [FileEntry] {
        try ops.list(parent).flatMap { name -> [FileEntry] in
            var info = stat()
            guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw Self.posixError() }
            let child = path + [name]
            if (info.st_mode & S_IFMT) == S_IFDIR {
                return try Self.withOpenedDirectory(parent, name) { try scan($0, path: child) }
            }
            return [FileEntry(path: child, bytes: Int(info.st_size), age: info.st_mtimespec,
                              regular: (info.st_mode & S_IFMT) == S_IFREG)]
        }
    }

    private func unlink(_ path: [String]) throws -> Bool {
        try withDirectory(Array(path.dropLast())) { ops.unlinkFile($0, path.last!, 0) }
    }

    private func removeTree(parent: Int32, name: String) throws {
        var info = stat()
        guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else {
            if errno == ENOENT { return }
            throw Self.posixError()
        }
        let isDirectory = (info.st_mode & S_IFMT) == S_IFDIR
        if isDirectory {
            try Self.withOpenedDirectory(parent, name) { child in
                for entry in try ops.list(child) { try? removeTree(parent: child, name: entry) }
            }
        }
        guard ops.unlinkFile(parent, name, isDirectory ? AT_REMOVEDIR : 0) else { throw POSIXError(.EIO) }
    }

    private func withFile<T>(_ path: String, _ body: (Int32, String, Int32, stat) throws -> T) throws -> T {
        let parts = path.split(separator: "/").map(String.init)
        return try withDirectory(Array(parts.dropLast())) { parent in
            let name = parts[2]
            let fd = openat(parent, name, O_RDONLY | Self.openFlags)
            guard fd >= 0 else { throw Self.posixError() }
            defer { close(fd) }
            var info = stat()
            guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
                  info.st_uid == geteuid(), info.st_nlink == 1 else { throw POSIXError(.EPERM) }
            return try body(parent, name, fd, info)
        }
    }

    /// The system's folder around the cache is opened by its path: a sandboxed app may not open the
    /// folders above it, and one of them can be a link. From the cache folder on, no link is followed.
    private func withDirectory<T>(_ path: [String], create: Bool = false, missingRootIsEmpty: Bool = false,
                                  _ body: (Int32) throws -> T) throws -> T {
        guard directory.isFileURL else { throw POSIXError(.EINVAL) }
        let container = directory.deletingLastPathComponent()
        if create { try FileManager.default.createDirectory(at: container, withIntermediateDirectories: true) }
        let base = open(container.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard base >= 0 else {
            if missingRootIsEmpty && errno == ENOENT { throw MissingRoot() }
            throw Self.posixError()
        }
        defer { close(base) }
        func walk(_ fd: Int32, _ rest: ArraySlice<String>) throws -> T {
            guard let name = rest.first else { return try body(fd) }
            var info = stat()
            if fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT {
                if create { try ops.createDirectory(fd, name) }
                else if missingRootIsEmpty && rest.startIndex == 0 { throw MissingRoot() }
            }
            return try Self.withOpenedDirectory(fd, name) { child in
                if create {
                    guard fchmod(child, 0o700) == 0 else { throw Self.posixError() }
                    try ops.excludeFromBackup(child)
                }
                return try walk(child, rest.dropFirst())
            }
        }
        return try walk(base, ([directory.lastPathComponent] + path)[...])
    }

    private static func withOpenedDirectory<T>(_ parent: Int32, _ name: String,
                                                _ body: (Int32) throws -> T) throws -> T {
        let child = openat(parent, name, directoryFlags)
        guard child >= 0 else { throw posixError() }
        defer { close(child) }
        var info = stat()
        guard fstat(child, &info) == 0, info.st_uid == geteuid() else { throw POSIXError(.EPERM) }
        return try body(child)
    }

    private static func posixError() -> POSIXError { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
}
