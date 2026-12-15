import Foundation

/// Whether a delegated worker's Take over or Hand back control can be used (M2). The action is
/// what the control would ask for: `takeOver` while the parent drives the worker (`humanActive`
/// false), `handBack` while a person holds it.
public enum SubagentControlAvailability: Sendable, Equatable {
    /// Not a live delegated worker with a known latch: no control.
    case notDelegated
    case available(SubagentControlAction)
    /// A request is out; the control is disabled until its result, a lost route or the timeout.
    case pending(SubagentControlAction)
    /// Shown, disabled, with the reason: offline, relay, unsigned, not attached, or a daemon
    /// that did not list `subagent_board`.
    case readOnly(SubagentControlAction, reason: String)

    public var action: SubagentControlAction? {
        switch self {
        case .notDelegated: nil
        case .available(let action), .pending(let action), .readOnly(let action, _): action
        }
    }
}

/// The latest `subagent_attention` a parent session received (M2): an in-app indication only.
public struct SubagentAttentionMark: Sendable, Equatable {
    /// The worker that needs a look.
    public let workerSessionID: String
    /// Nil for a reason this app does not know.
    public let reason: SubagentAttentionReason?
    public let eventID: String
}

/// The short texts of the take-over control (M2), shared by every screen.
public enum SubagentControlCopy {
    public static let offline = "Reconnect to this machine to take over or hand back."
    public static let relay = "Take over works only on a direct connection to this machine."
    public static let olderDaemon = "Update remi on that machine to take over this worker."
    public static let unsigned = "Take over needs a signed connection to this machine."
    public static let notAttached = "Take over needs this worker's own connection."
    public static let refused = "The machine refused this request."
    public static let uncertain = "Could not confirm the change. Reading the worker's state again."
    public static let notSent = "The request was not sent. Check the connection and try again."
}

/// One take-over or hand-back request waiting for its result (M2). Only a result from the same
/// route, connection generation and authenticated socket settles it, and an applied result
/// changes the latch only while no newer state arrived since the send (`stateVersion`).
struct PendingSubagentControl: Sendable, Equatable {
    let requestID: String
    let key: MachineSessionKey
    let action: SubagentControlAction
    let endpoint: MachineEndpoint
    let generation: UUID
    let socket: UUID
    let stateVersion: Int
}

/// The `subagent_attention` event ids already shown, so a repeat is shown once. Bounded: the
/// oldest id is forgotten first.
struct SubagentAttentionEventLog: Sendable {
    static let limit = 256
    private var order: [String] = []
    private var seen: Set<String> = []

    /// Records `id`; false when it was already recorded.
    mutating func insert(_ id: String) -> Bool {
        guard seen.insert(id).inserted else { return false }
        order.append(id)
        if order.count > Self.limit {
            let dropped = order.removeFirst()
            seen.remove(dropped)
        }
        return true
    }

    var count: Int { order.count }
}
