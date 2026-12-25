import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import os

/// Small decoded preview entry stored in `NSCache` (at most 48 MB total cost).
public final class ChatMediaPreviewEntry: @unchecked Sendable {
    public let image: CGImage
    public let cost: Int

    public init(image: CGImage) {
        self.image = image
        self.cost = max(1, image.bytesPerRow * image.height)
    }
}

/// Bounded `NSCache` of small ImageIO previews (48 MB default), with targeted removal on
/// conversation rotation, session clear, machine removal, and sign-out.
public final class ChatMediaPreviewCache: @unchecked Sendable {
    public static let defaultMaxBytes = 48 * 1024 * 1024

    private struct State {
        var keysByMachine: [String: Set<String>] = [:]
        var keysBySession: [MachineSessionKey: Set<String>] = [:]
    }

    private let cache = NSCache<NSString, ChatMediaPreviewEntry>()
    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    public let maxBytes: Int

    public init(maxBytes: Int = defaultMaxBytes) {
        self.maxBytes = maxBytes
        cache.totalCostLimit = maxBytes
    }

    private static func cacheKey(machineID: String, sessionID: String, ref: String) -> String {
        "\(machineID)\0\(sessionID)\0\(ref)"
    }

    public func preview(machineID: String, sessionID: String, ref: String) -> CGImage? {
        let key = Self.cacheKey(machineID: machineID, sessionID: sessionID, ref: ref)
        return cache.object(forKey: key as NSString)?.image
    }

    public func store(_ image: CGImage, machineID: String, sessionID: String, ref: String) {
        let key = Self.cacheKey(machineID: machineID, sessionID: sessionID, ref: ref)
        let entry = ChatMediaPreviewEntry(image: image)
        cache.setObject(entry, forKey: key as NSString, cost: entry.cost)
        let sessionKey = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        state.withLock {
            $0.keysByMachine[machineID, default: []].insert(key)
            $0.keysBySession[sessionKey, default: []].insert(key)
        }
    }

    public func remove(machineID: String, sessionID: String, ref: String) {
        let key = Self.cacheKey(machineID: machineID, sessionID: sessionID, ref: ref)
        cache.removeObject(forKey: key as NSString)
        let sessionKey = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        state.withLock {
            $0.keysByMachine[machineID]?.remove(key)
            $0.keysBySession[sessionKey]?.remove(key)
        }
    }

    public func removeSession(machineID: String, sessionID: String) {
        let sessionKey = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        let keys = state.withLock { state -> Set<String> in
            let removed = state.keysBySession.removeValue(forKey: sessionKey) ?? []
            if !removed.isEmpty {
                state.keysByMachine[machineID]?.subtract(removed)
            }
            return removed
        }
        for key in keys { cache.removeObject(forKey: key as NSString) }
    }

    public func removeMachine(machineID: String) {
        let keys = state.withLock { state -> Set<String> in
            let removed = state.keysByMachine.removeValue(forKey: machineID) ?? []
            state.keysBySession = state.keysBySession.filter { $0.key.machineID != machineID }
            return removed
        }
        for key in keys { cache.removeObject(forKey: key as NSString) }
    }

    public func removeAll() {
        state.withLock {
            $0.keysByMachine.removeAll()
            $0.keysBySession.removeAll()
        }
        cache.removeAllObjects()
    }
}

/// Protected on-device cache of verified chat history image files (ADR 0054, owner decision I-1).
///
/// - At most 200 MB across all machines; evicts least recently seen files that are not on screen
///   or open in the viewer.
/// - Every file name is a keyed HMAC of `(machineKey, sessionId, binding, ref)` using a random 32-byte key
///   stored beside the files; neither file names nor the index hold raw refs, paths, or digests.
/// - Files are excluded from backup, use `FileProtectionType.complete` (and Class A on iOS), and
///   have mode `0600` in a `0700` folder.
/// - All file I/O, hashing, HMAC, and ImageIO work run inside this actor, never on the main actor.
public actor ChatMediaDiskCache {
    public static let defaultMaxBytes = 200 * 1024 * 1024

    public struct ProtectedItem: Sendable, Hashable {
        public let machineKey: Data
        public let sessionId: String
        public let binding: ChatMediaBinding
        public let ref: String

        public init(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
            self.machineKey = machineKey
            self.sessionId = sessionId
            self.binding = binding
            self.ref = ref
        }
    }

    public struct LoadedImage: @unchecked Sendable {
        public let bytes: Data
        public let mediaType: ChatMediaType
        public let width: Int
        public let height: Int
        public let byteLength: Int
        public let digest: String
        public let preview: CGImage
    }

    private struct IndexEntry: Codable, Sendable, Equatable {
        let fileName: String
        let machineTag: String
        let sessionTag: String
        let conversationTag: String
        let digestTag: String
        let byteLength: Int
        let mediaType: String
        let width: Int
        let height: Int
        var lastSeen: UInt64
    }

    private struct IndexFile: Codable, Sendable {
        let version: Int
        var clock: UInt64
        var entries: [IndexEntry]
    }

    private static let indexVersion = 1
    private static let maxIndexBytes = 16 * 1024 * 1024
    private static let keyFileName = ".cache-key"
    private static let indexFileName = ".cache-index"
    private static let keyByteLength = 32

    public let directory: URL
    public let maxBytes: Int

    private let applyFileProtection: @Sendable (Int32, URL) throws -> Void
    private let excludeFromBackup: @Sendable (URL) throws -> Void
    private let writeBytes: @Sendable (Int32, Data) throws -> Void
    private let logSink: ChatMediaLogSink?

    private var loaded = false
    private var hmacKey: SymmetricKey?
    private var clock: UInt64 = 0
    private var entriesByFileName: [String: IndexEntry] = [:]

    public init(
        directory: URL,
        maxBytes: Int = defaultMaxBytes,
        applyFileProtection: (@Sendable (Int32, URL) throws -> Void)? = nil,
        excludeFromBackup: (@Sendable (URL) throws -> Void)? = nil,
        writeBytes: (@Sendable (Int32, Data) throws -> Void)? = nil,
        log: ChatMediaLogSink? = nil
    ) {
        self.directory = directory
        self.maxBytes = maxBytes
        self.applyFileProtection = applyFileProtection ?? Self.defaultApplyFileProtection
        self.excludeFromBackup = excludeFromBackup ?? Self.defaultExcludeFromBackup
        self.writeBytes = writeBytes ?? Self.defaultWriteBytes
        self.logSink = log
    }

    /// Default app-container cache directory under Application Support (never in an app group).
    public static var shared: ChatMediaDiskCache {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return ChatMediaDiskCache(directory: base.appendingPathComponent("RemiChatMedia", isDirectory: true))
    }

    // MARK: - Public API

    /// Deterministic opaque file name for `(machineKey, sessionId, binding, ref)` under this cache's random key.
    public func fileName(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) -> String? {
        ensureLoaded(creatingIfNeeded: false)
        guard let key = hmacKey else { return nil }
        return Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
    }

    public func totalBytes() -> Int {
        ensureLoaded(creatingIfNeeded: false)
        return entriesByFileName.values.reduce(0) { $0 + $1.byteLength }
    }

    public func entryCount() -> Int {
        ensureLoaded(creatingIfNeeded: false)
        return entriesByFileName.count
    }

    /// Persists one verified image file atomically with protection, backup exclusion, and mode 0600.
    /// Returns `false` (leaving no partial file) when writing fails (e.g. disk full), so the caller
    /// can show the image from memory without blocking.
    @discardableResult
    public func store(
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding,
        ref: String,
        bytes: Data,
        mediaType: ChatMediaType,
        width: Int,
        height: Int,
        digest: String,
        protectedItems: Set<ProtectedItem> = []
    ) -> Bool {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard (1...ChatMediaLimits.imageBytes).contains(bytes.count) else { return false }
        guard ensureLoaded(creatingIfNeeded: true), let key = hmacKey else {
            log("chat_media cache_write_failed bytes=\(bytes.count)")
            return false
        }

        let name = Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        let targetURL = directory.appendingPathComponent(name, isDirectory: false)
        do {
            try writeProtectedFile(bytes, to: targetURL)
        } catch {
            log("chat_media cache_write_failed bytes=\(bytes.count)")
            return false
        }

        clock &+= 1
        let entry = IndexEntry(
            fileName: name,
            machineTag: Self.computeMachineTag(key: key, machineKey: machineKey),
            sessionTag: Self.computeSessionTag(key: key, machineKey: machineKey, sessionId: sessionId),
            conversationTag: Self.computeConversationTag(
                key: key, machineKey: machineKey, sessionId: sessionId, binding: binding
            ),
            digestTag: Self.computeDigestTag(key: key, digest: digest),
            byteLength: bytes.count,
            mediaType: mediaType.rawValue,
            width: width,
            height: height,
            lastSeen: clock
        )
        let previous = entriesByFileName[name]
        entriesByFileName[name] = entry

        var protectedNames = Set(protectedItems.map {
            Self.computeFileName(key: key, machineKey: $0.machineKey, sessionId: $0.sessionId, binding: $0.binding, ref: $0.ref)
        })
        protectedNames.insert(name)
        trimLocked(protectedFileNames: protectedNames)

        if !persistIndex() {
            // Do not leave an unindexed file on disk when index update fails.
            try? FileManager.default.removeItem(at: targetURL)
            if let previous {
                entriesByFileName[name] = previous
            } else {
                entriesByFileName.removeValue(forKey: name)
            }
            log("chat_media cache_index_write_failed bytes=\(bytes.count)")
            return false
        }
        log("chat_media cache_stored bytes=\(bytes.count)")
        return true
    }

    /// Reads a cached file only when machine key, session, conversation and ref all match,
    /// re-checks its SHA-256 digest and decodes a small preview off the main actor.
    /// A damaged or mismatched file is removed immediately and returns `nil`.
    public func load(
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding,
        ref: String,
        maxPreviewPixelSize: Int = ChatMediaVerifier.defaultPreviewMaxPixelSize
    ) -> LoadedImage? {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return nil }
        let name = Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        guard var entry = entriesByFileName[name] else { return nil }

        let expectedMachine = Self.computeMachineTag(key: key, machineKey: machineKey)
        let expectedSession = Self.computeSessionTag(key: key, machineKey: machineKey, sessionId: sessionId)
        let expectedConversation = Self.computeConversationTag(
            key: key, machineKey: machineKey, sessionId: sessionId, binding: binding
        )
        guard WireGuards.same(entry.machineTag, expectedMachine),
              WireGuards.same(entry.sessionTag, expectedSession),
              WireGuards.same(entry.conversationTag, expectedConversation),
              let mediaType = ChatMediaType(rawValue: entry.mediaType)
        else {
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }

        let fileURL = directory.appendingPathComponent(name, isDirectory: false)
        guard let bytes = readVerifiedRegularFile(at: fileURL, expectedByteLength: entry.byteLength) else {
            log("chat_media cache_damaged")
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }

        let actualDigest = ChatMediaVerifier.sha256Base64URL(bytes)
        let actualDigestTag = Self.computeDigestTag(key: key, digest: actualDigest)
        guard WireGuards.same(actualDigestTag, entry.digestTag) else {
            log("chat_media cache_damaged bytes=\(bytes.count)")
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }

        guard let decoded = try? ChatMediaVerifier.decodeAndPreview(
            bytes: bytes,
            mediaType: mediaType,
            maxPreviewPixelSize: maxPreviewPixelSize
        ) else {
            log("chat_media cache_damaged bytes=\(bytes.count)")
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }

        clock &+= 1
        entry.lastSeen = clock
        entriesByFileName[name] = entry
        _ = persistIndex()
        log("chat_media cache_hit bytes=\(bytes.count)")
        return LoadedImage(
            bytes: bytes,
            mediaType: mediaType,
            width: entry.width,
            height: entry.height,
            byteLength: entry.byteLength,
            digest: actualDigest,
            preview: decoded.preview
        )
    }

    /// Reads raw verified bytes of a cached file (re-checking belonging and SHA-256 digest).
    public func loadBytes(
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding,
        ref: String
    ) -> Data? {
        precondition(!Thread.isMainThread, "ChatMediaDiskCache must never run on the main actor")
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return nil }
        let name = Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        guard var entry = entriesByFileName[name] else { return nil }
        let expectedMachine = Self.computeMachineTag(key: key, machineKey: machineKey)
        let expectedSession = Self.computeSessionTag(key: key, machineKey: machineKey, sessionId: sessionId)
        let expectedConversation = Self.computeConversationTag(
            key: key, machineKey: machineKey, sessionId: sessionId, binding: binding
        )
        guard WireGuards.same(entry.machineTag, expectedMachine),
              WireGuards.same(entry.sessionTag, expectedSession),
              WireGuards.same(entry.conversationTag, expectedConversation)
        else {
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }
        let fileURL = directory.appendingPathComponent(name, isDirectory: false)
        guard let bytes = readVerifiedRegularFile(at: fileURL, expectedByteLength: entry.byteLength) else {
            log("chat_media cache_damaged")
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }
        let actualDigest = ChatMediaVerifier.sha256Base64URL(bytes)
        guard WireGuards.same(Self.computeDigestTag(key: key, digest: actualDigest), entry.digestTag) else {
            log("chat_media cache_damaged bytes=\(bytes.count)")
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            return nil
        }
        clock &+= 1
        entry.lastSeen = clock
        entriesByFileName[name] = entry
        _ = persistIndex()
        return bytes
    }

    /// Marks an item as recently seen for LRU ordering.
    public func touch(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return }
        let name = Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        guard var entry = entriesByFileName[name] else { return }
        clock &+= 1
        entry.lastSeen = clock
        entriesByFileName[name] = entry
        _ = persistIndex()
    }

    /// Evicts least recently seen files not in `protectedItems` while total bytes exceed `maxBytes`.
    public func trim(protectedItems: Set<ProtectedItem>) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return }
        let protectedNames = Set(protectedItems.map {
            Self.computeFileName(key: key, machineKey: $0.machineKey, sessionId: $0.sessionId, binding: $0.binding, ref: $0.ref)
        })
        if trimLocked(protectedFileNames: protectedNames) {
            _ = persistIndex()
        }
    }

    /// Removes one cached file (for example after `gone` from the host).
    public func remove(machineKey: Data, sessionId: String, binding: ChatMediaBinding, ref: String) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return }
        let name = Self.computeFileName(key: key, machineKey: machineKey, sessionId: sessionId, binding: binding, ref: ref)
        if entriesByFileName[name] != nil {
            removeFileAndEntry(fileName: name)
            _ = persistIndex()
            log("chat_media cache_removed_item")
        }
    }

    /// Removes cached files for `sessionId` that belong to a different conversation (or all of them if `keeping` is nil).
    /// Also covers sessions not currently loaded in memory.
    public func removeConversation(machineKey: Data, sessionId: String, keeping binding: ChatMediaBinding? = nil) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return }
        let sessionTag = Self.computeSessionTag(key: key, machineKey: machineKey, sessionId: sessionId)
        let keepConversation = binding.map {
            Self.computeConversationTag(key: key, machineKey: machineKey, sessionId: sessionId, binding: $0)
        }
        let victims = entriesByFileName.values.filter { entry in
            guard WireGuards.same(entry.sessionTag, sessionTag) else { return false }
            if let keepConversation { return !WireGuards.same(entry.conversationTag, keepConversation) }
            return true
        }.map(\.fileName)
        guard !victims.isEmpty else { return }
        for name in victims { removeFileAndEntry(fileName: name) }
        _ = persistIndex()
        log("chat_media cache_removed_conversation count=\(victims.count)")
    }

    /// Removes every cached file belonging to `machineKey`, including sessions not in memory.
    public func removeMachine(machineKey: Data) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else { return }
        let machineTag = Self.computeMachineTag(key: key, machineKey: machineKey)
        let victims = entriesByFileName.values
            .filter { WireGuards.same($0.machineTag, machineTag) }
            .map(\.fileName)
        guard !victims.isEmpty else { return }
        for name in victims { removeFileAndEntry(fileName: name) }
        _ = persistIndex()
        log("chat_media cache_removed_machine count=\(victims.count)")
    }

    /// Sign-out: deletes every cached file, the index, and the random key.
    public func removeAll() {
        entriesByFileName.removeAll()
        hmacKey = nil
        clock = 0
        loaded = false
        let manager = FileManager.default
        if let contents = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            for item in contents {
                try? manager.removeItem(at: item)
            }
        }
        log("chat_media cache_cleared")
    }

    /// Startup cleanup: deletes any cached files whose machine is not in `knownMachineKeys`,
    /// as well as any unindexed stray files in the cache directory.
    public func pruneUnknownMachines(knownMachineKeys: Set<Data>) {
        guard ensureLoaded(creatingIfNeeded: false), let key = hmacKey else {
            removeStrayFilesWhenUnindexed()
            return
        }
        let allowedTags = Set(knownMachineKeys.map { Self.computeMachineTag(key: key, machineKey: $0) })
        let victims = entriesByFileName.values
            .filter { !allowedTags.contains($0.machineTag) }
            .map(\.fileName)
        for name in victims { removeFileAndEntry(fileName: name) }
        let removedStrays = removeStrayFiles()
        if !victims.isEmpty || removedStrays > 0 {
            _ = persistIndex()
            log("chat_media cache_pruned count=\(victims.count + removedStrays)")
        }
    }

    // MARK: - Internal helpers

    @discardableResult
    private func trimLocked(protectedFileNames: Set<String>) -> Bool {
        var currentTotal = entriesByFileName.values.reduce(0) { $0 + $1.byteLength }
        guard currentTotal > maxBytes else { return false }
        let candidates = entriesByFileName.values
            .filter { !protectedFileNames.contains($0.fileName) }
            .sorted { $0.lastSeen < $1.lastSeen }
        var evicted = 0
        for candidate in candidates {
            guard currentTotal > maxBytes else { break }
            removeFileAndEntry(fileName: candidate.fileName)
            currentTotal -= candidate.byteLength
            evicted += 1
        }
        if evicted > 0 { log("chat_media cache_evicted count=\(evicted)") }
        return evicted > 0
    }

    private func removeFileAndEntry(fileName: String) {
        entriesByFileName.removeValue(forKey: fileName)
        let url = directory.appendingPathComponent(fileName, isDirectory: false)
        try? FileManager.default.removeItem(at: url)
    }

    @discardableResult
    private func ensureLoaded(creatingIfNeeded: Bool) -> Bool {
        if loaded {
            if hmacKey != nil { return true }
            if !creatingIfNeeded { return false }
        }
        let manager = FileManager.default
        var isDir: ObjCBool = false
        let exists = manager.fileExists(atPath: directory.path, isDirectory: &isDir)
        if !exists {
            guard creatingIfNeeded else {
                loaded = true
                return false
            }
            guard prepareDirectory() else { return false }
        } else {
            guard isDir.boolValue, prepareDirectory() else { return false }
        }

        let keyURL = directory.appendingPathComponent(Self.keyFileName, isDirectory: false)
        if let keyData = readVerifiedRegularFile(at: keyURL, expectedByteLength: Self.keyByteLength) {
            hmacKey = SymmetricKey(data: keyData)
            loadIndex()
            loaded = true
            return true
        }

        guard creatingIfNeeded else {
            loaded = true
            return false
        }

        // Key is missing or corrupt: wipe any unreadable leftovers and generate a fresh random key.
        wipeContentsOnly()
        let freshKey = SymmetricKey(size: .bits256)
        let keyData = freshKey.withUnsafeBytes { Data($0) }
        do {
            try writeProtectedFile(keyData, to: keyURL)
        } catch {
            return false
        }
        hmacKey = freshKey
        entriesByFileName.removeAll()
        clock = 0
        loaded = true
        return true
    }

    private func prepareDirectory() -> Bool {
        let manager = FileManager.default
        do {
            try manager.createDirectory(
                at: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            var info = stat()
            guard lstat(directory.path, &info) == 0,
                  (info.st_mode & S_IFMT) == S_IFDIR,
                  info.st_uid == geteuid()
            else { return false }
            if (info.st_mode & 0o7777) != 0o700 {
                guard chmod(directory.path, 0o700) == 0 else { return false }
            }
            try excludeFromBackup(directory)
            #if os(iOS)
            try (directory as NSURL).setResourceValue(URLFileProtection.complete, forKey: .fileProtectionKey)
            #endif
            return true
        } catch {
            return false
        }
    }

    private func loadIndex() {
        entriesByFileName.removeAll()
        clock = 0
        let indexURL = directory.appendingPathComponent(Self.indexFileName, isDirectory: false)
        guard let data = readBoundedRegularFile(at: indexURL, maxBytes: Self.maxIndexBytes),
              let decoded = try? JSONDecoder().decode(IndexFile.self, from: data),
              decoded.version == Self.indexVersion
        else { return }
        clock = decoded.clock
        for entry in decoded.entries {
            guard Self.isValidHexName(entry.fileName),
                  (1...ChatMediaLimits.imageBytes).contains(entry.byteLength),
                  ChatMediaType(rawValue: entry.mediaType) != nil
            else { continue }
            entriesByFileName[entry.fileName] = entry
            if entry.lastSeen > clock { clock = entry.lastSeen }
        }
    }

    private func persistIndex() -> Bool {
        let indexURL = directory.appendingPathComponent(Self.indexFileName, isDirectory: false)
        let payload = IndexFile(
            version: Self.indexVersion,
            clock: clock,
            entries: entriesByFileName.values.sorted { $0.fileName < $1.fileName }
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        do {
            let data = try encoder.encode(payload)
            try writeProtectedFile(data, to: indexURL)
            return true
        } catch {
            return false
        }
    }

    private func writeProtectedFile(_ data: Data, to destination: URL) throws {
        guard prepareDirectory() else { throw CocoaError(.fileWriteNoPermission) }
        let tempName = ".tmp-\(UUID().uuidString.lowercased())"
        let tempURL = directory.appendingPathComponent(tempName, isDirectory: false)
        let fd = open(tempURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        var closed = false
        defer {
            if !closed { _ = Darwin.close(fd) }
        }
        do {
            guard fchmod(fd, 0o600) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EPERM)
            }
            // Apply protection and backup exclusion while the file is still empty.
            try applyFileProtection(fd, tempURL)
            try excludeFromBackup(tempURL)
            try writeBytes(fd, data)
            _ = Darwin.close(fd)
            closed = true
            guard rename(tempURL.path, destination.path) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            // Refresh backup exclusion after rename, since APFS rename can reset it.
            try excludeFromBackup(destination)
        } catch {
            if !closed {
                _ = Darwin.close(fd)
                closed = true
            }
            _ = unlink(tempURL.path)
            throw error
        }
    }

    private func readVerifiedRegularFile(at url: URL, expectedByteLength: Int) -> Data? {
        guard let data = readBoundedRegularFile(at: url, maxBytes: expectedByteLength),
              data.count == expectedByteLength
        else { return nil }
        return data
    }

    private func readBoundedRegularFile(at url: URL, maxBytes: Int) -> Data? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        defer { _ = Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0,
              (info.st_mode & S_IFMT) == S_IFREG,
              info.st_uid == geteuid(),
              info.st_size >= 0,
              Int(info.st_size) <= maxBytes
        else { return nil }
        let total = Int(info.st_size)
        if total == 0 { return Data() }
        var buffer = Data(count: total)
        let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return false }
            var offset = 0
            while offset < total {
                let n = read(fd, base.advanced(by: offset), total - offset)
                if n > 0 {
                    offset += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
        return ok ? buffer : nil
    }

    private func removeStrayFiles() -> Int {
        let manager = FileManager.default
        guard let items = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else {
            return 0
        }
        var removed = 0
        for item in items {
            let name = item.lastPathComponent
            if name == Self.keyFileName || name == Self.indexFileName { continue }
            if entriesByFileName[name] == nil {
                try? manager.removeItem(at: item)
                removed += 1
            }
        }
        return removed
    }

    private func removeStrayFilesWhenUnindexed() {
        let manager = FileManager.default
        guard let items = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else {
            return
        }
        for item in items {
            try? manager.removeItem(at: item)
        }
    }

    private func wipeContentsOnly() {
        let manager = FileManager.default
        guard let items = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else {
            return
        }
        for item in items { try? manager.removeItem(at: item) }
    }

    private func log(_ line: String) {
        logSink?(line)
    }

    // MARK: - Default POSIX/Protection hooks

    private static func defaultApplyFileProtection(descriptor: Int32, url: URL) throws {
        #if os(iOS)
        let completeClass: Int32 = 1 // PROTECTION_CLASS_A
        if fcntl(descriptor, F_SETPROTECTIONCLASS, completeClass) != 0 {
            #if !targetEnvironment(simulator)
            throw CocoaError(.fileWriteNoPermission)
            #endif
        }
        #endif
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    }

    private static func defaultExcludeFromBackup(url: URL) throws {
        var mutable = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutable.setResourceValues(values)
    }

    private static func defaultWriteBytes(descriptor: Int32, data: Data) throws {
        try data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < raw.count {
                let written = write(descriptor, base.advanced(by: offset), raw.count - offset)
                if written > 0 {
                    offset += written
                } else if written < 0 && errno == EINTR {
                    continue
                } else {
                    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                }
            }
        }
        guard fsync(descriptor) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    // MARK: - Keyed HMAC tags (opaque naming & belonging)

    private static func hmacHex(key: SymmetricKey, parts: [Data]) -> String {
        var mac = HMAC<SHA256>(key: key)
        for part in parts {
            var countBE = UInt32(part.count).bigEndian
            withUnsafeBytes(of: &countBE) { mac.update(data: $0) }
            mac.update(data: part)
        }
        let code = mac.finalize()
        return code.map { String(format: "%02x", $0) }.joined()
    }

    private static func computeFileName(
        key: SymmetricKey,
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding,
        ref: String
    ) -> String {
        hmacHex(key: key, parts: [
            Data("remi-chat-media-file-v1".utf8),
            machineKey,
            Data(sessionId.utf8),
            Data(binding.harness.utf8),
            Data(binding.harnessSessionId.utf8),
            Data(ref.utf8),
        ])
    }

    private static func computeMachineTag(key: SymmetricKey, machineKey: Data) -> String {
        hmacHex(key: key, parts: [Data("remi-chat-media-machine-v1".utf8), machineKey])
    }

    private static func computeSessionTag(key: SymmetricKey, machineKey: Data, sessionId: String) -> String {
        hmacHex(key: key, parts: [Data("remi-chat-media-session-v1".utf8), machineKey, Data(sessionId.utf8)])
    }

    private static func computeConversationTag(
        key: SymmetricKey,
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding
    ) -> String {
        hmacHex(key: key, parts: [
            Data("remi-chat-media-conv-v1".utf8),
            machineKey,
            Data(sessionId.utf8),
            Data(binding.harness.utf8),
            Data(binding.harnessSessionId.utf8),
        ])
    }

    private static func computeDigestTag(key: SymmetricKey, digest: String) -> String {
        hmacHex(key: key, parts: [Data("remi-chat-media-digest-v1".utf8), Data(digest.utf8)])
    }

    private static func isValidHexName(_ name: String) -> Bool {
        let bytes = Array(name.utf8)
        guard bytes.count == 64 else { return false }
        return bytes.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    }
}
