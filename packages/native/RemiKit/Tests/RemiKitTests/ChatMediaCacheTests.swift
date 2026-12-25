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
/// - WriteTicket voids late writes after gone, conversation removal, machine removal, or sign-out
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

    @Test func emptyTempFileModeProtectionAndBackupExclusionVerifiedThroughLiveSeam() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }

        struct ObservedEmptyTemp: Sendable {
            var sizeAtFirstWrite: Int64 = -1
            var modeAtFirstWrite: mode_t = 0
            var backupExcludedAtFirstWrite = false
            var protectionSet = false
            var tempURLPath = ""
        }
        let observed = OSAllocatedUnfairLock(initialState: ObservedEmptyTemp())
        let live = ChatMediaDiskCache.FileOps.live
        var ops = live
        let tempLock = OSAllocatedUnfairLock<URL?>(initialState: nil)
        ops.openTempFile = { url in
            tempLock.withLock { $0 = url }
            return try live.openTempFile(url)
        }
        ops.protectEmptyFile = { fd, url in
            try live.protectEmptyFile(fd, url)
            observed.withLock { $0.protectionSet = true }
        }
        ops.writeAll = { fd, data in
            // Inspect the REAL empty temporary file right before the first byte is written!
            var info = stat()
            if fstat(fd, &info) == 0, let url = tempLock.withLock({ $0 }) {
                let size = info.st_size
                let fileMode = info.st_mode & 0o7777
                let excluded = (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true
                let path = url.path
                observed.withLock {
                    $0.sizeAtFirstWrite = size
                    $0.modeAtFirstWrite = fileMode
                    $0.backupExcludedAtFirstWrite = excluded
                    $0.tempURLPath = path
                }
            }
            try live.writeAll(fd, data)
        }

        let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 24, height: 18) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ref = "secretRefToken12345"
        let ticket = cache.issueTicket(machineKey: machineA, sessionId: sessionA, binding: conv1)

        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref,
            bytes: bytes, mediaType: .png, digest: digest, ticket: ticket
        ))

        let snap = observed.withLock { $0 }
        #expect(snap.sizeAtFirstWrite == 0)
        #expect(snap.modeAtFirstWrite == 0o600)
        #expect(snap.backupExcludedAtFirstWrite == true)
        #expect(snap.protectionSet == true)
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
            #expect(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        }
        #expect(try mode(of: fileURL) == 0o600)
        #expect(try fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)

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
            case createDirectory, openTempFile, protectEmptyFile, excludeTempBackup, writeAll, renameFile, excludeDestBackup
        }

        for fault in FaultPoint.allCases {
            let dir = tempDirectory()
            defer { try? FileManager.default.removeItem(at: dir) }
            let live = ChatMediaDiskCache.FileOps.live
            var ops = live
            let excludeCount = OSAllocatedUnfairLock(initialState: 0)
            switch fault {
            case .createDirectory:
                ops.createDirectory = { _ in throw POSIXError(.ENOSPC) }
            case .openTempFile:
                ops.openTempFile = { _ in throw POSIXError(.EMFILE) }
            case .protectEmptyFile:
                ops.protectEmptyFile = { _, _ in throw CocoaError(.fileWriteNoPermission) }
            case .excludeTempBackup:
                ops.excludeFromBackup = { url in
                    if url.lastPathComponent.hasPrefix(".tmp-") { throw CocoaError(.fileWriteNoPermission) }
                    try live.excludeFromBackup(url)
                }
            case .writeAll:
                ops.writeAll = { _, _ in throw POSIXError(.ENOSPC) }
            case .renameFile:
                ops.renameFile = { _, _ in throw POSIXError(.EXDEV) }
            case .excludeDestBackup:
                ops.excludeFromBackup = { url in
                    // Root, machine, conv, temp succeed; post-rename destination fails!
                    let n = excludeCount.withLock { c -> Int in c += 1; return c }
                    if n >= 5 { throw CocoaError(.fileWriteNoPermission) }
                    try live.excludeFromBackup(url)
                }
            }

            let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
            let ticket = cache.issueTicket(machineKey: machineA, sessionId: sessionA, binding: conv1)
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
        let ticket = cache.issueTicket(machineKey: machineA, sessionId: sessionA, binding: conv1)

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
        await linkedCache.pruneUnknownMachines(knownMachineKeys: [])
        await linkedCache.removeAll()
        #expect(FileManager.default.fileExists(atPath: victimFile.path))

        // 2. Symlink folder inside real cache root: removeAll removes symlink itself without entering victimDir!
        let realCacheDir = dir.appendingPathComponent("real-cache", isDirectory: true)
        try FileManager.default.createDirectory(at: realCacheDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let evilSubdir = realCacheDir.appendingPathComponent(ChatMediaDiskCache.machineHash(machineB))
        try FileManager.default.createSymbolicLink(at: evilSubdir, withDestinationURL: victimDir)
        let realCache = ChatMediaDiskCache(directory: realCacheDir)
        await realCache.pruneUnknownMachines(knownMachineKeys: [machineA])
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
        _ = await freshScan.entryCount()
        #expect(!FileManager.default.fileExists(atPath: strayTemp.path))
    }

    @Test func strictLimitNeverExceedsCapAndFailedUnlinkPreservesAccounting() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let img = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 16, height: 16, extraPadding: 2048) }
        let digest = ChatMediaVerifier.sha256Base64URL(img)
        let fileSize = 34 + img.count

        // Budget holds exactly 2 files.
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: fileSize * 2)
        let tA = cache.issueTicket(machineKey: machineA, sessionId: sessionA, binding: conv1)
        let tB = cache.issueTicket(machineKey: machineB, sessionId: sessionB, binding: conv1)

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

        // Failed unlink does NOT subtract from totalBytes (so cap stays honest).
        var noUnlinkOps = ChatMediaDiskCache.FileOps.live
        noUnlinkOps.unlinkFile = { _ in false }
        let stuckCache = ChatMediaDiskCache(directory: dir, maxBytes: fileSize * 2, fileOps: noUnlinkOps)
        let tB2 = stuckCache.issueTicket(machineKey: machineB, sessionId: sessionB, binding: conv1)
        #expect(!(await stuckCache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "r5",
                                         bytes: img, mediaType: .png, digest: digest, ticket: tB2)))
        #expect(await stuckCache.totalBytes() == fileSize * 2)
    }

    @Test func writeTicketsPreventLateWritesAfterGoneRotationMachineRemovalAndSignOut() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = ChatMediaDiskCache(directory: dir)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        // 1. `gone` voids ticket for that ref only; other refs on same ticket still write.
        let t1 = cache.issueTicket(machineKey: machineA, sessionId: sessionA, binding: conv1)
        await cache.remove(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "goneRef")
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "goneRef",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: t1)))
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "liveRef",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: t1))

        // 2. Conversation removal voids old conversation ticket.
        await cache.removeConversation(machineKey: machineA, sessionId: sessionA, binding: conv1)
        #expect(await cache.entryCount() == 0)
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "lateAfterRotate",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: t1)))

        // 3. Machine removal voids all tickets for that machine (including unloaded sessions).
        let t2 = cache.issueTicket(machineKey: machineA, sessionId: sessionB, binding: conv1)
        #expect(await cache.store(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "unloaded",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: t2))
        await cache.removeMachine(machineKey: machineA)
        #expect(await cache.entryCount() == 0)
        #expect(!(await cache.store(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "lateAfterForget",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: t2)))

        // 4. Sign-out voids all tickets globally and removes everything.
        let t3 = cache.issueTicket(machineKey: machineB, sessionId: sessionB, binding: conv1)
        #expect(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "b1",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: t3))
        await cache.removeAll()
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
        #expect(!(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "lateAfterSignOut",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: t3)))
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

        previews.removeSession(machineID: "m1", sessionID: "s1")
        #expect(previews.preview(machineID: "m1", sessionID: "s1", ref: "r1") == nil)
        #expect(previews.preview(machineID: "m1", sessionID: "s2", ref: "r2") != nil)

        previews.removeMachine(machineID: "m1")
        #expect(previews.preview(machineID: "m1", sessionID: "s2", ref: "r2") == nil)
        #expect(previews.preview(machineID: "m2", sessionID: "s3", ref: "r3") != nil)

        previews.removeAll()
        #expect(previews.preview(machineID: "m2", sessionID: "s3", ref: "r3") == nil)
    }
}
