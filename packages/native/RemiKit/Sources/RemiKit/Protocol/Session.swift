import Foundation

public struct RemiNavigationDestination: Codable, Sendable, Hashable {
    public let machineID: String
    public let sessionID: String
    public let questionID: String?
    public let agentID: String?

    public init(machineID: String, sessionID: String, questionID: String? = nil, agentID: String? = nil) {
        self.machineID = machineID
        self.sessionID = sessionID
        self.questionID = questionID
        self.agentID = agentID
    }
}

/// A session a machine can show (`DiscoverableSession` in `packages/shared/src/types.ts`).
public struct DiscoverableSession: Codable, Sendable, Equatable, Identifiable {
    public var id: String { sessionId }

    public let sessionId: String
    /// Absent for a session found from a transcript on disk (`source: "transcript"`).
    public let name: String?
    public let projectPath: String
    public let status: String
    public let lastActivity: String?
    public let source: String
    public let lastMessage: String?
    public let harness: String?
    public let canAttach: Bool?
    /// This relay census verified chat acceptance on the session's current child connection.
    public var chatAcceptance: Bool?
    public let wsPort: Int?
    public let claudeSessionId: String?
    public let transcriptPath: String?
    public let canResume: Bool?
    public let machineId: String?
    /// The harness's own id for the session (#1179); equals `claudeSessionId` for Claude, omitted while unknown.
    public var harnessSessionId: String?
    /// The session's visible configured profile (#1749); absent for the default, a hidden one, or
    /// a daemon without `session_profiles`.
    public var profile: SessionProfileRef?
    /// Whether the session has a chat writer (#1881 P2): typed chat or a structured writer. A
    /// static property of the session; `false` (an `agy` PTY session) means remote chat is refused
    /// for its lifetime. Absent from an older daemon; read it through `acceptsChat`.
    public var acceptsTypedChat: Bool?
    /// The delegating parent of a live hub-delegated worker (M2, `subagent_board`). Sent by the
    /// worker's own daemon only while the delegation lasts and the parent is visible to this
    /// device; absent for an ordinary session, a hidden parent, an ended delegation and an older
    /// daemon.
    public var parentSessionId: String?
    /// The worker's `human_active` latch (M2): true while a person has taken it over. Present only
    /// while the session is a live delegated worker, so its presence alone marks a worker whose
    /// parent is hidden.
    public var humanActive: Bool?

    /// Whether this row is a live delegated worker (M2): either delegation field is present.
    public var isDelegatedWorker: Bool { parentSessionId != nil || humanActive != nil }

    /// The daemon's writer flag, with the historical harness fallback for older daemons.
    public var acceptsChat: Bool {
        acceptsTypedChat ?? Self.legacyHarnessHasChatWriter(harness)
    }

    /// Compatibility check for legacy typed chat. Codex readiness requires a verified structured attachment.
    public static func supportsNativeChat(harness: String?, hasWriter: Bool = true) -> Bool {
        hasWriter && harness?.lowercased() != "codex"
    }

    /// The fallback for a daemon that omits `acceptsTypedChat`.
    public static func legacyHarnessHasChatWriter(_ harness: String?) -> Bool {
        switch harness?.lowercased() {
        case nil, "claude", "codex": true
        default: false
        }
    }
}

/// `{ "type": "session_list_response", ... }`: the sessions a machine has.
public struct SessionListResponse: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessions: [DiscoverableSession]
    public let requestId: String
    /// The ports of the machine's session daemons (#542); a machine object replaces this (#1234).
    public let daemonPorts: [Int]?
    public let machine: MachineDescriptor?
}
