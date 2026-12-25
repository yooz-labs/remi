import Foundation
import Testing
@testable import RemiKit

/// Pure placement tests mirroring `packages/web/tests/components/chat-media.test.tsx` (rules E).
struct ChatMediaPlacementTests {
    private func makeView(
        _ ref: String,
        origin: ChatMediaOrigin = .tool,
        entryUuid: String? = nil,
        afterEntryUuid: String? = "step-1",
        at: String = "2026-12-24T10:00:00.000Z",
        anchorSettled: Bool = true
    ) -> ChatMediaItemState {
        let item = ChatMediaItem(
            ref: ref,
            entryUuid: entryUuid ?? "entry-\(ref)",
            at: at,
            origin: origin,
            mediaType: .png,
            byteLength: 42_000,
            width: 640,
            height: 400,
            afterEntryUuid: afterEntryUuid
        )
        return ChatMediaItemState(
            ref: ref,
            item: item,
            phase: .ready,
            width: 640,
            height: 400,
            mediaType: .png,
            anchorSettled: anchorSettled
        )
    }

    private func date(_ iso: String) -> Date {
        WireTimestamp.date(from: iso)!
    }

    @Test func placesToolImagesUnderAfterEntryUuidIncludingInsideFoldedToolGroups() {
        let rows: [ChatMediaPlacementRow] = [
            ChatMediaPlacementRow(entryUUIDs: ["u1"], userEntryUUID: "u1", timestamp: date("2026-12-24T10:00:00.000Z")),
            ChatMediaPlacementRow(entryUUIDs: ["t1", "t2"], timestamp: date("2026-12-24T10:00:05.000Z")),
            ChatMediaPlacementRow(entryUUIDs: ["a1"], timestamp: date("2026-12-24T10:00:10.000Z")),
        ]
        let session = SessionChatMediaSnapshot(
            sessionId: "s1",
            items: [
                makeView("img1", afterEntryUuid: "t1"),
                makeView("img2", afterEntryUuid: "t2"),
            ],
            hasMore: true
        )
        let placed = ChatMediaPlacement.place(rows: rows, sessionMedia: session)
        #expect(placed.afterRow[1]?.count == 1)
        #expect(placed.afterRow[1]?[0].items.map(\.ref) == ["img1", "img2"])
        #expect(placed.olderAnchor == .afterRow(1))
    }

    @Test func equalUserTextsStayStrictlyMatchedByEntryUuid() {
        let rows: [ChatMediaPlacementRow] = [
            ChatMediaPlacementRow(entryUUIDs: ["uuid-1"], userEntryUUID: "uuid-1"),
            ChatMediaPlacementRow(entryUUIDs: ["uuid-2"], userEntryUUID: "uuid-2"),
        ]
        let session = SessionChatMediaSnapshot(
            sessionId: "s1",
            items: [
                makeView("p1", origin: .person, entryUuid: "uuid-1", afterEntryUuid: nil),
                makeView("p2", origin: .person, entryUuid: "uuid-2", afterEntryUuid: nil),
            ],
            hasMore: false
        )
        let placed = ChatMediaPlacement.place(rows: rows, sessionMedia: session)
        #expect(placed.byUserEntryUUID["uuid-1"]?.map(\.ref) == ["p1"])
        #expect(placed.byUserEntryUUID["uuid-2"]?.map(\.ref) == ["p2"])
    }

    @Test func unresolvedAfterEntryUuidAndClearMessagesFollowRulesE() {
        let convA = "conv-a"
        let convB = "conv-b"
        let rows: [ChatMediaPlacementRow] = [
            ChatMediaPlacementRow(entryUUIDs: ["e1"], timestamp: date("2026-12-24T10:00:00.000Z"), conversationID: convA),
            ChatMediaPlacementRow(entryUUIDs: ["e2"], timestamp: date("2026-12-24T10:02:00.000Z"), conversationID: convB),
        ]

        // 1. Live image whose afterEntryUuid is not in list yet (anchorSettled: false) stays hidden.
        let pending = makeView("pending-live", afterEntryUuid: "missing-live", at: "2026-12-24T10:01:00.000Z", anchorSettled: false)
        let placedPending = ChatMediaPlacement.place(
            rows: rows,
            sessionMedia: SessionChatMediaSnapshot(sessionId: "s", items: [pending], hasMore: false),
            currentConversationID: convA
        )
        #expect(placedPending.beforeAll.isEmpty)
        #expect(placedPending.afterRow.isEmpty)

        // 2. After complete load (anchorSettled: true) falls back ONLY to same conversation (e1, never e2).
        let settled = makeView("settled-missing", afterEntryUuid: "missing-after-load", at: "2026-12-24T10:03:00.000Z", anchorSettled: true)
        let placedSameConv = ChatMediaPlacement.place(
            rows: rows,
            sessionMedia: SessionChatMediaSnapshot(sessionId: "s", items: [settled], hasMore: false),
            currentConversationID: convA
        )
        #expect(placedSameConv.afterRow[0]?.first?.items.map(\.ref) == ["settled-missing"])
        #expect(placedSameConv.afterRow[1] == nil)

        // 3. No earlier entry in current conversation -> hidden.
        let placedOtherConv = ChatMediaPlacement.place(
            rows: rows,
            sessionMedia: SessionChatMediaSnapshot(sessionId: "s", items: [settled], hasMore: false),
            currentConversationID: "conv-c"
        )
        #expect(placedOtherConv.beforeAll.isEmpty)
        #expect(placedOtherConv.afterRow.isEmpty)

        // 4. afterEntryUuid == nil -> before first entry (beforeAll).
        let beforeFirst = makeView("before-first", afterEntryUuid: nil, at: "2026-12-24T09:59:00.000Z", anchorSettled: true)
        let placedBefore = ChatMediaPlacement.place(
            rows: rows,
            sessionMedia: SessionChatMediaSnapshot(sessionId: "s", items: [beforeFirst], hasMore: true),
            currentConversationID: convA
        )
        #expect(placedBefore.beforeAll.first?.items.map(\.ref) == ["before-first"])
        #expect(placedBefore.olderAnchor == .beforeAll)

        // 5. After Clear Messages (requireVisibleEntry: true): only entries in the list appear.
        let clearedSession = SessionChatMediaSnapshot(
            sessionId: "s",
            items: [
                makeView("anchorless", afterEntryUuid: nil, anchorSettled: true),
                makeView("old-cleared", afterEntryUuid: "gone-entry", at: "2026-12-24T10:00:30.000Z", anchorSettled: true),
                makeView("pending-arrived", afterEntryUuid: "e-new", at: "2026-12-24T10:05:00.000Z", anchorSettled: false),
            ],
            hasMore: true,
            requireVisibleEntry: true
        )
        let placedClearedEmpty = ChatMediaPlacement.place(rows: [], sessionMedia: clearedSession, currentConversationID: convA)
        #expect(placedClearedEmpty.beforeAll.isEmpty)
        #expect(placedClearedEmpty.afterRow.isEmpty)
        #expect(placedClearedEmpty.olderAnchor == nil)

        let placedArrived = ChatMediaPlacement.place(
            rows: [ChatMediaPlacementRow(entryUUIDs: ["e-new"], timestamp: date("2026-12-24T10:05:00.000Z"), conversationID: convA)],
            sessionMedia: clearedSession,
            currentConversationID: convA
        )
        #expect(placedArrived.beforeAll.isEmpty)
        #expect(placedArrived.afterRow[0]?.first?.items.map(\.ref) == ["pending-arrived"])
    }
}
