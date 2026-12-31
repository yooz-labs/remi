import Foundation

public struct TerminalHistoryDisplay: Sendable, Equatable {
    public struct Row: Sendable, Equatable, Identifiable {
        public let id: Int
        public let picture: TerminalPictureRow
    }

    public let viewId: String
    public let generation: Int
    public var rows: [Row] = []
    public var canReadEarlier: Bool
    public var expired = false
    public var loading = false
}

/// The client side of one terminal view's read/lease cycle (ADR 0047, amended 2026-12-31) as a pure value: no sockets, no
/// timers, no clock reads. A caller feeds it the person's intents and the host's messages with
/// the current time, and sends the actions it returns (it builds each frame from the action's
/// request id and its own header fields); bounded `session_terminal_input` is sent outside this read loop.
///
/// The rules:
/// - one request is outstanding at a time; a response is accepted only for the session this
///   controller was made for and the request it is waiting on, so a late or foreign frame is
///   ignored;
/// - `opened` makes the first read due and sends nothing: every read goes out on a `tick`, so the caller
///   can put the reads of all views on one connection in a row. The first has `afterRevision` nil; each
///   later read names the revision of the screen on view. `unchanged` keeps the screen, a newer `snapshot` replaces it, and an
///   older one is dropped. The next read goes out `readInterval` seconds after a response;
/// - a view is a lease. When its `expiresAt` passes (the injected clock) or the host refuses a
///   read as `expired`, the controller reopens once. An answered read earns the next reopen, so a view
///   that works goes on for as long as someone looks; a lease that ends without one, or a reopen that
///   is itself refused, gives up as `.expired`. The person's own `open` starts afresh;
/// - leaving closes the view, and a Close is followed until the host has answered it: it goes out again
///   when the host was busy, could not pass it on or said nothing, four times in all. Only `closed`, or a
///   refusal that names how the view ended, confirms it. After the last try `closeIsUnconfirmed` says so;
/// - nobody waits for an open that the person left. A view that opens for a request that is no longer
///   the present one is closed when it arrives, however late that is;
/// - a live view is also closed, best effort, when the response timeout ends it, when the client
///   clock ends its lease before a reopen, and on `interrupt()`. A dropped connection sends no
///   close: the frame cannot go out, and the host retires a view with its connection (ADR 0047);
///   the same holds when the store has no route to send on. A host `expired` refusal sends none
///   either, because the host has already ended that view;
/// - `busy` is not an outcome at first: the same request goes out again after 0.3, 0.6 and 1.2 seconds
///   (a view that has just been closed is one reason for it), and only then is the view refused. An
///   answer starts the count over;
/// - this controller owns only view lifecycle and reads; interactive input (`session_terminal_input`)
///   is sent outside its single-request read loop, and resize remains excluded (ADR 0047/0048).
///
/// The client's clock grants no authority: the host's `expired` refusal is the truth, and the
/// clock only lets the app reopen before asking would fail.
public struct TerminalViewController: Sendable, Equatable {
    /// Seconds between a response and the next read.
    public static let readInterval: TimeInterval = 1
    /// Seconds to wait before asking a busy host again; after the last one it is refused.
    public static let busyDelays: [TimeInterval] = [0.3, 0.6, 1.2]
    /// Seconds to wait for the answer to a Close before it goes out again.
    public static let closeTimeout: TimeInterval = 3
    /// Seconds to wait for a response before the view counts as interrupted.
    public static let responseTimeout: TimeInterval = 15

    public enum State: Sendable, Equatable {
        case closed
        case opening
        /// `revision` is nil until the first snapshot arrives.
        case open(viewId: String, revision: Int?)
        case refused(TerminalViewRefusalCode)
        /// The lease ended, and so did the one after it, without a picture.
        case expired
        /// The connection dropped or the host stopped answering.
        case interrupted
    }

    public enum Event: Sendable, Equatable {
        /// The person opened the pane, or asked to try again.
        case open
        /// The person left the pane.
        case leave
        /// Time passed with nothing received.
        case tick
        /// The same, while another view has the one read that its connection may have.
        case wait
        case readEarlier
        case backToLive
        case disconnected
        case message(TerminalViewMessage)
    }

    /// What the caller must send. `requestId` becomes the frame's `id`.
    public enum Action: Sendable, Equatable {
        case open(requestId: String)
        case read(requestId: String, viewId: String, afterRevision: Int?)
        case readStyled(requestId: String, viewId: String, afterRevision: Int?)
        case readHistory(requestId: String, viewId: String, position: TerminalHistoryPosition)
        case close(requestId: String, viewId: String)
    }

    private struct Pending: Sendable, Equatable {
        let id: String
        let operation: TerminalViewOperation
        let sentAt: TimeInterval
        var position: TerminalHistoryPosition? = nil
    }

    private struct Closing: Sendable, Equatable {
        var id: String
        let viewId: String
        var tries = 0
        /// When it goes out again: after a refusal, or without an answer.
        var againAt: TimeInterval
        /// A request is refused once; a repeated refusal does not put the next try off.
        var isRefused = false
    }

    public let sessionId: String
    public private(set) var state: State = .closed
    /// The latest screen, kept while the view is open, expired or interrupted so the person
    /// still sees what was last read; cleared when a view is started or refused.
    public private(set) var screen: SessionTerminalSnapshot?

    public private(set) var history: TerminalHistoryDisplay?
    private let styled: Bool
    private let pageable: Bool
    private var wantsEarlier = false
    private var liveReadDueAfterPage = false
    private var pageWasCleared = false
    private var nextPage: TerminalHistoryPosition?

    private let makeRequestId: @Sendable () -> String
    private var pending: Pending?
    private var expiresAt: Date?
    /// When the next read may go out.
    private(set) var nextReadAt: TimeInterval = 0
    private var reopensLeft = 1
    private var busyTries = 0
    private var openAgainAt: TimeInterval?
    private var closing: Closing?
    /// The host did not confirm a Close, so it may keep the view for as long as its connection or lease.
    private(set) var closeIsUnconfirmed = false
    /// The event handled last was the answer to this view's read, so `screen` is what the host shows now.
    private(set) var tookReadAnswer = false
    private(set) var tookPageAnswer = false

    /// `now` below is seconds on any monotonic scale for cadence; `date` is the wall clock used
    /// only against `expiresAt`.
    public init(
        sessionId: String, styled: Bool = false, history: Bool = false,
        makeRequestId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.sessionId = sessionId
        self.styled = styled
        pageable = styled && history
        self.makeRequestId = makeRequestId
    }

    public static func == (left: Self, right: Self) -> Bool {
        left.sessionId == right.sessionId && left.state == right.state && left.screen == right.screen
            && left.pending == right.pending && left.expiresAt == right.expiresAt
            && left.nextReadAt == right.nextReadAt && left.reopensLeft == right.reopensLeft
            && left.closing == right.closing && left.closeIsUnconfirmed == right.closeIsUnconfirmed
            && left.busyTries == right.busyTries
            && left.openAgainAt == right.openAgainAt && left.history == right.history
            && left.wantsEarlier == right.wantsEarlier && left.nextPage == right.nextPage
            && left.pageWasCleared == right.pageWasCleared
            && left.liveReadDueAfterPage == right.liveReadDueAfterPage
    }

    /// A read is on its way, so nothing else may ask on the same connection.
    var isReading: Bool {
        switch pending?.operation {
        case .read, .readStyled, .readHistory: true
        default: false
        }
    }
    /// Nothing is left to do for this view: it is over, and no Close waits for its answer.
    var isSettled: Bool { !isActive && closing == nil }

    public var isActive: Bool {
        switch state {
        case .opening, .open: true
        default: false
        }
    }

    /// `now`: monotonic seconds, for cadence and response timeouts. `date`: the wall clock, for the lease.
    public mutating func handle(_ event: Event, now: TimeInterval, date: Date) -> [Action] {
        tookReadAnswer = false
        tookPageAnswer = false
        switch event {
        case .open:
            guard !isActive else { return [] }
            screen = nil
            reopensLeft = 1
            busyTries = 0
            return beginOpen(now: now)
        case .leave:
            return leave(now: now)
        case .readEarlier:
            guard history?.canReadEarlier == true, history?.loading == false else { return [] }
            wantsEarlier = true
            history?.loading = true
            return []
        case .backToLive:
            clearHistory()
            if let screen { installHistoryHead(screen) }
            return []
        case .disconnected:
            clearHistory()
            // The connection is gone, so no close can be sent; the host retires the view with it.
            pending = nil
            closing = nil
            openAgainAt = nil
            if isActive { state = .interrupted }
            return []
        case .tick:
            return advance(now: now, date: date)
        case .wait:
            return advanceIfDue(now: now, date: date) ?? []
        case .message(let message):
            if let actions = advanceIfDue(now: now, date: date) { return actions }
            return receive(message, now: now, date: date)
        }
    }

    /// The connection is gone: no close is possible, and the host retires the view with it.
    public mutating func markDisconnected() { _ = handle(.disconnected, now: 0, date: Date(timeIntervalSince1970: 0)) }

    /// A frame could not be sent. Returns the close a live view would need, so a caller that can
    /// still send may try it once; the state is no longer open afterwards, so it is never offered
    /// again. The store discards it: a send has just failed on that channel, so the host retires
    /// the view with its lease or its connection (ADR 0047).
    @discardableResult
    public mutating func interrupt() -> [Action] {
        clearHistory()
        var close: [Action] = []
        if case .open(let viewId, _) = state { close = [.close(requestId: makeRequestId(), viewId: viewId)] }
        pending = nil
        closing = nil
        openAgainAt = nil
        if isActive { state = .interrupted }
        return close
    }

    private mutating func liveViewClose(now: TimeInterval) -> [Action] {
        guard case .open(let viewId, _) = state else { return [] }
        return close(viewId, now: now)
    }

    private mutating func close(_ viewId: String, now: TimeInterval) -> [Action] {
        let id = makeRequestId()
        closing = Closing(id: id, viewId: viewId, againAt: now + Self.closeTimeout)
        closeIsUnconfirmed = false
        return [.close(requestId: id, viewId: viewId)]
    }

    private mutating func closeAgainIfDue(now: TimeInterval) -> [Action] {
        guard var closing, now >= closing.againAt else { return [] }
        guard closing.tries < Self.busyDelays.count else {
            self.closing = nil
            closeIsUnconfirmed = true
            return []
        }
        closing.tries += 1
        closing.id = makeRequestId()
        closing.againAt = now + Self.closeTimeout
        closing.isRefused = false
        self.closing = closing
        return [.close(requestId: closing.id, viewId: closing.viewId)]
    }

    /// The picture may not be shown any more, and nothing here needs it.
    mutating func forgetScreen() { screen = nil }

    /// Pulls `nextReadAt` earlier after accepted terminal input so echoed keystrokes render
    /// promptly, without overlapping an in-flight request.
    public mutating func schedulePromptRefresh(now: TimeInterval, delay: TimeInterval) {
        guard case .open = state, pending == nil else { return }
        nextReadAt = min(nextReadAt, now + max(0, delay))
    }

    // MARK: Time

    private mutating func advance(now: TimeInterval, date: Date) -> [Action] {
        if let actions = advanceIfDue(now: now, date: date) { return actions }
        if closing != nil { return closeAgainIfDue(now: now) }
        guard case .open(let viewId, let revision) = state, pending == nil, now >= nextReadAt else { return [] }
        if !liveReadDueAfterPage, wantsEarlier, let position = nextPage ?? screen?.history {
            wantsEarlier = false
            let id = makeRequestId()
            pageWasCleared = false
            pending = Pending(id: id, operation: .readHistory, sentAt: now, position: position)
            return [.readHistory(requestId: id, viewId: viewId, position: position)]
        }
        return [sendRead(viewId: viewId, after: revision, now: now)]
    }

    /// Ends the view if its lease or the wait for a response ran out; nil when neither did.
    private mutating func advanceIfDue(now: TimeInterval, date: Date) -> [Action]? {
        if let pending, now - pending.sentAt >= Self.responseTimeout {
            let close = liveViewClose(now: now)
            clearHistory()
            self.pending = nil
            if isActive { state = .interrupted }
            return close
        }
        if case .open = state, let expiresAt, date >= expiresAt { return leaseEnded(now: now, closeFirst: true) }
        if let openAgainAt, now >= openAgainAt { return beginOpen(now: now) }
        return nil
    }

    /// `closeFirst`: the client's clock ended the lease, so the host may still hold the view and is
    /// told to drop it. After a host `expired` refusal it is already gone.
    private mutating func leaseEnded(now: TimeInterval, closeFirst: Bool) -> [Action] {
        let close = closeFirst ? liveViewClose(now: now) : []
        clearHistory()
        pending = nil
        expiresAt = nil
        guard reopensLeft > 0 else {
            state = .expired
            return close
        }
        reopensLeft -= 1
        return close + beginOpen(now: now)
    }

    // MARK: Intents

    private mutating func beginOpen(now: TimeInterval) -> [Action] {
        liveReadDueAfterPage = false
        clearHistory()
        let id = makeRequestId()
        // The host has one view for a connection and a session: this Open ends the one before it.
        closing = nil
        pending = Pending(id: id, operation: .open, sentAt: now)
        expiresAt = nil
        openAgainAt = nil
        state = .opening
        return [.open(requestId: id)]
    }

    private mutating func sendRead(viewId: String, after revision: Int?, now: TimeInterval) -> Action {
        let id = makeRequestId()
        pending = Pending(id: id, operation: styled ? .readStyled : .read, sentAt: now)
        return styled ? .readStyled(requestId: id, viewId: viewId, afterRevision: revision)
            : .read(requestId: id, viewId: viewId, afterRevision: revision)
    }

    private mutating func leave(now: TimeInterval) -> [Action] {
        clearHistory()
        defer {
            pending = nil
            expiresAt = nil
            openAgainAt = nil
            screen = nil  // nothing from the terminal lingers once the person has left
        }
        switch state {
        case .open:
            let close = liveViewClose(now: now)
            state = .closed
            return close
        default:
            state = .closed
            return []
        }
    }

    // MARK: Host messages

    private mutating func receive(_ message: TerminalViewMessage, now: TimeInterval, date: Date) -> [Action] {
        switch message {
        case .opened(let opened):
            guard WireGuards.same(opened.header.sessionId, sessionId) else { return [] }
            guard state == .opening, answers(opened.requestId, .open) else {
                // Nobody waits for this one any more. Beside an Open on its way or a view, this Close is not
                // followed: `closing` holds up the reads and the host has normally replaced the old view by
                // then, so following it would take a second tracker; if it has not, the lease ends the view.
                if case .open(let viewId, _) = state, WireGuards.same(viewId, opened.viewId) { return [] }
                if isActive { return [.close(requestId: makeRequestId(), viewId: opened.viewId)] }
                return close(opened.viewId, now: now)
            }
            pending = nil
            busyTries = 0
            expiresAt = WireTimestamp.date(from: opened.expiresAt)
            state = .open(viewId: opened.viewId, revision: nil)
            nextReadAt = now
            return []

        case .snapshot(let snapshot), .styledSnapshot(let snapshot):
            let operation: TerminalViewOperation = if case .styledSnapshot = message { .readStyled } else { .read }
            guard WireGuards.same(snapshot.header.sessionId, sessionId),
                case .open(let viewId, let revision) = state, WireGuards.same(snapshot.viewId, viewId),
                answers(snapshot.requestId, operation)
            else { return [] }
            answered(now: now)
            if revision.map({ snapshot.revision > $0 }) ?? true {
                screen = snapshot
                state = .open(viewId: viewId, revision: snapshot.revision)
                installHistoryHead(snapshot)
            }
            return []

        case .historyPage(let page):
            guard pageable, WireGuards.same(page.header.sessionId, sessionId),
                  case .open(let viewId, _) = state, WireGuards.same(page.viewId, viewId),
                  answers(page.requestId, .readHistory), page.position == pending?.position,
                  page.columns == screen?.columns || (page.expired && page.lines.isEmpty)
            else { return [] }
            answered(now: now, live: false)
            if !pageWasCleared, var history, history.generation == page.position.generation {
                // Each page ends at its issued position. Insert only before the current oldest row.
                let older = page.lines.enumerated().map {
                    TerminalHistoryDisplay.Row(id: page.start + $0.offset, picture: $0.element)
                }.filter { $0.id < (history.rows.first?.id ?? page.position.before) }
                let capacity = 120 - history.rows.count
                history.rows.insert(contentsOf: older.suffix(capacity), at: 0)
                history.loading = false
                history.expired = page.expired || older.count > capacity
                history.canReadEarlier = page.earlier && history.rows.count < 120
                nextPage = history.canReadEarlier
                    ? TerminalHistoryPosition(generation: history.generation, before: page.start) : nil
                self.history = history
            }
            return []

        case .unchanged(let unchanged):
            guard WireGuards.same(unchanged.header.sessionId, sessionId),
                case .open(let viewId, _) = state, WireGuards.same(unchanged.viewId, viewId),
                answers(unchanged.requestId, styled ? .readStyled : .read)
            else { return [] }
            answered(now: now)
            return []

        case .refused(let refused):
            guard WireGuards.same(refused.header.sessionId, sessionId) else { return [] }
            return refusal(refused, now: now)

        case .closed(let closed):
            guard WireGuards.same(closed.header.sessionId, sessionId), let closing,
                  WireGuards.same(closed.viewId, closing.viewId) else { return [] }
            self.closing = nil
            return []

        case .open, .read, .readStyled, .readHistory, .input, .inputResult, .close:
            return []  // client-direction and input frames are handled outside the read state machine
        }
    }

    private mutating func refusal(_ refused: SessionTerminalRefused, now: TimeInterval) -> [Action] {
        if refused.operation == .close, let closing, WireGuards.same(refused.requestId, closing.id) {
            switch refused.code {
            case .expired, .bindingChanged, .unsupportedScreen:
                self.closing = nil  // how the host ended the view
            case .busy, .unavailable, .malformed:
                // `unavailable` also comes from the hub, when it could not pass the Close on.
                guard !closing.isRefused else { return [] }
                self.closing?.isRefused = true
                self.closing?.againAt = now + Self.busyDelays[min(closing.tries, Self.busyDelays.count - 1)]
            }
            return []
        }
        guard let pending, WireGuards.same(refused.requestId, pending.id), refused.operation == pending.operation
        else { return [] }
        self.pending = nil
        if refused.code == .busy, busyTries < Self.busyDelays.count {
            let delay = Self.busyDelays[busyTries]
            busyTries += 1
            if refused.operation == .open {
                openAgainAt = now + delay
            } else {
                nextReadAt = now + delay
                if refused.operation == .readHistory { wantsEarlier = !pageWasCleared }
            }
            return []
        }
        // The host still holds a view whose read it was too busy for.
        let close = refused.code == .busy ? liveViewClose(now: now) : []
        clearHistory()
        expiresAt = nil
        switch (refused.operation, refused.code) {
        case (.read, .expired), (.readStyled, .expired), (.readHistory, .expired):
            return leaseEnded(now: now, closeFirst: false)
        case (.open, .expired):
            // A reopen that is refused as expired has nothing left to try.
            state = .expired
            return []
        default:
            screen = nil
            state = .refused(refused.code)
            return close
        }
    }

    /// A picture came, so this lease works: the next one may be asked for when it ends.
    private mutating func answered(now: TimeInterval, live: Bool = true) {
        tookReadAnswer = live
        tookPageAnswer = !live
        // Confirm the live revision between successful pages, even if more history is queued.
        liveReadDueAfterPage = !live
        pending = nil
        busyTries = 0
        reopensLeft = 1
        nextReadAt = now + Self.readInterval
    }

    private mutating func clearHistory() {
        history = nil
        nextPage = nil
        wantsEarlier = false
        pageWasCleared = pending?.operation == .readHistory
    }

    private mutating func installHistoryHead(_ screen: SessionTerminalSnapshot) {
        guard pageable, let head = screen.history else { return }
        if let history, history.viewId == screen.viewId, history.generation == head.generation {
            if history.rows.isEmpty, !history.expired, head.before > 0 { self.history?.canReadEarlier = true }
            return
        }
        let loading = history?.loading == true
        nextPage = nil
        wantsEarlier = loading && head.before > 0
        history = TerminalHistoryDisplay(viewId: screen.viewId, generation: head.generation,
                                         canReadEarlier: head.before > 0, loading: wantsEarlier)
    }

    private func answers(_ requestId: String, _ operation: TerminalViewOperation) -> Bool {
        guard let pending else { return false }
        return pending.operation == operation && WireGuards.same(pending.id, requestId)
    }
}
