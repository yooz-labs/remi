import Foundation
import Testing
@testable import RemiKit

/// The controller against the real golden `session_terminal_*` frames and its own sequences.
/// The fixtures fix `sessionId` and `requestId`, so a fixed id source makes them answers.
struct TerminalViewControllerTests {
    static let session = "00000000-0000-4000-8000-000000000003"
    static let fixedRequest = "00000000-0000-4000-8000-000000000002"
    static let view = "AAECAwQFBgcICQoLDA0ODw"
    static let leaseEnd = Date(timeIntervalSince1970: 1_792_627_500)  // 2026-10-22T00:05:00Z
    static let beforeLease = Date(timeIntervalSince1970: 1_792_627_200)

    static func frame(
        _ name: String, requestId: String = fixedRequest, _ edits: [String: String] = [:]
    ) throws -> TerminalViewMessage {
        var text = String(decoding: try FixtureConformanceTests.fixture(name), as: UTF8.self)
        text = text.replacingOccurrences(of: fixedRequest, with: requestId)
        for (from, to) in edits { text = text.replacingOccurrences(of: from, with: to) }
        return try TerminalViewMessage.decode(text)
    }

    static func controller() -> TerminalViewController {
        TerminalViewController(sessionId: session, makeRequestId: { fixedRequest })
    }

    /// A controller driven to `open` with the golden opened and snapshot frames.
    static func opened() throws -> TerminalViewController {
        var c = controller()
        _ = c.handle(.open, now: 0, date: beforeLease)
        _ = c.handle(.message(try frame("session_terminal_opened")), now: 0, date: beforeLease)
        _ = c.handle(.tick, now: 0, date: beforeLease)
        _ = c.handle(.message(try frame("session_terminal_snapshot")), now: 0, date: beforeLease)
        return c
    }

    @Test func openingSendsOneOpenAndTheFirstReadIsDueWithTheNextTick() throws {
        var c = Self.controller()
        #expect(c.handle(.open, now: 0, date: Self.beforeLease) == [.open(requestId: Self.fixedRequest)])
        #expect(c.state == .opening)
        #expect(c.handle(.message(try Self.frame("session_terminal_opened")), now: 0, date: Self.beforeLease).isEmpty)
        #expect(c.handle(.wait, now: 0, date: Self.beforeLease).isEmpty, "Another view on the connection is reading")
        #expect(c.handle(.tick, now: 0, date: Self.beforeLease)
            == [.read(requestId: Self.fixedRequest, viewId: Self.view, afterRevision: nil)])
        #expect(c.state == .open(viewId: Self.view, revision: nil))
    }

    @Test func snapshotKeepsTheScreenAndNamesItsRevisionInTheNextRead() throws {
        var c = try Self.opened()
        #expect(c.state == .open(viewId: Self.view, revision: 0))
        #expect(c.screen?.lines == ["owned", "界é", "", ""])
        #expect(c.screen?.cursor == TerminalCursor(row: 1, column: 3))
        // The cadence is a rule: nothing before the interval, one read after it.
        #expect(c.handle(.tick, now: 0.5, date: Self.beforeLease).isEmpty)
        #expect(
            c.handle(.tick, now: 1, date: Self.beforeLease)
                == [.read(requestId: Self.fixedRequest, viewId: Self.view, afterRevision: 0)])
        // One request at a time: no second read while the first is outstanding.
        #expect(c.handle(.tick, now: 2, date: Self.beforeLease).isEmpty)
    }

    @Test func unchangedKeepsTheScreenAndRevision() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)
        _ = c.handle(.message(try Self.frame("session_terminal_unchanged")), now: 1, date: Self.beforeLease)
        #expect(c.state == .open(viewId: Self.view, revision: 0))
        #expect(c.screen?.revision == 0)
        #expect(c.handle(.tick, now: 1.5, date: Self.beforeLease).isEmpty)
        #expect(c.handle(.tick, now: 2, date: Self.beforeLease).count == 1)
    }

    @Test func newerSnapshotReplacesAndOlderIsDropped() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)
        let newer = try Self.frame("session_terminal_snapshot", ["\"revision\": 0": "\"revision\": 5"])
        _ = c.handle(.message(newer), now: 1, date: Self.beforeLease)
        #expect(c.state == .open(viewId: Self.view, revision: 5))
        _ = c.handle(.tick, now: 2, date: Self.beforeLease)
        let older = try Self.frame("session_terminal_snapshot", ["\"revision\": 0": "\"revision\": 3"])
        _ = c.handle(.message(older), now: 2, date: Self.beforeLease)
        #expect(c.screen?.revision == 5)
        #expect(c.state == .open(viewId: Self.view, revision: 5))
    }

    @Test func foreignAndStaleFramesAreIgnored() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        let otherSession = try Self.frame(
            "session_terminal_opened", ["0000-4000-8000-000000000003": "0000-4000-8000-000000000009"])
        #expect(c.handle(.message(otherSession), now: 0, date: Self.beforeLease).isEmpty)
        let otherRequest = try Self.frame("session_terminal_opened", requestId: "00000000-0000-4000-8000-0000000000aa")
        // The view of a request that nobody waits for any more: it is closed, and this one goes on.
        #expect(c.handle(.message(otherRequest), now: 0, date: Self.beforeLease)
            == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .opening)
        // A snapshot cannot answer an open.
        #expect(c.handle(.message(try Self.frame("session_terminal_snapshot")), now: 0, date: Self.beforeLease).isEmpty)
        #expect(c.state == .opening)
    }

    @Test func snapshotForAnotherViewIsIgnored() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)
        let other = try Self.frame(
            "session_terminal_snapshot", ["\"revision\": 0": "\"revision\": 9", Self.view: "BAECAwQFBgcICQoLDA0ODw"])
        _ = c.handle(.message(other), now: 1, date: Self.beforeLease)
        #expect(c.screen?.revision == 0)
    }

    @Test(arguments: TerminalViewRefusalCode.allCases.filter { $0 != .expired && $0 != .busy })
    func everyOpenRefusalEndsInRefused(code: TerminalViewRefusalCode) throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        let refusal = try Self.frame(
            "session_terminal_refused",
            ["session_terminal_read": "session_terminal_open", "\"unavailable\"": "\"\(code.rawValue)\""])
        #expect(c.handle(.message(refusal), now: 0, date: Self.beforeLease).isEmpty)
        #expect(c.state == .refused(code))
        #expect(c.screen == nil)
    }

    private static func busy(_ operation: TerminalViewOperation) throws -> TerminalViewMessage { try refusal(operation, .busy) }

    private static func refusal(_ operation: TerminalViewOperation, _ code: TerminalViewRefusalCode) throws -> TerminalViewMessage {
        try frame("session_terminal_refused", ["session_terminal_read": operation.rawValue, "\"unavailable\"": "\"\(code.rawValue)\""])
    }

    @Test func aViewThatWorksGoesOnPastEveryLease() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        for lease in 0..<5 {
            let now = Double(lease) * 10
            _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: now, date: Self.beforeLease)
            #expect(c.handle(.tick, now: now, date: Self.beforeLease).count == 1)
            _ = c.handle(.message(try Self.frame("session_terminal_snapshot")), now: now, date: Self.beforeLease)
            #expect(c.screen != nil)
            #expect(c.handle(.tick, now: now + 5, date: .distantFuture)
                == [.close(requestId: Self.fixedRequest, viewId: Self.view), .open(requestId: Self.fixedRequest)])
            #expect(c.state == .opening && c.screen != nil, "The last picture stays through the change")
        }
    }

    @Test func aBusyOpenIsAskedAgainThreeTimesAndOnlyThenRefused() throws {
        var c = Self.controller()
        #expect(c.handle(.open, now: 0, date: Self.beforeLease).count == 1)
        var now = 0.0
        for delay in TerminalViewController.busyDelays {
            #expect(c.handle(.message(try Self.busy(.open)), now: now, date: Self.beforeLease).isEmpty)
            #expect(c.state == .opening, "Not a reason yet")
            #expect(c.handle(.tick, now: now + delay - 0.05, date: Self.beforeLease).isEmpty)
            now += delay
            #expect(c.handle(.tick, now: now, date: Self.beforeLease) == [.open(requestId: Self.fixedRequest)])
        }
        #expect(TerminalViewController.busyDelays == [0.3, 0.6, 1.2])
        #expect(c.handle(.message(try Self.busy(.open)), now: now, date: Self.beforeLease).isEmpty)
        #expect(c.state == .refused(.busy))
        #expect(c.handle(.tick, now: now + 10, date: Self.beforeLease).isEmpty, "It asks no more by itself")
    }

    @Test func aViewThatOpensAfterBusyStartsTheCountOver() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        _ = c.handle(.message(try Self.busy(.open)), now: 0, date: Self.beforeLease)
        _ = c.handle(.tick, now: 0.3, date: Self.beforeLease)
        _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: 0.4, date: Self.beforeLease)
        #expect(c.handle(.tick, now: 0.4, date: Self.beforeLease).count == 1)
        // The first read finds the lane taken. The view and its lease stay.
        #expect(c.handle(.message(try Self.busy(.read)), now: 0.5, date: Self.beforeLease).isEmpty)
        #expect(c.state == .open(viewId: Self.view, revision: nil))
        #expect(c.handle(.tick, now: 0.7, date: Self.beforeLease).isEmpty)
        #expect(c.handle(.tick, now: 0.8, date: Self.beforeLease)
            == [.read(requestId: Self.fixedRequest, viewId: Self.view, afterRevision: nil)])
    }

    @Test func aReadThatStaysBusyClosesTheView() throws {
        var c = try Self.opened()
        var now = 1.0
        for delay in TerminalViewController.busyDelays {
            #expect(c.handle(.tick, now: now, date: Self.beforeLease).count == 1)
            _ = c.handle(.message(try Self.busy(.read)), now: now, date: Self.beforeLease)
            now += delay
        }
        _ = c.handle(.tick, now: now, date: Self.beforeLease)
        #expect(c.handle(.message(try Self.busy(.read)), now: now, date: Self.beforeLease)
            == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .refused(.busy))
    }

    @Test func leavingWhileBusyAsksNoMore() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        _ = c.handle(.message(try Self.busy(.open)), now: 0, date: Self.beforeLease)
        #expect(c.handle(.leave, now: 0.1, date: Self.beforeLease).isEmpty)
        #expect(c.isSettled && c.handle(.tick, now: 1, date: Self.beforeLease).isEmpty)
    }

    @Test func waitingForAnotherViewsReadSendsNothingAndStillEndsInTime() throws {
        var c = try Self.opened()
        #expect(c.handle(.wait, now: 2, date: Self.beforeLease).isEmpty)
        #expect(!c.isReading)
        _ = c.handle(.tick, now: 2, date: Self.beforeLease)
        #expect(c.isReading)
        #expect(c.handle(.wait, now: 17, date: Self.beforeLease) == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .interrupted)
    }

    @Test func bindingChangedOnReadEndsTheViewAndDropsTheScreen() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)
        let refusal = try Self.frame("session_terminal_refused", ["\"unavailable\"": "\"binding_changed\""])
        _ = c.handle(.message(refusal), now: 1, date: Self.beforeLease)
        #expect(c.state == .refused(.bindingChanged))
        #expect(c.screen == nil)
        #expect(c.handle(.tick, now: 5, date: Self.beforeLease).isEmpty)  // no further reads
    }

    @Test func refusalOfAnotherOperationIsIgnored() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        // The golden refusal answers a read; the controller waits on an open.
        _ = c.handle(.message(try Self.frame("session_terminal_refused")), now: 0, date: Self.beforeLease)
        #expect(c.state == .opening)
    }

    @Test func leaseExpiryReopensOnceThenGivesUp() throws {
        var c = try Self.opened()
        // Lease over: the next event reopens.
        #expect(
            c.handle(.tick, now: 2, date: Self.leaseEnd)
                == [.close(requestId: Self.fixedRequest, viewId: Self.view), .open(requestId: Self.fixedRequest)])
        #expect(c.state == .opening)
        _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: 2, date: Self.beforeLease)
        // Expires again without a picture: no second reopen.
        #expect(c.handle(.tick, now: 4, date: Self.leaseEnd) == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .expired)
        #expect(c.screen != nil)  // until the store's ten seconds are over
        _ = c.handle(.message(try Self.frame("session_terminal_closed")), now: 4, date: Self.leaseEnd)
        #expect(c.handle(.tick, now: 9, date: Self.leaseEnd).isEmpty)
    }

    @Test func hostExpiredRefusalOnReadReopensOnce() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)
        let expired = try Self.frame("session_terminal_refused", ["\"unavailable\"": "\"expired\""])
        // The host already ended the view, so no close precedes the reopen.
        #expect(c.handle(.message(expired), now: 1, date: Self.beforeLease) == [.open(requestId: Self.fixedRequest)])
        _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: 1, date: Self.beforeLease)
        _ = c.handle(.tick, now: 3, date: Self.beforeLease)
        _ = c.handle(.message(expired), now: 3, date: Self.beforeLease)
        #expect(c.state == .expired)
    }

    @Test func personsOpenAfterExpiryStartsAfresh() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 2, date: Self.leaseEnd)
        _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: 2, date: Self.beforeLease)
        _ = c.handle(.tick, now: 4, date: Self.leaseEnd)
        #expect(c.state == .expired)
        #expect(c.handle(.open, now: 10, date: Self.beforeLease) == [.open(requestId: Self.fixedRequest)])
        #expect(c.state == .opening)
        #expect(c.screen == nil)
    }

    @Test func leavingAnOpenViewClosesIt() throws {
        var c = try Self.opened()
        #expect(c.handle(.leave, now: 3, date: Self.beforeLease) == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .closed)
        // A late snapshot after leaving changes nothing and asks for nothing.
        #expect(c.handle(.message(try Self.frame("session_terminal_snapshot")), now: 3, date: Self.beforeLease).isEmpty)
        #expect(!c.isSettled)
        #expect(c.handle(.message(try Self.frame("session_terminal_closed")), now: 3, date: Self.beforeLease).isEmpty)
        #expect(c.isSettled && !c.closeIsUnconfirmed)
        #expect(c.handle(.tick, now: 9, date: Self.beforeLease).isEmpty)
    }

    @Test func aBusyCloseGoesOutAgainUntilItIsConfirmed() throws {
        var c = try Self.opened()
        _ = c.handle(.leave, now: 3, date: Self.beforeLease)
        _ = c.handle(.message(try Self.busy(.close)), now: 3, date: Self.beforeLease)
        #expect(!c.isSettled && c.handle(.tick, now: 3.2, date: Self.beforeLease).isEmpty)
        #expect(c.handle(.tick, now: 3.3, date: Self.beforeLease) == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        _ = c.handle(.message(try Self.frame("session_terminal_closed")), now: 3.4, date: Self.beforeLease)
        #expect(c.isSettled && !c.closeIsUnconfirmed)
    }

    /// A host that is busy, a hub that cannot pass it on, or no word at all: four times in all, and then it is said.
    @Test(arguments: [TerminalViewRefusalCode.busy, .unavailable, nil])
    func aCloseHasABoundAndSaysWhenItWasNeverConfirmed(_ answer: TerminalViewRefusalCode?) throws {
        var c = try Self.opened(), now = 3.0, sent = c.handle(.leave, now: now, date: Self.beforeLease).count
        while !c.isSettled, now < 60 {
            if let answer { _ = c.handle(.message(try Self.refusal(.close, answer)), now: now, date: Self.beforeLease) }
            now += 0.1
            sent += c.handle(.tick, now: now, date: Self.beforeLease).count
        }
        #expect(sent == 4 && c.closeIsUnconfirmed && c.state == .closed)
        #expect(now - 3 < 13, "\(now)")
    }

    @Test(arguments: [TerminalViewRefusalCode.expired, .bindingChanged, .unsupportedScreen])
    func aHostThatSaysHowTheViewEndedIsDoneWithItsClose(_ code: TerminalViewRefusalCode) throws {
        var c = try Self.opened()
        _ = c.handle(.leave, now: 3, date: Self.beforeLease)
        _ = c.handle(.message(try Self.refusal(.close, code)), now: 3, date: Self.beforeLease)
        #expect(c.isSettled && !c.closeIsUnconfirmed)
    }

    @Test func aRepeatedOpenedNeverClosesTheViewThatIsLookedAt() throws {
        var c = try Self.opened()
        #expect(c.handle(.message(try Self.frame("session_terminal_opened")), now: 1, date: Self.beforeLease).isEmpty)
        #expect(c.state == .open(viewId: Self.view, revision: 0))
    }

    @Test func leavingBeforeOpenedClosesTheViewWhenItArrives() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        #expect(c.handle(.leave, now: 0.1, date: Self.beforeLease).isEmpty)
        #expect(c.state == .closed)
        let actions = c.handle(.message(try Self.frame("session_terminal_opened")), now: 0.2, date: Self.beforeLease)
        #expect(actions == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .closed)
    }

    @Test func leavingWhenClosedDoesNothing() {
        var c = Self.controller()
        #expect(c.handle(.leave, now: 0, date: Self.beforeLease).isEmpty)
    }

    @Test func disconnectInterruptsAndNoReadFollows() throws {
        var c = try Self.opened()
        #expect(c.handle(.disconnected, now: 1, date: Self.beforeLease).isEmpty)
        #expect(c.state == .interrupted)
        #expect(c.handle(.tick, now: 9, date: Self.beforeLease).isEmpty)
        #expect(c.handle(.open, now: 10, date: Self.beforeLease).count == 1)  // the person may try again
    }

    @Test func silentHostInterruptsAfterTheResponseTimeout() throws {
        var c = Self.controller()
        _ = c.handle(.open, now: 0, date: Self.beforeLease)
        #expect(c.handle(.tick, now: 14, date: Self.beforeLease).isEmpty)
        #expect(c.state == .opening)
        _ = c.handle(.tick, now: 15, date: Self.beforeLease)
        #expect(c.state == .interrupted)
    }

    @Test func interruptClosesALiveViewOnceAndOnlyOnce() throws {
        var c = try Self.opened()
        let close = c.interrupt()
        #expect(close == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .interrupted)
        #expect(c.interrupt().isEmpty)  // no loop when the close cannot go out either
        var opening = Self.controller()
        _ = opening.handle(.open, now: 0, date: Self.beforeLease)
        #expect(opening.interrupt().isEmpty)  // nothing to close before a view exists
    }

    @Test func responseTimeoutOfAnOpenViewSendsABestEffortClose() throws {
        var c = try Self.opened()
        _ = c.handle(.tick, now: 1, date: Self.beforeLease)  // a read is now outstanding
        #expect(c.handle(.tick, now: 15, date: Self.beforeLease).isEmpty)
        let close = c.handle(.tick, now: 16, date: Self.beforeLease)
        #expect(close == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.state == .interrupted)
    }

    @Test func disconnectSendsNoCloseBecauseNothingCanBeSent() throws {
        var c = try Self.opened()
        #expect(c.handle(.disconnected, now: 1, date: Self.beforeLease).isEmpty)
        #expect(c.state == .interrupted)
    }

    @Test func openWhileActiveIsIgnored() throws {
        var c = try Self.opened()
        #expect(c.handle(.open, now: 1, date: Self.beforeLease).isEmpty)
        #expect(c.state == .open(viewId: Self.view, revision: 0))
    }

    @Test func neverSendsAnythingButOpenReadAndClose() throws {
        // Walk a long sequence; every action must be one of the three read-only operations
        // and no action carries text, keys or geometry (no such operation exists).
        var c = try Self.opened()
        var actions: [TerminalViewController.Action] = []
        for step in 1...30 {
            actions += c.handle(.tick, now: Double(step), date: Self.beforeLease)
            actions += c.handle(.message(try Self.frame("session_terminal_unchanged")), now: Double(step), date: Self.beforeLease)
        }
        actions += c.handle(.leave, now: 40, date: Self.beforeLease)
        for action in actions {
            switch action {
            case .readStyled, .readHistory: Issue.record("Unexpected negotiated read in legacy fixture")
            case .open, .read, .close: break
            }
        }
        #expect(!actions.isEmpty)
        #expect(TerminalViewOperation.allCases.map(\.rawValue) == [
            "session_terminal_open", "session_terminal_read", "session_terminal_read_styled",
            "session_terminal_read_history", "session_terminal_input", "session_terminal_close",
        ])
    }

    @Test func historyKeepsItsPositionThroughLiveReadsAndClearsOnLoss() throws {
        let vectors = try TerminalViewProtocolTests.vectors()
        let styledRaw = try #require(vectors.positive.first { $0.name == "styled-wide-color" }).raw
        let pageRaw = try #require(vectors.positive.first { $0.name == "history-page" }).raw
        let now = Self.beforeLease
        var c = TerminalViewController(sessionId: Self.session, styled: true, history: true,
                                       makeRequestId: { Self.fixedRequest })
        _ = c.handle(.open, now: 0, date: now)
        _ = c.handle(.message(try Self.frame("session_terminal_opened")), now: 0, date: now)
        #expect(c.handle(.tick, now: 0, date: now) ==
            [.readStyled(requestId: Self.fixedRequest, viewId: Self.view, afterRevision: nil)])
        _ = c.handle(.message(try TerminalViewMessage.decode(styledRaw)), now: 0, date: now)
        #expect(c.history?.canReadEarlier == true)
        _ = c.handle(.readEarlier, now: 0.1, date: now)
        #expect(c.handle(.tick, now: 0.5, date: now).isEmpty)
        #expect(c.handle(.tick, now: 1, date: now) == [.readHistory(
            requestId: Self.fixedRequest, viewId: Self.view, position: .init(generation: 2, before: 9))])
        let otherView = pageRaw.replacingOccurrences(of: Self.view, with: "AAAAAAAAAAAAAAAAAAAAAA")
        _ = c.handle(.message(try TerminalViewMessage.decode(otherView)), now: 1, date: now)
        #expect(c.history?.rows.isEmpty == true)
        let page = try TerminalViewMessage.decode(pageRaw)
        _ = c.handle(.message(page), now: 1, date: now)
        #expect(c.history?.rows.map(\.id) == [8])
        #expect(!c.tookReadAnswer)
        _ = c.handle(.message(page), now: 1, date: now)
        #expect(c.history?.rows.map(\.id) == [8])
        _ = c.handle(.tick, now: 2, date: now)
        let changed = styledRaw.replacingOccurrences(of: "\"revision\":1", with: "\"revision\":2")
            .replacingOccurrences(of: "\"before\":9", with: "\"before\":11")
        _ = c.handle(.message(try TerminalViewMessage.decode(changed)), now: 2, date: now)
        #expect(c.history?.rows.map(\.id) == [8])
        #expect(c.tookReadAnswer)
        _ = c.handle(.backToLive, now: 2, date: now)
        #expect(c.history?.rows.isEmpty == true && c.history?.canReadEarlier == true)
        c.markDisconnected()
        #expect(c.history == nil)
    }

    private static func pagingController(before: Int = 150) throws -> TerminalViewController {
        let raw = try #require(try TerminalViewProtocolTests.vectors().positive.first { $0.name == "styled-wide-color" }).raw
        var c = TerminalViewController(sessionId: session, styled: true, history: true, makeRequestId: { fixedRequest })
        _ = c.handle(.open, now: 0, date: beforeLease)
        _ = c.handle(.message(try frame("session_terminal_opened")), now: 0, date: beforeLease)
        _ = c.handle(.tick, now: 0, date: beforeLease)
        let styled = try TerminalViewMessage.decode(raw.replacingOccurrences(of: "\"before\":9", with: "\"before\":\(before)"))
        _ = c.handle(.message(styled), now: 0, date: beforeLease)
        return c
    }

    private static func historyPage(
        before: Int = 150, generation: Int = 2, count: Int = 1, sessionId: String = session,
        requestId: String = fixedRequest, columns: Int = 20, expired: Bool = false
    ) throws -> TerminalViewMessage {
        let raw = try #require(try TerminalViewProtocolTests.vectors().positive.first { $0.name == "history-page" }).raw
        guard case .historyPage(let sample) = try TerminalViewMessage.decode(raw) else { throw CancellationError() }
        let header = WireHeader(id: sample.header.id, timestamp: sample.header.timestamp, sessionId: sessionId)
        let page = TerminalViewMessage.historyPage(SessionTerminalHistoryPage(
            header: header, requestId: requestId, viewId: view, position: .init(generation: generation, before: before),
            start: count == 0 && expired ? 0 : before - count, columns: columns, earlier: !expired, expired: expired,
            lines: Array(repeating: try #require(sample.lines.first), count: count)))
        return try TerminalViewMessage.decode(page.json.serialized())
    }

    @Test func historyRejectsForeignRepliesWithoutSettlingTheRequest() throws {
        var c = try Self.pagingController()
        let now = Self.beforeLease
        _ = c.handle(.readEarlier, now: 0, date: now)
        _ = c.handle(.tick, now: 1, date: now)
        for message in [
            try Self.historyPage(before: 149),
            try Self.historyPage(generation: 1),
            try Self.historyPage(sessionId: "00000000-0000-4000-8000-000000000033"),
            try Self.historyPage(requestId: "00000000-0000-4000-8000-000000000022"),
            try Self.historyPage(columns: 19),
            try Self.historyPage(columns: 19, expired: true),
        ] {
            _ = c.handle(.message(message), now: 1, date: now)
            #expect(c.isReading && !c.tookPageAnswer && c.history?.loading == true && c.history?.rows.isEmpty == true)
        }
        _ = c.handle(.message(try Self.historyPage()), now: 1, date: now)
        #expect(c.tookPageAnswer && c.history?.rows.map(\.id) == [149])
    }

    @Test func busyHistoryRetriesTheSamePositionThreeTimes() throws {
        var c = try Self.pagingController()
        let date = Self.beforeLease
        let action = TerminalViewController.Action.readHistory(
            requestId: Self.fixedRequest, viewId: Self.view, position: .init(generation: 2, before: 150))
        _ = c.handle(.readEarlier, now: 0, date: date)
        var now = 1.0
        #expect(c.handle(.tick, now: now, date: date) == [action])
        let busy = try Self.busy(.readHistory)
        for delay in TerminalViewController.busyDelays {
            #expect(c.handle(.message(busy), now: now, date: date).isEmpty)
            #expect(c.handle(.tick, now: now + delay - 0.01, date: date).isEmpty)
            now += delay
            #expect(c.handle(.tick, now: now, date: date) == [action])
        }
        #expect(c.handle(.message(busy), now: now, date: date) == [.close(requestId: Self.fixedRequest, viewId: Self.view)])
        #expect(c.history == nil && c.state == .refused(.busy))
    }

    @Test func liveReadsAlternateWithPagesAndLoadedHistoryStopsAt120Rows() throws {
        var c = try Self.pagingController()
        let date = Self.beforeLease
        for index in 0..<4 {
            let now = Double(index * 2 + 1)
            let before = 150 - index * 30
            _ = c.handle(.readEarlier, now: now - 1, date: date)
            if index > 0 {
                #expect(c.handle(.tick, now: now - 1, date: date) ==
                    [.readStyled(requestId: Self.fixedRequest, viewId: Self.view, afterRevision: 1)])
                _ = c.handle(.message(try Self.frame("session_terminal_unchanged")), now: now - 1, date: date)
            }
            #expect(c.handle(.tick, now: now, date: date) == [.readHistory(
                requestId: Self.fixedRequest, viewId: Self.view, position: .init(generation: 2, before: before))])
            _ = c.handle(.message(try Self.historyPage(before: before, count: 30)), now: now, date: date)
            #expect(c.history?.rows.count == (index + 1) * 30)
        }
        #expect(c.history?.rows.map(\.id) == Array(30..<150) && c.history?.canReadEarlier == false)
        _ = c.handle(.readEarlier, now: 7, date: date)
        #expect(c.history?.loading == false)
    }

    @Test func expiredHistoryDisablesPagingAndKeepsTheLoadedRows() throws {
        var c = try Self.pagingController()
        let now = Self.beforeLease
        _ = c.handle(.readEarlier, now: 0, date: now)
        _ = c.handle(.tick, now: 1, date: now)
        _ = c.handle(.message(try Self.historyPage()), now: 1, date: now)
        _ = c.handle(.readEarlier, now: 1, date: now)
        _ = c.handle(.tick, now: 2, date: now)
        _ = c.handle(.message(try Self.frame("session_terminal_unchanged")), now: 2, date: now)
        _ = c.handle(.tick, now: 3, date: now)
        // A reset or resize can expire the position and return the new geometry with an empty page.
        _ = c.handle(.message(try Self.historyPage(before: 149, count: 0, columns: 21, expired: true)), now: 3, date: now)
        #expect(c.tookPageAnswer && c.history?.expired == true && c.history?.canReadEarlier == false)
        #expect(c.history?.loading == false && c.history?.rows.map(\.id) == [149])
    }

    @Test func defaultRequestIdsAreLowercaseVersion4() {
        var c = TerminalViewController(sessionId: Self.session)
        guard case .open(let id)? = c.handle(.open, now: 0, date: Self.beforeLease).first else {
            Issue.record("no open")
            return
        }
        #expect(WireGuards.isUUID4(id))
    }

    @Test func sentFramesRoundTripThroughTheStrictCodec() throws {
        let binding = AttachedBinding(harness: .claude, harnessSessionId: "h-1")
        let header = WireHeader(id: Self.fixedRequest, timestamp: "2026-10-22T00:00:00.000Z", sessionId: Self.session)
        let open = TerminalViewMessage.open(SessionTerminalOpen(header: header, binding: binding))
        let read = TerminalViewMessage.read(SessionTerminalRead(header: header, viewId: Self.view, afterRevision: nil))
        #expect(try open.encodedFrame().contains("session_terminal_open"))
        #expect(try read.encodedFrame().contains("\"afterRevision\":null"))
    }
}
