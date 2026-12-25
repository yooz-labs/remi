import Foundation
import RemiPush

public struct SessionContextUsage: Codable, Sendable, Equatable {
    public let usedTokens: Int64
    public let windowTokens: Int64
    public let observedAt: Int64

    enum CodingKeys: String, CodingKey { case usedTokens, windowTokens, observedAt }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        usedTokens = try values.decode(Int64.self, forKey: .usedTokens)
        windowTokens = try values.decode(Int64.self, forKey: .windowTokens)
        observedAt = try values.decode(Int64.self, forKey: .observedAt)
        let safe: Int64 = 9_007_199_254_740_991
        guard (0...safe).contains(usedTokens), (1...safe).contains(windowTokens),
              (1...safe).contains(observedAt) else { throw WireFrameError.invalid("session action") }
    }

    public var date: Date { Date(timeIntervalSince1970: Double(observedAt) / 1000) }
}

public enum SessionActionKind: String, Sendable, Hashable {
    case compact, brief

    var requestType: String { self == .compact ? "compact_request" : "handoff_brief_request" }
    var capability: String { self == .compact ? "session_compaction" : "handoff_brief" }
}

struct SessionActionRequest: Encodable, Sendable {
    let type: String
    let id: String
    let timestamp: String
    let sessionId: String
}

public enum HandoffOmission: String, Sendable, CaseIterable {
    case directory, branch, gitStatus = "git_status", userMessages = "user_messages"
    case finalAnswer = "final_answer", historyTruncated = "history_truncated"

    public var label: String {
        switch self {
        case .directory: "Directory"
        case .branch: "Branch"
        case .gitStatus: "Changed entries"
        case .userMessages: "Recent user messages"
        case .finalAnswer: "Latest final answer"
        case .historyTruncated: "Some history could not be read"
        }
    }
}

public struct SessionActionResult: Sendable, Equatable {
    let kind: SessionActionKind
    let sessionID: String
    let requestID: String
    let outcome: String
    let code: String?
    let text: String?
    let omissions: [HandoffOmission]
    let terminalAdvisory: Bool

    public static func decode(_ data: Data) throws -> Self {
        guard let object = try WireJSON.parse(data, maxBytes: 128 * 1024, maxNodes: 64).objectValue else {
            throw WireFrameError.invalid("session action")
        }
        func string(_ name: String) -> String? {
            if case .string(let value) = object.value(for: name) { return value }
            return nil
        }
        guard let type = string("type"), let outcome = string("outcome"),
              let id = string("id"), let requestID = string("requestId"), let sessionID = string("sessionId"),
              [id, requestID, sessionID].allSatisfy({ !$0.isEmpty && $0.utf16.count <= 128 }),
              let timestamp = string("timestamp"), WireTimestamp.date(from: timestamp) != nil
        else { throw WireFrameError.invalid("session action") }
        let base = ["type", "outcome", "id", "requestId", "sessionId", "timestamp"]
        let code = string("code")
        switch type {
        case "handoff_brief_result":
            if outcome == "ready", object.hasExactly(base + ["brief", "omitted"]),
               let brief = string("brief"), brief.utf8.count <= 16_384, PushDisplayText.escape(brief) == brief,
               case .array(let codes) = object.value(for: "omitted"), codes.count <= HandoffOmission.allCases.count {
                let omissions = codes.compactMap { code -> HandoffOmission? in
                    if case .string(let value) = code { return HandoffOmission(rawValue: value) }
                    return nil
                }
                if Set(omissions).count == codes.count {
                    return Self(kind: .brief, sessionID: sessionID, requestID: requestID, outcome: outcome,
                                code: nil, text: brief, omissions: omissions, terminalAdvisory: false)
                }
            }
            if outcome == "refused", object.hasExactly(base + ["code"]),
               let code, ["not_attached", "unavailable", "busy", "stale_binding"].contains(code) {
                return Self(kind: .brief, sessionID: sessionID, requestID: requestID, outcome: outcome,
                            code: code, text: nil, omissions: [], terminalAdvisory: false)
            }
        case "compact_result":
            if ["completed", "refused", "failed", "not_confirmed"].contains(outcome) {
                let reason = string("reason") ?? ""
                let summary = string("summary")
                return Self(kind: .compact, sessionID: sessionID, requestID: requestID, outcome: outcome,
                            code: code, text: outcome == "completed" && (summary?.utf8.count ?? 0) <= 32_768 ? summary : nil,
                            omissions: [], terminalAdvisory: reason.contains("terminal; check") || reason.contains("check the terminal before"))
            }
        default: break
        }
        throw WireFrameError.invalid("session action")
    }
}
