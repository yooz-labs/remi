import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// Wire writer evidence and the native Board and detail composer policy.
struct ComposerAvailabilityTests {
    private func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(type, from: FixtureConformanceTests.fixture(name))
    }

    // MARK: decoding

    @Test func sessionListDecodesFalseTrueAndOmitted() throws {
        let list = try decode(SessionListResponse.self, "session_list_response_accepts_typed_chat")
        #expect(list.sessions.map(\.acceptsTypedChat) == [false, true, nil])
        #expect(list.sessions.map(\.harness) == ["agy", "claude", "claude"])
        // Omitted (an older daemon) on a Claude session keeps the composer.
        #expect(list.sessions.map(\.acceptsChat) == [false, true, true])
    }

    @Test func helloAckDecodesTheFieldAndALegacyAckOmitsIt() throws {
        let ack = try decode(HelloAckMessage.self, "hello_ack_accepts_typed_chat")
        #expect(ack.acceptsTypedChat == false)
        #expect(ack.harness == "agy")
        #expect(try decode(HelloAckMessage.self, "hello_ack_legacy").acceptsTypedChat == nil)
        #expect(try decode(HelloAckMessage.self, "hello_ack").acceptsTypedChat == nil)
    }

    @Test func anOlderDaemonFallsBackByHarness() {
        #expect(DiscoverableSession.legacyHarnessHasChatWriter(nil))
        #expect(DiscoverableSession.legacyHarnessHasChatWriter("claude"))
        #expect(DiscoverableSession.legacyHarnessHasChatWriter("codex"))
        #expect(!DiscoverableSession.legacyHarnessHasChatWriter("agy"))
    }

    @Test func thePresentFieldWinsOverTheHarness() throws {
        let list = try decode(SessionListResponse.self, "session_list_response_accepts_typed_chat")
        var agy = try #require(list.sessions.first)
        agy.acceptsTypedChat = true
        #expect(agy.acceptsChat)
        var claude = try #require(list.sessions.dropFirst().first)
        claude.acceptsTypedChat = false
        #expect(!claude.acceptsChat)
    }

    // MARK: session screen

    @Test(arguments: [nil, true, false] as [Bool?])
    func codexWriterFlagDoesNotOfferANativeComposer(_ flag: Bool?) throws {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_list_response_accepts_typed_chat")) as? [String: Any])
        var sessions = try #require(payload["sessions"] as? [[String: Any]])
        sessions[0]["harness"] = "codex"
        sessions[0]["acceptsTypedChat"] = flag
        payload["sessions"] = sessions
        let list = try JSONDecoder().decode(SessionListResponse.self, from: JSONSerialization.data(withJSONObject: payload))
        let codex = try #require(list.sessions.first)
        #expect(codex.acceptsTypedChat == flag)
        let nativeChat = DiscoverableSession.supportsNativeChat(harness: codex.harness, hasWriter: codex.acceptsChat)
        let summary = RemiSessionSummary(id: codex.id, machineName: "Fixture", name: "Owned Codex",
            harness: "codex", project: "Fixture", status: .idle, isLive: true, acceptsTypedChat: nativeChat)
        #expect(!summary.hasComposer)
        #expect(!RemiBoardTileStateRules.canSend(draft: "keep this", isLive: summary.isLive,
            state: RemiBoardTileSendState(), acceptsTypedChat: summary.acceptsTypedChat))
        #expect(RemiSessionInteractionState.resolve(sessionIsLive: summary.isLive, selectedViewID: "",
            hasWaitingQuestions: false, acceptsTypedChat: summary.hasComposer, harness: summary.harness)
            == .liveReadOnly(harness: "codex"))
    }

    @Test func codexNoticeOnlyPointsToEligibleTerminal() {
        let notice = "Codex chat is unavailable on this connection."
        #expect(RemiReadOnlyChat.notice(harness: "codex") == notice)
        #expect(RemiReadOnlyChat.notice(harness: "codex", terminalAvailable: true)
            == notice + " Terminal view is available.")
        #expect(DiscoverableSession.supportsNativeChat(harness: "claude"))
        #expect(DiscoverableSession.supportsNativeChat(harness: "agy", hasWriter: true))
        #expect(!DiscoverableSession.supportsNativeChat(harness: "agy", hasWriter: false))
    }

    @MainActor @Test func oneStoreProjectionDrivesDetailAndBoardAcrossCodexStates() async throws {
        let fixture = try StructuredChatProjectionFixture()
        let store = fixture.store
        defer { store.stop() }
        let session = fixture.sessionID
        let machine = fixture.machineID
        func check(_ expected: StructuredChatComposerState) throws {
            let row = try #require(store.machine(withIdentifier: machine)?.sessions.first)
            let state = store.structuredChatComposerState(machineID: machine, session: row)
            let available = store.nativeChatAvailable(machineID: machine, session: row)
            #expect(state == expected)
            #expect(available == (expected == .ready))
            let summary = RemiSessionSummary(id: row.sessionId, machineID: machine, machineName: "Owned",
                name: "Owned Codex", harness: "codex", project: "Fixture", status: .idle, isLive: true,
                acceptsTypedChat: available, structuredChat: state)
            let detail = RemiSessionInteractionState.resolve(sessionIsLive: summary.isLive, selectedViewID: "",
                hasWaitingQuestions: false, acceptsTypedChat: summary.hasComposer, harness: summary.harness)
            let board = RemiBoardTileStateRules.canSend(draft: "owned", isLive: summary.isLive,
                state: RemiBoardTileSendState(), acceptsTypedChat: summary.acceptsTypedChat, structuredChat: true)
            #expect(board == (expected == .ready))
            #expect(detail == (expected == .ready ? .liveMain(promptWaiting: false) : .liveReadOnly(harness: "codex")))
            #expect(!RemiImageAttachmentNotice.isOffered(for: detail, structuredChat: state))
            #expect(!RemiStructuredChatNotice.message(for: expected, terminalAvailable: false).contains("Terminal"))
        }
        try check(.connecting)
        try fixture.admit(supportsChat: false)
        try check(.unavailable)
        try fixture.admit()
        try check(.waitingForThread)
        #expect(RemiStructuredChatNotice.message(for: .waitingForThread, terminalAvailable: true).contains("Terminal"))
        try fixture.admit(thread: fixture.threadID)
        try check(.ready)
        #expect(await store.sendChat(machineID: machine, sessionId: session, content: "owned pending row"))
        try check(.submitting)
        store.receive(.stopped, from: fixture.endpoint, generation: fixture.connection)
        try check(.needsReconnect)
        #expect(store.outgoingMessages(machineID: machine, sessionID: session).last?.delivery == .structured(.uncertain(.deliveryUnknown)))
    }

    @Test func aLiveSessionWithoutAWriterIsReadOnly() {
        #expect(RemiSessionInteractionState.resolve(
            sessionIsLive: true, selectedViewID: "", hasWaitingQuestions: false,
            acceptsTypedChat: false, harness: "agy"
        ) == .liveReadOnly(harness: "agy"))
        #expect(RemiSessionInteractionState.resolve(
            sessionIsLive: true, selectedViewID: "", hasWaitingQuestions: true,
            acceptsTypedChat: true, harness: "agy"
        ) == .liveMain(promptWaiting: true))
    }

    @Test func finishedAndSubagentStillComeFirst() {
        #expect(RemiSessionInteractionState.resolve(
            sessionIsLive: false, selectedViewID: "", hasWaitingQuestions: false,
            acceptsTypedChat: false, harness: "agy"
        ) == .finished)
        #expect(RemiSessionInteractionState.resolve(
            sessionIsLive: true, selectedViewID: "reviewer", hasWaitingQuestions: false,
            acceptsTypedChat: false, harness: "agy"
        ) == .liveSubagent)
    }

    @MainActor @Test func aReadOnlySessionNeverSubmitsAndOffersNoImage() async {
        let controller = RemiSessionSendController()
        var sent = false
        let started = controller.submit(
            state: .liveReadOnly(harness: "agy"),
            currentDraft: { "hello" },
            clearDraft: {},
            hasConfirmedImageDraft: false,
            onSend: { _ in sent = true; return true }
        )
        await controller.waitForInFlightSubmission()
        #expect(!started)
        #expect(!sent)
        #expect(!RemiImageAttachmentNotice.isOffered(for: .liveReadOnly(harness: "agy")))
    }

    @Test func theNoticeNamesTheHarness() {
        #expect(RemiReadOnlyChat.notice(harness: "agy")
            == "This Antigravity session is read-only from Remi.")
    }

    // MARK: Board

    @Test func aBoardTileWithoutAWriterCannotSend() {
        let idle = RemiBoardTileSendState()
        #expect(!RemiBoardTileStateRules.canSend(
            draft: "hello", isLive: true, state: idle, acceptsTypedChat: false))
        #expect(RemiBoardTileStateRules.canSend(
            draft: "hello", isLive: true, state: idle, acceptsTypedChat: true))
    }

    /// Focus after Send follows the composer order current when Send returns, and is checked again
    /// before it moves: a tile that turned read-only in either wait is skipped or left alone.
    @Test func focusAfterSendSkipsATileThatTurnedReadOnly() {
        let before = ["a", "b", "c"]
        #expect(RemiBoardTileStateRules.focusAfterSend(from: "a", composerOrder: before) == "b")
        // A list update during Send made "b" read-only, so it left the composer order.
        let duringSend = ["a", "c"]
        #expect(RemiBoardTileStateRules.focusAfterSend(from: "a", composerOrder: duringSend) == "c")
        #expect(RemiBoardTileStateRules.focusAfterSend(from: "a", composerOrder: ["a"]) == nil)
        // "c" turned read-only during the scroll delay: focus is not assigned.
        #expect(RemiBoardTileStateRules.canFocus("c", composerOrder: duringSend))
        #expect(!RemiBoardTileStateRules.canFocus("c", composerOrder: ["a"]))
    }

    @Test func onlyLiveSessionsWithAWriterHaveAComposer() throws {
        let list = try decode(SessionListResponse.self, "session_list_response_accepts_typed_chat")
        let summaries = list.sessions.map { session in
            RemiSessionSummary(
                id: session.sessionId, machineName: "Studio",
                name: session.name ?? session.sessionId,
                harness: session.harness ?? "claude", project: "project",
                status: .idle, isLive: true, acceptsTypedChat: session.acceptsChat
            )
        }
        #expect(summaries.map(\.hasComposer) == [false, true, true])
        let finished = RemiSessionSummary(
            id: "done", machineName: "Studio", name: "Done", harness: "claude",
            project: "project", status: .offline, isLive: false
        )
        #expect(!finished.hasComposer)
        #expect(RemiSessionSummary(
            id: "x", machineName: "Studio", name: "X", harness: "claude", project: "p", status: .idle
        ).acceptsTypedChat)
    }

    // MARK: store

    /// A list whose agy row (renamed to the ack fixture's session) says `acceptsTypedChat`.
    private func agyList(acceptsTypedChat: Bool?) throws -> SessionListResponse {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_list_response_accepts_typed_chat")) as? [String: Any])
        var sessions = try #require(payload["sessions"] as? [[String: Any]])
        sessions[0]["sessionId"] = "fixture-session-id"
        sessions[0]["acceptsTypedChat"] = acceptsTypedChat
        payload["sessions"] = sessions
        return try JSONDecoder().decode(SessionListResponse.self,
            from: JSONSerialization.data(withJSONObject: payload))
    }

    @MainActor private func row(_ store: MachineStore) -> DiscoverableSession? {
        store.machines.first?.sessions.first { $0.sessionId == "fixture-session-id" }
    }

    /// The reconnect's ack corrects a tile's composer state while its list response is withheld,
    /// and a later list entry that omits the field keeps it.
    @MainActor @Test func aReconnectAckAppliesTheFlagWithoutAListResponse() throws {
        let endpoint = MachineEndpoint(host: "192.0.2.20", port: 28002)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        defer { store.stop() }
        let first = try #require(store.connectionGenerations[endpoint])
        let legacy = try decode(HelloAckMessage.self, "hello_ack_legacy")
        store.ownedObserveParentHello(endpoint, key: nil)
        store.receive(.hello(legacy), from: endpoint, generation: first)
        // The first connection's list left a composer on the tile.
        store.receive(.sessions(try agyList(acceptsTypedChat: true)), from: endpoint, generation: first)
        #expect(try #require(row(store)).acceptsChat)

        store.suspendForegroundConnections()
        store.start()
        let second = try #require(store.connectionGenerations[endpoint])
        #expect(second != first)
        #expect(row(store) != nil, "the tile outlives the reconnect")
        let ack = try decode(HelloAckMessage.self, "hello_ack_accepts_typed_chat")
        store.ownedObserveParentHello(endpoint, key: nil)
        store.receive(.hello(ack), from: endpoint, generation: second)
        // No list response yet: the ack alone makes the tile read-only.
        #expect(try #require(row(store)).acceptsTypedChat == false)
        #expect(!(try #require(row(store)).acceptsChat))

        // A stale generation's ack changes nothing.
        let stale = try decode(HelloAckMessage.self, "hello_ack_legacy")
        store.receive(.hello(stale), from: endpoint, generation: first)
        #expect(try #require(row(store)).acceptsTypedChat == false)

        // A later entry without the field keeps the ack's value; an explicit one still wins.
        store.receive(.sessions(try agyList(acceptsTypedChat: nil)), from: endpoint, generation: second)
        #expect(try #require(row(store)).acceptsTypedChat == false)
        store.receive(.sessions(try agyList(acceptsTypedChat: true)), from: endpoint, generation: second)
        #expect(try #require(row(store)).acceptsTypedChat == true)
    }
}

/// Injects actual decoded protocol values through the store callback, before any socket is opened.
@MainActor
struct StructuredChatProjectionFixture {
    let endpoint = MachineEndpoint(host: "192.0.2.16", port: 29416)
    let sessionID = UUID().uuidString.lowercased()
    let threadID = UUID().uuidString.lowercased()
    let socket = UUID()
    let store: MachineStore
    let machineID: String
    let connection: UUID

    init() throws {
        store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        store.ownedSuppressConnectionStart = true
        store.start()
        machineID = try #require(store.machines.first?.id)
        connection = try #require(store.connectionGenerations[endpoint])
        var census = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_list_response_accepts_typed_chat")) as? [String: Any])
        var row = try #require((census["sessions"] as? [[String: Any]])?.first)
        row["sessionId"] = sessionID
        row["harness"] = "codex"
        // v0.9.6 sessionHasChatWriter emits acceptsTypedChat true for structured Codex;
        // the borrowed agy-pty fixture row carries false.
        row["acceptsTypedChat"] = true
        row["canAttach"] = true
        row["wsPort"] = endpoint.port
        census["sessions"] = [row]
        census["daemonPorts"] = [endpoint.port]
        let response = try JSONDecoder().decode(SessionListResponse.self, from: JSONSerialization.data(withJSONObject: census))
        store.receive(.sessions(response), from: endpoint, generation: connection)
        store.receive(.connecting(attempt: 1), from: endpoint, generation: connection)
    }

    func admit(thread: String? = nil, supportsChat: Bool = true, attached: Bool = true) throws {
        var data = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack")) as? [String: Any])
        data["sessionId"] = sessionID
        data["harness"] = "codex"
        data["harnessSessionId"] = thread
        data["attachState"] = attached ? "attached" : "queued"
        data["capabilities"] = supportsChat ? ["structured_chat"] : []
        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: data))
        store.receive(.hello(hello, authorityPublicKey: Data(repeating: 1, count: 32)), from: endpoint, generation: connection)
        store.receive(.structuredChatAdmission(socket), from: endpoint, generation: connection)
        store.receive(.structuredChatAttachment(sessionID: sessionID, StructuredChatAttachment(hello), generation: socket),
                      from: endpoint, generation: connection)
    }
}
