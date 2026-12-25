import Darwin
import Foundation
import os
import Testing
@testable import RemiKit

/// Disk cache and preview cache tests (ADR 0054, owner decision I-1):
/// opaque HMAC file name, 0600/0700 modes, protection class, backup exclusion,
/// 200 MB LRU with on-screen protection, damaged file removal, full disk fallback,
/// belonging checks, removal on gone/conversation/machine/sign-out, and second start.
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

    @Test func opaqueFileNameModeProtectionClassBackupExclusionAndIndexPrivacy() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let protectionApplied = OSAllocatedUnfairLock<[String]>(initialState: [])
        let cache = ChatMediaDiskCache(
            directory: dir,
            applyFileProtection: { fd, url in
                protectionApplied.withLock { $0.append(url.lastPathComponent) }
                try FileManager.default.setAttributes(
                    [.protectionKey: FileProtectionType.complete],
                    ofItemAtPath: url.path
                )
                _ = fd
            }
        )

        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 24, height: 18) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ref = "secretRefToken12345"

        let stored = await cache.store(
            machineKey: machineA,
            sessionId: sessionA,
            binding: conv1,
            ref: ref,
            bytes: bytes,
            mediaType: .png,
            width: 24,
            height: 18,
            digest: digest
        )
        #expect(stored)

        // Directory is mode 0700 and excluded from backup.
        #expect(try mode(of: dir) == 0o700)
        let dirValues = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(dirValues.isExcludedFromBackup == true)

        // Opaque HMAC file name reveals nothing of machine, session, conversation, or ref.
        let fileName = try #require(await cache.fileName(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref))
        #expect(fileName.count == 64)
        #expect(!fileName.contains(ref))
        #expect(!fileName.contains(sessionA))
        #expect(!fileName.contains("conv-1"))
        let otherConvName = try #require(await cache.fileName(machineKey: machineA, sessionId: sessionA, binding: conv2, ref: ref))
        #expect(otherConvName != fileName)

        let fileURL = dir.appendingPathComponent(fileName)
        let keyURL = dir.appendingPathComponent(".cache-key")
        let indexURL = dir.appendingPathComponent(".cache-index")
        for url in [fileURL, keyURL, indexURL] {
            #expect(try mode(of: url) == 0o600)
            let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
            #expect(values.isExcludedFromBackup == true)
        }
        // Protection was applied to key, image file, and index while writing.
        #expect(protectionApplied.withLock { $0.count } >= 3)

        // Index contains no raw ref, sessionId, conversationId, or digest.
        let rawIndex = try String(contentsOf: indexURL, encoding: .utf8)
        #expect(!rawIndex.contains(ref))
        #expect(!rawIndex.contains(sessionA))
        #expect(!rawIndex.contains("conv-1"))
        #expect(!rawIndex.contains(digest))

        // Second start with a brand new cache instance reads and verifies the file from disk.
        let restarted = ChatMediaDiskCache(directory: dir)
        let loaded = await restarted.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: ref)
        #expect(loaded?.bytes == bytes)
        #expect(loaded?.width == 24 && loaded?.height == 18)
        #expect(loaded?.mediaType == .png)
        #expect(loaded?.preview.width == 24)
    }

    @Test func belongingAndDamagedFileChecksFailClosedAndCleanUp() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = ChatMediaDiskCache(directory: dir)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 20, height: 20) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
            bytes: bytes, mediaType: .png, width: 20, height: 20, digest: digest
        ))

        // Wrong machine key, wrong session, wrong ref -> miss.
        #expect(await cache.load(machineKey: machineB, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "r1") == nil)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2") == nil)

        // Wrong conversation on same (machine, session, ref) -> miss; rotation cleans up old entry.
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv2, ref: "r1") == nil)
        await cache.removeConversation(machineKey: machineA, sessionId: sessionA, keeping: conv2)
        #expect(await cache.entryCount() == 0)

        // Store again, then corrupt the file on disk -> digest check fails, file is deleted, returns nil.
        #expect(await cache.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
            bytes: bytes, mediaType: .png, width: 20, height: 20, digest: digest
        ))
        let name = try #require(await cache.fileName(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1"))
        let fileURL = dir.appendingPathComponent(name)
        var tampered = bytes
        tampered[tampered.count - 1] ^= 0xFF
        try tampered.write(to: fileURL)

        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(!FileManager.default.fileExists(atPath: fileURL.path))
        #expect(await cache.entryCount() == 0)
    }

    @Test func lruCapEvictsLeastRecentlySeenUnprotectedAndKeepsOnScreenItems() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let img = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 16, height: 16, extraPadding: 2048) }
        let digest = ChatMediaVerifier.sha256Base64URL(img)
        // Budget holds exactly 2 images.
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: img.count * 2)

        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1",
                                  bytes: img, mediaType: .png, width: 16, height: 16, digest: digest))
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2",
                                  bytes: img, mediaType: .png, width: 16, height: 16, digest: digest))
        // Touch r1 so r2 becomes least recently seen.
        await cache.touch(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1")

        // Protect r2 as on-screen, then store r3 -> r1 must be evicted while r2 and r3 stay.
        let onScreen: Set<ChatMediaDiskCache.ProtectedItem> = [
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2")
        ]
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3",
                                  bytes: img, mediaType: .png, width: 16, height: 16, digest: digest,
                                  protectedItems: onScreen))
        #expect(await cache.totalBytes() == img.count * 2)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r1") == nil)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2") != nil)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3") != nil)

        // When ALL items are on screen, adding a 3rd keeps all 3 (never blocks or evicts on-screen).
        let allOnScreen: Set<ChatMediaDiskCache.ProtectedItem> = [
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2"),
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3"),
        ]
        #expect(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "r4",
                                  bytes: img, mediaType: .png, width: 16, height: 16, digest: digest,
                                  protectedItems: allOnScreen))
        #expect(await cache.entryCount() == 3)

        // Once r2 leaves the screen, trim brings total back to budget.
        await cache.trim(protectedItems: [
            .init(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r3"),
            .init(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "r4"),
        ])
        #expect(await cache.totalBytes() == img.count * 2)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "r2") == nil)
    }

    @Test func fullDiskProtectionFailureAndBackupFailureLeaveNoPartialFile() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG(width: 16, height: 16) }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        // Simulate full disk (ENOSPC) after key creation.
        let writes = OSAllocatedUnfairLock<Int>(initialState: 0)
        let fullDisk = ChatMediaDiskCache(
            directory: dir,
            writeBytes: { fd, data in
                let count = writes.withLock { count -> Int in
                    count += 1
                    return count
                }
                if count > 1 { throw POSIXError(.ENOSPC) }
                data.withUnsafeBytes { raw in
                    guard let base = raw.baseAddress else { return }
                    _ = write(fd, base, raw.count)
                }
            }
        )
        let stored = await fullDisk.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "diskFull",
            bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest
        )
        #expect(!stored)
        #expect(await fullDisk.entryCount() == 0)
        let leftover = try FileManager.default.contentsOfDirectory(atPath: dir.path)
            .filter { $0 != ".cache-key" }
        #expect(leftover.isEmpty)

        // Protection failure also refuses to leave an unprotected file.
        let dir2 = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir2) }
        let badProtect = ChatMediaDiskCache(
            directory: dir2,
            applyFileProtection: { _, _ in throw CocoaError(.fileWriteNoPermission) }
        )
        #expect(!(await badProtect.store(
            machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "noProtect",
            bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest
        )))
        #expect(await badProtect.entryCount() == 0)
    }

    @Test func removalForGoneConversationMachineSignOutAndStartupOrphans() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = ChatMediaDiskCache(directory: dir)
        let bytes = await MainActor.run { ChatMediaClientTests.makeValidPNG() }
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        // Store across two machines and two sessions.
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "a1",
                                  bytes: bytes, mediaType: .png, width: 16, height: 12, digest: digest))
        #expect(await cache.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "a2",
                                  bytes: bytes, mediaType: .png, width: 16, height: 12, digest: digest))
        #expect(await cache.store(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "a3",
                                  bytes: bytes, mediaType: .png, width: 16, height: 12, digest: digest))
        #expect(await cache.store(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "b1",
                                  bytes: bytes, mediaType: .png, width: 16, height: 12, digest: digest))

        // 1. `gone` removes only a1.
        await cache.remove(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "a1")
        #expect(await cache.entryCount() == 3)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "a1") == nil)

        // 2. Conversation change on sessionA removes a2 while leaving sessionB (a3) and machineB (b1).
        await cache.removeConversation(machineKey: machineA, sessionId: sessionA, keeping: conv2)
        #expect(await cache.entryCount() == 2)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "a2") == nil)
        #expect(await cache.load(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "a3") != nil)

        // 3. Startup orphan pruning on a second start removes machineB when only machineA is known,
        // plus any stray unindexed file in the folder.
        let stray = dir.appendingPathComponent("stray-file")
        try Data("stray".utf8).write(to: stray)
        let secondStart = ChatMediaDiskCache(directory: dir)
        await secondStart.pruneUnknownMachines(knownMachineKeys: [machineA])
        #expect(await secondStart.entryCount() == 1)
        #expect(!FileManager.default.fileExists(atPath: stray.path))
        #expect(await secondStart.load(machineKey: machineB, sessionId: sessionB, binding: conv1, ref: "b1") == nil)
        #expect(await secondStart.load(machineKey: machineA, sessionId: sessionB, binding: conv1, ref: "a3") != nil)

        // 4. Machine removal wipes all files for machineA even if sessionB is not in memory.
        await secondStart.removeMachine(machineKey: machineA)
        #expect(await secondStart.entryCount() == 0)

        // 5. Sign-out removes everything including key and index.
        #expect(await secondStart.store(machineKey: machineA, sessionId: sessionA, binding: conv1, ref: "s1",
                                        bytes: bytes, mediaType: .png, width: 16, height: 12, digest: digest))
        await secondStart.removeAll()
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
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
