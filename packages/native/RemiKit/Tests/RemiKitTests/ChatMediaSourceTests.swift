import Foundation
import os
import Testing
@testable import RemiKit

#if os(macOS) && DEBUG
/// End-to-end tests of RemiKit chat media against the real daemon, hub, and relay Worker (ADR 0054):
/// - Direct WSS: history + live images arrive, verify SHA-256 & ImageIO, persist to protected disk cache,
///   second start serves from disk with zero wire fetches, and logs leak nothing sensitive.
/// - Relay (real Worker + HubRelay, gated on `REMI_DELIVERY_RELAY_TESTS=1`): history + live images arrive,
///   every pacing ping is answered, and a held `"No"` answer during a multi-chunk fetch reaches the wire
///   before the next chunk read.
/// - Older hub (relay) and older session (direct WSS): zero `chat_media_*` frames sent, channel stays open.
@MainActor @Suite(.serialized)
struct ChatMediaSourceTests {
    enum Failure: Error { case deadline(String), command(String) }
    nonisolated static let relayRuns = ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1"

    @MainActor final class Client {
        let store: MachineStore
        let cache: ChatMediaDiskCache
        let cacheDirectory: URL
        private let workDirectory: URL
        private var session: URLSession?
        let logBuffer = OSAllocatedUnfairLock<[String]>(initialState: [])

        init(
            identity: ClientIdentity,
            caPath: String?,
            cacheDirectory: URL? = nil,
            advertiseChatMedia: Bool = true
        ) throws {
            workDirectory = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-chat-media-src-\(UUID().uuidString)", isDirectory: true)
            let profiles = workDirectory.appendingPathComponent("profiles", isDirectory: true)
            let resolvedCache = cacheDirectory ?? workDirectory.appendingPathComponent("cache", isDirectory: true)
            self.cacheDirectory = resolvedCache
            for dir in [profiles, resolvedCache] {
                try FileManager.default.createDirectory(
                    at: dir,
                    withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700]
                )
            }
            let buffer = logBuffer
            let sink: ChatMediaLogSink = { line in buffer.withLock { $0.append(line) } }
            cache = ChatMediaDiskCache(directory: resolvedCache, log: sink)
            store = MachineStore(
                profiles: [],
                identity: identity,
                clientVersion: "0.9.9-chat-media-source",
                clientId: UUID().uuidString.lowercased()
            )
            store.ownedChatMediaEnabled = advertiseChatMedia
            store.configureChatMediaCache(cache, log: sink)
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: profiles))
            if let caPath {
                let urlSession = try URLSession(
                    configuration: .ephemeral,
                    delegate: OwnedRelayCA(path: caPath),
                    delegateQueue: nil
                )
                session = urlSession
                store.useOwnedTestSession(urlSession)
                store.ownedSecureFixtureAdmissionControl = true
            }
        }

        func close(removeCache: Bool = true) async {
            let open = Array(store.connections.values)
            await store.suspendForegroundConnectionsAndDrain()
            for connection in open { await connection.stop() }
            session?.invalidateAndCancel()
            if removeCache {
                try? FileManager.default.removeItem(at: workDirectory)
            } else {
                try? FileManager.default.removeItem(at: workDirectory.appendingPathComponent("profiles"))
            }
        }
    }

    struct ReadyInfo {
        let publicKey: String
        let machinePublicKey: String
        let relayUrl: String?
        let hubPort: Int?
        let caPath: String?
        let sessionId: String
        let sessionPort: Int
        let userEntryUuid: String
        let historyImg1Sha: String
        let historyImg1Bytes: Int
        let historyImg2Sha: String
        let historyImg2Bytes: Int
        let liveImgSha: String
        let liveImgBytes: Int
    }

    private func parseReady(_ json: [String: Any]) throws -> ReadyInfo {
        ReadyInfo(
            publicKey: try #require(json["publicKey"] as? String),
            machinePublicKey: try #require(json["machinePublicKey"] as? String),
            relayUrl: json["relayUrl"] as? String,
            hubPort: json["hubPort"] as? Int,
            caPath: json["caPath"] as? String,
            sessionId: try #require(json["sessionId"] as? String),
            sessionPort: try #require(json["sessionPort"] as? Int),
            userEntryUuid: try #require(json["userEntryUuid"] as? String),
            historyImg1Sha: try #require(json["historyImg1Sha"] as? String),
            historyImg1Bytes: try #require(json["historyImg1Bytes"] as? Int),
            historyImg2Sha: try #require(json["historyImg2Sha"] as? String),
            historyImg2Bytes: try #require(json["historyImg2Bytes"] as? Int),
            liveImgSha: try #require(json["liveImgSha"] as? String),
            liveImgBytes: try #require(json["liveImgBytes"] as? Int)
        )
    }

    private func endpoint(for mode: String, ready: ReadyInfo) throws -> MachineEndpoint {
        if mode == "relay" {
            let pin = try RelayMachinePin(
                relayURL: try #require(ready.relayUrl),
                machinePublicKey: ready.machinePublicKey
            )
            let url = try #require(pin.clientURL)
            return MachineEndpoint(
                host: try #require(url.host),
                port: try #require(url.port),
                relayPin: pin
            )
        }
        let port = try #require(ready.hubPort)
        try #require(port != 18765)
        return .secureDirect(host: "127.0.0.1", port: port, expectedPublicKey: ready.publicKey)
    }

    private func until(
        _ label: String,
        seconds: Int = 25,
        state: () -> String = { "" },
        _ ready: () -> Bool
    ) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !ready(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        guard ready() else { throw Failure.deadline("\(label) \(state())") }
    }

    private func runCommand(_ process: OwnedFixtureProcess, _ command: String) async throws -> [String: Any] {
        try await process.writeLine(command)
        let reply = try await process.readJSONObject()
        guard reply["ok"] as? Bool == true else {
            throw Failure.command("\(command): \(reply)")
        }
        return reply["value"] as? [String: Any] ?? [:]
    }

    private func withFixture(
        mode: String,
        flags: [String] = [],
        identity: ClientIdentity = ClientIdentity(),
        _ body: (OwnedFixtureProcess, ReadyInfo, ClientIdentity) async throws -> Void
    ) async throws {
        let script = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Integration/chat-media-source-fixture.ts")
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("chat-media-\(mode).log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        defer { try? errors.close() }
        let process = try await OwnedRecoveryFixture.launch(
            script: script,
            arguments: [mode, identity.publicKeyBase64] + flags,
            environment: ["TMPDIR": "/private/tmp"],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"],
            directory: own,
            standardError: errors
        )
        let stop = Data("stop\n".utf8)
        do {
            let ready = try parseReady(try await process.readJSONObject())
            #expect(ready.sessionPort != 18765)
            try await body(process, ready, identity)
            _ = await process.stop(gracefulData: stop, graceTimeout: .seconds(12))
        } catch {
            print("ChatMedia fixture log (\(mode)): \((try? String(contentsOf: log, encoding: .utf8))?.suffix(2500) ?? "")")
            _ = await process.stop(gracefulData: stop, graceTimeout: .seconds(12))
            throw error
        }
    }

    private func assertCleanLogs(
        clientLogs: [String],
        daemonLogs: [String],
        hubLogs: [String],
        refs: [String],
        digests: [String],
        sessionId: String,
        cachePath: String
    ) {
        let combined = (clientLogs + daemonLogs + hubLogs).joined(separator: "\n")
        for ref in refs {
            #expect(!combined.contains(ref), "Log leaked media ref")
        }
        for digest in digests {
            #expect(!combined.contains(digest), "Log leaked digest")
        }
        #expect(!combined.contains(cachePath), "Log leaked cache path")
        // Client logs specifically must not carry session IDs or image base64 bytes.
        let clientOnly = clientLogs.joined(separator: "\n")
        #expect(!clientOnly.contains(sessionId), "Client log leaked session ID")
        #expect(!clientOnly.contains("iVBORw0KGgo"), "Client log leaked PNG bytes")
    }

    // MARK: - 1. Direct WSS: history + live + disk cache second start + log hygiene

    @Test func directWSSHistoryLiveSecondStartDiskHitAndCleanLogs() async throws {
        try await withFixture(mode: "direct-tls") { process, ready, identity in
            let sharedCacheDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-chat-media-persist-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: sharedCacheDir) }

            // Start 1: connect over signed direct WSS, load transcript, fetch history + live images.
            let client1 = try Client(identity: identity, caPath: ready.caPath, cacheDirectory: sharedCacheDir)
            do {
                let store = client1.store
                store.start()
                store.addMachine(try endpoint(for: "direct-tls", ready: ready))
                try await until("session child connected on direct-tls", state: {
                    "status=\(String(describing: store.machines.first?.status)) routes=\(store.routeBySession) err=\(String(describing: store.latestError))"
                }) {
                    guard let m = store.machines.first else { return false }
                    let key = store.sessionKey(machineID: m.id, sessionID: ready.sessionId)
                    guard let route = store.routeBySession[key], route.port == ready.sessionPort else { return false }
                    return store.helloAcksByEndpoint[route] != nil
                        && store.chatMediaRoutes[route]?.client.canRequest(sessionId: ready.sessionId) == true
                }
                let machineID = try #require(store.machines.first?.id)
                _ = store.loadTranscript(machineID: machineID, sessionId: ready.sessionId)

                try await until("2 history images announced") {
                    (store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items.count ?? 0) >= 2
                }
                let initialItems = try #require(store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items)
                #expect(initialItems.count == 2)
                for item in initialItems {
                    store.setChatMediaVisible(machineID: machineID, sessionID: ready.sessionId, ref: item.ref, visible: true)
                }

                try await until("2 history images verified and ready") {
                    initialItems.allSatisfy {
                        store.chatMediaItem(machineID: machineID, sessionID: ready.sessionId, ref: $0.ref)?.phase == .ready
                    }
                }

                // Append a live image to the session's transcript and watch it arrive and verify.
                _ = try await runCommand(process, "append-live")
                try await until("3rd live image announced") {
                    (store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items.count ?? 0) >= 3
                }
                let allItems = try #require(store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items)
                let liveItem = try #require(allItems.last)
                store.setChatMediaVisible(machineID: machineID, sessionID: ready.sessionId, ref: liveItem.ref, visible: true)
                try await until("live image verified and ready") {
                    store.chatMediaItem(machineID: machineID, sessionID: ready.sessionId, ref: liveItem.ref)?.phase == .ready
                }

                await store.waitForChatMediaDiskIdle()
                #expect(await client1.cache.entryCount() == 3)

                // Verify exact digests and previews for all 3 images.
                let b0 = try #require(await store.loadChatMediaBytes(machineID: machineID, sessionID: ready.sessionId, ref: allItems[0].ref))
                let b1 = try #require(await store.loadChatMediaBytes(machineID: machineID, sessionID: ready.sessionId, ref: allItems[1].ref))
                let b2 = try #require(await store.loadChatMediaBytes(machineID: machineID, sessionID: ready.sessionId, ref: allItems[2].ref))
                #expect(ChatMediaVerifier.sha256Base64URL(b0) == ready.historyImg1Sha)
                #expect(ChatMediaVerifier.sha256Base64URL(b1) == ready.historyImg2Sha)
                #expect(ChatMediaVerifier.sha256Base64URL(b2) == ready.liveImgSha)
                for item in allItems {
                    #expect(store.chatMediaPreview(machineID: machineID, sessionID: ready.sessionId, ref: item.ref) != nil)
                }

                let statsAfterFirst = try await runCommand(process, "stats")
                let firstFetchBegins = ((statsAfterFirst["sessionFrames"] as? [[String: Any]]) ?? [])
                    .filter { ($0["type"] as? String) == "chat_media_fetch_begin" }.count
                #expect(firstFetchBegins == 3)

                await client1.close(removeCache: false)

                // Start 2: brand new MachineStore & disk cache on same folder -> ZERO new wire fetches!
                let client2 = try Client(identity: identity, caPath: ready.caPath, cacheDirectory: sharedCacheDir)
                do {
                    let store2 = client2.store
                    store2.start()
                    store2.addMachine(try endpoint(for: "direct-tls", ready: ready))
                    try await until("session child connected on second start", state: {
                        "status=\(String(describing: store2.machines.first?.status)) routes=\(store2.routeBySession)"
                    }) {
                        guard let m = store2.machines.first else { return false }
                        let key = store2.sessionKey(machineID: m.id, sessionID: ready.sessionId)
                        guard let route = store2.routeBySession[key], route.port == ready.sessionPort else { return false }
                        return store2.helloAcksByEndpoint[route] != nil
                            && store2.chatMediaRoutes[route]?.client.canRequest(sessionId: ready.sessionId) == true
                    }
                    let machineID2 = try #require(store2.machines.first?.id)
                    _ = store2.loadTranscript(machineID: machineID2, sessionId: ready.sessionId)
                    try await until("3 images announced on second start") {
                        (store2.chatMedia(machineID: machineID2, sessionID: ready.sessionId)?.items.count ?? 0) >= 3
                    }
                    let items2 = try #require(store2.chatMedia(machineID: machineID2, sessionID: ready.sessionId)?.items)
                    for item in items2 {
                        store2.setChatMediaVisible(machineID: machineID2, sessionID: ready.sessionId, ref: item.ref, visible: true)
                    }
                    try await until("all 3 images ready from disk on second start") {
                        items2.allSatisfy {
                            store2.chatMediaItem(machineID: machineID2, sessionID: ready.sessionId, ref: $0.ref)?.phase == .ready
                        }
                    }

                    let statsAfterSecond = try await runCommand(process, "stats")
                    let secondFetchBegins = ((statsAfterSecond["sessionFrames"] as? [[String: Any]]) ?? [])
                        .filter { ($0["type"] as? String) == "chat_media_fetch_begin" }.count
                    // No additional chat_media_fetch_begin frames went over the wire on second start!
                    #expect(secondFetchBegins == firstFetchBegins)

                    assertCleanLogs(
                        clientLogs: client1.logBuffer.withLock { $0 } + client2.logBuffer.withLock { $0 },
                        daemonLogs: (statsAfterSecond["mediaLog"] as? [String]) ?? [],
                        hubLogs: (statsAfterSecond["hubLog"] as? [String]) ?? [],
                        refs: allItems.map(\.ref),
                        digests: [ready.historyImg1Sha, ready.historyImg2Sha, ready.liveImgSha],
                        sessionId: ready.sessionId,
                        cachePath: sharedCacheDir.path
                    )
                    await client2.close()
                } catch {
                    await client2.close()
                    throw error
                }
            } catch {
                await client1.close()
                throw error
            }
        }
    }

    // MARK: - 2. Relay (real Worker + HubRelay): history, live, pacing pongs, and "No" priority

    @Test(.enabled(if: relayRuns))
    func relayHistoryLivePacingPongsAndNoArrivesBeforeNextRead() async throws {
        try await withFixture(mode: "relay") { process, ready, identity in
            let client = try Client(identity: identity, caPath: ready.caPath)
            do {
                let store = client.store
                store.start()
                store.addMachine(try endpoint(for: "relay", ready: ready))
                try await until("session discovered on relay", state: {
                    "status=\(String(describing: store.machines.first?.status)) sessions=\(store.machines.first?.sessions.map(\.sessionId) ?? []) err=\(String(describing: store.latestError))"
                }) {
                    guard let m = store.machines.first else { return false }
                    return m.status == .connected && m.sessions.contains { $0.sessionId == ready.sessionId }
                }
                let machineID = try #require(store.machines.first?.id)
                store.prepareChatMedia(machineID: machineID, sessionID: ready.sessionId)
                _ = store.loadTranscript(machineID: machineID, sessionId: ready.sessionId)

                try await until("2 history images announced on relay") {
                    (store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items.count ?? 0) >= 2
                }
                let initialItems = try #require(store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items)
                let bigItem = try #require(initialItems.max { $0.item.byteLength < $1.item.byteLength })
                let smallItem = try #require(initialItems.min { $0.item.byteLength < $1.item.byteLength })

                // Hold a real permission question on the session and pace chunks slightly so we can
                // answer "No" while the multi-chunk image transfer is actively in flight.
                _ = try await runCommand(process, "hold-question")
                try await until("permission question received on relay") {
                    store.machines.first?.questions.contains { $0.sessionId == ready.sessionId } == true
                }
                let question = try #require(store.machines.first?.questions.first { $0.sessionId == ready.sessionId })
                let noValue = question.question.options.first(where: \.isNo)?.value ?? "n"

                _ = try await runCommand(process, "chunk-delay 60")
                store.setChatMediaVisible(machineID: machineID, sessionID: ready.sessionId, ref: bigItem.ref, visible: true)

                // Wait until the multi-chunk transfer has started (read seq 0 sent, not yet finished).
                try await until("big image fetch started") {
                    store.chatMediaItem(machineID: machineID, sessionID: ready.sessionId, ref: bigItem.ref)?.phase == .loading
                }
                // Give seq 0 read a moment to reach the hub, then send "No" mid-transfer!
                try await Task.sleep(for: .milliseconds(30))
                store.answer(
                    machineID: machineID,
                    sessionId: ready.sessionId,
                    questionId: question.question.id,
                    answer: noValue
                )

                // Both the "No" answer is delivered AND the multi-chunk image completes cleanly!
                try await until("No answer delivered", state: {
                    "notice=\(String(describing: store.latestOperationNotice)) err=\(String(describing: store.latestOperationError))"
                }) {
                    store.latestOperationNotice == "Answer delivered."
                }
                _ = try await runCommand(process, "chunk-delay 0")
                try await until("big image finished after No") {
                    store.chatMediaItem(machineID: machineID, sessionID: ready.sessionId, ref: bigItem.ref)?.phase == .ready
                }

                // Also fetch the small history image and a live image over the relay.
                store.setChatMediaVisible(machineID: machineID, sessionID: ready.sessionId, ref: smallItem.ref, visible: true)
                _ = try await runCommand(process, "append-live")
                try await until("live image announced on relay") {
                    (store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items.count ?? 0) >= 3
                }
                let allItems = try #require(store.chatMedia(machineID: machineID, sessionID: ready.sessionId)?.items)
                let liveItem = try #require(allItems.last)
                store.setChatMediaVisible(machineID: machineID, sessionID: ready.sessionId, ref: liveItem.ref, visible: true)
                try await until("all 3 relay images ready") {
                    allItems.allSatisfy {
                        store.chatMediaItem(machineID: machineID, sessionID: ready.sessionId, ref: $0.ref)?.phase == .ready
                    }
                }
                await store.waitForChatMediaDiskIdle()

                let bigBytes = try #require(await store.loadChatMediaBytes(machineID: machineID, sessionID: ready.sessionId, ref: bigItem.ref))
                let liveBytes = try #require(await store.loadChatMediaBytes(machineID: machineID, sessionID: ready.sessionId, ref: liveItem.ref))
                #expect(ChatMediaVerifier.sha256Base64URL(bigBytes) == ready.historyImg2Sha)
                #expect(ChatMediaVerifier.sha256Base64URL(liveBytes) == ready.liveImgSha)

                // Inspect wire order at the relay hub:
                // 1) "No" answer arrived BEFORE the last chunk read of the big image!
                // 2) Every pacing ping sent by the hub was answered with a matching pong!
                let stats = try await runCommand(process, "stats")
                let hubFrames = (stats["hubFrames"] as? [[String: Any]]) ?? []
                let answerIndex = hubFrames.firstIndex {
                    ($0["type"] as? String) == "answer" && ($0["answer"] as? String) == noValue
                }
                let readIndices = hubFrames.enumerated().compactMap { index, frame -> (Int, Int)? in
                    guard (frame["type"] as? String) == "chat_media_fetch_read",
                          let seq = frame["seq"] as? Int else { return nil }
                    return (index, seq)
                }
                let ansIdx = try #require(answerIndex, "Expected 'No' answer frame at relay hub")
                #expect(readIndices.contains { $0.0 > ansIdx && $0.1 > 0 },
                        "Expected 'No' answer to arrive ahead of later chunk reads")

                let sentPings = Set((stats["relaySentPings"] as? [String]) ?? [])
                #expect(!sentPings.isEmpty, "Expected at least one relay pacing ping")
                let receivedPongs = Set(hubFrames.compactMap { frame -> String? in
                    guard (frame["type"] as? String) == "pong" else { return nil }
                    return frame["pingId"] as? String
                })
                for pingId in sentPings {
                    #expect(receivedPongs.contains(pingId), "Relay pacing ping \(pingId) was not answered")
                }

                assertCleanLogs(
                    clientLogs: client.logBuffer.withLock { $0 },
                    daemonLogs: (stats["mediaLog"] as? [String]) ?? [],
                    hubLogs: (stats["hubLog"] as? [String]) ?? [],
                    refs: allItems.map(\.ref),
                    digests: [ready.historyImg1Sha, ready.historyImg2Sha, ready.liveImgSha],
                    sessionId: ready.sessionId,
                    cachePath: client.cacheDirectory.path
                )
                await client.close()
            } catch {
                await client.close()
                throw error
            }
        }
    }

    // MARK: - 3. Older peers: older session (direct WSS) and older hub (relay) send zero chat_media_*

    @Test func olderSessionOnDirectWSSReceivesZeroChatMediaFramesAndStaysUsable() async throws {
        try await withFixture(mode: "direct-tls", flags: ["old-session"]) { process, ready, identity in
            let client = try Client(identity: identity, caPath: ready.caPath)
            do {
                let store = client.store
                store.start()
                store.addMachine(try endpoint(for: "direct-tls", ready: ready))
                try await until("older session child connected on direct-tls", state: {
                    "status=\(String(describing: store.machines.first?.status)) routes=\(store.routeBySession)"
                }) {
                    guard let m = store.machines.first else { return false }
                    let key = store.sessionKey(machineID: m.id, sessionID: ready.sessionId)
                    guard let route = store.routeBySession[key], route.port == ready.sessionPort else { return false }
                    return store.helloAcksByEndpoint[route] != nil
                }
                let machineID = try #require(store.machines.first?.id)
                _ = store.loadTranscript(machineID: machineID, sessionId: ready.sessionId)
                try await until("transcript loaded from older session") {
                    let key = store.sessionKey(machineID: machineID, sessionID: ready.sessionId)
                    return !store.isLoadingTranscript(machineID: machineID, sessionID: ready.sessionId)
                        && (store.transcriptsBySession[key]?.entries.isEmpty == false)
                }
                try await Task.sleep(for: .milliseconds(100))

                let stats = try await runCommand(process, "stats")
                let mediaRequests = ((stats["sessionFrames"] as? [[String: Any]]) ?? [])
                    .filter { ($0["type"] as? String)?.hasPrefix("chat_media_") == true }
                #expect(mediaRequests.isEmpty)
                #expect(store.machines.first?.status == .connected)
                await client.close()
            } catch {
                await client.close()
                throw error
            }
        }
    }

    @Test(.enabled(if: relayRuns))
    func olderHubOnRelayReceivesZeroChatMediaFramesAndStaysUsable() async throws {
        try await withFixture(mode: "relay", flags: ["old-hub"]) { process, ready, identity in
            let client = try Client(identity: identity, caPath: ready.caPath)
            do {
                let store = client.store
                store.start()
                store.addMachine(try endpoint(for: "relay", ready: ready))
                try await until("older hub connected on relay", state: {
                    "status=\(String(describing: store.machines.first?.status)) sessions=\(store.machines.first?.sessions.map(\.sessionId) ?? []) err=\(String(describing: store.latestError))"
                }) {
                    guard let m = store.machines.first else { return false }
                    return m.status == .connected && m.sessions.contains { $0.sessionId == ready.sessionId }
                }
                let machineID = try #require(store.machines.first?.id)
                store.prepareChatMedia(machineID: machineID, sessionID: ready.sessionId)
                _ = store.loadTranscript(machineID: machineID, sessionId: ready.sessionId)
                try await until("transcript loaded behind older relay hub") {
                    let key = store.sessionKey(machineID: machineID, sessionID: ready.sessionId)
                    return !store.isLoadingTranscript(machineID: machineID, sessionID: ready.sessionId)
                        && (store.transcriptsBySession[key]?.entries.isEmpty == false)
                }
                try await Task.sleep(for: .milliseconds(100))

                let stats = try await runCommand(process, "stats")
                let hubMediaRequests = ((stats["hubFrames"] as? [[String: Any]]) ?? [])
                    .filter { ($0["type"] as? String)?.hasPrefix("chat_media_") == true }
                let sessionMediaRequests = ((stats["sessionFrames"] as? [[String: Any]]) ?? [])
                    .filter { ($0["type"] as? String)?.hasPrefix("chat_media_") == true }
                #expect(hubMediaRequests.isEmpty)
                #expect(sessionMediaRequests.isEmpty)
                #expect(store.machines.first?.status == .connected)
                await client.close()
            } catch {
                await client.close()
                throw error
            }
        }
    }
}
#endif
