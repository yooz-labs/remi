import Foundation
import os
import Testing
@testable import RemiKit

/// Store-level integration and round-1 review regression tests for chat media (ADR 0054).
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
            host: "127.0.0.1", port: 19901, expectedPublicKey: machineKey.base64EncodedString(), secure: true
        )
        let store = MachineStore(endpoints: [ep], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "test-device")
        store.ownedChatMediaEnabled = true
        store.configureChatMediaCache(cache, log: log)
        let gen = UUID(), socket = UUID()
        store.connectionGenerations[ep] = gen
        store.parentByConnection[ep] = ep
        let machineID = store.machines[0].id
        store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionA)] = ep
        store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionB)] = ep
        return (store, ep, machineID, gen, socket)
    }

    private func admitDirectSession(
        store: MachineStore, endpoint: MachineEndpoint, generation: UUID, socket: UUID,
        machineKey: Data, sessionId: String, binding: ChatMediaBinding, capabilities: [String] = ["chat_media"]
    ) {
        let ack = HubSupportAck(protocolVersion: .number(1), capabilities: capabilities)
        store.receive(.chatMediaAdmission(socket: socket, isRelay: false, hub: nil, authorityKey: machineKey), from: endpoint, generation: generation)
        store.receive(.chatMediaSession(sessionID: sessionId, ack: ack, binding: binding, attachState: "attached", socket: socket), from: endpoint, generation: generation)
    }

    private func makeItem(
        ref: String, entryUuid: String = "e1", origin: ChatMediaOrigin = .person,
        afterEntryUuid: String? = nil, byteLength: Int = 200
    ) -> ChatMediaItem {
        ChatMediaItem(
            ref: ref, entryUuid: entryUuid, at: "2026-12-24T00:00:00Z", origin: origin,
            mediaType: .png, byteLength: byteLength, width: 20, height: 16, afterEntryUuid: afterEntryUuid
        )
    }

    private func acceptedFrame(for begin: ChatMediaFetchBegin, bytes: Data, digest: String) -> ChatMediaMessage {
        .fetchAccepted(ChatMediaFetchAccepted(
            header: header(begin.header.sessionId), requestId: begin.header.id, transferId: transferID,
            mediaType: .png, byteLength: bytes.count, width: 20, height: 16, digest: digest, expiresAt: WireTimestamp.string()
        ))
    }

    private func chunkFrame(for read: ChatMediaFetchRead, bytes: Data) -> ChatMediaMessage {
        .fetchChunk(ChatMediaFetchChunk(
            header: header(read.header.sessionId), requestId: read.header.id,
            transferId: read.transferId, seq: read.seq, data: WireGuards.encodeBase64URL(bytes)
        ))
    }

    private func wireEchoSend(store: MachineStore, endpoint: MachineEndpoint, gen: UUID, socket: UUID, bytes: Data, digest: String,
                              counter: OSAllocatedUnfairLock<Int>? = nil) -> @MainActor (MachineEndpoint, ChatMediaMessage, @escaping @Sendable () -> Bool) async -> ChatMediaSendOutcome {
        return { _, msg, shouldSend in
            guard shouldSend() else { return .cancelled }
            switch msg {
            case .fetchBegin(let begin):
                counter?.withLock { $0 += 1 }
                let frame = self.acceptedFrame(for: begin, bytes: bytes, digest: digest)
                Task { @MainActor in store.receive(.chatMedia(frame, socket: socket), from: endpoint, generation: gen) }
            case .fetchRead(let read):
                let frame = self.chunkFrame(for: read, bytes: bytes)
                Task { @MainActor in store.receive(.chatMedia(frame, socket: socket), from: endpoint, generation: gen) }
            default: break
            }
            return .sent
        }
    }

    private func until(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    // MARK: - Off means absent

    @Test func disabledCreatesNothingAndIgnoresUnsolicitedFrames() async throws {
        let ep = MachineEndpoint(host: "127.0.0.1", port: 19910, expectedPublicKey: Data(repeating: 0x11, count: 32).base64EncodedString(), secure: true)
        let store = MachineStore(endpoints: [ep], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "dev")
        store.ownedChatMediaEnabled = false
        let config = RemiConnectionConfiguration(url: try #require(ep.webSocketURL), clientVersion: "0.9.9-test",
                                                  clientId: "dev", advertiseChatMedia: false)
        #expect(config.advertiseChatMedia == false)
        #expect(!RemiConnection.helloCapabilities(advertiseNativeImages: false, advertiseChatMedia: false).contains("chat_media"))

        let gen = UUID(), socket = UUID(), key = Data(repeating: 0x11, count: 32)
        store.connectionGenerations[ep] = gen
        store.parentByConnection[ep] = ep
        let machineID = store.machines[0].id
        store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionA)] = ep

        // Admission, session list, priority, transcript load, and prune all do NOTHING when off.
        store.receive(.chatMediaAdmission(socket: socket, isRelay: false, hub: nil, authorityKey: key), from: ep, generation: gen)
        store.receive(.chatMediaSession(sessionID: sessionA, ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                                        binding: conv1, attachState: "attached", socket: socket), from: ep, generation: gen)
        store.noteChatMediaSessionList([DiscoverableSession(
            sessionId: sessionA, name: "s", projectPath: "/tmp", status: "active", lastActivity: nil,
            source: "daemon", lastMessage: nil, harness: "claude", canAttach: true, wsPort: 19910,
            claudeSessionId: "c2", transcriptPath: nil, canResume: nil, machineId: nil, harnessSessionId: "c2"
        )], endpoint: ep, machineID: machineID)
        store.noteChatMediaTranscriptLoadStarted(key: MachineSessionKey(machineID: machineID, sessionID: sessionA), requestID: "r1")
        let connection = RemiConnection(configuration: config, identity: ClientIdentity(),
                                        stateHandler: { _ in }, eventHandler: { _ in })
        #expect(store.beginChatMediaPriority(on: connection) == nil)
        #expect(store.chatMediaPreviewCache == nil)
        #expect(store.chatMediaRoutes.isEmpty)
        #expect(store.chatMediaSessions.isEmpty)
        #expect(store.chatMediaSnapshots.isEmpty)
        #expect(store.chatMediaCache == nil)

        // Unsolicited chat_media_items frame is NOT classified as a media violation when off.
        let unsolicited = Data(#"{"type":"chat_media_items","id":"1","timestamp":"2026-12-24T00:00:00Z","sessionId":"s1","items":[],"final":true,"more":false}"#.utf8)
        #expect(try ImageIngressPreflight.classifyInbound(unsolicited, chatMediaEnabled: false) == .other)
        #expect(try ImageIngressPreflight.classifyInbound(unsolicited, chatMediaEnabled: true) == .chatMedia)
    }

    // MARK: - Finding 2: Reconnect across rotation, session_rotated, and post-await === check

    @Test func reconnectAcrossRotationSessionRotatedAndStaleAwaitDropOldConversation() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x22, count: 32)
        let bytes = ChatMediaClientTests.makeValidPNG(width: 20, height: 16)
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket1) = try makeStore(machineKey: machineKey, cache: cache)
        store.ownedChatMediaSend = wireEchoSend(store: store, endpoint: ep, gen: gen, socket: socket1, bytes: bytes, digest: digest)

        // Fetch image in conv1 on socket 1.
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket1, machineKey: machineKey, sessionId: sessionA, binding: conv1)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "r1", byteLength: bytes.count)], final: true, more: false)), socket: socket1), from: ep, generation: gen)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "r1", visible: true)
        await until { store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r1") != nil }
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 1)

        // Disconnect socket 1, then reconnect on socket 2 to the SAME session after it rotated to conv2.
        store.loseChatMediaTransport(ep)
        let socket2 = UUID()
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket2, machineKey: machineKey, sessionId: sessionA, binding: conv2)
        await store.waitForChatMediaDiskIdle()

        // Reconnect clears the view and keeps the isolated conversation on disk.
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA) == nil)
        #expect(store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r1") == nil)
        #expect(await cache.entryCount() == 1)

        // Fetch in conv2 and rotate on the same socket.
        store.ownedChatMediaSend = wireEchoSend(store: store, endpoint: ep, gen: gen, socket: socket2, bytes: bytes, digest: digest)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "r2", byteLength: bytes.count)], final: true, more: false)), socket: socket2), from: ep, generation: gen)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "r2", visible: true)
        await until { store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r2") != nil }
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 2)
        store.setChatMediaDialogOpen(machineID: machineID, sessionID: sessionA, ref: "r2")
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        let before = try #require(store.chatMediaSessions[key])

        store.receive(.sessionRotated(SessionRotatedMessage(
            type: "session_rotated", id: "rot-1", timestamp: WireTimestamp.string(),
            sessionId: sessionA, oldClaudeSessionId: conv2.harnessSessionId, newClaudeSessionId: "conv-gamma", reason: "clear"
        )), from: ep, generation: gen)
        await store.waitForChatMediaDiskIdle()
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA) == nil)
        #expect(store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r2") == nil)
        #expect(await cache.entryCount() == 2)
        let rotated = try #require(store.chatMediaSessions[key])
        #expect(rotated !== before)
        #expect(rotated.binding.harnessSessionId == "conv-gamma")
        #expect(rotated.visible.isEmpty)
        #expect(rotated.openRef == nil)

        // Post-await identity (===) check on loadChatMediaBytes: rotate mid-fetch -> returns nil, never conv1 bytes.
        let socket3 = UUID()
        let conv3 = ChatMediaBinding(harness: "claude", harnessSessionId: "conv-gamma")
        var holdBegin: CheckedContinuation<ChatMediaSendOutcome, Never>?
        store.ownedChatMediaSend = { _, msg, _ in
            if case .fetchBegin = msg {
                return await withCheckedContinuation { holdBegin = $0 }
            }
            return .sent
        }
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket3, machineKey: machineKey, sessionId: sessionA, binding: conv3)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "r3", byteLength: bytes.count)], final: true, more: false)), socket: socket3), from: ep, generation: gen)
        let bytesTask = Task { await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r3") }
        await until { holdBegin != nil }
        store.receive(.sessionRotated(SessionRotatedMessage(
            type: "session_rotated", id: "rot-2", timestamp: WireTimestamp.string(),
            sessionId: sessionA, oldClaudeSessionId: conv3.harnessSessionId, newClaudeSessionId: "conv-delta", reason: "clear"
        )), from: ep, generation: gen)
        holdBegin?.resume(returning: .cancelled)
        #expect(await bytesTask.value == nil)
    }

    // MARK: - Finding 3: Startup prune wired to reconcileSecureProfiles only when clean

    @Test func reconcileSecureProfilesPrunesOrphansOnlyAfterCleanLoad() async throws {
        let dir = tempDirectory()
        let profilesDir = tempDirectory()
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: profilesDir)
        }
        let knownKey = Data(repeating: 0x61, count: 32)
        let orphanKey = Data(repeating: 0x62, count: 32)
        let bytes = ChatMediaClientTests.makeValidPNG()
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        let cache = ChatMediaDiskCache(directory: dir)
        let tKnown = cache.issueTicket(machineKey: knownKey)
        let tOrphan = cache.issueTicket(machineKey: orphanKey)
        #expect(await cache.store(machineKey: knownKey, sessionId: sessionA, binding: conv1, ref: "rK", bytes: bytes, mediaType: .png, digest: digest, ticket: tKnown))
        #expect(await cache.store(machineKey: orphanKey, sessionId: sessionA, binding: conv1, ref: "rO", bytes: bytes, mediaType: .png, digest: digest, ticket: tOrphan))

        // Corrupt profiles file -> reconcile fails -> NOTHING is pruned (orphan stays safe until clean load!).
        let profileStore = SecureDirectProfileStore(directory: profilesDir)
        try FileManager.default.createDirectory(
            at: profilesDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        try Data("not-json".utf8).write(to: profilesDir.appendingPathComponent("secure-direct-profiles.json"))
        let store1 = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "dev")
        store1.ownedChatMediaEnabled = true
        store1.configureChatMediaCache(cache)
        store1.reconcileSecureProfiles(from: profileStore)
        await store1.waitForChatMediaDiskIdle()
        #expect(!store1.secureProfilesReconciled)
        #expect(await cache.entryCount() == 2)

        // A newly known key arriving after reconciliation must be kept by the queued prune.
        try? FileManager.default.removeItem(at: profilesDir.appendingPathComponent("secure-direct-profiles.json"))
        let record = SecureDirectProfileRecord(
            identity: SecureDirectProfileIdentity(id: UUID(), incarnation: 1),
            host: "10.0.0.5", port: 19930, displayName: "Known",
            connectionPreference: .automatic, machinePublicKey: knownKey.base64EncodedString()
        )
        _ = try profileStore.save([record], incarnationFloor: 1, expectedRevision: 0)
        let store2 = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "dev")
        store2.ownedChatMediaEnabled = true
        store2.configureChatMediaCache(cache)
        let earlyKey = Data(repeating: 0x63, count: 32)
        let earlyTicket = cache.issueTicket(machineKey: earlyKey)
        #expect(await cache.store(machineKey: earlyKey, sessionId: sessionA, binding: conv1,
                                  ref: "early", bytes: bytes, mediaType: .png, digest: digest, ticket: earlyTicket))
        store2.reconcileSecureProfiles(from: profileStore)
        store2.addMachine(.secureDirect(host: "10.0.0.6", port: 19931, expectedPublicKey: earlyKey.base64EncodedString()))
        await store2.waitForChatMediaDiskIdle()
        #expect(store2.secureProfilesReconciled)
        #expect(await cache.entryCount() == 2)
        #expect(await cache.loadBytes(machineKey: earlyKey, sessionId: sessionA, binding: conv1, ref: "early") == bytes)
        #expect(await cache.loadBytes(machineKey: knownKey, sessionId: sessionA, binding: conv1, ref: "rK") == bytes)
        #expect(await cache.loadBytes(machineKey: orphanKey, sessionId: sessionA, binding: conv1, ref: "rO") == nil)
    }

    // MARK: - Finding 7: Daemon order (transcript_load_complete BEFORE chat_media_items) & bounded retry

    @Test func transcriptCompleteBeforeMediaOnFreshSessionAndBoundedRetrySettle() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x32, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        store.ownedChatMediaSend = { _, _, _ in .sent }
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket, machineKey: machineKey, sessionId: sessionA, binding: conv1)

        // Real daemon order on a brand-new session (no media state exists yet!):
        // transcript_load_complete arrives FIRST, THEN chat_media_items(final: true)!
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        store.noteChatMediaTranscriptLoadStarted(key: key, requestID: "load-fresh")
        store.noteChatMediaTranscriptLoadFinished(key: key, requestID: "load-fresh", completed: true)
        store.receive(.chatMedia(.items(ChatMediaItems(
            header: header(sessionA), requestId: "load-fresh",
            items: [
                makeItem(ref: "anchored", entryUuid: "e1"),
                makeItem(ref: "unanchored", entryUuid: "t1", origin: .tool, afterEntryUuid: "missing"),
            ],
            final: true, more: false
        )), socket: socket), from: ep, generation: gen)

        let rows = [ChatMediaPlacementRow(
            entryUUIDs: ["e1"], userEntryUUID: "e1",
            timestamp: WireTimestamp.date(from: "2026-12-23T23:59:00Z"), conversationID: conv1.harnessSessionId
        )]
        let placed = store.placeChatMedia(machineID: machineID, sessionID: sessionA, rows: rows)
        #expect(placed.byUserEntryUUID["e1"]?.map(\.ref) == ["anchored"])
        #expect(placed.afterRow[0]?.first?.items.map(\.ref) == ["unanchored"])

        // Clear Messages hides unanchored until next complete load.
        store.clearShownChatMedia(machineID: machineID, sessionID: sessionA)
        #expect(store.placeChatMedia(machineID: machineID, sessionID: sessionA, rows: rows).afterRow[0] == nil)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA) == nil)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil,
            items: [makeItem(ref: "live-after-clear")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.requireVisibleEntry == true)

        // Retry after empty refusal settles on failed transcript send AND on retry timeout (never spins!).
        let keyB = MachineSessionKey(machineID: machineID, sessionID: sessionB)
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket, machineKey: machineKey, sessionId: sessionB, binding: conv1)
        store.noteChatMediaTranscriptLoadStarted(key: keyB, requestID: "load-empty")
        store.receive(.chatMedia(.refused(ChatMediaRefused(
            header: header(sessionB), requestId: "load-empty", operation: .listRequest, code: .busy
        )), socket: socket), from: ep, generation: gen)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.hasMore == true)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.moreError == true)

        // Without a live connection, loadOlderChatMedia settles immediately to error (no infinite spinner).
        #expect(!store.loadOlderChatMedia(machineID: machineID, sessionID: sessionB))
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.loadingMore == false)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.moreError == true)

        // With a live connection whose transcript send never produces media final, 15s (shortened) timeout settles it!
        store.chatMediaRetryTimeout = .milliseconds(50)
        store.ownedTranscriptSend = { _ in }
        store.connections[ep] = RemiConnection(
            configuration: RemiConnectionConfiguration(url: try #require(ep.webSocketURL), clientVersion: "0.9.9-test", clientId: "dev"),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in }
        )
        #expect(store.loadOlderChatMedia(machineID: machineID, sessionID: sessionB))
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.loadingMore == true)
        await until { store.chatMedia(machineID: machineID, sessionID: sessionB)?.loadingMore == false }
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionB)?.moreError == true)
        _ = keyB
    }

    // MARK: - Finding 8: No "ready" phase; damaged file & evicted preview self-heal; no unbounded RAM fallback

    @Test func damagedDiskFileEvictedPreviewAndFullDiskSelfHeal() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x33, count: 32)
        let bytes = ChatMediaClientTests.makeValidPNG(width: 20, height: 16)
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)

        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        let beginCount = OSAllocatedUnfairLock(initialState: 0)
        store.ownedChatMediaSend = wireEchoSend(store: store, endpoint: ep, gen: gen, socket: socket, bytes: bytes, digest: digest, counter: beginCount)
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket, machineKey: machineKey, sessionId: sessionA, binding: conv1)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "r1", byteLength: bytes.count)], final: true, more: false)), socket: socket), from: ep, generation: gen)

        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "r1", visible: true)
        await until { store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r1") != nil }
        await store.waitForChatMediaDiskIdle()
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "r1")?.phase == .idle)
        #expect(beginCount.withLock { $0 } == 1)

        // 1. Evict NSCache preview -> visibility reloads from disk with ZERO new wire fetches!
        store.chatMediaPreviewCache?.removeAll()
        #expect(store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r1") == nil)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "r1", visible: true)
        await until { store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "r1") != nil }
        #expect(beginCount.withLock { $0 } == 1)

        // 2. Corrupt file on disk -> loadChatMediaBytes deletes corrupt file and self-heals by re-fetching!
        let url = cache.fileURL(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "r1")
        try Data("corrupted-on-disk-file-payload-exceeding-34-bytes!!".utf8).write(to: url)
        let healed = await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r1")
        #expect(healed == bytes)
        #expect(beginCount.withLock { $0 } == 2)
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.loadBytes(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "r1") == bytes)

        // 3. Full disk (writeAll throws ENOSPC): preview still shows in NSCache, nothing written, viewer fetches on demand.
        let fullDir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: fullDir) }
        var enospcOps = ChatMediaDiskCache.FileOps.live
        enospcOps.writeAll = { _, _ in throw POSIXError(.ENOSPC) }
        let fullCache = ChatMediaDiskCache(directory: fullDir, fileOps: enospcOps)
        let (storeFull, epF, mF, gF, sF) = try makeStore(machineKey: machineKey, endpoint: ep, cache: fullCache)
        let fullBegins = OSAllocatedUnfairLock(initialState: 0)
        storeFull.ownedChatMediaSend = wireEchoSend(store: storeFull, endpoint: epF, gen: gF, socket: sF, bytes: bytes, digest: digest, counter: fullBegins)
        admitDirectSession(store: storeFull, endpoint: epF, generation: gF, socket: sF, machineKey: machineKey, sessionId: sessionA, binding: conv1)
        storeFull.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "rF", byteLength: bytes.count)], final: true, more: false)), socket: sF), from: epF, generation: gF)
        storeFull.setChatMediaVisible(machineID: mF, sessionID: sessionA, ref: "rF", visible: true)
        await until { storeFull.chatMediaPreview(machineID: mF, sessionID: sessionA, ref: "rF") != nil }
        await storeFull.waitForChatMediaDiskIdle()
        #expect(await fullCache.entryCount() == 0)
        #expect(await storeFull.loadChatMediaBytes(machineID: mF, sessionID: sessionA, ref: "rF") == bytes)
        #expect(fullBegins.withLock { $0 } == 2) // Fetched on demand because no full bytes are held in RAM!
    }

    // MARK: - Finding 9: Cross-machine isolation + retryable relay child hello

    @Test func crossMachineSessionIsolationAndRetryableRelayChildHello() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let keyA = Data(repeating: 0x71, count: 32)
        let keyB = Data(repeating: 0x72, count: 32)
        let epA = MachineEndpoint(host: "127.0.0.1", port: 19921, expectedPublicKey: keyA.base64EncodedString(), secure: true)
        let epB = MachineEndpoint(host: "127.0.0.1", port: 19922, expectedPublicKey: keyB.base64EncodedString(), secure: true)
        let store = MachineStore(endpoints: [epA, epB], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "dev")
        store.ownedChatMediaEnabled = true
        store.configureChatMediaCache(ChatMediaDiskCache(directory: dir))
        let genA = UUID(), genB = UUID(), sockA = UUID(), sockB = UUID()
        store.connectionGenerations[epA] = genA; store.parentByConnection[epA] = epA
        store.connectionGenerations[epB] = genB; store.parentByConnection[epB] = epB
        let mA = store.machines[0].id, mB = store.machines[1].id
        store.routeBySession[MachineSessionKey(machineID: mA, sessionID: sessionA)] = epA
        store.routeBySession[MachineSessionKey(machineID: mB, sessionID: sessionA)] = epB

        var cancelsByEndpoint: [MachineEndpoint: Int] = [:]
        store.ownedChatMediaSend = { ep, msg, _ in
            if case .fetchCancel = msg { cancelsByEndpoint[ep, default: 0] += 1 }
            return .sent
        }
        admitDirectSession(store: store, endpoint: epA, generation: genA, socket: sockA, machineKey: keyA, sessionId: sessionA, binding: conv1)
        admitDirectSession(store: store, endpoint: epB, generation: genB, socket: sockB, machineKey: keyB, sessionId: sessionA, binding: conv1)
        for (ep, gen, sock) in [(epA, genA, sockA), (epB, genB, sockB)] {
            store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "sharedRef")], final: true, more: false)), socket: sock), from: ep, generation: gen)
        }
        store.setChatMediaVisible(machineID: mA, sessionID: sessionA, ref: "sharedRef", visible: true)
        store.setChatMediaVisible(machineID: mB, sessionID: sessionA, ref: "sharedRef", visible: true)
        await until {
            store.chatMediaRoutes[epA]?.client.activeCount == 1 && store.chatMediaRoutes[epB]?.client.activeCount == 1
        }

        // Leaving sessionA on machine A cancels ONLY machine A; machine B stays active!
        store.leaveChatMediaSession(machineID: mA, sessionID: sessionA)
        #expect(store.chatMediaRoutes[epA]?.client.activeCount == 0)
        #expect(store.chatMediaRoutes[epB]?.client.activeCount == 1)
        #expect(cancelsByEndpoint[epB] == nil)

        // Relay child hello refused with SESSION_NOT_FOUND clears requestedRelayChildren so retry succeeds!
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(keyA))
        let relayEP = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let relayStore = MachineStore(endpoints: [relayEP], identity: ClientIdentity(), clientVersion: "0.9.9-test", clientId: "dev")
        relayStore.ownedChatMediaEnabled = true
        let rGen = UUID(), rSock = UUID()
        relayStore.connectionGenerations[relayEP] = rGen; relayStore.parentByConnection[relayEP] = relayEP
        relayStore.receive(.chatMediaAdmission(socket: rSock, isRelay: true, hub: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]), authorityKey: keyA), from: relayEP, generation: rGen)
        relayStore.chatMediaRoutes[relayEP]?.requestedRelayChildren.insert(sessionA)
        #expect(relayStore.chatMediaRoutes[relayEP]?.requestedRelayChildren.contains(sessionA) == true)
        relayStore.receive(RemiInboundEvent.error(ErrorMessage(type: "error", id: "e1", timestamp: WireTimestamp.string(), code: "SESSION_NOT_FOUND", message: "missing", details: ["sessionId": .string(sessionA)]), chatOrigin: rSock), from: relayEP, generation: rGen)
        #expect(relayStore.chatMediaRoutes[relayEP]?.requestedRelayChildren.contains(sessionA) == false)
    }

    // MARK: - Paging and machine removal

    @Test func pagingMidGapAndOpenBeginningAndRemovalLifecycle() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x31, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)

        var listRequests: [ChatMediaListRequest] = []
        store.ownedChatMediaSend = { _, msg, _ in
            if case .listRequest(let req) = msg { listRequests.append(req) }
            return .sent
        }
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket, machineKey: machineKey, sessionId: sessionA, binding: conv1)
        store.noteChatMediaTranscriptLoadStarted(key: MachineSessionKey(machineID: machineID, sessionID: sessionA), requestID: "load-1")
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: "load-1", items: [makeItem(ref: "r1"), makeItem(ref: "r2")], final: true, more: true)), socket: socket), from: ep, generation: gen)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [makeItem(ref: "r5"), makeItem(ref: "r6")], final: true, more: true)), socket: socket), from: ep, generation: gen)

        #expect(store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
        await until { listRequests.count == 1 }
        #expect(listRequests.last?.before == "r5")
        let req1 = try #require(listRequests.last)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: req1.header.id, items: [makeItem(ref: "r4")], final: false, more: true)), socket: socket), from: ep, generation: gen)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: req1.header.id, items: [makeItem(ref: "r3")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.items.map(\.ref) == ["r1", "r2", "r3", "r4", "r5", "r6"])
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.hasMore == true)

        #expect(store.loadOlderChatMedia(machineID: machineID, sessionID: sessionA))
        await until { listRequests.count == 2 }
        let req2 = try #require(listRequests.last)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: req2.header.id, items: [], final: true, more: true)), socket: socket), from: ep, generation: gen)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.hasMore == false)

        // Machine forget also removes unloaded sessions.
        let bytes = ChatMediaClientTests.makeValidPNG()
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let t1 = cache.issueTicket(machineKey: machineKey)
        #expect(await cache.store(machineKey: machineKey, sessionId: sessionB, binding: conv1, ref: "unloaded", bytes: bytes, mediaType: .png, digest: digest, ticket: t1))
        #expect(store.removeMachine(ep))
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 0)

    }
    @Test func staleWireCompletionCannotSettleNewerLoadAndBatchCanPrecedeChildHello() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x76, count: 32)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: ChatMediaDiskCache(directory: dir))
        store.ownedTranscriptSend = { _ in }
        store.connections[ep] = RemiConnection(
            configuration: .init(url: try #require(ep.webSocketURL), clientVersion: "test", clientId: "test"),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in }
        )
        store.receive(.chatMediaAdmission(socket: socket, isRelay: true,
            hub: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]), authorityKey: machineKey),
            from: ep, generation: gen)

        let old = try #require(store.loadTranscript(machineID: machineID, sessionId: sessionA))
        let current = try #require(store.loadTranscript(machineID: machineID, sessionId: sessionA))
        func complete(_ id: String) {
            store.receive(.transcriptComplete(TranscriptLoadCompleteMessage(
                type: "transcript_load_complete", id: UUID().uuidString, timestamp: WireTimestamp.string(),
                sessionId: sessionA, messageCount: 1, requestId: id
            )), from: ep, generation: gen)
        }
        complete(old)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: current,
            items: [makeItem(ref: "new")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        #expect(store.isLoadingTranscript(machineID: machineID, sessionID: sessionA))
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA) == nil)
        store.receive(.chatMediaSession(sessionID: sessionA,
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
            binding: conv1, attachState: "attached", socket: socket), from: ep, generation: gen)
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "new")?.anchorSettled == false)
        complete(current)
        #expect(!store.isLoadingTranscript(machineID: machineID, sessionID: sessionA))
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "new")?.anchorSettled == true)
    }

    @Test func routeChangeAndUnknownBindingRetireTheOwnerWithoutDeletingFiles() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x52, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        let other = ep.sessionChild(port: 19945)
        let genOther = UUID(), socketOther = UUID()
        store.connectionGenerations[other] = genOther
        store.parentByConnection[other] = ep
        store.ownedChatMediaSend = { _, _, shouldSend in shouldSend() ? .sent : .cancelled }
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        admitDirectSession(store: store, endpoint: other, generation: genOther, socket: socketOther,
                           machineKey: machineKey, sessionId: sessionA, binding: conv2)
        func announce(_ endpoint: MachineEndpoint, _ generation: UUID, _ socket: UUID, _ ref: String) {
            store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil,
                items: [makeItem(ref: ref)], final: true, more: false)), socket: socket), from: endpoint, generation: generation)
        }
        let bytes = ChatMediaClientTests.makeValidPNG()
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ticket = cache.issueTicket(machineKey: machineKey)
        #expect(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "old",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: ticket))
        announce(ep, gen, socket, "fetching")
        store.loadChatMediaNow(machineID: machineID, sessionID: sessionA, ref: "fetching")
        await until { store.chatMediaRoutes[ep]?.client.activeCount == 1 }
        try #require(store.chatMediaRoutes[ep]?.client.activeCount == 1)
        store.assignSessionRoute(other, for: key)
        #expect(store.chatMediaRoutes[ep]?.client.activeCount == 0)
        announce(ep, gen, socket, "wrong-owner")
        announce(other, genOther, socketOther, "right-owner")
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "wrong-owner") == nil)
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "right-owner") != nil)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA)?.requireVisibleEntry == false)
        store.clearShownChatMedia(machineID: machineID, sessionID: sessionA)
        #expect(store.chatMediaSessions[key] == nil)
        announce(other, genOther, socketOther, "attached")
        #expect(store.chatMediaSessions[key] != nil)
        store.receive(.chatMediaSession(sessionID: sessionA, ack: nil, binding: nil, attachState: nil, socket: socketOther),
                      from: other, generation: genOther)
        #expect(store.chatMediaSessions[key] == nil)
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.loadBytes(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "old") == bytes)
    }

    @Test func sharedSavedKeySurvivesForgetUntilTheOtherProfileReplacesIt() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x55, count: 32)
        let ep = MachineEndpoint(host: "127.0.0.1", port: 19951)
        let survivor = MachineEndpoint(host: "127.0.0.1", port: 19952)
        let store = MachineStore(endpoints: [ep, survivor], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedChatMediaEnabled = true
        let cache = ChatMediaDiskCache(directory: dir)
        store.configureChatMediaCache(cache)
        for index in store.machines.indices { store.machines[index].bindAuthenticatedPublicKey(machineKey) }
        let bytes = ChatMediaClientTests.makeValidPNG()
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ticket = cache.issueTicket(machineKey: machineKey)
        #expect(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "original",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: ticket))
        #expect(store.removeMachine(ep))
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.loadBytes(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "original") == bytes)
        #expect(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "new",
                                  bytes: bytes, mediaType: .png, digest: digest, ticket: ticket))
        let previous = try #require(store.machines.first)
        let replacementKey = Data(repeating: 0x56, count: 32)
        store.machines[0] = MachineState(endpoint: .secureDirect(host: "127.0.0.1", port: survivor.port,
            expectedPublicKey: replacementKey.base64EncodedString()), displayName: "Replacement")
        store.removeReplacedChatMediaKeys(previous: previous, current: store.machines[0])
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 0)
        #expect(!(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "late",
                                    bytes: bytes, mediaType: .png, digest: digest, ticket: ticket)))

    }

    @Test func bytesFailureNeedsExplicitRetryAndAllWaitersReceiveUncachedBytes() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x65, count: 32)
        let cache = ChatMediaDiskCache(directory: dir, maxBytes: 0)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil,
            items: [makeItem(ref: "r")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        var pending: ChatMediaFetchBegin?
        var attempts = 0
        store.ownedChatMediaSend = { _, message, _ in
            if case .fetchBegin(let begin) = message { pending = begin; attempts += 1 }
            return .sent
        }
        let first = Task { await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r") }
        await until { pending != nil }
        let rejected = try #require(pending)
        store.receive(.chatMedia(.refused(ChatMediaRefused(header: header(sessionA), requestId: rejected.header.id,
            operation: .fetchBegin, code: .unavailable)), socket: socket), from: ep, generation: gen)
        #expect(await first.value == nil)
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "r")?.phase == .failed)
        store.loadChatMediaNow(machineID: machineID, sessionID: sessionA, ref: "r")
        #expect(attempts == 1)
        // Fail without parking on an unintended implicit retry.
        #expect(await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r") == nil)
        #expect(attempts == 1)

        pending = nil
        let bytes = ChatMediaClientTests.makeValidPNG()
        store.ownedChatMediaSend = { _, message, _ in
            if case .fetchBegin(let begin) = message { pending = begin; attempts += 1 }
            if case .fetchRead(let read) = message {
                let frame = chunkFrame(for: read, bytes: bytes)
                Task { store.receive(.chatMedia(frame, socket: socket), from: ep, generation: gen) }
            }
            return .sent
        }
        store.loadChatMediaNow(machineID: machineID, sessionID: sessionA, ref: "r", retry: true)
        async let one = store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r")
        async let two = store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r")
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        await until { pending != nil && store.chatMediaSessions[key]?.bytesWaiters["r"]?.count == 2 }
        let begin = try #require(pending)
        let frame = acceptedFrame(for: begin, bytes: bytes, digest: ChatMediaVerifier.sha256Base64URL(bytes))
        store.receive(.chatMedia(frame, socket: socket), from: ep, generation: gen)
        let results = await (one, two)
        #expect(results.0 == bytes)
        #expect(results.1 == bytes)
        #expect(attempts == 2)
        await store.waitForChatMediaDiskIdle()
        #expect(await cache.entryCount() == 0)
    }

    @Test func closingViewerLeavesACoalescedReadRunning() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x65, count: 32)
        let cache = ChatMediaDiskCache(directory: dir)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        store.receive(.chatMedia(.items(.init(header: header(sessionA), requestId: nil,
            items: [makeItem(ref: "r")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        let session = try #require(store.chatMediaSessions[key])
        // A retained preview lets the viewer open without starting a separate disk lookup for it.
        let bytes = ChatMediaClientTests.makeValidPNG()
        let image = try await Task.detached {
            try ChatMediaVerifier.decodeAndPreview(bytes: bytes, mediaType: .png).preview
        }.value
        store.storePreview(image, key: key, ref: "r")
        let ticket = try #require(session.writeTicket)
        #expect(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "r",
                                  bytes: bytes, mediaType: .png, digest: ChatMediaVerifier.sha256Base64URL(bytes),
                                  ticket: ticket))
        store.setChatMediaDialogOpen(machineID: machineID, sessionID: sessionA, ref: "r")
        let viewer = Task { await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r", whileOpen: true) }
        let other = Task { await store.loadChatMediaBytes(machineID: machineID, sessionID: sessionA, ref: "r") }
        await Task {
            #expect(session.bytesWaiters["r"]?.count == 2)
            store.setChatMediaDialogOpen(machineID: machineID, sessionID: sessionA, ref: nil)
        }.value
        #expect(await viewer.value == nil)
        #expect(await other.value == bytes)
    }

    @Test(arguments: [true, false])
    func reentryReloadsOnceWhenTheRouteBecomesReady(queued: Bool) async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = ChatMediaDiskCache(directory: dir)
        let machineKey = Data(repeating: 0x65, count: 32)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        store.connections[ep] = RemiConnection(
            configuration: .init(url: try #require(ep.webSocketURL), clientVersion: "test", clientId: "test"),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in })
        var loads: [TranscriptLoadRequestMessage] = []
        store.ownedTranscriptSend = { loads.append($0) }
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        func hello(_ attach: String, binding: ChatMediaBinding?) {
            store.receive(.chatMediaSession(sessionID: sessionA,
                ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                binding: binding, attachState: attach, socket: socket), from: ep, generation: gen)
        }
        store.leaveChatMediaSession(machineID: machineID, sessionID: sessionA)
        hello(queued ? "queued" : "attached", binding: queued ? conv1 : nil)
        store.enterChatMediaSession(machineID: machineID, sessionID: sessionA)
        #expect(!store.isLoadingTranscript(machineID: machineID, sessionID: sessionA))
        if queued {
            hello("attached", binding: conv1)
        } else {
            store.noteChatMediaSessionList([DiscoverableSession(
                sessionId: sessionA, name: "s", projectPath: "/tmp", status: "active", lastActivity: nil,
                source: "daemon", lastMessage: nil, harness: conv1.harness, canAttach: true, wsPort: ep.port,
                claudeSessionId: nil, transcriptPath: nil, canResume: nil, machineId: nil, harnessSessionId: conv1.harnessSessionId
            )], endpoint: ep, machineID: machineID)
        }
        #expect(store.isLoadingTranscript(machineID: machineID, sessionID: sessionA))
        hello("attached", binding: conv1)
        await until { !loads.isEmpty }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        let request = try #require(loads.first)
        #expect(loads.map(\.sessionId) == [sessionA])
        #expect(store.chatMediaSessions[key]?.load.requestId == request.id)
        store.finishTranscriptLoad(key)
    }

    @Test func goneDuringVerifiedPreviewReadKeepsRefRefusedAndDeletesOnlyItsFile() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x69, count: 32)
        let readReached = OSAllocatedUnfairLock(initialState: false)
        let release = DispatchSemaphore(value: 0)
        defer { release.signal() }
        var ops = ChatMediaDiskCache.FileOps.live
        ops.touchFile = { fd in
            let first = readReached.withLock { value in
                let first = !value
                value = true
                return first
            }
            if first { _ = release.wait(timeout: .now() + 5) }
            ChatMediaDiskCache.FileOps.live.touchFile(fd)
        }
        let cache = ChatMediaDiskCache(directory: dir, fileOps: ops)
        let (store, ep, machineID, gen, socket) = try makeStore(machineKey: machineKey, cache: cache)
        admitDirectSession(store: store, endpoint: ep, generation: gen, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        let bytes = ChatMediaClientTests.makeValidPNG()
        let digest = ChatMediaVerifier.sha256Base64URL(bytes)
        let ticket = cache.issueTicket(machineKey: machineKey)
        for ref in ["gone", "stays"] {
            #expect(await cache.store(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: ref,
                                      bytes: bytes, mediaType: .png, digest: digest, ticket: ticket))
        }
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil,
            items: [makeItem(ref: "gone")], final: true, more: false)), socket: socket), from: ep, generation: gen)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "gone", visible: true)
        await until { readReached.withLock { $0 } }
        try #require(readReached.withLock { $0 })
        var pending: ChatMediaFetchBegin?
        store.ownedChatMediaSend = { _, message, _ in
            if case .fetchBegin(let begin) = message { pending = begin }
            return .sent
        }
        let client = try #require(store.chatMediaRoutes[ep]?.client)
        // Reproduce a network request already in flight while the disk preview is being read.
        #expect(client.requestFetch(sessionId: sessionA, ref: "gone"))
        await until { pending != nil }
        let begin = try #require(pending)
        store.receive(.chatMedia(.refused(ChatMediaRefused(header: header(sessionA), requestId: begin.header.id,
            operation: .fetchBegin, code: .gone)), socket: socket), from: ep, generation: gen)
        release.signal()
        await store.waitForChatMediaDiskIdle()
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionA)
        await until { store.chatMediaSessions[key]?.diskLookups.isEmpty == true }
        #expect(store.chatMediaItem(machineID: machineID, sessionID: sessionA, ref: "gone")?.phase == .gone)
        #expect(store.chatMediaPreview(machineID: machineID, sessionID: sessionA, ref: "gone") == nil)
        #expect(await cache.loadBytes(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "gone") == nil)
        #expect(await cache.loadBytes(machineKey: machineKey, sessionId: sessionA, binding: conv1, ref: "stays") == bytes)
    }

    @Test func onlyVisibleImagesAtMostOneMiBLoadWithoutATap() async throws {
        let dir = tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let machineKey = Data(repeating: 0x15, count: 32)
        let (store, ep, machineID, generation, socket) = try makeStore(
            machineKey: machineKey, cache: ChatMediaDiskCache(directory: dir)
        )
        admitDirectSession(store: store, endpoint: ep, generation: generation, socket: socket,
                           machineKey: machineKey, sessionId: sessionA, binding: conv1)
        var requested: Set<String> = []
        store.ownedChatMediaSend = { _, message, shouldSend in
            guard shouldSend() else { return .cancelled }
            if case .fetchBegin(let begin) = message { requested.insert(begin.ref) }
            return .sent
        }
        store.receive(.chatMedia(.items(ChatMediaItems(header: header(sessionA), requestId: nil, items: [
            makeItem(ref: "on-screen", byteLength: 1_048_576),
            makeItem(ref: "large", byteLength: 1_048_577),
            makeItem(ref: "off-screen")
        ], final: true, more: false)), socket: socket), from: ep, generation: generation)
        #expect(requested.isEmpty)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "large", visible: true)
        store.setChatMediaVisible(machineID: machineID, sessionID: sessionA, ref: "on-screen", visible: true)
        await until { requested.contains("on-screen") }
        try await Task.sleep(for: .milliseconds(100))
        #expect(requested == ["on-screen"])
        store.loadChatMediaNow(machineID: machineID, sessionID: sessionA, ref: "large")
        await until { requested.contains("large") }
        #expect(requested == ["on-screen", "large"])
        store.leaveChatMediaSession(machineID: machineID, sessionID: sessionA)
        #expect(store.chatMedia(machineID: machineID, sessionID: sessionA) == nil)
    }

    @Test func priorityIsReleasedOnTheConnectionThatTookIt() throws {
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: 19966, secure: true)
        let identity = ClientIdentity()
        let store = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "test", clientId: "test")
        let configuration = RemiConnectionConfiguration(url: try #require(endpoint.webSocketURL),
            clientVersion: "test", clientId: "test", advertiseChatMedia: true)
        let old = RemiConnection(configuration: configuration, identity: identity, stateHandler: { _ in }, eventHandler: { _ in })
        let new = RemiConnection(configuration: configuration, identity: identity, stateHandler: { _ in }, eventHandler: { _ in })
        store.connections[endpoint] = old
        let oldPriority = try #require(store.beginChatMediaPriority(on: old))
        store.connections[endpoint] = new
        let newPriority = try #require(store.beginChatMediaPriority(on: new))
        oldPriority.endPriority()
        #expect(old.chatMediaGate?.isPriorityActive == false)
        #expect(new.chatMediaGate?.isPriorityActive == true)
        newPriority.endPriority()
    }

}
