import Foundation

/// The Board's delegated-worker wire (M2, capability `subagent_board`): the Swift counterpart of
/// `SubagentSessionStateMessage`, `SubagentControlRequestMessage`, `SubagentControlResultMessage`
/// and `SubagentAttentionMessage` in `packages/shared/src/protocol.ts`. A daemon sends the pushed
/// messages and the attributed transcript rows only to a connection that listed `subagent_board`
/// in `hello.clientCapabilities`.
public enum SubagentBoard {
    /// The capability name, both the client opt-in and the daemon's `hello_ack` listing.
    public static let capability = HubCapability.subagentBoard.rawValue
}

/// A delegated worker's Board state, pushed by the worker's own daemon when its delegation binds,
/// when its `human_active` latch changes, and when its delegation ends. Both fields absent means
/// the session is no longer a delegated worker.
public struct SubagentSessionStateMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let parentSessionId: String?
    public let humanActive: Bool?

    /// Both fields absent: the delegation ended, and a client clears what it showed.
    public var clearsDelegation: Bool { parentSessionId == nil && humanActive == nil }
}

/// What `subagent_control_request` asks of a delegated worker.
public enum SubagentControlAction: String, Codable, Sendable, Equatable {
    case takeOver = "take_over"
    case handBack = "hand_back"
}

/// Take over a delegated worker or hand it back. Honored only from an owner-authorized device on a
/// signed direct connection attached to that live worker; anything else is refused. The `ack`
/// receipt settles nothing: only `subagent_control_result` does.
public struct SubagentControlRequestMessage: Codable, Sendable, Equatable {
    public let type = "subagent_control_request"
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let action: SubagentControlAction

    public init(id: String, timestamp: String, sessionId: String, action: SubagentControlAction) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
        self.action = action
    }

    private enum CodingKeys: String, CodingKey { case type, id, timestamp, sessionId, action }
}

/// The outcome vocabulary of `subagent_control_result`.
public enum SubagentControlOutcome: String, Sendable, Equatable {
    case applied, refused, uncertain
}

/// The outcome of one `subagent_control_request`, sent only to the connection that asked.
/// `uncertain` means the effect may or may not have happened: the app reads the state again and
/// never retries on its own.
public struct SubagentControlResultMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let requestId: String
    /// Raw wire text; read it through `knownOutcome`.
    public let outcome: String
    /// The latch after an applied action.
    public let humanActive: Bool?

    /// The outcome, with anything this app does not know read as `uncertain`, so an unknown value
    /// is never taken for success and never triggers a retry.
    public var knownOutcome: SubagentControlOutcome {
        SubagentControlOutcome(rawValue: outcome) ?? .uncertain
    }
}

/// Why a parent's worker needs a look.
public enum SubagentAttentionReason: String, Sendable, Equatable {
    case completed, permission
}

/// One of a parent's delegated workers needs a look: it finished a turn, or it asks a permission,
/// which is answered on the worker itself. An in-app indication only, never a push, chat or
/// answer. `eventId` is stable, so a repeat is shown once.
public struct SubagentAttentionMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let parentSessionId: String
    public let sessionId: String
    public let eventId: String
    /// Raw wire text; read it through `knownReason` (nil for a reason this app does not know).
    public let reason: String

    public var knownReason: SubagentAttentionReason? { SubagentAttentionReason(rawValue: reason) }
}
