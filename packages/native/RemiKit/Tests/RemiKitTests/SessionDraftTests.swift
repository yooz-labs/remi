import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// The draft that every view of a session shares, and what counts as a change of it.
@MainActor struct SessionDraftTests {
    private let key = MachineSessionKey(machineID: "m", sessionID: "s")

    @Test func aTypedSpaceIsAChangeAndTheSameTextIsNone() {
        let draft = SessionDraft("one")
        let sent = draft.revision
        draft.text = "one"
        #expect(draft.revision == sent)
        draft.text = "one "
        draft.text = "one"
        #expect(draft.revision != sent, "Typed and removed again is a newer draft")
        #expect(!draft.clear(ifUntouchedSince: sent))
        #expect(draft.text == "one")
        #expect(draft.clear(ifUntouchedSince: draft.revision))
        #expect(draft.isEmpty)
    }

    /// Two screens show the draft. The second tap comes before the first message has left, and also a later
    /// result of the first one changes nothing of what was typed since.
    @Test(arguments: [true, false]) func aTapWhileAMessageIsBeingSentDoesNothing(_ taken: Bool) throws {
        let draft = SessionDraft("first")
        let intent = try #require(draft.beginSend(draft.text))
        draft.text = "second"
        #expect(draft.beginSend(draft.text) == nil)
        #expect(draft.isSending)
        #expect(intent.text == "first")
        draft.endSend(intent, taken: taken)
        #expect(draft.text == "second")
        #expect(!draft.isSending)
        let next = try #require(draft.beginSend(draft.text))
        draft.endSend(intent, taken: true)
        #expect(draft.isSending, "An older result ends only its own message")
        draft.endSend(next, taken: true)
        #expect(draft.isEmpty)
    }

    @Test func textIsComparedByBytes() {
        let draft = SessionDraft("\u{E9}")
        draft.text = "e\u{301}"
        #expect(draft.revision == 1)
    }

    @Test func everyViewOfASessionGetsTheSameDraft() {
        let drafts = SessionDrafts()
        let first = drafts[key]
        first.text = "typed on the Board"
        #expect(drafts[key] === first)
        #expect(drafts.texts == [key: "typed on the Board"])
        #expect(drafts.changes == 1)
        #expect(drafts[MachineSessionKey(machineID: "other", sessionID: "s")].isEmpty)
        drafts.forget { $0 == key }
        #expect(first.isEmpty && drafts[key].isEmpty)
        #expect(drafts.changes == 2, "The stored form follows a draft that is gone")
    }

    /// The end of a session, as its daemon says it, and the end of its machine. A shorter list and a lost
    /// connection are neither.
    @Test(arguments: ["session_update", "SESSION_ENDED", "kill_session_response", "removed machine", "shorter list", "lost connection"])
    func aDraftLeavesWithItsSession(_ event: String) throws {
        func decode<T: Decodable>(_ type: T.Type, _ name: String, _ change: (inout [String: Any]) -> Void = { _ in }) throws -> T {
            var payload = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture(name)) as? [String: Any])
            change(&payload)
            return try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: payload))
        }
        let endpoint = MachineEndpoint(host: "192.0.2.77", port: 18790)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        defer { store.stop() }
        store.start()
        let generation = try #require(store.connectionGenerations[endpoint]), id = "worker-visible-parent"
        func receive(_ event: RemiInboundEvent) { store.receive(event, from: endpoint, generation: generation) }
        receive(.hello(try decode(HelloAckMessage.self, "hello_ack_subagent") {
            $0["sessionId"] = id
            $0["attachState"] = "attached"
        }, authorityPublicKey: nil))
        receive(.sessions(try decode(SessionListResponse.self, "session_list_response_subagent")))
        let session = store.sessionKey(machineID: try #require(store.machines.first?.id), sessionID: id)
        let other = MachineSessionKey(machineID: session.machineID, sessionID: "another-session")
        store.drafts[session].text = "typed just before"
        store.drafts[other].text = "of a session that goes on"
        let before = store.drafts.changes
        switch event {
        case "session_update":
            receive(.sessionUpdate(try decode(SessionUpdateMessage.self, event) {
                var ended = $0["session"] as? [String: Any] ?? [:]
                ended["id"] = id
                ended["endedAt"] = "2026-12-15T23:00:00.000Z"
                $0["session"] = ended
            }))
        case "SESSION_ENDED": receive(.error(try decode(ErrorMessage.self, "error") { $0["code"] = event }))
        case "kill_session_response":
            store.sessionByKillRequest["kill"] = session
            receive(.killSessionResponse(try decode(KillSessionResponseMessage.self, event) { $0["requestId"] = "kill" }))
        case "removed machine": store.removeMachine(endpoint)
        case "shorter list": receive(.sessions(try decode(SessionListResponse.self, "session_list_response") { $0["sessions"] = [Any]() }))
        default: store.receive(.retrying(attempt: 1, delaySeconds: 60), from: endpoint, generation: generation)
        }
        let ends = event != "shorter list" && event != "lost connection"
        #expect(store.drafts.texts[session] == (ends ? nil : "typed just before"))
        #expect(store.drafts.texts[other] == (event == "removed machine" ? nil : "of a session that goes on"))
        #expect((store.drafts.changes > before) == ends, "What the window has stored follows")
        if ends, event != "removed machine" {
            store.drafts.restore("typed just before", for: session)
            #expect(store.drafts[session].isEmpty, "Another window does not bring it back")
        }
    }

    @Test func aStoredDraftNeverReplacesWhatThisRunDid() {
        let drafts = SessionDrafts()
        drafts.restore("from the last run", for: key)
        #expect(drafts[key].text == "from the last run")
        drafts[key].text = ""
        drafts.restore("from the last run", for: key)
        #expect(drafts[key].isEmpty, "It was sent or deleted in this run")
    }

    @Test func theStoredFormFollowsTheDraftsAndKeepsTheirOrder() {
        func at(_ id: String) -> RemiSessionKey { RemiSessionKey(machineID: "m", sessionID: id) }
        let stored = RemiSessionDrafts().setting("a", for: at("1")).setting("b", for: at("2")).setting("c", for: at("3"))
        let now = stored.mirroring([at("1"): "a, edited", at("3"): "c"])
        #expect(now.all.map(\.text) == ["c", "a, edited"])
        #expect(now.mirroring([at("1"): "a, edited", at("3"): "c"]) == now)
    }

    /// The app targets are not part of this package, so their wiring is read as text: the Mac and the
    /// iPhone give the store's draft and the way back to the session screen and to the Board.
    @Test(arguments: ["Mac/MacLiveRootView.swift", "iPhone/PhoneLiveRootView.swift"])
    func bothAppsShareTheDraftBetweenTheirScreens(_ path: String) throws {
        let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: native.appendingPathComponent(path), encoding: .utf8)
        for wiring in ["store.drafts[store.sessionKey(machineID: session.machineID, sessionID: session.id)]",
                       "draft: draft(of: session),", "draft: draft(of:),", "putBack: store.putBackState(of: $0)",
                       "store.removeImageFromDraft(machineID: session.machineID, sessionID: session.id)",
                       "imageHoldsText: store.imageAttachment(machineID: machine.id, sessionID: session.sessionId).holdsText"] {
            #expect(source.contains(wiring), "\(wiring)")
        }
        #expect(source.components(separatedBy: "{ store.putBackOutgoing(presentationID: $0) }").count == 3)
    }
}
