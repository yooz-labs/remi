import Foundation

/// The relay channel that brings terminal pictures of one computer while its chat runs on a plain
/// direct connection.
///
/// It is not one of the store's routes: no session is assigned to it, it never becomes the computer's
/// active connection, and its `RemiConnection` sends nothing but its Hello, the pictures' requests and
/// the pongs that they need. The session sees one more attached reader, which never sends a message, an
/// answer or a number of a chat sequence, so chat keeps its one owner.
@MainActor
final class TerminalRelayLink {
    enum Phase: Equatable {
        case connecting
        case admitted(socket: UUID, hub: HubSupportAck)
        /// It ended by itself and does not try again before the person does.
        case refused(TerminalReason)
        /// Someone else needed the device's one channel, or the app stopped it.
        case stopped
    }

    let id = UUID()
    let lifetime: UUID
    let relay: MachineEndpoint
    private(set) var phase = Phase.connecting
    /// What each session's own ack on this channel says; the hub could not reach the ones in `unreachable`.
    private(set) var children: [String: ComposerAttachment] = [:]
    private(set) var unreachable: Set<String> = []
    private var requested: Set<String> = []
    private(set) var connection: RemiConnection!
    var closing: Task<Void, Never>?

    private let changed: @MainActor (TerminalRelayLink) -> Void
    private let received: @MainActor (TerminalRelayLink, TerminalViewMessage) -> Void

    init(relay: MachineEndpoint, lifetime: UUID, configuration: RemiConnectionConfiguration, identity: ClientIdentity,
         changed: @escaping @MainActor (TerminalRelayLink) -> Void,
         received: @escaping @MainActor (TerminalRelayLink, TerminalViewMessage) -> Void) {
        self.relay = relay
        self.lifetime = lifetime
        self.changed = changed
        self.received = received
        connection = RemiConnection(configuration: configuration, identity: identity, stateHandler: { [weak self] state in
            // One serial queue for both, as in the store, so that an old close never ends a newer channel.
            DispatchQueue.main.async { self?.deliver(state) }
        }, eventHandler: { [weak self] event in
            DispatchQueue.main.async { self?.deliver(event) }
        })
    }

    func deliver(_ state: RemiConnectionState) {
        receive(state)
        changed(self)
    }

    func deliver(_ event: RemiInboundEvent) {
        if case .terminalView(let message) = event { received(self, message) }
        else if receive(event) { changed(self) }
    }

    private func receive(_ state: RemiConnectionState) {
        switch state {
        case .connected: return
        case .connecting, .authenticating, .retrying, .reachabilityFailed: phase = .connecting
        case .awaitingLocalApproval, .awaitingRelayConfirmation: phase = .refused(.approval)
        case .rejected: phase = .refused(.relayUnreachable)
        case .stopped: if case .refused = phase {} else { phase = .stopped }
        }
        children.removeAll()
        requested.removeAll()
        unreachable.removeAll()
    }

    private func receive(_ event: RemiInboundEvent) -> Bool {
        switch event {
        case .composerAdmission(let socket, let hub?, _):
            phase = .admitted(socket: socket, hub: hub)
        case .composerAttachment(let sessionID, let attachment, let socket):
            guard case .admitted(socket, _) = phase else { return false }
            children[sessionID] = attachment
            requested.remove(sessionID)
            if attachment == nil { unreachable.insert(sessionID) } else { unreachable.remove(sessionID) }
        default: return false
        }
        return true
    }

    /// Asks for the session's own ack, once. The Hello names the session and opts into nothing.
    func attach(_ sessionID: String) {
        guard case .admitted(let socket, _) = phase, children[sessionID] == nil, !unreachable.contains(sessionID),
              requested.insert(sessionID).inserted, let connection else { return }
        Task { [weak self] in
            guard await !connection.attachRelayComposer(sessionID: sessionID, socket: socket),
                  let self, case .admitted(socket, _) = self.phase else { return }
            self.requested.remove(sessionID)
            self.unreachable.insert(sessionID)
        }
    }

    /// The person asks once more for a session that the hub could not reach.
    func forgetUnreachable(_ sessionID: String) { unreachable.remove(sessionID) }
}
