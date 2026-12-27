import CoreGraphics
import SwiftUI
import Testing
@testable import RemiUI

@Suite struct TranscriptLatestPolicyTests {
    @Test func composerRolesAndLabels() {
        for atLatest in [true, false] {
            let send = RemiComposerAction.resolve(draft: " hello ", keyboardUp: true, atLatest: atLatest)
            #expect(send.role == .send)
            #expect(send.label == "Send message")
            #expect(send.isEnabled)
            let keyboard = RemiComposerAction.resolve(draft: " \n", keyboardUp: true, atLatest: atLatest)
            #expect(keyboard.role == .hideKeyboard)
            #expect(keyboard.label == "Hide keyboard")
            #expect(keyboard.isEnabled)
            let latest = RemiComposerAction.resolve(draft: "", keyboardUp: false, atLatest: atLatest)
            #expect(latest.role == .jumpToLatest)
            #expect(latest.label == "Jump to latest")
            #expect(latest.isEnabled == !atLatest)
        }
    }

    @Test func followUntilPersonScrollsUp() {
        var follows = true
        #expect(RemiTranscriptFollowPolicy.shouldFollow(followsLatest: follows, isReviewing: false))
        follows = RemiTranscriptFollowPolicy.afterUserScroll(followsLatest: follows, previousOffset: 200, offset: 190, remaining: 10)
        #expect(!RemiTranscriptFollowPolicy.shouldFollow(followsLatest: follows, isReviewing: false))
        follows = RemiTranscriptFollowPolicy.afterUserScroll(followsLatest: follows, previousOffset: 190, offset: 200, remaining: 0)
        #expect(RemiTranscriptFollowPolicy.shouldFollow(followsLatest: follows, isReviewing: false))
    }

    @Test func springBackAtTailKeepsFollowing() {
        #expect(RemiTranscriptFollowPolicy.afterUserScroll(followsLatest: true, previousOffset: 205, offset: 200, remaining: 1))
    }

    @Test func noninteractiveScrollUpStopsFollowingOnlyWithoutReflow() {
        func result(_ followingLayout: Bool, _ sizesChanged: Bool, _ offset: CGFloat, _ remaining: CGFloat) -> Bool {
            RemiTranscriptFollowPolicy.afterNoninteractiveScroll(followsLatest: true, followingLayout: followingLayout,
                sizesChanged: sizesChanged, previousOffset: 200, offset: offset, remaining: remaining)
        }
        #expect(!result(false, false, 190, 10))
        #expect(result(true, false, 190, 10))
        #expect(result(false, true, 190, 10))
        #expect(result(false, false, 190, 1))
        #expect(result(false, false, 210, 10))
    }

    @Test func noninteractiveTailBoundaryIsOnePoint() {
        func follows(remaining: CGFloat) -> Bool {
            RemiTranscriptFollowPolicy.afterNoninteractiveScroll(followsLatest: true, followingLayout: false,
                sizesChanged: false, previousOffset: 200, offset: 199, remaining: remaining)
        }
        #expect(follows(remaining: 1))
        #expect(!follows(remaining: 1.5))
    }

    @Test func scrollPositionIsReleasedAndClearedOnlyWhenFollowing() {
        #expect(RemiScrollPositionPolicy.effectiveBinding(followsLatest: true, following: "tail", review: "saved") == "tail")
        #expect(RemiScrollPositionPolicy.effectiveBinding(followsLatest: false, following: "tail", review: "saved") == "saved")
        #expect(RemiScrollPositionPolicy.positionAfterFollowChange(followsLatest: true, visibleEntryID: "saved") == nil)
        #expect(RemiScrollPositionPolicy.positionAfterFollowChange(followsLatest: false, visibleEntryID: "saved") == "saved")
    }

    @Test func stoppingFollowSeedsAndSavesCurrentRow() {
        let row = RemiScrollPositionPolicy.positionAfterFollowChange(
            followsLatest: false, visibleEntryID: nil, lastVisibleEntryID: "current")
        #expect(row == "current")
        #expect(RemiScrollPositionPolicy.positionAfterFollowChange(
            followsLatest: false, visibleEntryID: "stale", lastVisibleEntryID: "current") == "current")
        var memory = RemiConversationReviewMemory()
        memory.save(RemiConversationReviewSnapshot(visibleEntryID: "older"), for: "session")
        var review = RemiTranscriptReviewState()
        review.update(query: "needle", entries: [])
        RemiScrollPositionPolicy.saveReview(in: &memory, for: "session", reviewState: review,
            visibleEntryID: row, followsLatest: false, isSearchPresented: true)
        let saved = memory.snapshot(for: "session")
        #expect(saved.visibleEntryID == "current")
        #expect(saved.reviewState == review)
        #expect(saved.isSearchPresented)
        RemiScrollPositionPolicy.saveReview(in: &memory, for: "session", reviewState: review,
            visibleEntryID: nil, followsLatest: false, isSearchPresented: true)
        #expect(memory.snapshot(for: "session").visibleEntryID == nil)
        #expect(memory.snapshot(for: "session").isSearchPresented)
    }

    @Test func followThresholdAndComposerAvailability() {
        #expect(!RemiTranscriptFollowPolicy.afterUserScroll(followsLatest: false, previousOffset: 100, offset: 120, remaining: 50))
        #expect(RemiTranscriptFollowPolicy.afterUserScroll(followsLatest: false, previousOffset: 120, offset: 150, remaining: 1))
        #expect(!RemiTranscriptFollowPolicy.isAtLatest(remaining: 1.01))
        #expect(RemiTranscriptFollowPolicy.isAtLatest(remaining: 1))
        let mac = RemiComposerAction.resolve(draft: "", keyboardUp: false, atLatest: false)
        #expect(mac.role == .jumpToLatest && mac.isEnabled)
        let prompt = RemiComposerAction.resolve(draft: "text", keyboardUp: false, atLatest: false, promptWaiting: true)
        #expect(prompt.role == .interrupt && prompt.label == "Interrupt agent" && prompt.isEnabled)
        #expect(!RemiComposerAction.resolve(draft: "text", keyboardUp: false, atLatest: false, isSending: true).isEnabled)
        #expect(!RemiComposerAction.resolve(draft: "", keyboardUp: false, atLatest: false, hasJumpHandler: false).isEnabled)
    }

    @Test func savedPositionAndReviewWinOverInitialFollow() {
        #expect(!RemiTranscriptFollowPolicy.shouldFollow(followsLatest: false, isReviewing: false))
        #expect(RemiTranscriptFollowPolicy.shouldFollow(followsLatest: true, isReviewing: false))
        #expect(!RemiTranscriptFollowPolicy.shouldFollow(followsLatest: true, isReviewing: true))
    }

    @MainActor @Test func togglingAMessageAnchorsItsRowAndPausesFollowBeforeResizing() {
        var expanded: Set<String> = ["other"]
        var following = true
        var visibleRow: String? = "previous"
        var pendingRestoreRow: String? = "saved"
        var collapseRequests = 0
        func expansion() -> Binding<Bool> {
            RemiScrollPositionPolicy.messageExpansion(for: "message",
                expandedIDs: Binding(get: { expanded }, set: {
                    #expect(!following)
                    #expect(visibleRow == "message")
                    #expect(pendingRestoreRow == nil)
                    expanded = $0
                }),
                followsLatest: Binding(get: { following }, set: { following = $0 }),
                visibleEntryID: Binding(get: { visibleRow }, set: { visibleRow = $0 }),
                pendingRestoreEntryID: Binding(get: { pendingRestoreRow }, set: { pendingRestoreRow = $0 }),
                onCollapse: { collapse in
                    #expect(expanded.contains("message"))
                    #expect(pendingRestoreRow == nil)
                    collapseRequests += 1
                    collapse()
                })
        }

        #expect(!expansion().wrappedValue)
        expansion().wrappedValue = true
        #expect(expansion().wrappedValue)
        #expect(expanded == ["message", "other"])
        #expect(collapseRequests == 0)
        #expect(!RemiTranscriptFollowPolicy.shouldFollow(followsLatest: following, isReviewing: false))

        visibleRow = "later"
        pendingRestoreRow = "older"
        expansion().wrappedValue = false
        #expect(!expansion().wrappedValue)
        #expect(expanded == ["other"])
        #expect(collapseRequests == 1)
        #expect(visibleRow == "message")
        #expect(!following)
        #expect(RemiScrollPositionPolicy.canJumpToLatest(hasActivity: true, atLatest: true, followsLatest: following))
        #expect(!RemiScrollPositionPolicy.canJumpToLatest(hasActivity: true, atLatest: true, followsLatest: true))
        #expect(!RemiScrollPositionPolicy.canJumpToLatest(hasActivity: false, atLatest: true, followsLatest: following))
    }

    @MainActor @Test(arguments: [false, true])
    func settingTheCurrentExpansionDoesNotChangeReviewState(isExpanded: Bool) {
        let expansion = RemiScrollPositionPolicy.messageExpansion(for: "message",
            expandedIDs: Binding(get: { isExpanded ? ["message"] : [] }, set: { _ in Issue.record("Changed expansion") }),
            followsLatest: Binding(get: { true }, set: { _ in Issue.record("Changed follow state") }),
            visibleEntryID: Binding(get: { "visible" }, set: { _ in Issue.record("Changed visible row") }),
            pendingRestoreEntryID: Binding(get: { "saved" }, set: { _ in Issue.record("Changed saved row") }),
            onCollapse: { _ in Issue.record("Requested collapse") })
        expansion.wrappedValue = isExpanded
    }
}
