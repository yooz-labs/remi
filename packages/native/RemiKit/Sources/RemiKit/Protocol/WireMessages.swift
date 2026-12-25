import Foundation

/// The complete `answer_result` outcome vocabulary in the shared protocol.
enum AnswerResultWireOutcome: String {
    case delivered, stale, uncertain, conflict, busy
    case staleBinding = "stale-binding"
    case sessionNotFound = "session-not-found"
}

/// Receipt of a semantic answer is distinct from its outcome (#1242, relay R3).
public struct AnswerResultMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let sessionId: String
    public let questionId: String
    public let outcome: String
}

/// Claude Code's own report that it submitted the prompt a `user_input` typed (#1818). Positive
/// only: its absence means unconfirmed, never refused. `messageId` is the `user_input`'s `id`.
public struct UserInputResultMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let messageId: String
    public let outcome: String

    /// The only outcome this app reads. Any other outcome value is reported by
    /// `RemiConnection` as unsupported, never as acceptance.
    static let accepted = "accepted"
}

public struct PingMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
}

public struct PongMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let pingId: String

    public init(id: String, timestamp: String, pingId: String) {
        type = "pong"
        self.id = id
        self.timestamp = timestamp
        self.pingId = pingId
    }
}

/// Client introduction sent immediately after the WebSocket opens.
public struct HelloMessage: Codable, Sendable, Equatable {
    public let type = "hello"
    public let id: String
    public let timestamp: String
    public let clientVersion: String
    public let clientId: String
    public let directory: String?
    public let resumeSessionId: String?
    public let lastReceivedIndex: Int?
    public let mode: String?
    public let deviceId: String?
    /// Optional pushed features this client understands (#1818). A daemon sends such a message only
    /// to a connection that listed its capability, so an older hub or daemon never gets one it cannot decode.
    public let clientCapabilities: [String]?

    public init(
        id: String,
        timestamp: String,
        clientVersion: String,
        clientId: String,
        directory: String? = nil,
        resumeSessionId: String? = nil,
        lastReceivedIndex: Int? = nil,
        mode: String? = nil,
        deviceId: String? = nil,
        clientCapabilities: [String]? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.clientVersion = clientVersion
        self.clientId = clientId
        self.directory = directory
        self.resumeSessionId = resumeSessionId
        self.lastReceivedIndex = lastReceivedIndex
        self.mode = mode
        self.deviceId = deviceId
        self.clientCapabilities = clientCapabilities
    }
}

/// Daemon introduction. Optional fields preserve compatibility with older daemons.
public struct HelloAckMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let serverVersion: String
    public let protocolVersion: Int?
    public let capabilities: [String]?
    public let sessionId: String?
    /// A standalone daemon can acknowledge without a session during startup, but names its harness.
    var isSessionlessHub: Bool { sessionId == nil && harness == nil }
    public let claudeSessionId: String?
    public let harness: String?
    public let harnessSessionId: String?
    public let harnesses: [String]?
    /// Whether the ack's session has a chat writer (#1881 P2), as on its session-list entry;
    /// absent on a session-less ack and from an older daemon.
    public let acceptsTypedChat: Bool?
    /// Explicit remote chat mode (additive under `protocolVersion = 1`). Unknown wire strings
    /// decode to `nil` so callers fall back through `effectiveChatMode`.
    public let chatMode: SessionChatMode?
    /// What this connection may send to the session through the composer (ADR 0053); nil when the
    /// ack does not say or this app cannot read it.
    public let composer: ComposerSupport?
    public let composerModelSelection: ComposerModelSelectionMode?
    /// Why the ack's session offers no `terminal_view`, where its daemon can say; nil when it offers it,
    /// when it gives no reason and when this app does not know the reason.
    public let terminalUnavailable: TerminalUnavailable?
    /// The ack's session's visible delegating parent and `human_active` latch (M2), as on its
    /// session-list entry; absent for an ordinary session, a session-less ack and an older daemon.
    public let parentSessionId: String?
    public let humanActive: Bool?
    public let transcriptPath: String?
    public let isResume: Bool?
    public let replayCount: Int?
    public let nextBulletId: Int?
    public let attachState: String?
    public let daemonVersion: String?
    public let machine: MachineDescriptor?
    /// The attached session's visible profile (#1749); absent for the default or a hidden one.
    /// It grants nothing: the capability comes from `capabilities` alone.
    public let profile: SessionProfileRef?
    /// Configured model and effort reported by the attached session (ADR 0056). Nil when absent,
    /// unreadable, or on a sessionless ack.
    public let contextUsage: SessionContextUsage?
    public let controls: SessionControls?

    /// The explicit wire chat mode when known, else the legacy fallback from harness and flag.
    public var effectiveChatMode: SessionChatMode {
        chatMode ?? SessionChatMode.legacy(harness: harness, acceptsTypedChat: acceptsTypedChat)
    }

    enum CodingKeys: String, CodingKey {
        case type, id, timestamp, serverVersion, protocolVersion, capabilities, sessionId
        case claudeSessionId, harness, harnessSessionId, harnesses, acceptsTypedChat, chatMode, composer
        case terminalUnavailable, composerModelSelection
        case parentSessionId, humanActive, transcriptPath, isResume, replayCount, nextBulletId
        case attachState, daemonVersion, machine, profile, controls, contextUsage
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(String.self, forKey: .type)
        id = try values.decode(String.self, forKey: .id)
        timestamp = try values.decode(String.self, forKey: .timestamp)
        serverVersion = try values.decode(String.self, forKey: .serverVersion)
        protocolVersion = try values.decodeIfPresent(Int.self, forKey: .protocolVersion)
        capabilities = try values.decodeIfPresent([String].self, forKey: .capabilities)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        claudeSessionId = try values.decodeIfPresent(String.self, forKey: .claudeSessionId)
        harness = try values.decodeIfPresent(String.self, forKey: .harness)
        harnessSessionId = try values.decodeIfPresent(String.self, forKey: .harnessSessionId)
        harnesses = try values.decodeIfPresent([String].self, forKey: .harnesses)
        acceptsTypedChat = try values.decodeIfPresent(Bool.self, forKey: .acceptsTypedChat)
        chatMode = try values.decodeIfPresent(String.self, forKey: .chatMode)
            .flatMap(SessionChatMode.init(rawValue:))
        composer = try? values.decodeIfPresent(ComposerSupport.self, forKey: .composer)
        composerModelSelection = (try? values.decodeIfPresent(String.self, forKey: .composerModelSelection))
            .flatMap(ComposerModelSelectionMode.init(rawValue:))
        terminalUnavailable = (try? values.decodeIfPresent(String.self, forKey: .terminalUnavailable))
            .flatMap(TerminalUnavailable.init(rawValue:))
        parentSessionId = try values.decodeIfPresent(String.self, forKey: .parentSessionId)
        humanActive = try values.decodeIfPresent(Bool.self, forKey: .humanActive)
        transcriptPath = try values.decodeIfPresent(String.self, forKey: .transcriptPath)
        isResume = try values.decodeIfPresent(Bool.self, forKey: .isResume)
        replayCount = try values.decodeIfPresent(Int.self, forKey: .replayCount)
        nextBulletId = try values.decodeIfPresent(Int.self, forKey: .nextBulletId)
        attachState = try values.decodeIfPresent(String.self, forKey: .attachState)
        daemonVersion = try values.decodeIfPresent(String.self, forKey: .daemonVersion)
        machine = try values.decodeIfPresent(MachineDescriptor.self, forKey: .machine)
        profile = try values.decodeIfPresent(SessionProfileRef.self, forKey: .profile)
        contextUsage = sessionId?.isEmpty == false
            ? try? values.decodeIfPresent(SessionContextUsage.self, forKey: .contextUsage) : nil
        let decodedControls = (try? values.decodeIfPresent(SessionControls.self, forKey: .controls)) ?? nil
        controls = (sessionId?.isEmpty == false) ? decodedControls : nil
    }
}

public struct AuthChallengeMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let challenge: String
    public let serverFingerprint: String
    public let serverPublicKey: String
    public let relayEphemeralKey: String?
    public let relayKexSignature: String?
    public let answerEncryptionKey: String?
}

public struct AuthResponseMessage: Codable, Sendable, Equatable {
    public let type = "auth_response"
    public let id: String
    public let timestamp: String
    public let clientPublicKey: String
    public let signature: String
    public let clientFingerprint: String
    public let relayEphemeralKey: String?
    public let relayKexSignature: String?
    public let pairingNonce: String?
    public let pairingLabel: String?

    public init(
        id: String,
        timestamp: String,
        clientPublicKey: String,
        signature: String,
        clientFingerprint: String,
        relayEphemeralKey: String? = nil,
        relayKexSignature: String? = nil,
        pairingNonce: String? = nil,
        pairingLabel: String? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.clientPublicKey = clientPublicKey
        self.signature = signature
        self.clientFingerprint = clientFingerprint
        self.relayEphemeralKey = relayEphemeralKey
        self.relayKexSignature = relayKexSignature
        self.pairingNonce = pairingNonce
        self.pairingLabel = pairingLabel
    }
}

public struct AuthResultMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let success: Bool
    public let error: String?
    public let serverSignature: String?
}

public struct AnswerSelection: Codable, Sendable, Equatable {
    public let questionIndex: Int
    public let optionIndices: [Int]
    public let text: String?

    public init(questionIndex: Int, optionIndices: [Int], text: String? = nil) {
        self.questionIndex = questionIndex
        self.optionIndices = optionIndices
        self.text = text
    }
}

public struct AnswerMessage: Codable, Sendable, Equatable {
    public let type = "answer"
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let questionId: String
    public let answer: String
    public let claudeSessionId: String?
    public let selections: [AnswerSelection]?
    public let cancel: Bool?
    public let message: String?

    public init(
        id: String,
        timestamp: String,
        sessionId: String,
        questionId: String,
        answer: String,
        claudeSessionId: String? = nil,
        selections: [AnswerSelection]? = nil,
        cancel: Bool? = nil,
        message: String? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
        self.questionId = questionId
        self.answer = answer
        self.claudeSessionId = claudeSessionId
        self.selections = selections
        self.cancel = cancel
        self.message = message
    }
}

public enum QuestionResolvedBy: String, Codable, Sendable, Equatable {
    case phone
    case lockscreen
    case terminal
    case harness
    case timeout
}

public struct QuestionResolvedMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let questionId: String
    public let reason: String
    public let resolvedBy: QuestionResolvedBy?

    enum CodingKeys: String, CodingKey {
        case type, id, timestamp, sessionId, questionId, reason, resolvedBy
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(String.self, forKey: .type)
        id = try values.decode(String.self, forKey: .id)
        timestamp = try values.decode(String.self, forKey: .timestamp)
        sessionId = try values.decode(String.self, forKey: .sessionId)
        questionId = try values.decode(String.self, forKey: .questionId)
        reason = try values.decode(String.self, forKey: .reason)
        resolvedBy = try values.decodeIfPresent(String.self, forKey: .resolvedBy)
            .flatMap(QuestionResolvedBy.init(rawValue:))
    }
}

public struct QuestionSnapshotMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let questionIds: [String]
}

public struct TranscriptUsage: Codable, Sendable, Equatable {
    public let inputTokens: Int?
    public let outputTokens: Int?

    enum CodingKeys: String, CodingKey {
        case inputTokens = "input_tokens"
        case outputTokens = "output_tokens"
    }
}

public struct TranscriptContentBlock: Codable, Sendable, Equatable {
    public let type: String
    public let text: String?
    public let toolUseId: String?
    public let toolName: String?
    public let toolInput: String?
    public let toolOutput: String?
    public let isError: Bool?
}

public struct StructuredBullet: Codable, Sendable, Equatable {
    public let bulletId: Int
    public let content: String
    public let type: String
    public let originalNumber: String?
    public let startLine: Int
    public let endLine: Int
    public let hasCodeBlock: Bool
    public let isTruncated: Bool?
    public let fullLength: Int?
}

public struct StructuredMessage: Codable, Sendable, Equatable {
    public let id: String
    public let sessionId: String
    public let sender: String
    public let content: String
    public let createdAt: String
    public let state: String
    public let stateChangedAt: String
    public let editedAt: String?
    public let isEditing: Bool
    public let tool: String?
    public let bullets: [StructuredBullet]
    public let firstBulletId: Int?
    public let lastBulletId: Int?
}

public struct TranscriptContentMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let entryUuid: String
    public let role: String
    public let content: String
    public let tools: [String]?
    public let model: String?
    public let hadThinking: Bool?
    public let usage: TranscriptUsage?
    public let message: StructuredMessage
    public let isUpdate: Bool
    public let contentBlocks: [TranscriptContentBlock]?
    /// Who submitted a `user` entry (M2): `agent` for input the delegating parent sent through the
    /// worker's inbox, `human` for a person's; absent (unknown or historical) renders as before.
    /// Only a connection that listed `subagent_board` receives it.
    public let sender: String?

    /// A `user` entry the delegating parent agent sent (M2).
    public var isFromDelegatingAgent: Bool { role == "user" && sender == "agent" }
}

public struct TranscriptLoadRequestMessage: Codable, Sendable, Equatable {
    public let type = "transcript_load_request"
    public let id: String
    public let timestamp: String
    public let sessionId: String

    public init(id: String, timestamp: String, sessionId: String) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
    }
}

public struct TranscriptLoadCompleteMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let messageCount: Int
    public let requestId: String
}

public struct SessionViewMeta: Decodable, Sendable, Equatable, Identifiable {
    public var id: String { agentId }
    public let agentId: String
    public let agentType: String
    public let active: Bool

    public init(agentId: String, agentType: String, active: Bool) {
        self.agentId = agentId
        self.agentType = agentType
        self.active = active
    }
}

public struct SessionViewsMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let subagents: [SessionViewMeta]
}

public struct SessionListRequestMessage: Codable, Sendable, Equatable {
    public let type = "session_list_request"
    public let id: String
    public let timestamp: String
    public let includeExternal: Bool?

    public init(id: String, timestamp: String, includeExternal: Bool? = nil) {
        self.id = id
        self.timestamp = timestamp
        self.includeExternal = includeExternal
    }
}

public struct CreateSessionRequestMessage: Codable, Sendable, Equatable {
    public let type = "create_session_request"
    public let id: String
    public let timestamp: String
    public let directory: String?
    public let harness: String?
    public let args: [String]?
    public let workspace: WorkspaceRequest?
    /// An explicit profile choice (#1749); sent only to a route that lists `session_profiles`.
    /// Absent on a legacy create, so an older daemon sees the frame it always did.
    public let profile: String?
    /// Explicit model and effort choices (ADR 0056); sent only to a route that lists `session_controls`.
    public let model: String?
    public let effort: String?

    public init(
        id: String,
        timestamp: String,
        directory: String? = nil,
        harness: String? = nil,
        args: [String]? = nil,
        workspace: WorkspaceRequest? = nil,
        profile: String? = nil,
        model: String? = nil,
        effort: String? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.directory = directory
        self.harness = harness
        self.args = args
        self.workspace = workspace
        self.profile = profile
        self.model = model
        self.effort = effort
    }
}

public struct ResumeSessionRequestMessage: Codable, Sendable, Equatable {
    public let type = "resume_session_request"
    public let id: String
    public let timestamp: String
    public let sessionId: String

    public init(id: String, timestamp: String, sessionId: String) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
    }
}

public struct WorkspaceRequest: Codable, Sendable, Equatable {
    public let repository: String
    public let worktree: WorktreeRequest?

    public init(repository: String, worktree: WorktreeRequest? = nil) {
        self.repository = repository
        self.worktree = worktree
    }
}

public struct WorktreeRequest: Codable, Sendable, Equatable {
    public let branch: String
    public let base: String?

    public init(branch: String, base: String? = nil) {
        self.branch = branch
        self.base = base
    }
}

public struct RecentRepositoriesRequestMessage: Codable, Sendable, Equatable {
    public let type = "recent_repositories_request"
    public let id: String
    public let timestamp: String
    public let limit: Int?

    public init(id: String, timestamp: String, limit: Int? = nil) {
        self.id = id
        self.timestamp = timestamp
        self.limit = limit
    }
}

public struct RecentRepository: Decodable, Sendable, Equatable, Identifiable {
    public var id: String { repository }
    public let repository: String
    public let name: String
    public let lastUsedAt: String

    public init(repository: String, name: String, lastUsedAt: String) {
        self.repository = repository
        self.name = name
        self.lastUsedAt = lastUsedAt
    }
}

public struct RecentRepositoriesResponseMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let repositories: [RecentRepository]
}

public struct CreateSessionResponseMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let success: Bool
    public let requestId: String
    public let sessionId: String?
    public let port: Int?
    public let error: String?
    /// Wire refusal code (for example `CHOICE_UNAVAILABLE`, ADR 0056).
    public let code: String?
    public let errorCode: String?
    public let notice: String?
    /// The created session's visible profile (#1749).
    public let profile: SessionProfileRef?
}

public struct ResumeSessionResponseMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let success: Bool
    public let requestId: String
    public let sessionId: String?
    public let port: Int?
    public let error: String?
    /// Wire refusal code (for example `CHOICE_UNAVAILABLE`, ADR 0056).
    public let code: String?
    public let errorCode: String?
}

public struct KillSessionRequestMessage: Codable, Sendable, Equatable {
    public let type = "kill_session_request"
    public let id: String
    public let timestamp: String
    public let sessionId: String

    public init(id: String, timestamp: String, sessionId: String) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
    }
}

/// A processed detach (`detach_session_ack`). The daemon sends a successful one to the requester
/// and to every other client attached to the session (M2, RV-M2-r2 #4); the socket stays open, so a
/// successful one for this socket's attached session ends that attachment.
public struct DetachSessionAckMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let success: Bool
    public let error: String?
}

public struct KillSessionResponseMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let success: Bool
    public let error: String?
    public let requestId: String
}

public struct UserInputMessage: Codable, Sendable, Equatable {
    public let type = "user_input"
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let content: String
    public let raw: Bool?
    public let claudeSessionId: String?

    public init(
        id: String,
        timestamp: String,
        sessionId: String,
        content: String,
        raw: Bool? = nil,
        claudeSessionId: String? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.sessionId = sessionId
        self.content = content
        self.raw = raw
        self.claudeSessionId = claudeSessionId
    }
}

public enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let decoded = try? value.decode(Bool.self) { self = .bool(decoded) }
        else if let decoded = try? value.decode(Double.self) { self = .number(decoded) }
        else if let decoded = try? value.decode(String.self) { self = .string(decoded) }
        else if let decoded = try? value.decode([String: JSONValue].self) { self = .object(decoded) }
        else { self = .array(try value.decode([JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .string(let string): try value.encode(string)
        case .number(let number): try value.encode(number)
        case .bool(let bool): try value.encode(bool)
        case .object(let object): try value.encode(object)
        case .array(let array): try value.encode(array)
        case .null: try value.encodeNil()
        }
    }
}

public struct ErrorMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let code: String
    public let message: String
    public let details: [String: JSONValue]?
}

public struct SessionWireState: Decodable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let startedAt: String
    public let status: String
    public let isActive: Bool
    /// When the session ended (`Session.endedAt`, optional on the wire); M2 ends its attachment.
    public let endedAt: String?
}

public struct SessionUpdateMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let session: SessionWireState
}

/// Atomic conversation rotation pushed when a session switches to a new conversation (#438).
public struct SessionRotatedMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let oldClaudeSessionId: String?
    public let newClaudeSessionId: String
    public let reason: String
}

/// Ephemeral daemon activity, also sent immediately after Hello (#754).
/// Only activity is consumed; discovery still owns membership and harness identity.
public struct RemiStatusMessage: Decodable, Sendable, Equatable {
    public struct Snapshot: Decodable, Sendable, Equatable {
        public let sessionStatus: String
    }
    public let type: String
    public let id: String
    public let timestamp: String
    public let sessionId: String
    public let status: Snapshot
}
