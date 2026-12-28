import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

@MainActor
struct RemiTranscriptPresentationTests {
    private func message(_ id: String, _ kind: Int, _ value: Int) throws -> TranscriptContentMessage {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("transcript_content")) as? [String: Any])
        payload["entryUuid"] = id
        payload["content"] = kind == 0 ? "message \(value)" : ""
        payload["contentBlocks"] = kind == 1
            ? [["type": "tool_use", "toolName": "tool \(value % 4)", "toolInput": "input \(value)"]]
            : []
        return try JSONDecoder().decode(TranscriptContentMessage.self,
            from: JSONSerialization.data(withJSONObject: payload))
    }

    private func check(_ cache: RemiTranscriptPresentation, _ source: RemiOrderedTranscript,
                       _ pending: [RemiTranscriptEntry], _ pins: Set<String>) {
        let expected = source.compactMap(RemiTranscriptEntry.init(transcript:)) + pending
        #expect(cache.entries == expected)
        #expect(cache.rows == RemiTranscriptGrouping.rows(for: expected, pinnedEntryIDs: pins))
    }

    @Test func replacementMovesAnOldEntryAndRegroupsBothEnds() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        for index in 0..<9 { source.apply(try message("\(index)", index == 4 ? 0 : 1, index)) }
        cache.synchronize(source: source)
        source.apply(try message("4", 1, 40))
        cache.synchronize(source: source)
        check(cache, source, [], [])
        #expect(cache.entries.map(\.id) == ["0", "1", "2", "3", "5", "6", "7", "8", "4"])
    }

    @Test func expiredMutationJournalFallsBackToFullRecomputation() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        source.apply(try message("first", 1, 0))
        cache.synchronize(source: source)
        for index in 0..<150 { source.apply(try message("entry-\(index)", index % 3, index)) }
        #expect(source.mutations(after: 1)?.count == nil)
        cache.synchronize(source: source)
        check(cache, source, [], [])
    }

    @Test func removingTheSourceClearsThePresentation() throws {
        let cache = RemiTranscriptPresentation()
        var source: RemiOrderedTranscript? = RemiOrderedTranscript()
        source?.apply(try message("entry", 0, 1))
        cache.synchronize(source: source)
        weak var old = source
        source = nil
        #expect(old == nil)

        let replacement = RemiOrderedTranscript()
        replacement.apply(try message("replacement", 0, 2))
        cache.synchronize(source: replacement)
        check(cache, replacement, [], [])

        cache.synchronize(source: nil)
        #expect(cache.entries.isEmpty)
        #expect(cache.rows.isEmpty)
    }

    @Test func inPlaceUpdatesPreserveOrderIncludingWhenAnEntryBecomesVisible() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        for index in 0..<8 { source.apply(try message("\(index)", index == 3 ? 2 : 1, index)) }
        cache.synchronize(source: source)
        source.updateInPlace(try message("1", 0, 10))
        source.updateInPlace(try message("4", 2, 40))
        cache.synchronize(source: source)
        check(cache, source, [], [])
        #expect(cache.entries.map(\.id) == ["0", "1", "2", "5", "6", "7"])
        source.updateInPlace(try message("3", 1, 30))
        cache.synchronize(source: source)
        check(cache, source, [], [])
        #expect(cache.entries.map(\.id) == ["0", "1", "2", "3", "5", "6", "7"])
    }

    @Test func completedReplaySupportsDeltaAndFullSwapOnTheSameSource() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        let a = try message("a", 0, 1)
        let b = try message("b", 1, 2)
        let c = try message("c", 1, 3)
        source.apply(a)
        source.apply(b)
        cache.synchronize(source: source)

        let delta = RemiOrderedTranscript()
        delta.apply(c)
        source.reconcileCompletedReplay(with: delta)
        cache.synchronize(source: source)
        check(cache, source, [], [])
        #expect(cache.entries.map(\.id) == ["a", "b", "c"])

        let replay = RemiOrderedTranscript()
        replay.apply(c)
        replay.apply(a)
        source.reconcileCompletedReplay(with: replay)
        source.updateInPlace(try message("c", 0, 30))
        cache.synchronize(source: source)
        check(cache, source, [], [])
        #expect(cache.entries.map(\.id) == ["c", "a"])
    }

    @Test func delegatedAttributionSurvivesIncrementalMappingAndRebuild() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        cache.synchronize(source: source)
        let delegated = try JSONDecoder().decode(TranscriptContentMessage.self,
            from: FixtureConformanceTests.fixture("transcript_content_agent"))
        let expected = RemiTranscriptEntry.delegated(id: delegated.entryUuid, text: delegated.content,
            attribution: RemiInputAttribution(submittedOnly: false))
        source.apply(delegated)
        cache.synchronize(source: source)
        #expect(cache.entries == [expected])

        let replay = RemiOrderedTranscript()
        replay.apply(delegated)
        source.reconcileCompletedReplay(with: replay)
        cache.synchronize(source: source)
        #expect(cache.entries == [expected])
    }

    @Test func displayRowsAndIDsInvalidateOnExpansionAndRowChanges() throws {
        let source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        for index in 0..<4 { source.apply(try message("\(index)", 1, index)) }
        cache.synchronize(source: source)
        #expect(cache.displayRowIDs(expanded: []) == ["tool-group:0", "3"])

        let expanded: Set<String> = ["1"]
        #expect(cache.displayRowIDs(expanded: expanded) == ["tool-group:0", "0", "1", "2", "3"])
        #expect(cache.displayRows(expanded: expanded) ==
            RemiTranscriptGrouping.displayRows(for: cache.rows, expanded: expanded))

        source.updateInPlace(try message("1", 1, 10))
        cache.synchronize(source: source)
        #expect(cache.displayRows(expanded: expanded) ==
            RemiTranscriptGrouping.displayRows(for: cache.rows, expanded: expanded))
        cache.synchronize(source: source, pinnedEntryIDs: ["1"])
        #expect(cache.displayRowIDs(expanded: expanded) == ["0", "1", "2", "3"])
        #expect(cache.displayRows(expanded: expanded) ==
            RemiTranscriptGrouping.displayRows(for: cache.rows, expanded: expanded))
    }

    @Test func phoneTranscriptInputEqualityUsesSnapshotRevisionConversationSourceAndPending() throws {
        // SessionScreen's PhoneTranscriptInput aliases the shared snapshot.
        let source = RemiOrderedTranscript()
        let otherSource = RemiOrderedTranscript()
        let pending = RemiTranscriptEntry.pending(id: "pending", text: "draft", state: .sending)
        func input(_ conversation: String = "main", _ transcript: RemiOrderedTranscript? = nil,
                   pending: [RemiTranscriptEntry] = []) -> RemiTranscriptInput {
            RemiTranscriptInput(conversationID: conversation, source: transcript, pending: pending)
        }
        let original = input("main", source)
        #expect(original == input("main", source))
        #expect(original != input("main", otherSource))
        #expect(original != input("subagent", source))
        #expect(original != input("main", source, pending: [pending]))
        #expect(original != input())
        source.apply(try message("new", 0, 1))
        #expect(original != input("main", source))
        #expect(original.revision == 0)
    }

    @Test(arguments: [UInt64(1), 0x123456789abcdef, 0xdeadbeef, UInt64.max])
    func randomizedMutationsAndReloadsMatchFullRecomputation(_ initialSeed: UInt64) throws {
        var source = RemiOrderedTranscript()
        let cache = RemiTranscriptPresentation()
        var pending: [RemiTranscriptEntry] = []
        var pins: Set<String> = []
        var seed = initialSeed
        func next(_ upper: Int) -> Int {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return Int((seed >> 32) % UInt64(upper))
        }
        cache.synchronize(source: source)
        for step in 0..<600 {
            let current = source.entries
            switch next(10) {
            case 0, 1, 2:
                source.apply(try message("new-\(step)", next(3), step))
            case 3 where !current.isEmpty:
                source.apply(try message(current[current.count - 1].entryUuid, next(3), step))
            case 4 where !current.isEmpty:
                source.apply(try message(current[next(current.count)].entryUuid, next(3), step))
            case 5 where !current.isEmpty:
                let removed = next(current.count)
                let replacement = RemiOrderedTranscript()
                for (index, entry) in current.enumerated() where index != removed { replacement.apply(entry) }
                source = replacement
            case 6:
                let replacement = RemiOrderedTranscript()
                for entry in current { replacement.apply(entry) }
                source = replacement
            case 7 where !current.isEmpty:
                source.updateInPlace(try message(current[next(current.count)].entryUuid, next(3), step))
            case 8 where !current.isEmpty:
                let replay = RemiOrderedTranscript()
                let start = next(current.count)
                for entry in current[start...] { replay.apply(entry) }
                source.reconcileCompletedReplay(with: replay)
            default:
                // A single UI observation can cover several store mutations.
                source.apply(try message("coalesced-a-\(step)", next(3), step))
                source.apply(try message("coalesced-b-\(step)", next(3), step))
            }
            if step.isMultiple(of: 11) {
                pending = step.isMultiple(of: 22) ? [.pending(id: "pending", text: "draft", state: .sending)] : []
            }
            if step.isMultiple(of: 13) {
                let ids = source.entries.map(\.entryUuid)
                pins = ids.isEmpty ? [] : [ids[next(ids.count)]]
            }
            cache.synchronize(source: source, pending: pending, pinnedEntryIDs: pins)
            check(cache, source, pending, pins)
        }
    }
}
