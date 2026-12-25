import Darwin
import Foundation
import os
import Testing
@testable import RemiKit

/// Disk cache and preview cache tests (ADR 0054, review round 1 rebuild):
/// - SHA-256 directory tree with no index and no key file
/// - Empty-temp-file inspection via FileOps.live seam (size 0, mode 0600, protection, backup exclusion)
/// - Fault injection at EVERY file call once leaving zero partial/unprotected/unexcluded files
/// - Locked/unreadable file is a miss and deletes nothing; corrupt header/digest deletes the file
/// - O_NOFOLLOW + O_NONBLOCK: symlink folder never entered (even by prune/removeAll), FIFO never blocks
/// - Strict <= 200 MB limit (never writes above cap when all files are on screen; failed unlink preserves sum)
/// - Machine removal invalidates in-flight writes while a temporary exists
struct ChatMediaCacheTests {
    private let machineA = Data(repeating: 0x11, count: 32)
    private let machineB = Data(repeating: 0x22, count: 32)
    private let sessionA = "00112233-4455-7677-8899-aabbccddeeff"
    private let sessionB = "99112233-4455-7677-8899-aabbccddeeff"
    private let conv1 = ChatMediaBinding(harness: "claude", harnessSessionId: "conv-1")
    private let conv2 = ChatMediaBinding(harness: "claude", harnessSessionId: "conv-2")

    private func tempDirectory() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-chat-media-cache-\(UUID().uuidString)", isDirectory: true)
    }

    private func mode(of url: URL) throws -> mode_t {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { throw POSIXError(.ENOENT) }
        return info.st_mode & 0o7777
    }

    private static func backupExclusion(_ fd: Int32) -> String? {
        let attribute = "com.apple.metadata:com_apple_backup_excludeItem"
        let size = fgetxattr(fd, attribute, nil, 0, 0, 0)
        guard size > 0 else { return nil }
        var data = Data(count: size)
        guard data.withUnsafeMutableBytes({ fgetxattr(fd, attribute, $0.baseAddress, size, 0, 0) }) == size else {
            return nil
        }
        return (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? String
    }

    private func backupExclusion(_ url: URL) throws -> String? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        defer { close(fd) }
        return Self.backupExclusion(fd)
    }

    @Test func emptyTempFileModeProtectionAndBackupExclusionVerifiedThroughLiveSeam() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }

        struct ObservedEmptyTemp: Sendable {
            var sizeAtFirstWrite: Int64 = -1
            var modeAtFirstWrite: mode_t = 0
            var backupExcludedAtFirstWrite = false
            var protectionClass: Int32 = -1
            var tempURLPath = ""
        }
        let observed = OSAllocatedUnfairLock(initialState: ObservedEmptyTemp())
        let live = ChatMediaDiskCache.FileOps.live
        var ops = live
        let tempLock = OSAllocatedUnfairLock<URL?>(initialState: nil)
        ops.openTempFile = { fd, name in
            var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
            guard fcntl(fd, F_GETPATH, &path) == 0 else { throw POSIXError(.EIO) }
            let directory = path.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }
            tempLock.withLock { $0 = URL(filePath: directory).appendingPathComponent(name) }
            return try live.openTempFile(fd, name)
        }
        ops.writeAll = { fd, data in
            // Inspect the REAL empty temporary file right before the first byte is written!
            var info = stat()
            if fstat(fd, &info) == 0, let url = tempLock.withLock({ $0 }) {
                let size = info.st_size
                let fileMode = info.st_mode & 0o7777
                let excluded = Self.backupExclusion(fd) == "com.apple.backupd"
                let path = url.path
                observed.withLock {
                    $0.sizeAtFirstWrite = size
                    $0.modeAtFirstWrite = fileMode
                    $0.backupExcludedAtFirstWrite = excluded
                    $0.tempURLPath = path
                    #if os(iOS)
                    $0.protectionClass = fcntl(fd, F_GETPROTECTIONCLASS)
                    #endif
                }
            }
            try live.writeAll(fd, data)
        }

        let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 24, height: 18) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ref = "secretRefToken12345"
        let ticket = cache.issueTicket(machineKey: machineA)

        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref,
            bytes: bytes, mediaType: .png, digest: digest, ticket: ticket
        ))

        let snap = observed.withLock { $0 }
        #expect(snap.sizeAtFirstWrite == 0)
        #expect(snap.modeAtFirstWrite == 0o600)
        #expect(snap.backupExcludedAtFirstWrite == true)
        #if os(iOS)
        #expect(snap.protectionClass == 1)
        #endif
        #expect(!FileManager.default.fileExists(atPath: snap.tempURLPath))

        // No index file, no key file; only SHA-256 hex folder path.
        let fileURL = cache.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref)
        #expect(!fileURL.path.contains(ref))
        #expect(!fileURL.path.contains(sessionA))
        #expect(!fileURL.path.contains("conv-1"))
        #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent(".cache-key").path))
        #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent(".cache-index").path))

        // Folders are 0700 + backup excluded; final file is 0600 + backup excluded.
        let convDir = fileURL.deletingLastPathComponent()
        let machDir = convDir.deletingLastPathComponent()
        for folder in [dir, machDir, convDir] {
            #expect(try mode(of: folder) == 0o700)
            #expect(try backupExclusion(folder) == "com.apple.backupd")
        }
        #expect(try mode(of: fileURL) == 0o600)
        #expect(try backupExclusion(fileURL) == "com.apple.backupd")

        // Second start with a brand new cache instance reads from disk and computes byte sum by scanning.
        let restarted = ChatMediaDiskCache(directory: dir)
        #expect(await restarted.entryCount() == 1)
        #expect(await restarted.totalBytes() == 34 + bytes.count)
        let preview = await restarted.loadPreview(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref)
        #expect(preview?.width == 24 && preview?.height == 18)
        #expect(await restarted.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref) == bytes)
    }

    @Test func failureInjectedAtEachFileCallLeavesNoPartialOrUnexcludedFile() async throws {
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 16, height: 16) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        enum FaultPoint: CaseIterable {
            case createDirectory, openTempFile, protectEmptyFile, excludeTempBackup, writeAll, renameFile
        }

        for fault in FaultPoint.allCases {
            let dir = tempDirectory()
            defer { try? FileManager.default.removeItem(at: dir) }
            let live = ChatMediaDiskCache.FileOps.live
            var ops = live
            switch fault {
            case .createDirectory:
                ops.createDirectory = { _, _ in throw POSIXError(.ENOSPC) }
            case .openTempFile:
                ops.openTempFile = { _, _ in throw POSIXError(.EMFILE) }
            case .protectEmptyFile:
                ops.protectEmptyFile = { _ in throw CocoaError(.fileWriteNoPermission) }
            case .excludeTempBackup:
                ops.excludeFromBackup = { fd in
                    var info = stat()
                    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else {
                        throw CocoaError(.fileWriteNoPermission)
                    }
                    try live.excludeFromBackup(fd)
                }
            case .writeAll:
                ops.writeAll = { _, _ in throw POSIXError(.ENOSPC) }
            case .renameFile:
                ops.renameFile = { _, _, _ in throw POSIXError(.EXDEV) }
            }

            let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
            let ticket = cache.issueTicket(machineKey: machineA)
            let stored = await cache.store(
                machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
                bytes: bytes, mediaType: .png, digest: digest, ticket: ticket
            )
            #expect(!stored, "Expected store to fail at \(fault)")
            #expect(await cache.entryCount() == 0, "Expected 0 entries after failure at \(fault)")
            #expect(await cache.totalBytes() == 0, "Expected 0 bytes after failure at \(fault)")

            // No final file and no leftover .tmp-* file anywhere under dir.
            let dest = cache.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1")
            #expect(!FileManager.default.fileExists(atPath: dest.path), "Leftover dest at \(fault)")
            let convDir = dest.deletingLastPathComponent()
            let leftover = (try? FileManager.default.contentsOfDirectory(atPath: convDir.path)) ?? []
            #expect(leftover.isEmpty, "Leftover temp files at \(fault): \(leftover)")
        }
    }

    @Test func lockedFileIsNotDeletedAndCorruptFileIsDeleted() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = ChatMediaDiskCache(directory: dir)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 20, height: 20) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ticket = cache.issueTicket(machineKey: machineA)

        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
            bytes: bytes, mediaType: .png, digest: digest, ticket: ticket
        ))
        let fileURL = cache.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1")

        // Unreadable (chmod 0000 -> EACCES, simulating locked file): returns nil and DELETES NOTHING.
        #expect(chmod(fileURL.path, 0o000) == 0)
        #expect(await cache.loadPreview(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(FileManager.default.fileExists(atPath: fileURL.path))
        // Once readable again, succeeds cleanly!
        #expect(chmod(fileURL.path, 0o600) == 0)
        #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == bytes)

        // Wrong digest: deleted immediately!
        var tampered = try Data(contentsOf: fileURL)
        tampered[tampered.count - 1] ^= 0xFF
        try tampered.write(to: fileURL)
        #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(!FileManager.default.fileExists(atPath: fileURL.path))
        #expect(await cache.entryCount() == 0)

        // Wrong header version: deleted immediately!
        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2",
            bytes: bytes, mediaType: .png, digest: digest, ticket: ticket
        ))
        let file2 = cache.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2")
        var badHeader = try Data(contentsOf: file2)
        badHeader[0] = 99
        try badHeader.write(to: file2)
        #expect(await cache.loadPreview(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2") == nil)
        #expect(!FileManager.default.fileExists(atPath: file2.path))
    }

    /// A sandboxed app may pass through the folders above its container but not open them, and in a
    /// simulator one of them can be a link. The container itself may not exist before the first image.
    @Test func cacheWorksBelowFoldersItMayNotOpenAndBehindALink() async throws {
        let top = tempDirectory()
        let closed = top.appendingPathComponent("closed", isDirectory: true)
        let open = closed.appendingPathComponent("container", isDirectory: true)
        try FileManager.default.createDirectory(at: open, withIntermediateDirectories: true)
        let link = top.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: open)
        #expect(chmod(closed.path, 0o111) == 0)
        defer {
            chmod(closed.path, 0o700)
            try? FileManager.default.removeItem(at: top)
        }
        #expect(Darwin.open(closed.path, O_RDONLY | O_DIRECTORY) == -1)

        let png = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        for base in [open, link] {
            let directory = base.appendingPathComponent("Application Support/RemiChatMedia", isDirectory: true)
            let cache = ChatMediaDiskCache(directory: directory)
            #expect(await cache.totalBytes() == 0)
            let ticket = cache.issueTicket(machineKey: machineA)
            #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r", bytes: png,
                                      mediaType: .png, digest: ChatMediaVerifier.sha256Base64URL(png), ticket: ticket))
            #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r") == png)
            #expect(try backupExclusion(directory) != nil)
            await cache.removeMachine(machineKey: machineA)
            #expect(await cache.totalBytes() == 0)
        }
    }

    @Test func symlinkFoldersAreNeverEnteredAndFIFONeverBlocks() async throws {
        let dir = tempDirectory()
        let victimDir = tempDirectory()
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: victimDir)
        }
        try FileManager.default.createDirectory(at: victimDir, withIntermediateDirectories: true)
        let victimFile = victimDir.appendingPathComponent("precious.txt")
        try Data("do-not-delete".utf8).write(to: victimFile)

        // 1. Symlink as cache root: removeAll and pruneUnknownMachines must NOT follow it or touch victimFile!
        let symlinkRoot = dir.appendingPathComponent("linked-cache")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: symlinkRoot, withDestinationURL: victimDir)
        let linkedCache = ChatMediaDiskCache(directory: symlinkRoot)
        await linkedCache.pruneAtStartup { [] }
        #expect(FileManager.default.fileExists(atPath: victimFile.path))

        // 2. Single-ref removal and startup prune must not enter a linked machine directory.
        let realCacheDir = dir.appendingPathComponent("real-cache", isDirectory: true)
        try FileManager.default.createDirectory(at: realCacheDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let evilSubdir = realCacheDir.appendingPathComponent(ChatMediaDiskCache.machineHash(machineB))
        try FileManager.default.createSymbolicLink(at: evilSubdir, withDestinationURL: victimDir)
        let realCache = ChatMediaDiskCache(directory: realCacheDir)
        let conv = ChatMediaDiskCache.conversationHash(sessionId: sessionB, binding: conv2)
        let otherConversation = victimDir.appendingPathComponent(conv)
        try FileManager.default.createDirectory(at: otherConversation, withIntermediateDirectories: true)
        let otherRef = otherConversation.appendingPathComponent(ChatMediaDiskCache.refHash("r"))
        try Data("outside the cache".utf8).write(to: otherRef)
        await realCache.remove(machineKey: machineB, sessionId: sessionB, binding: conv2, ref: "r")
        #expect(FileManager.default.fileExists(atPath: otherRef.path))
        await realCache.pruneAtStartup { [machineA] }
        #expect(FileManager.default.fileExists(atPath: victimFile.path))

        // 3. FIFO placed at a file path: open(O_NONBLOCK) returns immediately and rejects non-regular file!
        let fifoDest = realCache.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "fifoRef")
        try FileManager.default.createDirectory(
            at: fifoDest.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        #expect(mkfifo(fifoDest.path, 0o600) == 0)
        #expect(await realCache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "fifoRef") == nil)
        #expect(FileManager.default.fileExists(atPath: fifoDest.path))

        // 4. Leftover .tmp-* file is cleaned up on first scan!
        let strayTemp = fifoDest.deletingLastPathComponent().appendingPathComponent(".tmp-leftover")
        try Data("partial".utf8).write(to: strayTemp)
        let freshScan = ChatMediaDiskCache(directory: realCacheDir)
        await freshScan.pruneAtStartup { [machineA] }
        #expect(!FileManager.default.fileExists(atPath: strayTemp.path))
    }

    @Test func evictionDoesNotFollowConversationSwappedToSymlinkAfterListing() async throws {
        let dir = tempDirectory(), outside = tempDirectory()
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: outside)
        }
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let fileSize = bytes.count + 34
        let initial = ChatMediaDiskCache(directory: dir, maxBytes: fileSize)
        let file = initial.fileURL(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "old")
        let conversation = file.deletingLastPathComponent()
        let externalFile = outside.appendingPathComponent(file.lastPathComponent)
        try bytes.write(to: externalFile)
        #expect(await initial.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "old",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: initial.issueTicket(machineKey: machineA)))
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("z"), withIntermediateDirectories: true)
        let swapped = OSAllocatedUnfairLock(initialState: false)
        var ops = ChatMediaDiskCache.FileOps.live
        ops.list = { fd in
            let names = try ChatMediaDiskCache.FileOps.live.list(fd).sorted()
            // "z" is visited after the actual cache entries have been measured.
            var raw = [CChar](repeating: 0, count: Int(MAXPATHLEN))
            if fcntl(fd, F_GETPATH, &raw) == 0,
               raw.withUnsafeBufferPointer({ String(cString: $0.baseAddress!) }).hasSuffix("/z") {
                try FileManager.default.moveItem(at: conversation, to: outside.appendingPathComponent("original"))
                try FileManager.default.createSymbolicLink(at: conversation, withDestinationURL: outside)
                swapped.withLock { $0 = true }
            }
            return names
        }
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: fileSize, fileOps: ops)
        #expect(!(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "new",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: cache.issueTicket(machineKey: machineB))))
        #expect(swapped.withLock { $0 })
        #expect(try Data(contentsOf: externalFile) == bytes)
    }

    @Test func strictLimitNeverExceedsCapAndFailedUnlinkPreservesAccounting() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let img = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 16, height: 16, extraPadding: 2048) }
        let digest = ChatMediaVerifier.sha256Base64URL(img)
        let fileSize = 34 + img.count

        // Budget holds exactly 2 files.
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: fileSize * 2)
        let tA = cache.issueTicket(machineKey: machineA)
        let tB = cache.issueTicket(machineKey: machineB)

        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
                                  bytes: img, mediaType: .png, digest: digest, ticket: tA))
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2",
                                  bytes: img, mediaType: .png, digest: digest, ticket: tA))
        // Touch r1 so r2 is oldest; protect r2 as on-screen -> storing r3 evicts r1!
        await cache.touch(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1")
        let onScreen: Set<ChatMediaDiskCache.ProtectedItem> = [
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2"),
        ]
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3",
                                  bytes: img, mediaType: .png, digest: digest, ticket: tA,
                                  protectedItems: onScreen))
        #expect(await cache.totalBytes() == fileSize * 2)
        #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(await cache.loadBytes(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2") == img)

        // When ALL files are protected (on screen), storing a 3rd REFUSES instead of exceeding maxBytes!
        let allProtected: Set<ChatMediaDiskCache.ProtectedItem> = [
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2"),
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3"),
        ]
        #expect(!(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "r4",
                                    bytes: img, mediaType: .png, digest: digest, ticket: tB,
                                    protectedItems: allProtected)))
        #expect(await cache.totalBytes() == fileSize * 2)
        #expect(await cache.entryCount() == 2)
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2",
                                    bytes: img, mediaType: .png, digest: digest, ticket: tA,
                                    protectedItems: allProtected)))

        // Failed unlink does NOT subtract from totalBytes (so cap stays honest).
        var noUnlinkOps = ChatMediaDiskCache.FileOps.live
        noUnlinkOps.unlinkFile = { _, _, _ in false }
        let stuckCache = ChatMediaDiskCache(directory: dir, maxBytes: fileSize * 2, fileOps: noUnlinkOps)
        let tB2 = stuckCache.issueTicket(machineKey: machineB)
        #expect(!(await stuckCache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "r5",
                                         bytes: img, mediaType: .png, digest: digest, ticket: tB2)))
        #expect(await stuckCache.totalBytes() == fileSize * 2)
    }

    @Test func failedListingAndFailedTemporaryUnlinkNeverUndercount() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let fullSize = bytes.count + 34
        let live = ChatMediaDiskCache.FileOps.live
        let failWrite = OSAllocatedUnfairLock(initialState: true)
        let failList = OSAllocatedUnfairLock(initialState: true)
        let mayUnlink = OSAllocatedUnfairLock(initialState: false)
        let opens = OSAllocatedUnfairLock(initialState: 0)
        var ops = live
        ops.openTempFile = { fd, name in
            opens.withLock { $0 += 1 }
            return try live.openTempFile(fd, name)
        }
        ops.writeAll = { fd, data in
            try live.writeAll(fd, data)
            if failWrite.withLock({ $0 }) { throw POSIXError(.ENOSPC) }
        }
        ops.unlinkFile = { fd, name, flags in
            mayUnlink.withLock { $0 } && live.unlinkFile(fd, name, flags)
        }
        ops.list = { fd in
            if failList.withLock({ $0 }) { throw POSIXError(.ENOENT) }
            return try live.list(fd)
        }
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: fullSize, fileOps: ops)
        let ticket = cache.issueTicket(machineKey: machineA)
        func write(_ ref: String) async -> Bool {
            await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref,
                              bytes: bytes, mediaType: .png, digest: digest, ticket: ticket)
        }

        #expect(!(await write("partial")))
        #expect(opens.withLock { $0 } == 1)
        #expect(await cache.totalBytes() == nil)
        #expect(!(await write("unlisted")))
        #expect(opens.withLock { $0 } == 1)
        failList.withLock { $0 = false }
        failWrite.withLock { $0 = false }
        #expect(await cache.totalBytes() == fullSize)
        #expect(!(await write("no-room")))
        #expect(opens.withLock { $0 } == 1)
        mayUnlink.withLock { $0 = true }
        #expect(await write("recovered"))
        #expect(await cache.totalBytes() == fullSize)
    }

    @Test func invalidatesWhileTemporaryExistsAndRemovalKeepsNewMachineTicket() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let wroteTemp = OSAllocatedUnfairLock(initialState: false)
        let invalidate = OSAllocatedUnfairLock<(@Sendable () -> Void)?>(initialState: nil)
        var ops = ChatMediaDiskCache.FileOps.live
        ops.writeAll = { fd, payload in
            try ChatMediaDiskCache.FileOps.live.writeAll(fd, payload)
            var info = stat()
            let exists = fstat(fd, &info) == 0 && info.st_nlink == 1 && info.st_size == payload.count
            wroteTemp.withLock { $0 = exists }
            let action = invalidate.withLock { action in
                let pending = action
                action = nil
                return pending
            }
            action?()
        }
        let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
        let old = cache.issueTicket(machineKey: machineA)
        invalidate.withLock { $0 = { cache.invalidateMachine(machineKey: machineA) } }
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "old",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: old)))
        #expect(wroteTemp.withLock { $0 })
        #expect(await cache.totalBytes() == 0)

        let fresh = cache.issueTicket(machineKey: machineA)
        await cache.removeMachine(machineKey: machineA)
        #expect(await cache.store(machineKey: machineA, sessionId: sessionB, binding: conv2, ref: "new",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: fresh))
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionB, binding: conv2, ref: "late",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: old)))
    }

    @Test func previewCacheBoundsAndTargetedRemoval() async {
        let previews = ChatMediaPreviewCache()
        #expect(previews.maxBytes == 48 * 1024 * 1024)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 32, height: 24) }
        let preview = try! await Task.detached {
            try ChatMediaVerifier.decodeAndPreview(bytes: bytes, mediaType: .png).preview
        }.value

        previews.store(preview, machineID: "m1", sessionID: "s1", ref: "r1")
        previews.store(preview, machineID: "m1", sessionID: "s2", ref: "r2")
        previews.store(preview, machineID: "m2", sessionID: "s3", ref: "r3")
        #expect(previews.preview(machineID: "m1", sessionID: "s1", ref: "r1") != nil)

        previews.remove(machineID: "m1", sessionID: "s1", ref: "r1")
        #expect(previews.preview(machineID: "m1", sessionID: "s1", ref: "r1") == nil)
        #expect(previews.preview(machineID: "m1", sessionID: "s2", ref: "r2") != nil)

        previews.remove(machineID: "m1", sessionID: "s2", ref: "r2")
        #expect(previews.preview(machineID: "m1", sessionID: "s2", ref: "r2") == nil)
        #expect(previews.preview(machineID: "m2", sessionID: "s3", ref: "r3") != nil)

        previews.removeAll()
        #expect(previews.preview(machineID: "m2", sessionID: "s3", ref: "r3") == nil)
    }
}
