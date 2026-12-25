import Foundation
import os
import Testing
@testable import RemiKit

/// Store-level integration of chat media: paging (mid-history gap + open beginning),
/// Clear Messages and anchor settling, disk-first second start, full-disk memory fallback,
/// removal on gone/rotation/machine-forget/sign-out/startup-orphan, and safe log hygiene.
@MainActor
struct ChatMediaStoreTests {
    private let sessionA = "00112233-4455-7677-8899-aabbccddeeff"
    private let sessionB = "99112233-4455-7677-8899-aabbccddeeff"
    private let conv1 = ChatMediaBinding(harness: "claude", harnessSessionId: "conv-alpha-secret")
    private let conv2 = ChatMediaBinding(harness: "claude", harnessSessionId: "conv-beta-secret")
    private let transferID = "BwcHBwcHBwcHBwcHBwcHBw"

    private func tempDirectory() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-chat-media-store-\(UUID().uuidString)", isDirectory: true)
    }

    private func header(_ sessionID: String) -> WireHeader {
        WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: sessionID)
    }

    private func makeStore(
        machineKey: Data,
        endpoint: MachineEndpoint? = nil,
        cache: ChatMediaDiskCache,
        log: ChatMediaLogSink? = nil
    ) throws -> (store: MachineStore, endpoint: MachineEndpoint, machineID: String, generation: UUID, socket: UUID) {
        let ep = endpoint ?? MachineEndpoint(
            host: "127.0.0.1",
            port: 19901,
            expectedPublicKey: machineKey.base64EncodedString(),
            secure: true
        )
        let store = MachineStore(
            endpoints: [ep],
            identity: ClientIdentity(),
            clientVersion: "0.9.9-test",
            clientId: "test-device"
        )
        store.ownedChatMediaEnabled = true
        store.configureChatMediaCache(cache, log: log)
        let gen = UUID()
        let socket = UUID()
        store.connectionGenerations[ep] = gen
        store.parentByConnection[ep] = ep
        let machineID = store.machines[0].id
        store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionA)] = ep
        store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionB)] = ep
        return (store, ep, machineID, gen, socket)
    }

    private func admitDirectSession(
        store: MachineStore,
        endpoint: MachineEndpoint,
        generation: UUID,
        socket: UUID,
        machineKey: Data,
        sessionId: String,
        binding: ChatMediaBinding,
        capabilities: [String] = ["chat_media"]
    ) {
        let ack = HubSupportAck(protocolVersion: .number(1), capabilities: capabilities)
        store.receive(
            .chatMediaAdmission(socket: socket, isRelay: false, hub: nil, authorityKey: machineKey),
            from: endpoint,
            generation: generation
        )
        store.receive(
            .chatMediaSession(
                sessionID: sessionId,
                ack: ack,
                binding: binding,
                attachState: "attached",
                socket: socket
            ),
            from: endpoint,
            generation: generation
        )
    }

    private func makeItem(
        ref: String,
        entryUuid: String = "e1",
        origin: ChatMediaOrigin = .person,
        afterEntryUuid: String? = nil,
        byteLength: Int = 200
    ) -> ChatMediaItem {
        ChatMediaItem(
            ref: ref,
            entryUuid: entryUuid,
            at: "2026-12-24T00:00:00Z",
            origin: origin,
            mediaType: .png,
            byteLength: byteLength,
            width: 20,
            height: 16,
            afterEntryUuid: afterEntryUuid
        )
    }

    private func acceptedFrame(for begin: ChatMediaFetchBegin, bytes: Data, digest: String) -> ChatMediaMessage {
        .fetchAccepted(ChatMediaFetchAccepted(
            header: header(begin.header.sessionId),
            requestId: begin.header.id,
            transferId: transferID,
            mediaType: .png,
            byteLength: bytes.count,
            width: 20,
            height: 16,
            digest: digest,
            expiresAt: WireTimestamp.string()
        ))
    }

    private func chunkFrame(for read: ChatMediaFetchRead, bytes: Data) -> ChatMediaMessage {
        .fetchChunk(ChatMediaFetchChunk(
            header: header(read.header.sessionId),
            requestId: read.header.id,
            transferId: read.transferId,
            seq: read.seq,
            data: WireGuards.encodeBase64URL(bytes)
        ))
    }

    @Test func pagingKeepsMidHistoryGapSeparateFromOpenBeginningAndStopsOnEmptyPage() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x31, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)

        var listRequests: [ChatMediaListRequest] = []
        store.ownedChatMediaSend = { _, msg in
            if case .listRequest(let req) = msg {
                listRequests.append(req)
            }
            return true
        }
        admitDirectSession(
            store: store, endpoint: ep, generation: gen, socket: socket,
            machineKey: machineKey, sessionId: sessionA, binding: conv1
        )

        // Initial load arrives with hasMore = true (open beginning before r1).
        store.noteChatMediaTranscriptLoadStarted(
            key: MachineSessionKey(machineID: machineID, sessionID: sessionA),
            requestID: "load-1"
        )
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: "load-1",
            items: [makeItem(ref: "r1"), makeItem(ref: "r2")],
            final: true,
            more: true
        )), socket: socket), from: ep, generation: gen)

        // Live burst arrives with more: true -> creates a mid-history gap before r5, while keeping hasMore = true at start.
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: "r5"), makeItem(ref: "r6")],
            final: true,
            more: true
        )), socket: socket), from: ep, generation: gen)

        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.items.map(\.ref) == ["r1", "r2", "r5", "r6"])
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.hasMore == true)

        // First loadOlder asks for the mid-history gap (before r5) and spans 2 frames.
        #expect(store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
        #expect(listRequests.last?.before == "r5")
        let req1 = try #require(listRequests.last)
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: req1.header.id,
            items: [makeItem(ref: "r4")],
            final: false,
            more: true
        )), socket: socket), from: ep, generation: gen)
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: req1.header.id,
            items: [makeItem(ref: "r3")],
            final: true,
            more: false
        )), socket: socket), from: ep, generation: gen)

        // Mid-history gap is closed in exact order; open beginning (hasMore) STILL remains true!
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.items.map(\.ref) == ["r1", "r2", "r3", "r4", "r5", "r6"])
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.hasMore == true)

        // Second loadOlder now asks for the open beginning (before r1); server replies empty -> stops cleanly.
        #expect(store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
        #expect(listRequests.last?.before == "r1")
        let req2 = try #require(listRequests.last)
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: req2.header.id,
            items: [],
            final: true,
            more: true
        )), socket: socket), from: ep, generation: gen)

        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.hasMore == false)
        #expect(!store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
    }

    @Test func clearMessagesAndAnchorSettlingFollowPlacementRules() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x32, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        store.ownedChatMediaSend = { _, _ in true }
        admitDirectSession(
            store: store, endpoint: ep, generation: gen, socket: socket,
            machineKey: machineKey, sessionId: sessionA, binding: conv1
        )

        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        store.noteChatMediaTranscriptLoadStarted(key: key, requestID: "load-1")
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: "load-1",
            items: [
                makeItem(ref: "anchored", entryUuid: "e1"),
                makeItem(ref: "unanchored", entryUuid: "t1", origin: .tool, afterEntryUuid: "missing"),
            ],
            final: true,
            more: false
        )), socket: socket), from: ep, generation: gen)

        // Before transcript_load_complete, anchorSettled is false, so unresolved afterEntryUuid stays hidden.
        let rows = [ChatMediaPlacementRow(
            entryUUIDs: ["e1"],
            userEntryUUID: "e1",
            timestamp: WireTimestamp.date(from: "2026-12-23T23:59:00Z"),
            conversationID: conv1.harnessSessionId
        )]
        let beforeDone = store.placeChatMedia(machineID: machineID, sessionID: sessionA, rows: rows)
        #expect(beforeDone.byUserEntryUUID["e1"]?.map(\.ref) == ["anchored"])
        #expect(beforeDone.afterRow[0] == nil)

        // Matching transcript_load_complete settles anchors -> time fallback places unanchored under row 0.
        store.noteChatMediaTranscriptLoadComplete(key: key, requestID: "load-1")
        let afterDone = store.placeChatMedia(machineID: machineID, sessionID: sessionA, rows: rows)
        #expect(afterDone.afterRow[0]?.first?.items.map(\.ref) == ["unanchored"])

        // Clear Messages sets requireVisibleEntry = true -> unanchored is hidden until next complete load.
        store.clearShownChatMedia(machineID: machineID, sessionID: sessionA)
        let afterClear = store.placeChatMedia(machineID: machineID, sessionID: sessionA, rows: rows)
        #expect(afterClear.afterRow[0] == nil)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.requireVisibleEntry == true)
    }

    @Test func diskHitOnSecondStartAvoidsNetworkAndFullDiskFallsBackToMemory() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x33, count: 32)
        let bytes = ChatMediaClientTests.makeValidPNG(width: 20, height: 16)
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        // Capture ALL logs from both disk cache and client/store.
        let logs = OSAllocatedUnfairLock<[String]>(initialState: [])
        let logSink: ChatMediaLogSink = { line in logs.withLock { $0.append(line) } }

        // First start: fetch image over wire and persist to disk cache.
        let cache1 = ChatMediaDiskCache(directory: dir, log: logSink)
        let (store1, ep, machineID1, gen1, socket1) = try makeStore(machineKey: machineKey, cache: cache1, log: logSink)

        let secretRef = "refSecretTokenXYZ"
        var sentFrames1: [ChatMediaMessage] = []
        store1.ownedChatMediaSend = { _, msg in
            sentFrames1.append(msg)
            switch msg {
            case .fetchBegin(let begin):
                let frame = self.acceptedFrame(for: begin, bytes: bytes, digest: digest)
                Task { @MainActor in
                    store1.receive(.chatMedia(frame, socket: socket1), from: ep, generation: gen1)
                }
            case .fetchRead(let read):
                let frame = self.chunkFrame(for: read, bytes: bytes)
                Task { @MainActor in
                    store1.receive(.chatMedia(frame, socket: socket1), from: ep, generation: gen1)
                }
            default:
                break
            }
            return true
        }
        admitDirectSession(
            store: store1, endpoint: ep, generation: gen1, socket: socket1,
            machineKey: machineKey, sessionId: sessionA, binding: conv1
        )
        store1.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: secretRef, byteLength: bytes.count)],
            final: true,
            more: false
        )), socket: socket1), from: ep, generation: gen1)
        store1.setChatMediaVisible(machineID: machineID1, sessionID: sessionA, ref: secretRef, visible: true)

        for _ in 0..<200 {
            if store1.chatMediaItem(machineID: machineID1, sessionID: sessionA, ref: secretRef)?.phase == .ready { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(store1.chatMediaItem(machineID: machineID1, sessionID: sessionA, ref: secretRef)?.phase == .ready)
        #expect(store1.chatMediaPreview(machineID: machineID1, sessionID: sessionA, ref: secretRef) != nil)
        await store1.waitForChatMediaDiskIdle()
        #expect(await store1.loadChatMediaBytes(machineID: machineID1, sessionID: sessionA, ref: secretRef) == bytes)
        #expect(sentFrames1.contains { if case .fetchBegin = $0 { return true }; return false })

        // Second start: brand-new store & disk cache on same folder -> loads from disk with ZERO wire fetches!
        let cache2 = ChatMediaDiskCache(directory: dir, log: logSink)
        let (store2, ep2, machineID2, gen2, socket2) = try makeStore(machineKey: machineKey, endpoint: ep, cache: cache2, log: logSink)
        var sentFrames2: [ChatMediaMessage] = []
        store2.ownedChatMediaSend = { _, msg in
            sentFrames2.append(msg)
            return true
        }
        admitDirectSession(
            store: store2, endpoint: ep2, generation: gen2, socket: socket2,
            machineKey: machineKey, sessionId: sessionA, binding: conv1
        )
        store2.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: secretRef, byteLength: bytes.count)],
            final: true,
            more: false
        )), socket: socket2), from: ep2, generation: gen2)
        store2.setChatMediaVisible(machineID: machineID2, sessionID: sessionA, ref: secretRef, visible: true)

        for _ in 0..<200 {
            if store2.chatMediaItem(machineID: machineID2, sessionID: sessionA, ref: secretRef)?.phase == .ready { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(store2.chatMediaItem(machineID: machineID2, sessionID: sessionA, ref: secretRef)?.phase == .ready)
        #expect(store2.chatMediaPreview(machineID: machineID2, sessionID: sessionA, ref: secretRef) != nil)
        #expect(await store2.loadChatMediaBytes(machineID: machineID2, sessionID: sessionA, ref: secretRef) == bytes)
        #expect(sentFrames2.isEmpty)

        // Full disk fallback: disk writes always fail with ENOSPC -> image STILL shows from memory without blocking!
        let fullDir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: fullDir) }
        let fullCache = ChatMediaDiskCache(
            directory: fullDir,
            writeBytes: { _, _ in throw POSIXError(.ENOSPC) },
            log: logSink
        )
        let (store3, ep3, machineID3, gen3, socket3) = try makeStore(machineKey: machineKey, endpoint: ep, cache: fullCache, log: logSink)
        store3.ownedChatMediaSend = { _, msg in
            switch msg {
            case .fetchBegin(let begin):
                let frame = self.acceptedFrame(for: begin, bytes: bytes, digest: digest)
                Task { @MainActor in
                    store3.receive(.chatMedia(frame, socket: socket3), from: ep3, generation: gen3)
                }
            case .fetchRead(let read):
                let frame = self.chunkFrame(for: read, bytes: bytes)
                Task { @MainActor in
                    store3.receive(.chatMedia(frame, socket: socket3), from: ep3, generation: gen3)
                }
            default:
                break
            }
            return true
        }
        admitDirectSession(
            store: store3, endpoint: ep3, generation: gen3, socket: socket3,
            machineKey: machineKey, sessionId: sessionA, binding: conv1
        )
        store3.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: secretRef, byteLength: bytes.count)],
            final: true,
            more: false
        )), socket: socket3), from: ep3, generation: gen3)
        store3.setChatMediaVisible(machineID: machineID3, sessionID: sessionA, ref: secretRef, visible: true)

        for _ in 0..<200 {
            if store3.chatMediaItem(machineID: machineID3, sessionID: sessionA, ref: secretRef)?.phase == .ready { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        await store3.waitForChatMediaDiskIdle()
        #expect(store3.chatMediaItem(machineID: machineID3, sessionID: sessionA, ref: secretRef)?.phase == .ready)
        #expect(store3.chatMediaPreview(machineID: machineID3, sessionID: sessionA, ref: secretRef) != nil)
        #expect(await store3.loadChatMediaBytes(machineID: machineID3, sessionID: sessionA, ref: secretRef) == bytes)
        #expect(await fullCache.entryCount() == 0)

        // Log hygiene: zero refs, paths, session IDs, conversation IDs, digests, or image bytes in logs.
        let allLogs = logs.withLock { $0.joined(separator: "\n") }
        #expect(!allLogs.isEmpty)
        #expect(!allLogs.contains(secretRef))
        #expect(!allLogs.contains(sessionA))
        #expect(!allLogs.contains("conv-alpha-secret"))
        #expect(!allLogs.contains(digest))
        #expect(!allLogs.contains(bytes.base64EncodedString().prefix(16)))
        #expect(!allLogs.contains(dir.path))
    }

    @Test func goneRotationMachineRemovalSignOutAndStartupOrphansCleanDiskIncludingUnloadedSessions() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKeyA = Data(repeating: 0x41, count: 32)
        let machineKeyB = Data(repeating: 0x42, count: 32)
        let bytes = ChatMediaClientTests.makeValidPNG(width: 16, height: 16)
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        let cache = ChatMediaDiskCache(directory: dir)
        #expect(await cache.store(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rKeep",
                                  bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest))
        #expect(await cache.store(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rGone",
                                  bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest))
        #expect(await cache.store(machineKey: machineKeyA, sessionId: sessionB, binding: conv1, ref: "rUnloaded",
                                  bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest))
        #expect(await cache.store(machineKey: machineKeyB, sessionId: sessionB, binding: conv1, ref: "rOrphan",
                                  bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest))

        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKeyA, cache: cache)
        // 1. Startup orphan pruning drops machineB while keeping machineA.
        await store.pruneOrphanedChatMediaCache()
        #expect(await cache.entryCount() == 3)
        #expect(await cache.load(machineKey: machineKeyB, sessionId: sessionB, binding: conv1, ref: "rOrphan") == nil)

        // 2. `gone` removes rGone from disk while keeping rKeep and rUnloaded.
        store.ownedChatMediaSend = { _, msg in
            if case .fetchBegin(let begin) = msg {
                let refused = ChatMediaMessage.refused(ChatMediaRefused(
                    header: self.header(begin.header.sessionId),
                    requestId: begin.header.id,
                    operation: .fetchBegin,
                    code: .gone
                ))
                Task { @MainActor in
                    store.receive(.chatMedia(refused, socket: socket), from: ep, generation: gen)
                }
            }
            return true
        }
        admitDirectSession(
            store: store, endpoint: ep, generation: gen, socket: socket,
            machineKey: machineKeyA, sessionId: sessionA, binding: conv1
        )
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: "rGone"), makeItem(ref: "rKeep")],
            final: true,
            more: false
        )), socket: socket), from: ep, generation: gen)
        if let name = await cache.fileName(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rGone") {
            try Data("corrupt".utf8).write(to: dir.appendingPathComponent(name))
        }
        store.loadChatMediaNow(machineID: machineID, sessionID: sessionA, ref: "rGone")
        for _ in 0..<200 {
            if store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "rGone")?.phase == .gone { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        await store.waitForChatMediaDiskIdle()
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "rGone")?.phase == .gone)
        #expect(await cache.load(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rGone") == nil)
        #expect(await cache.load(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rKeep") != nil)

        // 3. Conversation change on sessionA removes rKeep while leaving unloaded sessionB (rUnloaded).
        store.receive(
            .chatMediaSession(
                sessionID: sessionA,
                ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                binding: conv2,
                attachState: "attached",
                socket: socket
            ),
            from: ep,
            generation: gen
        )
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.load(machineKey: machineKeyA, sessionId: sessionA, binding: conv1, ref: "rKeep") == nil)
        #expect(await cache.load(machineKey: machineKeyA, sessionId: sessionB, binding: conv1, ref: "rUnloaded") != nil)

        // 4. Forgetting the machine removes even unloaded sessionB's files from disk!
        #expect(store.removeMachine(ep))
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 0)

        // 5. Sign-out wipes everything.
        #expect(await cache.store(machineKey: machineKeyA, sessionId: sessionA, binding: conv2, ref: "rSignOut",
                                  bytes: bytes, mediaType: .png, width: 16, height: 16, digest: digest))
        await store.signOutChatMedia()
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    }

    @Test func featureDefaultOffAndOlderPeersSendNothing() async throws {
        // Feature flag defaults to off and helloCapabilities omits chat_media.
        #expect(ChatMediaFeature.enabled == false)
        #expect(!RemiConnection.helloCapabilities(advertiseNativeImages: false, advertiseChatMedia: false).contains("chat_media"))
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: false, advertiseChatMedia: true).contains("chat_media"))

        // Older relay hub (no chat_media capability) sends zero frames even when client is enabled.
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x55, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        var sent: [ChatMediaMessage] = []
        store.ownedChatMediaSend = { _, msg in
            sent.append(msg)
            return true
        }
        store.receive(
            .chatMediaAdmission(
                socket: socket,
                isRelay: true,
                hub: HubSupportAck(protocolVersion: .number(1), capabilities: ["unified_composer"]),
                authorityKey: machineKey
            ),
            from: ep,
            generation: gen
        )
        store.receive(
            .chatMediaSession(
                sessionID: sessionA,
                ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                binding: conv1,
                attachState: "attached",
                socket: socket
            ),
            from: ep,
            generation: gen
        )
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA),
            requestId: nil,
            items: [makeItem(ref: "r1")],
            final: true,
            more: true
        )), socket: socket), from: ep, generation: gen)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "r1", visible: true)
        #expect(!store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
        try await Task.sleep(for: .milliseconds(30))
        #expect(sent.isEmpty)
    }
}
