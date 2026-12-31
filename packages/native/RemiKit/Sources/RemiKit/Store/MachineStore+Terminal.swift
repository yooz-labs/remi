import Foundation

/// What Terminal shows in its place.
public enum TerminalPane: Sendable, Equatable {
    case opening
    /// `staleSince` is the time of the last answer while the connection is coming back, nil while live.
    case picture(SessionTerminalSnapshot, staleSince: Date?)
    case reason(TerminalReason)
}

/// Reactive interactive terminal input state for one session.
public struct TerminalInputState: Sendable, Equatable {
    public var supportsInput: Bool
    public var temporarilyUnlocked: Bool
    public var notice: String?

    public init(supportsInput: Bool = false, temporarilyUnlocked: Bool = false, notice: String? = nil) {
        self.supportsInput = supportsInput
        self.temporarilyUnlocked = temporarilyUnlocked
        self.notice = notice
    }
}

struct PendingTerminalInput: Equatable {
    let viewId: String
    let sentAt: TimeInterval
    let byteCount: Int
}

/// Per-session record of the last attachment observed on a sidecar `TerminalRelayLink`.
struct ObservedLinkAttachment: Equatable {
    let linkID: UUID
    let attachmentID: UUID
    let offersTerminal: Bool
}

/// Everything about one look at a session's terminal that is not in its `TerminalViewController`.
struct TerminalWatch: Equatable {
    var viewers: Set<UUID> = []
    /// Where the present view was opened. Another connection, route or conversation is another view.
    var route: TerminalRoute.ID?
    /// The signed admission that the view was opened with; checked again before each frame.
    var admission: SecureDirectAdmission?
    /// So that a late failure of an old view does not end a new one.
    var epoch = UUID()
    /// A refusal or a timeout on this route. It stays until the route changes, the person tries again,
    /// or `noteTerminalCapabilityChange` clears a recoverable issue on a fresh healthy session `hello_ack`.
    var issue: TerminalReason?
    var waitingSince: TimeInterval?
    var waitingFor: TerminalReason?
    var mayOpenAt: TimeInterval = 0
    var askedAgainAfterMalformed = false
    var picture: TerminalPicture?
    var lastHostAnswer: TimeInterval?
    /// Last sidecar relay attachment observed for this session so sibling updates do not look fresh.
    var observedLinkAttachment: ObservedLinkAttachment?
    /// In-flight `session_terminal_input` requests, bounded to `MachineStore.maxPendingTerminalInputs`.
    var pendingInputRequests: [String: PendingTerminalInput] = [:]
}

/// The last picture, with what it is a picture of. Only `MachineStore.shownPicture` shows it.
struct TerminalPicture: Equatable {
    let screen: SessionTerminalSnapshot
    let binding: AttachedBinding
    /// Monotonic, for its life.
    let answeredAt: TimeInterval
    /// For the age that a person reads.
    let date: Date
}

struct TerminalRoute {
    struct ID: Equatable {
        let endpoint: MachineEndpoint
        let connection: UUID
        /// The admitted relay channel or signed plain direct socket. WSS uses its secure admission.
        let socket: UUID?
        let binding: AttachedBinding
        var styled = false
        var history = false
        var input = false
    }
    let id: ID
    let connection: RemiConnection
    let admission: SecureDirectAdmission?
}

/// The terminal picture of a session (ADR 0047), for as long as someone looks at it.
///
/// **Route.** A picture travels over signed direct WSS, signed direct WS on Tailscale or loopback,
/// or the paired relay. The relay can use the channel that chat already uses or a `TerminalRelayLink`
/// beside direct chat. Chat, its order and its drafts stay on their own route.
///
/// **Lifetime.** `openTerminal` and `leaveTerminal` count who looks. The first one opens the view, the
/// last one closes it at once, and between them `tickPanes` keeps it going: it reads again, waits for a
/// connection to come back and opens a new view on it. Nothing is asked for while nobody looks.
///
/// **What is shown** is `terminalPane`: a picture, or one closed reason. `shownPicture` alone decides about
/// a picture: ten seconds at most after its answer, and only of the conversation of now. It goes at once
/// when the authority, the route or the conversation is another one. No picture is stored or logged.
extension MachineStore {
    public enum TerminalStart: Sendable, Equatable {
        case started
        /// The connection for it is on its way.
        case waiting
        case blocked(TerminalReason)
    }

    enum TerminalRouteResult {
        case ready(TerminalRoute)
        /// Not yet; the reason is what to say when it takes too long.
        case waiting(TerminalReason)
        case blocked(TerminalReason)
    }

    /// How long a picture stays without another answer.
    static let terminalPictureLife: TimeInterval = 10
    /// From here on a picture without another answer says how old it is.
    static let terminalPictureIsStale: TimeInterval = 4
    /// The hub asks for the pong of a picture right behind it, and takes no other read before it has that.
    static let terminalReadGap: TimeInterval = 0.25
    /// How long a connection may be on its way before its place says so.
    static let terminalPatience: TimeInterval = 15
    /// Neither of these two is a connection on its way: one comes with the conversation, the other in a
    /// moment or not at all.
    static func terminalPatience(for reason: TerminalReason) -> TimeInterval {
        reason == .notStarted || reason == .unavailable ? 2 : terminalPatience
    }
    /// How long the channel beside chat stays after the last look, so that going back and forth between
    /// Chat and Terminal opens no new one. No view is open on it, and nothing is asked.
    static let terminalLinkLinger: Duration = .seconds(20)
    /// The one viewer of a caller that has no windows to tell apart.
    public nonisolated static let soleTerminalViewer = UUID()
    /// Maximum unconfirmed terminal input frames tracked per session view.
    static let maxPendingTerminalInputs = 16

    // MARK: Looking

    /// What Terminal shows in its place. `opening` until the first look has got anywhere.
    public func terminalPane(machineID: String, sessionID: String) -> TerminalPane {
        terminalPanes[sessionKey(machineID: machineID, sessionID: sessionID)] ?? .opening
    }

    /// Interactive terminal input state for this session (observed via `@Observable` `terminalInputStates`).
    public func terminalInputState(machineID: String, sessionID: String) -> TerminalInputState {
        terminalInputStates[sessionKey(machineID: machineID, sessionID: sessionID)] ?? TerminalInputState()
    }

    /// Temporarily unlocks or re-locks interactive terminal input for this session.
    public func setTerminalTemporarilyUnlocked(_ unlocked: Bool, machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        var state = terminalInputStates[key] ?? TerminalInputState()
        if unlocked {
            guard state.supportsInput else { return }
            state.temporarilyUnlocked = true
            state.notice = nil
        } else {
            state.temporarilyUnlocked = false
            state.notice = nil
        }
        storeTerminalInputState(state, for: key)
    }

    /// Sends bounded UTF-8 keystrokes to the active terminal view. Never blocks on read cadence
    /// and never automatically replays failed, refused, or timed-out input.
    @discardableResult
    public func sendTerminalInput(_ bytes: Data, machineID: String, sessionID: String) -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let now = terminalClock()
        pruneExpiredTerminalInputs(key, now: now)
        guard let encoded = SessionTerminalInput.encodeInputData(bytes) else { return false }
        guard var watch = terminalWatches[key], let opened = watch.route, opened.input,
              let controller = terminalViews[key], controller.isActive else {
            setTerminalInputNotice("Terminal input is unavailable.", for: key)
            return false
        }
        if let admission = watch.admission, revalidateSecureDirectAdmission(admission) != nil {
            retireTerminalViews { $0 == key }
            return false
        }
        guard case .ready(let route) = terminalRoute(key), route.id == opened else {
            setTerminalInputNotice("Terminal input is unavailable.", for: key)
            return false
        }
        if case .opening = controller.state {
            // Brief automatic 5-minute lease-renewal window: keep temporary unlock intact and do not replay.
            setTerminalInputNotice("Refreshing terminal connection. Try again in a moment.", for: key)
            return false
        }
        guard case .open(let viewId, _) = controller.state, !viewId.isEmpty else {
            setTerminalInputNotice("Terminal input is unavailable.", for: key)
            return false
        }
        guard watch.pendingInputRequests.count < Self.maxPendingTerminalInputs else {
            setTerminalInputNotice("Terminal input is busy.", for: key)
            return false
        }
        let requestId = UUID().uuidString.lowercased()
        let header = WireHeader(id: requestId, timestamp: WireTimestamp.string(), sessionId: key.sessionID)
        let message = TerminalViewMessage.input(SessionTerminalInput(header: header, viewId: viewId, data: encoded))
        guard let frame = try? message.encodedFrame() else { return false }

        watch.pendingInputRequests[requestId] = PendingTerminalInput(
            viewId: viewId, sentAt: now, byteCount: bytes.count)
        terminalWatches[key] = watch
        setTerminalInputNotice(nil, for: key)

        if let paneFrameSender {
            paneFrameSender(frame)
            return true
        }
        let policy = paneTransportPolicy, connection = route.connection, epoch = watch.epoch, prior = paneSendTails[key]
        paneSendTails[key] = Task { [weak self] in
            await prior?.value
            guard let self, !Task.isCancelled,
                  self.terminalWatches[key]?.epoch == epoch,
                  case .ready(let current) = self.terminalRoute(key), current.id == opened,
                  case .open(let activeViewId, _) = self.terminalViews[key]?.state,
                  WireGuards.same(activeViewId, viewId)
            else {
                if let self, self.terminalWatches[key]?.epoch == epoch {
                    self.terminalWatches[key]?.pendingInputRequests.removeValue(forKey: requestId)
                }
                return
            }
            do {
                try await connection.sendEncodedFrame(frame, policy: policy)
            } catch {
                guard !Task.isCancelled, self.terminalWatches[key]?.epoch == epoch else { return }
                self.terminalWatches[key]?.pendingInputRequests.removeValue(forKey: requestId)
                self.setTerminalInputNotice("Could not send terminal input.", for: key)
            }
        }
        return true
    }

    /// Someone looks at this session's terminal, or asks once more after a reason.
    @discardableResult
    public func openTerminal(machineID: String, sessionID: String, viewer: UUID = soleTerminalViewer) -> TerminalStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        var watch = terminalWatches[key] ?? TerminalWatch(
            observedLinkAttachment: currentObservedLinkAttachment(for: key))
        watch.viewers.insert(viewer)
        if terminalViews[key]?.isActive != true {
            watch.issue = nil
            watch.askedAgainAfterMalformed = false
            watch.waitingSince = nil
            watch.mayOpenAt = 0
            if let link = terminalLinks[key.machineID] {
                if case .refused = link.phase { stopTerminalLink(key.machineID) }
                link.forgetUnreachable(sessionID)
            }
        }
        terminalWatches[key] = watch
        advanceTerminal(key)
        if case .blocked(let reason) = terminalRoute(key) { return .blocked(reason) }
        if let issue = terminalWatches[key]?.issue { return .blocked(issue) }
        return terminalViews[key]?.isActive == true ? .started : .waiting
    }

    public func terminalHistory(machineID: String, sessionID: String) -> TerminalHistoryDisplay? {
        terminalHistories[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    public func terminalHistoryIntent(machineID: String, sessionID: String, earlier: Bool) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard case .ready(let route) = terminalRoute(key), terminalWatches[key]?.route == route.id,
              var controller = terminalViews[key] else { return }
        _ = controller.handle(earlier ? .readEarlier : .backToLive, now: terminalClock(), date: Date())
        setTerminalView(key, controller)
        advanceTerminal(key)
    }

    /// This viewer looks away. The last one closes the view at once.
    public func leaveTerminal(machineID: String, sessionID: String, viewer: UUID = soleTerminalViewer) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var watch = terminalWatches[key], watch.viewers.remove(viewer) != nil else { return }
        terminalWatches[key] = watch
        guard watch.viewers.isEmpty else { return }
        terminalWatches[key]?.picture = nil
        terminalWatches[key]?.pendingInputRequests.removeAll()
        terminalPanes[key] = nil
        terminalHistories[key] = nil
        terminalInputStates[key] = nil
        if var controller = terminalViews[key] {
            let actions = controller.handle(.leave, now: terminalClock(), date: Date())
            terminalViews[key] = controller
            sendTerminal(actions, for: key)
        }
        forgetSettledTerminal(key)
        followTerminalCloses()
        closeUnusedTerminalLink(key.machineID)
    }

    func terminalView(machineID: String, sessionID: String) -> TerminalViewController? {
        terminalViews[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    /// The read that is due first goes first, so that no session waits for another one for long.
    func tickTerminals() {
        let now = terminalClock()
        for key in terminalWatches.keys.sorted(by: { readIsDue($0) < readIsDue($1) }) {
            pruneExpiredTerminalInputs(key, now: now)
            advanceTerminal(key)
        }
    }

    private func pruneExpiredTerminalInputs(_ key: MachineSessionKey, now: TimeInterval) {
        guard var watch = terminalWatches[key], !watch.pendingInputRequests.isEmpty else { return }
        let before = watch.pendingInputRequests.count
        watch.pendingInputRequests = watch.pendingInputRequests.filter {
            now - $0.value.sentAt < TerminalViewController.responseTimeout
        }
        if watch.pendingInputRequests.count != before {
            terminalWatches[key] = watch
        }
    }

    private func readIsDue(_ key: MachineSessionKey) -> TimeInterval { terminalViews[key]?.nextReadAt ?? 0 }

    /// Nobody looks any more, so no pane ticks: a Close still has to get its answer.
    private func followTerminalCloses() {
        guard terminalCloseTask == nil, terminalWatches.contains(where: { $0.value.viewers.isEmpty }) else { return }
        terminalCloseTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                guard let self else { return }
                let unseen = self.terminalWatches.filter { $0.value.viewers.isEmpty }.keys
                guard !unseen.isEmpty, !Task.isCancelled else { break }
                for key in unseen { self.advanceTerminal(key) }
            }
            self?.terminalCloseTask = nil
        }
    }

    /// One step: end what the present route no longer carries, open what is missing, read what is due.
    private func advanceTerminal(_ key: MachineSessionKey) {
        guard let watch = terminalWatches[key] else { return }
        defer { presentTerminal(key) }
        let now = terminalClock()
        switch terminalRoute(key) {
        case .blocked(let reason):
            // Only a lost connection leaves the picture; any other reason is about what it may show.
            endTerminalView(key, keepingPicture: reason == .offline)
        case .waiting(let reason):
            endTerminalView(key, keepingPicture: true)
            if watch.viewers.isEmpty { return }
            if watch.waitingSince == nil || watch.waitingFor != reason {
                terminalWatches[key]?.waitingSince = now
                terminalWatches[key]?.waitingFor = reason
            }
            prepareTerminalRoute(key)
        case .ready(let route):
            terminalWatches[key]?.waitingSince = nil
            if let old = watch.route, old != route.id {
                endTerminalView(key, keepingPicture: old.endpoint == route.id.endpoint && old.binding == route.id.binding)
            }
            if terminalViews[key]?.isActive != true, openTerminalView(key, on: route, now: now) { return }
            guard var controller = terminalViews[key], !controller.isSettled else { break }
            let wasActive = controller.isActive
            let waits = wasActive && readLaneIsTaken(by: key, on: route.id, now: now)
            let actions = controller.handle(waits ? .wait : .tick, now: now, date: Date())
            setTerminalView(key, controller)
            sendTerminal(actions, for: key)
            if wasActive, !controller.isActive { settleTerminalView(key, controller) }
            if controller.closeIsUnconfirmed { retireTerminalLink(of: key, on: route.id) }
        }
        forgetSettledTerminal(key)
    }

    /// A connection has one read at a time, whichever sessions it carries, and the hub's lane is free
    /// only once the picture before it has its pong.
    private func readLaneIsTaken(by key: MachineSessionKey, on route: TerminalRoute.ID, now: TimeInterval) -> Bool {
        terminalWatches.contains { other, watch in
            guard other != key, let its = watch.route, its.connection == route.connection, its.socket == route.socket else { return false }
            return terminalViews[other]?.isReading == true
                || watch.lastHostAnswer.map { now - $0 < Self.terminalReadGap } == true
        }
    }

    /// The host never confirmed a Close, so it may hold the view. A channel that is there for pictures
    /// alone goes, and the host ends its views with it; another look opens a new one. A connection that
    /// chat uses stays: there the view ends with its lease, five minutes after it was opened, or with the
    /// next Open of the same session.
    private func retireTerminalLink(of key: MachineSessionKey, on route: TerminalRoute.ID) {
        guard terminalLinks[key.machineID]?.id == route.connection else { return }
        stopTerminalLink(key.machineID)
    }

    /// Whether a view was opened now.
    private func openTerminalView(_ key: MachineSessionKey, on route: TerminalRoute, now: TimeInterval) -> Bool {
        guard var watch = terminalWatches[key], !watch.viewers.isEmpty, watch.issue == nil, now >= watch.mayOpenAt else { return false }
        var controller = TerminalViewController(sessionId: key.sessionID, styled: route.id.styled, history: route.id.history)
        let actions = controller.handle(.open, now: now, date: Date())
        watch.route = route.id
        watch.admission = route.admission
        watch.epoch = UUID()
        terminalWatches[key] = watch
        terminalViews[key] = controller
        sendTerminal(actions, for: key)
        return true
    }

    private func isTerminalLive(_ key: MachineSessionKey) -> Bool {
        guard let controller = terminalViews[key], controller.isActive else { return false }
        if case .open(_, .some) = controller.state { return true }
        // Keep the live picture steady across an automatic same-route 5-minute lease renewal
        // while the view reopens on the same route (still bounded by `terminalPictureIsStale`).
        return controller.screen != nil && terminalWatches[key]?.lastHostAnswer != nil
    }

    /// The one place that decides whether a picture may be shown, whatever its view is doing: it is of the
    /// conversation every side names, and its host has answered within ten seconds. After the
    /// view ends, retention and the displayed age are measured from the last viewport answer.
    private func shownPicture(_ key: MachineSessionKey) -> (screen: SessionTerminalSnapshot, staleSince: Date?)? {
        guard let picture = terminalWatches[key]?.picture else { return nil }
        let live = isTerminalLive(key)
        let lastAnswer = live ? terminalWatches[key]?.lastHostAnswer ?? picture.answeredAt : picture.answeredAt
        let age = terminalClock() - lastAnswer
        guard age < Self.terminalPictureLife, namedConversations(key).allSatisfy({
            WireGuards.same($0.harness, picture.binding.harness.rawValue)
                && $0.harnessSessionID.map { WireGuards.same($0, picture.binding.harnessSessionId) } ?? true
        }) else {
            terminalWatches[key]?.picture = nil
            if terminalViews[key]?.isActive != true { terminalViews[key]?.forgetScreen() }
            return nil
        }
        let isLive = live && age < Self.terminalPictureIsStale
        return (picture.screen, isLive ? nil : picture.date)
    }

    /// The conversation as the list, the session's own connection and the relay name it now. They learn of
    /// a change one after the other.
    private func namedConversations(_ key: MachineSessionKey) -> [ComposerBinding] {
        guard let machine = machine(withIdentifier: key.machineID) else { return [] }
        var named: [ComposerBinding?] = [attachedBinding(of: machine, sessionID: key.sessionID).map {
            ComposerBinding(harness: $0.harness.rawValue, harnessSessionID: $0.harnessSessionId)
        }]
        if let child = routeBySession[key], let hello = helloAcksByEndpoint[child],
           hello.generation == connectionGenerations[child], let harness = hello.harness {
            named.append(ComposerBinding(harness: harness, harnessSessionID: hello.harnessSessionId))
        }
        named.append(terminalLinks[key.machineID]?.children[key.sessionID]?.binding)
        if machine.endpoint.relayPin != nil {
            named.append(currentComposerRoute(machine.endpoint, machine: machine)?.attachments[key.sessionID]?.binding)
        }
        return named.compactMap { $0 }
    }

    /// Published only when it changes, so that a read a second redraws nothing.
    private func presentTerminal(_ key: MachineSessionKey) {
        let picture = shownPicture(key)
        guard let watch = terminalWatches[key], !watch.viewers.isEmpty else { return }
        let pane: TerminalPane
        if let picture {
            pane = .picture(picture.screen, staleSince: picture.staleSince)
        } else if let issue = watch.issue {
            pane = .reason(issue)
        } else {
            switch terminalRoute(key) {
            case .blocked(let reason): pane = .reason(reason)
            case .waiting(let reason):
                let waited = watch.waitingSince.map { terminalClock() - $0 } ?? 0
                pane = waited >= Self.terminalPatience(for: reason) ? .reason(reason) : .opening
            case .ready: pane = .opening
            }
        }
        if terminalPanes[key] != pane { terminalPanes[key] = pane }
        let history = picture?.staleSince == nil && picture != nil ? terminalViews[key]?.history : nil
        if terminalHistories[key] != history { terminalHistories[key] = history }
        syncTerminalInputState(key)
    }

    private func syncTerminalInputState(_ key: MachineSessionKey) {
        guard let watch = terminalWatches[key], !watch.viewers.isEmpty else {
            terminalInputStates[key] = nil
            return
        }
        var state = terminalInputStates[key] ?? TerminalInputState()
        let supports: Bool
        if let opened = watch.route, opened.input,
           let controller = terminalViews[key], controller.isActive,
           case .ready(let route) = terminalRoute(key), route.id == opened {
            supports = true
        } else {
            supports = false
        }
        state.supportsInput = supports
        if !supports {
            state.temporarilyUnlocked = false
        }
        storeTerminalInputState(state, for: key)
    }

    private func setTerminalInputNotice(_ notice: String?, for key: MachineSessionKey) {
        guard terminalWatches[key]?.viewers.isEmpty == false else { return }
        var state = terminalInputStates[key] ?? TerminalInputState()
        state.notice = notice
        storeTerminalInputState(state, for: key)
    }

    private func storeTerminalInputState(_ state: TerminalInputState, for key: MachineSessionKey) {
        if state == TerminalInputState() {
            if terminalInputStates[key] != nil { terminalInputStates[key] = nil }
        } else if terminalInputStates[key] != state {
            terminalInputStates[key] = state
        }
    }

    private func setTerminalView(_ key: MachineSessionKey, _ controller: TerminalViewController) {
        if terminalViews[key] != controller { terminalViews[key] = controller }
    }

    // MARK: Endings

    /// The view ended by itself on a route that still stands.
    private func settleTerminalView(_ key: MachineSessionKey, _ controller: TerminalViewController) {
        guard var watch = terminalWatches[key] else { return }
        switch controller.state {
        case .opening, .open, .closed: return
        case .expired, .interrupted:
            watch.issue = .stopped
            watch.pendingInputRequests.removeAll()
        case .refused(.malformed) where !watch.askedAgainAfterMalformed:
            watch.askedAgainAfterMalformed = true
            watch.pendingInputRequests.removeAll()
        case .refused(let code):
            watch.picture = nil
            watch.pendingInputRequests.removeAll()
            switch code {
            case .malformed: watch.issue = .unavailable
            case .busy: watch.issue = .busy
            case .expired: watch.issue = .stopped
            case .unsupportedScreen: watch.issue = .unsupportedScreen
            case .unavailable: watch.issue = .unavailable
            case .bindingChanged:
                watch.issue = .conversationChanged
                // The list names the conversation of now, and the view for it opens by itself.
                if let endpoint = routeBySession[key] ?? machine(withIdentifier: key.machineID)?.endpoint {
                    requestSessions(from: endpoint)
                }
            }
        }
        terminalWatches[key] = watch
        if var state = terminalInputStates[key] {
            state.supportsInput = false
            state.temporarilyUnlocked = false
            storeTerminalInputState(state, for: key)
        }
    }

    /// The connection of the view is gone, or may not carry it any more. The host ends it with that.
    private func endTerminalView(_ key: MachineSessionKey, keepingPicture: Bool) {
        guard var watch = terminalWatches[key] else { return }
        if watch.route != nil {
            paneSendTails.removeValue(forKey: key)?.cancel()
            terminalViews[key]?.markDisconnected()
            watch.route = nil
            watch.admission = nil
            watch.lastHostAnswer = nil
            watch.epoch = UUID()
            watch.issue = nil
            watch.askedAgainAfterMalformed = false
            watch.pendingInputRequests.removeAll()
        }
        if !keepingPicture {
            watch.picture = nil
            terminalViews[key] = nil
        }
        terminalWatches[key] = watch
        terminalInputStates[key] = nil
    }

    /// The authority behind these views is gone: their pictures go now. A look goes on, and says why.
    func retireTerminalViews(where predicate: (MachineSessionKey) -> Bool) {
        for key in Set(terminalViews.keys).union(terminalWatches.keys) where predicate(key) {
            terminalViews[key] = nil
            terminalHistories[key] = nil
            terminalInputStates[key] = nil
            paneSendTails.removeValue(forKey: key)?.cancel()
            guard var watch = terminalWatches[key] else { continue }
            guard !watch.viewers.isEmpty else {
                terminalWatches[key] = nil
                continue
            }
            watch = TerminalWatch(
                viewers: watch.viewers,
                observedLinkAttachment: currentObservedLinkAttachment(for: key))
            terminalWatches[key] = watch
            terminalPanes[key] = .opening
        }
    }

    /// Everything about one computer's terminals: its trust or its routes are decided anew.
    func endTerminals(of machineID: String) {
        retireTerminalViews { $0.machineID == machineID }
        stopTerminalLink(machineID)
    }

    /// The same for the views that one of these connections carries.
    func retireTerminalViews(on endpoints: Set<MachineEndpoint>) {
        retireTerminalViews { key in terminalWatches[key]?.route.map { endpoints.contains($0.endpoint) } == true }
    }

    /// A connection of the store went away. Its views end, and their last picture stays for a moment.
    func terminalConnectionLost(_ endpoint: MachineEndpoint) {
        for (key, watch) in terminalWatches where watch.route?.endpoint == endpoint
            && terminalLinks[key.machineID]?.id != watch.route?.connection {
            endTerminalView(key, keepingPicture: true)
            presentTerminal(key)
            forgetSettledTerminal(key)
        }
    }

    /// Something was heard that a view depends on.
    func terminalFactsChanged(_ key: MachineSessionKey) {
        if terminalWatches[key] != nil { advanceTerminal(key) }
    }

    /// Clears recoverable terminal issues when a fresh session `hello_ack` restores viewing.
    /// Callers must pass only a genuinely new session `hello_ack` for the session's active endpoint.
    /// `.suspended` and `.unavailable` clear whenever `terminal_view` is advertised with no
    /// `terminalUnavailable` reason while viewers are watching. `.busy`, `.stopped`, and
    /// `.unsupportedScreen` clear only on an observed absent-to-present `terminal_view` transition
    /// (`hadTerminal == false`). Security and authority issues are never cleared automatically.
    func noteTerminalCapabilityChange(
        for key: MachineSessionKey,
        hadTerminal: Bool?,
        hasTerminal: Bool,
        unavailable: TerminalUnavailable?
    ) {
        guard hasTerminal, unavailable == nil,
              var watch = terminalWatches[key], !watch.viewers.isEmpty,
              let issue = watch.issue else { return }
        let transitionedFromAbsent = hadTerminal == false
        let shouldClear: Bool = switch issue {
        case .suspended, .unavailable:
            true
        case .busy, .stopped, .unsupportedScreen:
            transitionedFromAbsent
        case .offline, .approval, .identityChanged, .machineOutdated, .sessionOutdated,
             .appOutdated, .needsEncryption, .relayNotAllowed, .useTailscale,
             .relayUnreachable, .sessionUnreachable, .notStarted, .viewingOff,
             .notCaptured, .noTerminal, .allPlacesTaken, .storageUnavailable,
             .conversationChanged, .sessionEnded:
            false
        }
        guard shouldClear else { return }
        watch.issue = nil
        watch.askedAgainAfterMalformed = false
        watch.mayOpenAt = 0
        terminalWatches[key] = watch
    }

    private func forgetSettledTerminal(_ key: MachineSessionKey) {
        guard terminalWatches[key]?.viewers.isEmpty == true, terminalViews[key]?.isSettled != false else { return }
        terminalWatches[key] = nil
    }

    /// The app goes to the background or stops. Returns the channels that are left to close.
    func retireAllTerminals() -> [RemiConnection] {
        let connections = terminalLinks.values.compactMap(\.connection)
        for machineID in Array(terminalLinks.keys) { stopTerminalLink(machineID) }
        for task in paneSendTails.values { task.cancel() }
        paneSendTails.removeAll()
        terminalCloseTask?.cancel()
        terminalCloseTask = nil
        terminalViews.removeAll()
        terminalWatches.removeAll()
        terminalPanes.removeAll()
        terminalHistories.removeAll()
        terminalInputStates.removeAll()
        return connections
    }

    // MARK: The way

    /// Where a picture of this session can travel now. It changes nothing.
    func terminalRoute(_ key: MachineSessionKey) -> TerminalRouteResult {
        guard running, let machine = machine(withIdentifier: key.machineID) else { return .blocked(.offline) }
        switch machine.status {
        case .connected: break
        case .connecting: return .waiting(.offline)
        case .disconnected, .unavailable: return .blocked(.offline)
        case .waitingForApproval, .waitingForRelayConfirmation: return .blocked(.approval)
        }
        guard machine.sessions.contains(where: { $0.sessionId == key.sessionID && $0.source == "daemon" }) else {
            // Its own connection can be there before the list that names it.
            let isListed = machine.sessions.contains { $0.sessionId == key.sessionID }
            return machine.hasLoadedSessions && (isListed || routeBySession[key] == nil)
                ? .blocked(.sessionEnded) : .waiting(.sessionUnreachable)
        }
        let result = machine.isSecureProfile
            ? secureTerminalRoute(key, machine)
            : directPlainTerminalRoute(key, machine) ?? relayTerminalRoute(key, machine)
        // The view stays bound to the exact sockets and key that it was opened with.
        if case .ready = result, let admission = terminalWatches[key]?.admission,
           revalidateSecureDirectAdmission(admission) != nil { return .blocked(.identityChanged) }
        return result
    }

    private static func currentTerminalEvidence(_ hello: EndpointHelloRecord, binding: AttachedBinding?) -> Bool {
        guard let binding else { return hello.harnessSessionId == nil }
        guard let harness = hello.harness, let session = hello.harnessSessionId else { return false }
        return WireGuards.same(harness, binding.harness.rawValue)
            && WireGuards.same(session, binding.harnessSessionId)
    }

    private func secureTerminalRoute(_ key: MachineSessionKey, _ machine: MachineState) -> TerminalRouteResult {
        guard let endpoint = routeBySession[key], let connection = connections[endpoint],
              let generation = connectionGenerations[endpoint],
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation
        else { return .waiting(.sessionUnreachable) }
        guard paneTransportPolicy.reason(for: endpoint, needs: .terminalView) == nil else { return .blocked(.needsEncryption) }
        guard let named = hello.sessionId, WireGuards.same(named, key.sessionID) else { return .blocked(.identityChanged) }
        let attached = attachedBinding(of: machine, sessionID: key.sessionID)
        guard Self.currentTerminalEvidence(hello, binding: attached) else { return .waiting(.sessionUnreachable) }
        if let reason = Self.terminalReason(of: hello.ack, unavailable: hello.terminalUnavailable) { return .blocked(reason) }
        guard let binding = attached else { return .waiting(.notStarted) }
        guard Self.offersTerminal(hello.ack) else { return .waiting(.unavailable) }
        let admission: SecureDirectAdmission
        switch secureDirectAdmission(machineID: machine.id, sessionID: key.sessionID) {
        case .success(let admitted): admission = admitted
        case .failure: return .blocked(.identityChanged)
        }
        let optional = Self.terminalExtensions(child: hello.ack)
        return .ready(TerminalRoute(id: .init(endpoint: endpoint, connection: generation, socket: nil, binding: binding,
                                              styled: optional.styled, history: optional.history, input: optional.input),
                                    connection: connection, admission: admission))
    }

    /// A nil result selects the relay route. Wait for the direct child's own evidence before falling back.
    private func directPlainTerminalRoute(_ key: MachineSessionKey, _ machine: MachineState) -> TerminalRouteResult? {
        guard machine.endpoint.isTailscaleOrLoopbackDirect, !machine.endpoint.secure,
              paneTransportPolicy.reason(for: machine.endpoint, needs: .terminalView) == nil else { return nil }
        guard let endpoint = routeBySession[key], let connection = connections[endpoint],
              let generation = connectionGenerations[endpoint],
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation
        else { return .waiting(.sessionUnreachable) }
        guard endpoint.isTailscaleOrLoopbackDirect, !endpoint.secure,
              paneTransportPolicy.reason(for: endpoint, needs: .terminalView) == nil
        else { return .blocked(.needsEncryption) }
        // On direct sockets this key comes from RemiConnection's authenticated, admitted hello.
        guard let authority = hello.authorityKey,
              let savedKey = machine.durableMachinePublicKey,
              (try? RelayCrypto.unb64(savedKey)) == authority,
              let named = hello.sessionId, WireGuards.same(named, key.sessionID)
        else { return .blocked(.identityChanged) }
        let attached = attachedBinding(of: machine, sessionID: key.sessionID)
        guard Self.currentTerminalEvidence(hello, binding: attached) else { return .waiting(.sessionUnreachable) }
        if let reason = Self.terminalReason(of: hello.ack, unavailable: hello.terminalUnavailable) { return .blocked(reason) }
        guard let binding = attached else { return .waiting(.notStarted) }
        // Older daemons omitted terminal_view on their plain listener without reporting a refusal.
        if !Self.offersTerminal(hello.ack),
           let relay = pairedRelay(of: machine), machine.connectionPreference.permits(relay) {
            return nil
        }
        guard Self.offersTerminal(hello.ack) else { return .waiting(.unavailable) }
        let optional = Self.terminalExtensions(child: hello.ack)
        return .ready(TerminalRoute(id: .init(endpoint: endpoint, connection: generation, socket: hello.socket.id,
                                              binding: binding, styled: optional.styled, history: optional.history,
                                              input: optional.input),
                                    connection: connection, admission: nil))
    }

    private func relayTerminalRoute(_ key: MachineSessionKey, _ machine: MachineState) -> TerminalRouteResult {
        let chatIsOnRelay = machine.endpoint.relayPin != nil
        // The computer says the same on every connection, so nothing has to be opened to hear it.
        guard let hub = machine.helloAck else { return .waiting(.offline) }
        // A session daemon without a hub has no relay either.
        guard helloAcksByEndpoint[machine.endpoint]?.isSessionlessHub != false else { return .blocked(.unavailable) }
        if let reason = Self.outdated(hub, needs: .terminalViewRelay) { return .blocked(reason) }
        if !chatIsOnRelay, let child = routeBySession[key], let hello = helloAcksByEndpoint[child],
           let generation = connectionGenerations[child], hello.generation == generation,
           let sessionId = hello.sessionId, WireGuards.same(sessionId, key.sessionID),
           !hello.isSessionlessHub, hello.attachState == "attached", !Self.offersTerminal(hello.ack),
           let reason = hello.terminalUnavailable,
           Self.currentTerminalEvidence(hello, binding: attachedBinding(of: machine, sessionID: key.sessionID)) {
            return .blocked(TerminalReason(reason))
        }
        guard let relay = chatIsOnRelay ? machine.endpoint : pairedRelay(of: machine) else {
            return .blocked(!chatIsOnRelay && hasPermittedTailscaleDirectRoute(of: machine)
                ? .useTailscale : .needsEncryption)
        }
        guard machine.connectionPreference.permits(relay) else { return .blocked(.relayNotAllowed) }
        guard paneTransportPolicy.reason(for: relay, needs: .terminalView) == nil else { return .blocked(.needsEncryption) }

        let connection: RemiConnection, generation: UUID, socket: UUID
        let child: ComposerAttachment?, isUnreachable: Bool
        let routingAck: HubSupportAck
        if chatIsOnRelay {
            guard let current = connections[relay], let route = currentComposerRoute(relay, machine: machine) else {
                return .waiting(.offline)
            }
            routingAck = hub
            (connection, generation, socket) = (current, route.connection, route.controller.socket)
            (child, isUnreachable) = (route.attachments[key.sessionID], route.unreachable.contains(key.sessionID))
        } else {
            guard let link = terminalLinks[machine.id], isCurrent(link, of: machine, relay: relay) else {
                return .waiting(.relayUnreachable)
            }
            switch link.phase {
            case .connecting, .stopped: return .waiting(.relayUnreachable)
            case .refused(let reason): return .blocked(reason)
            case .admitted(let admitted, let hub):
                if let reason = Self.outdated(hub, needs: .terminalViewRelay) { return .blocked(reason) }
                routingAck = hub
                (connection, generation, socket) = (link.connection, link.id, admitted)
                (child, isUnreachable) = (link.children[key.sessionID], link.unreachable.contains(key.sessionID))
            }
        }
        guard let child else { return isUnreachable ? .blocked(.sessionUnreachable) : .waiting(.sessionUnreachable) }
        guard child.isAttached else { return .blocked(.sessionUnreachable) }
        let attached = attachedBinding(of: machine, sessionID: key.sessionID)
        if let attached {
            guard let own = child.binding, WireGuards.same(own.harness, attached.harness.rawValue),
                  let session = own.harnessSessionID, WireGuards.same(session, attached.harnessSessionId)
            else { return .waiting(.sessionUnreachable) }
        }
        if let reason = Self.terminalReason(of: child.ack, unavailable: child.terminalUnavailable) { return .blocked(reason) }
        guard let binding = attached else { return .waiting(.notStarted) }
        guard Self.offersTerminal(child.ack) else { return .waiting(.unavailable) }
        let optional = Self.terminalExtensions(child: child.ack, hub: routingAck)
        return .ready(TerminalRoute(id: .init(endpoint: relay, connection: generation, socket: socket, binding: binding,
                                              styled: optional.styled, history: optional.history, input: optional.input),
                                    connection: connection, admission: nil))
    }

    static func terminalExtensions(child: HubSupportAck, hub: HubSupportAck? = nil) -> (styled: Bool, history: Bool, input: Bool) {
        func supports(_ needs: [HubCapability]) -> Bool {
            HubSupport.check(child, needs: [.terminalView] + needs).isSupported
                && (hub.map { HubSupport.check($0, needs: [.terminalViewRelay] + needs).isSupported } ?? true)
        }
        return (
            supports([.terminalViewStyled]),
            supports([.terminalViewStyled, .terminalViewHistory]),
            supports([.terminalInput])
        )
    }

    /// The enrolled relay route of a computer whose chat runs elsewhere, under the same machine key.
    private func pairedRelay(of machine: MachineState) -> MachineEndpoint? {
        machine.routes.first { route in
            guard let pin = route.relayPin, !pendingRelayIDs.contains(route.id),
                  let key = try? RelayCrypto.unb64(pin.machinePublicKey) else { return false }
            return machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) } == key
        }
    }

    private static func outdated(_ ack: HubSupportAck, needs capability: HubCapability) -> TerminalReason? {
        guard case .unsupported(let reason, _, _) = HubSupport.check(ack, needs: [capability]) else { return nil }
        if reason == .protocolVersion, case .number(let theirs) = ack.protocolVersion,
           theirs > Double(ProtocolVersion.current) { return .appOutdated }
        return .machineOutdated
    }

    private func hasPermittedTailscaleDirectRoute(of machine: MachineState) -> Bool {
        guard !machine.isSecureProfile,
              machine.applicableConnectionPreferences.contains(.tailscaleOnly) else { return false }
        return machine.routes.contains { route in
            route.connectionLayer == .tailscale
                && !route.secure
                && machine.connectionPreference.permits(route)
                && paneTransportPolicy.reason(for: route, needs: .terminalView) == nil
        }
    }

    static func offersTerminal(_ ack: HubSupportAck) -> Bool { outdated(ack, needs: .terminalView) == nil }

    /// Why this session's own ack offers no terminal. Only what it says itself is named. Without a word it
    /// may still come: a session offers its terminal once its conversation has a name, a moment after that.
    private static func terminalReason(of ack: HubSupportAck, unavailable: TerminalUnavailable?) -> TerminalReason? {
        guard !offersTerminal(ack) else { return nil }
        if let unavailable { return TerminalReason(unavailable) }
        guard case .number(let version) = ack.protocolVersion else { return .sessionOutdated }
        return version == Double(ProtocolVersion.current) ? nil : outdated(ack, needs: .terminalView)
    }

    // MARK: The channel beside chat

    private func prepareTerminalRoute(_ key: MachineSessionKey) {
        guard let machine = machine(withIdentifier: key.machineID), machine.status == .connected, !machine.isSecureProfile else { return }
        if machine.endpoint.relayPin != nil {
            prepareComposer(machineID: machine.id, sessionID: key.sessionID)
            return
        }
        guard directPlainTerminalRoute(key, machine) == nil,
              let relay = pairedRelay(of: machine), machine.connectionPreference.permits(relay) else { return }
        if let link = terminalLinks[machine.id], isCurrent(link, of: machine, relay: relay), link.phase != .stopped {
            link.attach(key.sessionID)
        } else {
            startTerminalLink(machine, relay: relay)
        }
    }

    private func isCurrent(_ link: TerminalRelayLink, of machine: MachineState, relay: MachineEndpoint) -> Bool {
        link.lifetime == machine.pairingLifetime && link.relay == relay
    }

    /// One attempt a second at most. The connection itself waits longer after each failure.
    private func startTerminalLink(_ machine: MachineState, relay: MachineEndpoint) {
        let now = terminalClock(), machineID = machine.id
        guard now >= terminalLinkMayStartAt[machineID] ?? 0, let pin = relay.relayPin, let url = relay.webSocketURL,
              let key = brokerKey(relay), let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
              !suspendedRelayRooms.contains(room) else { return }
        stopTerminalLink(machineID)
        terminalLinkMayStartAt[machineID] = now + 1
        let link = TerminalRelayLink(
            relay: relay, lifetime: machine.pairingLifetime,
            configuration: .terminalPictures(over: pin, url: url, clientVersion: clientVersion, clientId: clientId,
                                             expectedMachineID: machine.durableMachineID),
            identity: identity,
            changed: { [weak self] in self?.terminalLinkChanged($0, machineID: machineID) },
            received: { [weak self] in self?.receiveTerminalView($1, on: $0.relay, connection: $0.id, machineID: machineID) })
        terminalLinks[machineID] = link
        #if DEBUG
        if ownedSuppressConnectionStart { return }
        let session = ownedTestSession
        #endif
        Task { [weak self] in
            #if DEBUG
            if let session { try? await link.connection.useOwnedTestSession(session) }
            #endif
            guard let self, self.terminalLinks[machineID] === link else { return }
            // The device has one channel to a computer. Whoever needs it next has it at once.
            let id = link.id
            let started = RelayChannelBroker.shared.adopt(key: key, id: id, connection: link.connection, givesWay: true,
                current: { [weak self] in await self?.terminalLinks[machineID]?.id == id }, resume: {})
            if started == nil { self.terminalLinks[machineID] = nil }
        }
    }

    private func currentObservedLinkAttachment(for key: MachineSessionKey) -> ObservedLinkAttachment? {
        guard let link = terminalLinks[key.machineID], link.phase != .stopped,
              let attachment = link.children[key.sessionID] else { return nil }
        return ObservedLinkAttachment(
            linkID: link.id, attachmentID: attachment.id, offersTerminal: Self.offersTerminal(attachment.ack))
    }

    private func terminalLinkChanged(_ link: TerminalRelayLink, machineID: String) {
        guard terminalLinks[machineID] === link else { return }
        if link.phase == .stopped { terminalLinks[machineID] = nil }
        for key in Array(terminalWatches.keys) where key.machineID == machineID {
            let current = link.phase == .stopped ? nil : link.children[key.sessionID]
            let previous = terminalWatches[key]?.observedLinkAttachment
            if let current {
                let isSameAttachment = previous?.linkID == link.id && previous?.attachmentID == current.id
                let offers = Self.offersTerminal(current.ack)
                terminalWatches[key]?.observedLinkAttachment = ObservedLinkAttachment(
                    linkID: link.id, attachmentID: current.id, offersTerminal: offers)
                if !isSameAttachment {
                    let hadTerminal = previous?.linkID == link.id ? previous?.offersTerminal : nil
                    noteTerminalCapabilityChange(
                        for: key, hadTerminal: hadTerminal, hasTerminal: offers,
                        unavailable: current.terminalUnavailable)
                }
            } else {
                terminalWatches[key]?.observedLinkAttachment = nil
            }
            advanceTerminal(key)
        }
    }

    func stopTerminalLink(_ machineID: String) {
        guard let link = terminalLinks.removeValue(forKey: machineID) else { return }
        link.closing?.cancel()
        if let key = brokerKey(link.relay) { RelayChannelBroker.shared.retire(key: key, id: link.id) }
        if let connection = link.connection { Task { await connection.stop() } }
    }

    private func closeUnusedTerminalLink(_ machineID: String) {
        guard let link = terminalLinks[machineID] else { return }
        link.closing?.cancel()
        link.closing = Task { [weak self, weak link] in
            do { try await Task.sleep(for: Self.terminalLinkLinger) } catch { return }
            guard let self, let link, self.terminalLinks[machineID] === link,
                  !self.terminalWatches.contains(where: { $0.key.machineID == machineID && !$0.value.viewers.isEmpty })
            else { return }
            self.stopTerminalLink(machineID)
        }
    }

    // MARK: Frames

    private func sendTerminal(_ actions: [TerminalViewController.Action], for key: MachineSessionKey) {
        guard !actions.isEmpty else { return }
        // Decided again for each frame: only the connection that the view was opened on may carry it.
        guard let watch = terminalWatches[key], case .ready(let route) = terminalRoute(key), route.id == watch.route else {
            endTerminalView(key, keepingPicture: true)
            return
        }
        let stamp = WireTimestamp.string()
        var frames: [String] = []
        for action in actions {
            let message: TerminalViewMessage = switch action {
            case .open(let id):
                .open(SessionTerminalOpen(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                          binding: route.id.binding))
            case .read(let id, let viewId, let after):
                .read(SessionTerminalRead(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                          viewId: viewId, afterRevision: after))
            case .readStyled(let id, let viewId, let after):
                .readStyled(SessionTerminalRead(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                                viewId: viewId, afterRevision: after))
            case .readHistory(let id, let viewId, let position):
                .readHistory(SessionTerminalReadHistory(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                                        viewId: viewId, position: position))
            case .close(let id, let viewId):
                .close(SessionTerminalClose(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                            viewId: viewId))
            }
            guard let frame = try? message.encodedFrame() else { return failTerminal(key, epoch: watch.epoch) }
            frames.append(frame)
        }
        if let paneFrameSender {
            for frame in frames { paneFrameSender(frame) }
            return
        }
        let policy = paneTransportPolicy, connection = route.connection, epoch = watch.epoch, prior = paneSendTails[key]
        paneSendTails[key] = Task { [weak self] in
            await prior?.value
            for frame in frames {
                guard !Task.isCancelled else { return }
                do { try await connection.sendEncodedFrame(frame, policy: policy) } catch {
                    if !Task.isCancelled { self?.failTerminal(key, epoch: epoch) }
                    return
                }
            }
        }
    }

    /// A frame did not go out, so its connection is failing. The next one starts with a new view.
    private func failTerminal(_ key: MachineSessionKey, epoch: UUID) {
        guard terminalWatches[key]?.epoch == epoch, var controller = terminalViews[key] else { return }
        controller.interrupt()
        setTerminalView(key, controller)
        terminalWatches[key]?.mayOpenAt = terminalClock() + 1
        forgetSettledTerminal(key)
        presentTerminal(key)
    }

    func receiveTerminalView(_ message: TerminalViewMessage, on endpoint: MachineEndpoint, connection: UUID, machineID: String) {
        guard let sessionID = message.sessionId else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        if terminalWatches[key] == nil, case .opened = message, case .ready(let route) = terminalRoute(key),
           route.id.endpoint == endpoint, route.id.connection == connection {
            // It took longer than the look it was for. Only its Close is left.
            terminalWatches[key] = TerminalWatch(route: route.id, admission: route.admission)
            terminalViews[key] = TerminalViewController(sessionId: sessionID)
        }
        // Only the connection that the view was opened on may answer for it.
        guard let watch = terminalWatches[key], let opened = watch.route, opened.endpoint == endpoint,
              opened.connection == connection, var controller = terminalViews[key] else { return }
        guard case .ready(let route) = terminalRoute(key), route.id == opened else {
            retireTerminalViews { $0 == key }
            return
        }
        let now = terminalClock()
        if case .inputResult(let res) = message {
            if let pending = terminalWatches[key]?.pendingInputRequests[res.requestId],
               WireGuards.same(pending.viewId, res.viewId) {
                terminalWatches[key]?.pendingInputRequests.removeValue(forKey: res.requestId)
                if case .open(let activeViewId, _) = controller.state,
                   WireGuards.same(activeViewId, res.viewId),
                   res.acceptedBytes == pending.byteCount {
                    setTerminalInputNotice(nil, for: key)
                    controller.schedulePromptRefresh(now: now, delay: opened.endpoint.relayPin == nil ? 0.15 : 0.35)
                    setTerminalView(key, controller)
                    syncTerminalInputState(key)
                    advanceTerminal(key)
                }
            }
            return
        }
        if case .refused(let ref) = message, ref.operation == .input {
            guard terminalWatches[key]?.pendingInputRequests.removeValue(forKey: ref.requestId) != nil else { return }
            switch ref.code {
            case .busy:
                setTerminalInputNotice("Terminal input is busy.", for: key)
            case .expired:
                endTerminalView(key, keepingPicture: true)
                advanceTerminal(key)
                setTerminalInputNotice("Terminal view expired.", for: key)
            case .bindingChanged:
                endTerminalView(key, keepingPicture: false)
                terminalWatches[key]?.issue = .conversationChanged
                if let endpoint = routeBySession[key] ?? machine(withIdentifier: key.machineID)?.endpoint {
                    requestSessions(from: endpoint)
                }
                presentTerminal(key)
                setTerminalInputNotice("Terminal input is unavailable.", for: key)
            case .malformed, .unavailable, .unsupportedScreen:
                setTerminalInputNotice("Terminal input is unavailable.", for: key)
            }
            return
        }
        let date = Date(), wasActive = controller.isActive
        let wasOpening = controller.state == .opening
        let actions = controller.handle(.message(message), now: now, date: date)
        setTerminalView(key, controller)
        if wasOpening, case .open = controller.state, terminalInputStates[key]?.notice != nil {
            setTerminalInputNotice(nil, for: key)
        }
        if controller.tookReadAnswer || controller.tookPageAnswer {
            terminalWatches[key]?.lastHostAnswer = now
        }
        if controller.tookReadAnswer, let screen = controller.screen {
            terminalWatches[key]?.picture = TerminalPicture(
                screen: screen, binding: opened.binding, answeredAt: now, date: date)
        }
        sendTerminal(actions, for: key)
        if wasActive, !controller.isActive { settleTerminalView(key, controller) }
        forgetSettledTerminal(key)
        followTerminalCloses()
        presentTerminal(key)
        // An answer frees the lane, and an opened view has its first read due.
        for next in terminalWatches.keys.sorted(by: { readIsDue($0) < readIsDue($1) })
        where next.machineID == machineID && terminalWatches[next]?.route?.connection == connection && terminalViews[next]?.isActive == true {
            advanceTerminal(next)
        }
    }
}
