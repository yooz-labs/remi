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
        #expect(drafts[key].isEmpty)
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
}
