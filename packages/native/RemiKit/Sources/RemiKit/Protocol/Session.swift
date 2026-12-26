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

/// A harness waits by itself for a usage reset (`ProfileLimitWait`); both times are Unix milliseconds.
public struct ProfileLimitWait: Codable, Sendable, Equatable {
    public let since: Double
    public let continuesAt: Double?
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
    /// Explicit remote chat mode (additive under `protocolVersion = 1`). Unknown wire strings
    /// decode to `nil` so callers fall back through `effectiveChatMode`.
    public var chatMode: SessionChatMode?
    /// The delegating parent of a live hub-delegated worker (M2, `subagent_board`). Sent by the
    /// worker's own daemon only while the delegation lasts and the parent is visible to this
    /// device; absent for an ordinary session, a hidden parent, an ended delegation and an older
    /// daemon.
    public var parentSessionId: String?
    /// The worker's `human_active` latch (M2): true while a person has taken it over. Present only
    /// while the session is a live delegated worker, so its presence alone marks a worker whose
    /// parent is hidden.
    public var humanActive: Bool?
    /// Configured model and optional effort reported by the session (ADR 0056). Nil when absent
    /// or unreadable.
    public var contextUsage: SessionContextUsage?
    public var controls: SessionControls?
    /// The harness's own wait for a usage reset (#1790); absent when the session does not wait.
    public var limitWait: ProfileLimitWait?

    enum CodingKeys: String, CodingKey {
        case sessionId, name, projectPath, status, lastActivity, source, lastMessage, harness
        case canAttach, chatAcceptance, wsPort, claudeSessionId, transcriptPath, canResume
        case machineId, harnessSessionId, profile, acceptsTypedChat, chatMode
        case parentSessionId, humanActive, controls, contextUsage, limitWait
    }

    public init(
        sessionId: String,
        name: String?,
        projectPath: String,
        status: String,
        lastActivity: String?,
        source: String,
        lastMessage: String?,
        harness: String?,
        canAttach: Bool?,
        chatAcceptance: Bool? = nil,
        wsPort: Int?,
        claudeSessionId: String?,
        transcriptPath: String?,
        canResume: Bool?,
        machineId: String?,
        harnessSessionId: String? = nil,
        profile: SessionProfileRef? = nil,
        acceptsTypedChat: Bool? = nil,
        chatMode: SessionChatMode? = nil,
        parentSessionId: String? = nil,
        humanActive: Bool? = nil,
        controls: SessionControls? = nil,
        contextUsage: SessionContextUsage? = nil,
        limitWait: ProfileLimitWait? = nil
    ) {
        self.sessionId = sessionId
        self.name = name
        self.projectPath = projectPath
        self.status = status
        self.lastActivity = lastActivity
        self.source = source
        self.lastMessage = lastMessage
        self.harness = harness
        self.canAttach = canAttach
        self.chatAcceptance = chatAcceptance
        self.wsPort = wsPort
        self.claudeSessionId = claudeSessionId
        self.transcriptPath = transcriptPath
        self.canResume = canResume
        self.machineId = machineId
        self.harnessSessionId = harnessSessionId
        self.profile = profile
        self.acceptsTypedChat = acceptsTypedChat
        self.chatMode = chatMode
        self.parentSessionId = parentSessionId
        self.humanActive = humanActive
        self.contextUsage = contextUsage
        self.controls = controls
        self.limitWait = limitWait
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try values.decode(String.self, forKey: .sessionId)
        name = try values.decodeIfPresent(String.self, forKey: .name)
        projectPath = try values.decode(String.self, forKey: .projectPath)
        status = try values.decode(String.self, forKey: .status)
        lastActivity = try values.decodeIfPresent(String.self, forKey: .lastActivity)
        source = try values.decode(String.self, forKey: .source)
        lastMessage = try values.decodeIfPresent(String.self, forKey: .lastMessage)
        harness = try values.decodeIfPresent(String.self, forKey: .harness)
        canAttach = try values.decodeIfPresent(Bool.self, forKey: .canAttach)
        chatAcceptance = try values.decodeIfPresent(Bool.self, forKey: .chatAcceptance)
        wsPort = try values.decodeIfPresent(Int.self, forKey: .wsPort)
        claudeSessionId = try values.decodeIfPresent(String.self, forKey: .claudeSessionId)
        transcriptPath = try values.decodeIfPresent(String.self, forKey: .transcriptPath)
        canResume = try values.decodeIfPresent(Bool.self, forKey: .canResume)
        machineId = try values.decodeIfPresent(String.self, forKey: .machineId)
        harnessSessionId = try values.decodeIfPresent(String.self, forKey: .harnessSessionId)
        profile = try values.decodeIfPresent(SessionProfileRef.self, forKey: .profile)
        acceptsTypedChat = try values.decodeIfPresent(Bool.self, forKey: .acceptsTypedChat)
        chatMode = try values.decodeIfPresent(String.self, forKey: .chatMode)
            .flatMap(SessionChatMode.init(rawValue:))
        parentSessionId = try values.decodeIfPresent(String.self, forKey: .parentSessionId)
        humanActive = try values.decodeIfPresent(Bool.self, forKey: .humanActive)
        // Malformed or unknown controls decode as nil ("not reported"), never failing the row.
        contextUsage = try? values.decodeIfPresent(SessionContextUsage.self, forKey: .contextUsage)
        controls = (try? values.decodeIfPresent(SessionControls.self, forKey: .controls)) ?? nil
        // An unreadable wait hides the sentence, never the session.
        limitWait = try? values.decodeIfPresent(ProfileLimitWait.self, forKey: .limitWait)
    }

    /// Whether this row is a live delegated worker (M2): either delegation field is present.
    public var isDelegatedWorker: Bool { parentSessionId != nil || humanActive != nil }

    /// The explicit wire chat mode when known, else the legacy fallback from harness and flag.
    public var effectiveChatMode: SessionChatMode {
        chatMode ?? SessionChatMode.legacy(harness: harness, acceptsTypedChat: acceptsTypedChat)
    }

    /// The daemon's writer flag, with the historical harness fallback for older daemons.
    public var acceptsChat: Bool {
        acceptsTypedChat ?? Self.legacyHarnessHasChatWriter(harness)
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
