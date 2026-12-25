import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import os

/// Bounded 48 MB `NSCache` of small ImageIO previews for on-screen chat images (ADR 0054).
public final class ChatMediaPreviewCache: @unchecked Sendable {
    public static let defaultMaxBytes = 48 * 1024 * 1024

    private final class Entry: @unchecked Sendable {
        let image: CGImage
        let cost: Int
        init(image: CGImage) {
            self.image = image
            self.cost = max(1, max(image.bytesPerRow, image.width * 4) * max(1, image.height))
        }
    }

    public let maxBytes: Int
    private let cache = NSCache<NSString, Entry>()
    private let trackedKeys = OSAllocatedUnfairLock<Set<String>>(initialState: [])

    public init(maxBytes: Int = defaultMaxBytes) {
        self.maxBytes = maxBytes
        cache.totalCostLimit = maxBytes
    }

    public func preview(machineID: String, sessionID: String, ref: String) -> CGImage? {
        cache.object(forKey: Self.key(machineID, sessionID, ref) as NSString)?.image
    }

    public func store(_ image: CGImage, machineID: String, sessionID: String, ref: String) {
        let key = Self.key(machineID, sessionID, ref)
        let entry = Entry(image: image)
        cache.setObject(entry, forKey: key as NSString, cost: entry.cost)
        trackedKeys.withLock { _ = $0.insert(key) }
    }

    public func remove(machineID: String, sessionID: String, ref: String) {
        let key = Self.key(machineID, sessionID, ref)
        cache.removeObject(forKey: key as NSString)
        trackedKeys.withLock { _ = $0.remove(key) }
    }

    public func removeSession(machineID: String, sessionID: String) { removePrefix("\(machineID)\0\(sessionID)\0") }
    public func removeMachine(machineID: String) { removePrefix("\(machineID)\0") }
    public func removeAll() { cache.removeAllObjects(); trackedKeys.withLock { $0.removeAll() } }

    private func removePrefix(_ prefix: String) {
        let keys = trackedKeys.withLock { state -> [String] in
            let hits = state.filter { $0.hasPrefix(prefix) }
            hits.forEach { state.remove($0) }
            return Array(hits)
        }
        keys.forEach { cache.removeObject(forKey: $0 as NSString) }
    }

    private static func key(_ machineID: String, _ sessionID: String, _ ref: String) -> String {
        "\(machineID)\0\(sessionID)\0\(ref)"
    }
}

/// Protected on-device cache for verified chat history images (ADR 0054).
///
/// The app is one process, and nothing else opens this folder. Size and age come from the file
/// system: the first use lists the tree to compute the byte sum and drop leftover temporary files,
/// and this single actor carries the sum and modification timestamps in memory.
///
/// Path: `<cache>/<SHA-256(machineKey)>/<SHA-256(session + conversation)>/<SHA-256(ref)>` (hex).
/// File: 34-byte header (`[version: 1][type: 1 (png=1, jpeg=2)][sha256: 32]`) + image bytes.
/// Every open uses `O_NOFOLLOW | O_NONBLOCK`; symlink folders are never entered.
public actor ChatMediaDiskCache {
    public static let defaultMaxBytes = 200 * 1024 * 1024
    private static let headerVersion: UInt8 = 1
    private static let headerBytes = 34
    private static let dirOpenFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC

    public struct ProtectedItem: Sendable, Hashable {
        public let machineKey: Data
        public let sessionId: String
        public let binding: ChatMediaBinding
        public let ref: String
        public init(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
            self.machineKey = machineKey; self.sessionId = sessionId; self.binding = binding; self.ref = ref
        }
    }

    /// Ticket issued for one `{machineKey, sessionId, binding}` object; removals void it synchronously.
    public struct WriteTicket: Sendable, Hashable {
        fileprivate let machineHex: String
        fileprivate let convHex: String
        fileprivate let globalEpoch: UInt64
        fileprivate let machineEpoch: UInt64
        fileprivate let convEpoch: UInt64
    }

    public struct LoadedPreview: @unchecked Sendable {
        public let preview: CGImage
        public let width: Int
        public let height: Int
        public let mediaType: ChatMediaType
        public let byteLength: Int
        public let digest: String
    }

    /// File-system seam used directly in production and wrapped by tests for empty-file inspection
    /// and per-call failure injection.
    public struct FileOps: Sendable {
        public var createDirectory: @Sendable (URL) throws -> Void
        public var openTempFile: @Sendable (URL) throws -> Int32
        public var protectEmptyFile: @Sendable (Int32, URL) throws -> Void
        public var excludeFromBackup: @Sendable (URL) throws -> Void
        public var writeAll: @Sendable (Int32, Data) throws -> Void
        public var renameFile: @Sendable (URL, URL) throws -> Void
        public var unlinkFile: @Sendable (URL) -> Bool

        public static let live = FileOps(
            createDirectory: { url in
                try FileManager.default.createDirectory(
                    at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]
                )
            },
            openTempFile: { url in
                let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
                guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
                guard fchmod(fd, 0o600) == 0 else {
                    let err = errno; _ = Darwin.close(fd); _ = unlink(url.path)
                    throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EPERM)
                }
                return fd
            },
            protectEmptyFile: { fd, url in
                #if os(iOS)
                if fcntl(fd, F_SETPROTECTIONCLASS, Int32(1)) != 0 {
                    #if !targetEnvironment(simulator)
                    throw CocoaError(.fileWriteNoPermission)
                    #endif
                }
                #endif
                try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            },
            excludeFromBackup: { url in
                var mutable = url
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try mutable.setResourceValues(values)
            },
            writeAll: { fd, data in
                try data.withUnsafeBytes { raw in
                    guard let base = raw.baseAddress else { return }
                    var offset = 0
                    while offset < raw.count {
                        let n = write(fd, base.advanced(by: offset), raw.count - offset)
                        if n > 0 { offset += n }
                        else if n < 0 && errno == EINTR { continue }
                        else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
                    }
                }
                guard fsync(fd) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            },
            renameFile: { from, to in
                guard rename(from.path, to.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            },
            unlinkFile: { url in unlink(url.path) == 0 || errno == ENOENT }
        )
    }

    private struct TicketState {
        var globalEpoch: UInt64 = 0
        var machineEpochs: [String: UInt64] = [:]
        var convEpochs: [String: UInt64] = [:]
        var revokedRefs: [String: UInt64] = [:]
    }

    private struct FileMeta { var size: Int; var mtimeNs: Int64 }

    public let directory: URL
    public let maxBytes: Int
    private let ops: FileOps
    private let logSink: ChatMediaLogSink?
    private nonisolated let tickets = OSAllocatedUnfairLock(initialState: TicketState())

    private var scanned = false
    private var totalByteCount = 0
    private var files: [String: FileMeta] = [:]
    private var mtimeTick: Int64 = 0

    public init(directory: URL, maxBytes: Int = defaultMaxBytes, fileOps: FileOps = .live, log: ChatMediaLogSink? = nil) {
        self.directory = directory; self.maxBytes = maxBytes; self.ops = fileOps; self.logSink = log
    }

    public static var shared: ChatMediaDiskCache {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return ChatMediaDiskCache(directory: base.appendingPathComponent("RemiChatMedia", isDirectory: true))
    }

    // MARK: - Write Tickets

    public nonisolated func issueTicket(machineKey: Data, sessionId: String, binding: ChatMediaBinding) -> WriteTicket {
        let m = Self.machineHash(machineKey), c = Self.conversationHash(sessionId: sessionId, binding: binding)
        return tickets.withLock { s in
            WriteTicket(machineHex: m, convHex: c, globalEpoch: s.globalEpoch,
                        machineEpoch: s.machineEpochs[m] ?? 0, convEpoch: s.convEpochs["\(m)/\(c)"] ?? 0)
        }
    }

    public nonisolated func invalidateRef(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        let m = Self.machineHash(machineKey), c = Self.conversationHash(sessionId: sessionId, binding: binding)
        let rel = "\(m)/\(c)/\(Self.refHash(ref))"
        tickets.withLock { $0.revokedRefs[rel] = ($0.convEpochs["\(m)/\(c)"] ?? 0) &+ 1 }
    }

    public nonisolated func invalidateConversation(machineKey: Data, sessionId: String, binding: ChatMediaBinding) {
        let key = "\(Self.machineHash(machineKey))/\(Self.conversationHash(sessionId: sessionId, binding: binding))"
        tickets.withLock { $0.convEpochs[key] = ($0.convEpochs[key] ?? 0) &+ 1 }
    }

    public nonisolated func invalidateMachine(machineKey: Data) {
        let m = Self.machineHash(machineKey)
        tickets.withLock { $0.machineEpochs[m] = ($0.machineEpochs[m] ?? 0) &+ 1 }
    }

    public nonisolated func invalidateAll() {
        tickets.withLock { s in
            s.globalEpoch &+= 1; s.machineEpochs.removeAll(); s.convEpochs.removeAll(); s.revokedRefs.removeAll()
        }
    }

    private nonisolated func isTicketValid(_ ticket: WriteTicket, refHex: String) -> Bool {
        let convKey = "\(ticket.machineHex)/\(ticket.convHex)"
        return tickets.withLock { s in
            guard s.globalEpoch == ticket.globalEpoch,
                  (s.machineEpochs[ticket.machineHex] ?? 0) == ticket.machineEpoch,
                  (s.convEpochs[convKey] ?? 0) == ticket.convEpoch else { return false }
            if let revokedAt = s.revokedRefs["\(convKey)/\(refHex)"], revokedAt > ticket.convEpoch { return false }
            return true
        }
    }

    // MARK: - Path Hashing

    public nonisolated static func machineHash(_ machineKey: Data) -> String { sha256Hex([Data("m1".utf8), machineKey]) }

    public nonisolated static func conversationHash(sessionId: String, binding: ChatMediaBinding) -> String {
        sha256Hex([Data("c1".utf8), Data(sessionId.utf8), Data(binding.harness.utf8), Data(binding.harnessSessionId.utf8)])
    }

    public nonisolated static func refHash(_ ref: String) -> String { sha256Hex([Data("r1".utf8), Data(ref.utf8)]) }

    public nonisolated func fileURL(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> URL {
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

    // MARK: - Inspection & Store

    public func totalBytes() -> Int { ensureScanned(); return totalByteCount }
    public func entryCount() -> Int { ensureScanned(); return files.count }

    @discardableResult
    public func store(
        machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String,
        bytes: Data, mediaType: ChatMediaType, digest: String,
        ticket: WriteTicket, protectedItems: Set<ProtectedItem> = []
    ) -> Bool {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard (1...ChatMediaLimits.imageBytes).contains(bytes.count),
              let digestBytes = WireGuards.decodeBase64URL(digest), digestBytes.count == 32 else { return false }

        let mHex = Self.machineHash(machineKey)
        let cHex = Self.conversationHash(sessionId: sessionId, binding: binding)
        let rHex = Self.refHash(ref)
        guard ticket.machineHex == mHex, ticket.convHex == cHex, isTicketValid(ticket, refHex: rHex) else { return false }

        ensureScanned()
        let fileSize = Self.headerBytes + bytes.count
        let rel = "\(mHex)/\(cHex)/\(rHex)"
        let existingSize = files[rel]?.size ?? 0

        let protectedRels = Set(protectedItems.map { Self.relativePath($0.machineKey, $0.sessionId, $0.binding, $0.ref) })
        if totalByteCount - existingSize + fileSize > maxBytes {
            evictToFit(neededBytes: fileSize - existingSize, excluding: protectedRels.union([rel]))
        }
        guard totalByteCount - existingSize + fileSize <= maxBytes else {
            log("chat_media cache_full bytes=\(bytes.count)")
            return false
        }

        let machineDir = directory.appendingPathComponent(mHex, isDirectory: true)
        let convDir = machineDir.appendingPathComponent(cHex, isDirectory: true)
        guard ensureSafeDirectory(directory), ensureSafeDirectory(machineDir), ensureSafeDirectory(convDir) else {
            log("chat_media cache_write_failed bytes=\(bytes.count)")
            return false
        }

        var payload = Data(capacity: fileSize)
        payload.append(Self.headerVersion)
        payload.append(mediaType == .png ? 1 : 2)
        payload.append(digestBytes)
        payload.append(bytes)

        let destURL = convDir.appendingPathComponent(rHex, isDirectory: false)
        let tempURL = convDir.appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())", isDirectory: false)
        var fd: Int32 = -1
        var renamed = false
        do {
            fd = try ops.openTempFile(tempURL)
            try ops.protectEmptyFile(fd, tempURL)
            try ops.excludeFromBackup(tempURL)
            try ops.writeAll(fd, payload)
            _ = Darwin.close(fd); fd = -1
            guard isTicketValid(ticket, refHex: rHex) else { _ = ops.unlinkFile(tempURL); return false }
            try ops.renameFile(tempURL, destURL)
            renamed = true
            try ops.excludeFromBackup(destURL)
        } catch {
            if fd >= 0 { _ = Darwin.close(fd) }
            _ = ops.unlinkFile(renamed ? destURL : tempURL)
            log("chat_media cache_write_failed bytes=\(bytes.count)")
            return false
        }

        totalByteCount = totalByteCount - existingSize + fileSize
        files[rel] = FileMeta(size: fileSize, mtimeNs: nextMtimeNs())
        log("chat_media cache_stored bytes=\(bytes.count)")
        return true
    }

    // MARK: - Unified Verified Read

    public func loadPreview(
        machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String,
        maxPreviewPixelSize: Int = ChatMediaVerifier.defaultPreviewMaxPixelSize
    ) -> LoadedPreview? {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard let v = readVerifiedFile(machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref) else { return nil }
        do {
            let decoded = try ChatMediaVerifier.decodeAndPreview(
                bytes: v.bytes, mediaType: v.mediaType, maxPreviewPixelSize: maxPreviewPixelSize
            )
            log("chat_media cache_hit bytes=\(v.bytes.count)")
            return LoadedPreview(preview: decoded.preview, width: decoded.decodedWidth, height: decoded.decodedHeight,
                                 mediaType: v.mediaType, byteLength: v.bytes.count, digest: v.digest)
        } catch {
            removeVerifiedPath(rel: v.rel, url: v.url)
            log("chat_media cache_damaged bytes=\(v.bytes.count)")
            return nil
        }
    }

    public func loadBytes(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> Data? {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard let v = readVerifiedFile(machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref) else { return nil }
        log("chat_media cache_hit bytes=\(v.bytes.count)")
        return v.bytes
    }

    public func touch(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        ensureScanned()
        let m = Self.machineHash(machineKey), c = Self.conversationHash(sessionId: sessionId, binding: binding), r = Self.refHash(ref)
        let rel = "\(m)/\(c)/\(r)"
        guard files[rel] != nil, case .opened(let fd) = openSafeFile(m, c, r) else { return }
        defer { _ = Darwin.close(fd) }
        _ = futimens(fd, nil)
        files[rel]?.mtimeNs = nextMtimeNs()
    }

    private struct VerifiedFile { let rel: String; let url: URL; let bytes: Data; let mediaType: ChatMediaType; let digest: String }
    private enum OpenResult { case opened(Int32), missing, unreadable, wrongKind }

    private func readVerifiedFile(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> VerifiedFile? {
        ensureScanned()
        let m = Self.machineHash(machineKey), c = Self.conversationHash(sessionId: sessionId, binding: binding), r = Self.refHash(ref)
        let rel = "\(m)/\(c)/\(r)"
        let url = fileURL(machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        switch openSafeFile(m, c, r) {
        case .missing:
            if let old = files.removeValue(forKey: rel) { totalByteCount = max(0, totalByteCount - old.size) }
            return nil
        case .unreadable, .wrongKind:
            return nil // Locked, unreadable, or non-regular: miss and delete nothing.
        case .opened(let fd):
            defer { _ = Darwin.close(fd) }
            var info = stat()
            guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == geteuid() else { return nil }
            let size = Int(info.st_size)
            guard size >= Self.headerBytes, size <= Self.headerBytes + ChatMediaLimits.imageBytes else {
                removeVerifiedPath(rel: rel, url: url); log("chat_media cache_damaged"); return nil
            }
            var raw = Data(count: size)
            let readErr = raw.withUnsafeMutableBytes { buf -> Int32 in
                guard let base = buf.baseAddress else { return EIO }
                var offset = 0
                while offset < size {
                    let n = read(fd, base.advanced(by: offset), size - offset)
                    if n > 0 { offset += n }
                    else if n < 0 && errno == EINTR { continue }
                    else { return n < 0 ? errno : EIO }
                }
                return 0
            }
            if readErr != 0 { return nil } // Unreadable mid-read: miss, delete nothing.
            guard raw[0] == Self.headerVersion, let type: ChatMediaType = (raw[1] == 1 ? .png : (raw[1] == 2 ? .jpeg : nil)) else {
                removeVerifiedPath(rel: rel, url: url); log("chat_media cache_damaged"); return nil
            }
            let imageBytes = raw.subdata(in: Self.headerBytes..<size)
            let actualHash = Data(SHA256.hash(data: imageBytes))
            guard actualHash == raw.subdata(in: 2..<Self.headerBytes) else {
                removeVerifiedPath(rel: rel, url: url); log("chat_media cache_damaged bytes=\(imageBytes.count)"); return nil
            }
            _ = futimens(fd, nil)
            totalByteCount = totalByteCount - (files[rel]?.size ?? 0) + size
            files[rel] = FileMeta(size: size, mtimeNs: nextMtimeNs())
            return VerifiedFile(rel: rel, url: url, bytes: imageBytes, mediaType: type, digest: WireGuards.encodeBase64URL(actualHash))
        }
    }

    private func openSafeFile(_ m: String, _ c: String, _ r: String) -> OpenResult {
        let rootFD = open(directory.path, Self.dirOpenFlags)
        guard rootFD >= 0 else { return classifyOpenError(errno) }
        defer { _ = Darwin.close(rootFD) }
        let machFD = openat(rootFD, m, Self.dirOpenFlags)
        guard machFD >= 0 else { return classifyOpenError(errno) }
        defer { _ = Darwin.close(machFD) }
        let convFD = openat(machFD, c, Self.dirOpenFlags)
        guard convFD >= 0 else { return classifyOpenError(errno) }
        defer { _ = Darwin.close(convFD) }
        let fd = openat(convFD, r, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return classifyOpenError(errno) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            _ = Darwin.close(fd); return .wrongKind
        }
        return .opened(fd)
    }

    private func classifyOpenError(_ code: Int32) -> OpenResult {
        code == ENOENT ? .missing : (code == ELOOP || code == ENOTDIR ? .wrongKind : .unreadable)
    }

    // MARK: - Removal

    public func remove(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        invalidateRef(machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        ensureScanned()
        removeVerifiedPath(rel: Self.relativePath(machineKey, sessionId, binding, ref),
                           url: fileURL(machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref))
    }

    public func removeConversation(machineKey: Data, sessionId: String, binding: ChatMediaBinding) {
        invalidateConversation(machineKey: machineKey, sessionId: sessionId, binding: binding)
        ensureScanned()
        let m = Self.machineHash(machineKey), c = Self.conversationHash(sessionId: sessionId, binding: binding)
        guard let rootFD = openRootDirectoryIfReal() else { return }
        defer { _ = Darwin.close(rootFD) }
        let machFD = openat(rootFD, m, Self.dirOpenFlags)
        guard machFD >= 0 else { return }
        defer { _ = Darwin.close(machFD) }
        removeSubtree(parentFD: machFD, name: c, relPrefix: "\(m)/\(c)/")
        log("chat_media cache_removed_conversation")
    }

    public func removeMachine(machineKey: Data) {
        invalidateMachine(machineKey: machineKey)
        ensureScanned()
        let m = Self.machineHash(machineKey)
        guard let rootFD = openRootDirectoryIfReal() else { return }
        defer { _ = Darwin.close(rootFD) }
        removeSubtree(parentFD: rootFD, name: m, relPrefix: "\(m)/")
        log("chat_media cache_removed_machine")
    }

    public func pruneUnknownMachines(knownMachineKeys: Set<Data>) {
        ensureScanned()
        let allowed = Set(knownMachineKeys.map(Self.machineHash))
        guard let rootFD = openRootDirectoryIfReal() else { return }
        defer { _ = Darwin.close(rootFD) }
        for entry in listEntries(dirFD: rootFD) where !allowed.contains(entry) {
            tickets.withLock { $0.machineEpochs[entry] = ($0.machineEpochs[entry] ?? 0) &+ 1 }
            removeSubtree(parentFD: rootFD, name: entry, relPrefix: "\(entry)/")
        }
        log("chat_media cache_pruned")
    }

    public func removeAll() {
        invalidateAll()
        scanned = false
        if let rootFD = openRootDirectoryIfReal() {
            defer { _ = Darwin.close(rootFD) }
            for entry in listEntries(dirFD: rootFD) { removeSubtree(parentFD: rootFD, name: entry, relPrefix: "\(entry)/") }
        }
        files.removeAll()
        totalByteCount = 0
        log("chat_media cache_cleared")
    }

    // MARK: - Scan, Eviction & Safe Directory Helpers

    private func ensureScanned() {
        guard !scanned else { return }
        scanned = true; files.removeAll(); totalByteCount = 0
        guard let rootFD = openRootDirectoryIfReal() else { return }
        defer { _ = Darwin.close(rootFD) }
        for m in listEntries(dirFD: rootFD) {
            if m.hasPrefix(".tmp-") { _ = unlinkat(rootFD, m, 0); continue }
            let mFD = openat(rootFD, m, Self.dirOpenFlags)
            guard mFD >= 0 else { continue }
            defer { _ = Darwin.close(mFD) }
            for c in listEntries(dirFD: mFD) {
                if c.hasPrefix(".tmp-") { _ = unlinkat(mFD, c, 0); continue }
                let cFD = openat(mFD, c, Self.dirOpenFlags)
                guard cFD >= 0 else { continue }
                defer { _ = Darwin.close(cFD) }
                for r in listEntries(dirFD: cFD) {
                    if r.hasPrefix(".tmp-") { _ = unlinkat(cFD, r, 0); continue }
                    var info = stat()
                    guard fstatat(cFD, r, &info, AT_SYMLINK_NOFOLLOW) == 0,
                          (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == geteuid(), info.st_size >= 0 else { continue }
                    let size = Int(info.st_size)
                    let mtimeNs = Int64(info.st_mtimespec.tv_sec) &* 1_000_000_000 &+ Int64(info.st_mtimespec.tv_nsec)
                    files["\(m)/\(c)/\(r)"] = FileMeta(size: size, mtimeNs: mtimeNs)
                    totalByteCount += size
                }
            }
        }
    }

    private func evictToFit(neededBytes: Int, excluding protected: Set<String>) {
        guard neededBytes > 0 else { return }
        let target = maxBytes - neededBytes
        let candidates = files.filter { !protected.contains($0.key) }.sorted {
            $0.value.mtimeNs != $1.value.mtimeNs ? $0.value.mtimeNs < $1.value.mtimeNs : $0.key < $1.key
        }
        var evicted = 0
        for (rel, meta) in candidates {
            guard totalByteCount > target else { break }
            guard ops.unlinkFile(directory.appendingPathComponent(rel, isDirectory: false)) else { continue }
            files.removeValue(forKey: rel)
            totalByteCount = max(0, totalByteCount - meta.size)
            evicted += 1
        }
        if evicted > 0 { log("chat_media cache_evicted count=\(evicted)") }
    }

    private func removeVerifiedPath(rel: String, url: URL) {
        guard ops.unlinkFile(url) else { return }
        if let old = files.removeValue(forKey: rel) { totalByteCount = max(0, totalByteCount - old.size) }
    }

    private func ensureSafeDirectory(_ url: URL) -> Bool {
        var info = stat()
        if lstat(url.path, &info) != 0 {
            do { try ops.createDirectory(url) } catch { if lstat(url.path, &info) != 0 { return false } }
            guard lstat(url.path, &info) == 0 else { return false }
        }
        guard (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == geteuid() else { return false }
        if (info.st_mode & 0o7777) != 0o700, chmod(url.path, 0o700) != 0 { return false }
        do {
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            try ops.excludeFromBackup(url)
            return true
        } catch {
            return false
        }
    }

    private func openRootDirectoryIfReal() -> Int32? {
        let fd = open(directory.path, Self.dirOpenFlags)
        guard fd >= 0 else { return nil }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == geteuid() else {
            _ = Darwin.close(fd); return nil
        }
        return fd
    }

    private func removeSubtree(parentFD: Int32, name: String, relPrefix: String) {
        var info = stat()
        guard fstatat(parentFD, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return }
        if (info.st_mode & S_IFMT) != S_IFDIR {
            if unlinkat(parentFD, name, 0) == 0 {
                let rel = relPrefix.hasSuffix("/") ? String(relPrefix.dropLast()) : relPrefix
                if let old = files.removeValue(forKey: rel) { totalByteCount = max(0, totalByteCount - old.size) }
            }
            return
        }
        let childFD = openat(parentFD, name, Self.dirOpenFlags)
        guard childFD >= 0 else { return }
        for child in listEntries(dirFD: childFD) { removeSubtree(parentFD: childFD, name: child, relPrefix: "\(relPrefix)\(child)/") }
        _ = Darwin.close(childFD)
        _ = unlinkat(parentFD, name, AT_REMOVEDIR)
        for key in Array(files.keys) where key.hasPrefix(relPrefix) {
            if let old = files.removeValue(forKey: key) { totalByteCount = max(0, totalByteCount - old.size) }
        }
    }

    private func listEntries(dirFD: Int32) -> [String] {
        let dupFD = dup(dirFD)
        guard dupFD >= 0, let dir = fdopendir(dupFD) else { if dupFD >= 0 { _ = Darwin.close(dupFD) }; return [] }
        defer { closedir(dir) }
        var names: [String] = []
        while let entry = readdir(dir) {
            let name = withUnsafePointer(to: &entry.pointee.d_name) {
                $0.withMemoryRebound(to: CChar.self, capacity: Int(NAME_MAX) + 1) { String(cString: $0) }
            }
            if name != "." && name != ".." { names.append(name) }
        }
        return names
    }

    private func nextMtimeNs() -> Int64 {
        mtimeTick = max(Int64(Date().timeIntervalSince1970 * 1_000_000_000), mtimeTick + 1)
        return mtimeTick
    }

    private func log(_ line: String) { logSink?(line) }
}
