import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// Server-driven composer availability (#1881 P2): the daemon's `acceptsTypedChat` decides whether
/// a live session gets a composer. Decoding runs against the real golden fixtures; the gates are
/// the same pure rules the session screens and Board tiles call.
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
            == "This Antigravity session is read-only from Remi; reply in the terminal.")
    }

    // MARK: Board

    @Test func aBoardTileWithoutAWriterCannotSend() {
        let idle = RemiBoardTileSendState()
        #expect(!RemiBoardTileStateRules.canSend(
            draft: "hello", isLive: true, state: idle, acceptsTypedChat: false))
        #expect(RemiBoardTileStateRules.canSend(
            draft: "hello", isLive: true, state: idle, acceptsTypedChat: true))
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
}
