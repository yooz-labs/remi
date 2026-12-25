import Foundation
import RemiPush

// Model and effort choices and reported session controls (ADR 0056), capability `session_controls`.
// Swift counterpart of `packages/shared/src/session-controls.ts` and `packages/web/src/lib/session-choices.ts`.

public enum SessionControlsWire {
    public static let modelsMax = 64
    public static let effortsMax = 16
    public static let textMax = 128
    /// Matches `parseStrictJson(data, 1024 * 1024, 32768)` in `packages/shared/src/protocol.ts`.
    public static let choicesFrameMaxBytes = 1024 * 1024
    public static let choicesFrameMaxNodes = 32_768

    /// Matches `isSessionChoiceText` in `packages/shared/src/session-controls.ts`:
    /// non-empty, <= 128 UTF-16 code units, trimmed, no Cc/Cf/Cs/Zl/Zp scalars.
    public static func isText(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf16.count <= textMax else { return false }
        guard value.first?.isWhitespace != true, value.last?.isWhitespace != true else { return false }
        return !value.unicodeScalars.contains(where: isUnsafeScalar)
    }

    public static func isEffort(_ value: String) -> Bool {
        isText(value) && !value.hasPrefix("-")
    }

    public static func isProfileID(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard let first = bytes.first, bytes.count <= 32 else { return false }
        guard (0x61...0x7A).contains(first) || (0x30...0x39).contains(first) else { return false }
        return bytes.allSatisfy {
            (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D
        }
    }

    private static func isUnsafeScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .control, .format, .surrogate, .lineSeparator, .paragraphSeparator: true
        default: false
        }
    }
}

/// Configured model and optional effort reported by a session (`SessionControls` in `session-controls.ts`).
public struct SessionControls: Codable, Sendable, Equatable {
    public struct Model: Codable, Sendable, Equatable {
        public let id: String
        public let label: String?

        public init(id: String, label: String? = nil) {
            self.id = id
            self.label = label
        }

        enum CodingKeys: String, CodingKey { case id, label }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            let id = try values.decode(String.self, forKey: .id)
            guard SessionControlsWire.isText(id) else {
                throw DecodingError.dataCorruptedError(forKey: .id, in: values, debugDescription: "Invalid model id")
            }
            let label: String?
            if values.contains(.label) {
                let raw = try values.decode(String.self, forKey: .label)
                guard SessionControlsWire.isText(raw) else {
                    throw DecodingError.dataCorruptedError(forKey: .label, in: values, debugDescription: "Invalid model label")
                }
                label = raw
            } else {
                label = nil
            }
            self.id = id
            self.label = label
        }
    }

    public let model: Model
    public let effort: String?

    public init(model: Model, effort: String? = nil) {
        self.model = model
        self.effort = effort
    }

    enum CodingKeys: String, CodingKey { case model, effort }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        model = try values.decode(Model.self, forKey: .model)
        if values.contains(.effort) {
            let raw = try values.decode(String.self, forKey: .effort)
            guard SessionControlsWire.isEffort(raw) else {
                throw DecodingError.dataCorruptedError(forKey: .effort, in: values, debugDescription: "Invalid effort")
            }
            effort = raw
        } else {
            effort = nil
        }
    }
}

/// One model option returned by `session_choices_response` (`SessionModelChoice` in `session-controls.ts`).
public struct SessionModelChoice: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let efforts: [String]
    public let defaultEffort: String?
    public let isDefault: Bool

    public init(
        id: String,
        label: String,
        efforts: [String],
        defaultEffort: String?,
        isDefault: Bool
    ) {
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
    }

    enum CodingKeys: String, CodingKey { case id, label, efforts, defaultEffort, isDefault }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let id = try values.decode(String.self, forKey: .id)
        let label = try values.decode(String.self, forKey: .label)
        let isDefault = try values.decode(Bool.self, forKey: .isDefault)
        let efforts = try values.decode([String].self, forKey: .efforts)
        guard SessionControlsWire.isText(id),
              SessionControlsWire.isText(label),
              efforts.count <= SessionControlsWire.effortsMax,
              efforts.allSatisfy(SessionControlsWire.isEffort),
              Set(efforts).count == efforts.count
        else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Invalid model choice")
            )
        }
        guard values.contains(.defaultEffort) else {
            throw DecodingError.keyNotFound(
                CodingKeys.defaultEffort,
                .init(codingPath: decoder.codingPath, debugDescription: "Missing defaultEffort")
            )
        }
        let defaultEffort: String?
        if try values.decodeNil(forKey: .defaultEffort) {
            defaultEffort = nil
        } else {
            let raw = try values.decode(String.self, forKey: .defaultEffort)
            guard SessionControlsWire.isText(raw), efforts.contains(raw) else {
                throw DecodingError.dataCorruptedError(
                    forKey: .defaultEffort, in: values, debugDescription: "Invalid defaultEffort"
                )
            }
            defaultEffort = raw
        }
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(label, forKey: .label)
        try values.encode(efforts, forKey: .efforts)
        try values.encode(defaultEffort, forKey: .defaultEffort)
        try values.encode(isDefault, forKey: .isDefault)
    }

    static func decode(from json: WireJSON) -> SessionModelChoice? {
        guard let object = json.objectValue,
              case .string(let id)? = object.value(for: "id"),
              case .string(let label)? = object.value(for: "label"),
              case .bool(let isDefault)? = object.value(for: "isDefault"),
              case .array(let rawEfforts)? = object.value(for: "efforts"),
              let rawDefaultEffort = object.value(for: "defaultEffort")
        else { return nil }
        guard SessionControlsWire.isText(id),
              SessionControlsWire.isText(label),
              rawEfforts.count <= SessionControlsWire.effortsMax
        else { return nil }
        var efforts: [String] = []
        var seenEfforts: Set<String> = []
        efforts.reserveCapacity(rawEfforts.count)
        for item in rawEfforts {
            guard case .string(let effort) = item,
                  SessionControlsWire.isEffort(effort),
                  seenEfforts.insert(effort).inserted
            else { return nil }
            efforts.append(effort)
        }
        let defaultEffort: String?
        switch rawDefaultEffort {
        case .null:
            defaultEffort = nil
        case .string(let value) where SessionControlsWire.isText(value) && seenEfforts.contains(value):
            defaultEffort = value
        default:
            return nil
        }
        return SessionModelChoice(
            id: id,
            label: label,
            efforts: efforts,
            defaultEffort: defaultEffort,
            isDefault: isDefault
        )
    }
}

public enum SessionChoicesStatus: String, Codable, Sendable, Equatable {
    case listed
    case notOffered = "not_offered"
    case unavailable
    case signedOut = "signed_out"
}

/// `{ "type": "session_choices_request" }` (ADR 0056).
public struct SessionChoicesRequestMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let profileId: String
    public let harness: String

    public init(id: String, timestamp: String, profileId: String, harness: String) {
        self.type = "session_choices_request"
        self.id = id
        self.timestamp = timestamp
        self.profileId = profileId
        self.harness = harness
    }

    enum CodingKeys: String, CodingKey { case type, id, timestamp, profileId, harness }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let type = try values.decode(String.self, forKey: .type)
        let id = try values.decode(String.self, forKey: .id)
        let timestamp = try values.decode(String.self, forKey: .timestamp)
        let profileId = try values.decode(String.self, forKey: .profileId)
        let harness = try values.decode(String.self, forKey: .harness)
        guard type == "session_choices_request",
              SessionControlsWire.isText(id),
              SessionControlsWire.isProfileID(profileId),
              WireGuards.isHarnessName(harness)
        else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Invalid session_choices_request")
            )
        }
        self.type = type
        self.id = id
        self.timestamp = timestamp
        self.profileId = profileId
        self.harness = harness
    }
}

/// `{ "type": "session_choices_response" }` (ADR 0056).
public struct SessionChoicesResponseMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let profileId: String
    public let harness: String
    public let status: SessionChoicesStatus
    public let models: [SessionModelChoice]
    public let observedAt: String

    public init(
        id: String,
        timestamp: String,
        requestId: String,
        profileId: String,
        harness: String,
        status: SessionChoicesStatus,
        models: [SessionModelChoice],
        observedAt: String
    ) {
        self.type = "session_choices_response"
        self.id = id
        self.timestamp = timestamp
        self.requestId = requestId
        self.profileId = profileId
        self.harness = harness
        self.status = status
        self.models = models
        self.observedAt = observedAt
    }

    /// Strict wire decoder matching `packages/shared/src/protocol.ts`. Returns nil for any
    /// malformed or unknown shape so a connection never closes on an unrecognized frame.
    public static func decode(from data: Data) -> SessionChoicesResponseMessage? {
        guard let json = try? WireJSON.parse(
                  data,
                  maxBytes: SessionControlsWire.choicesFrameMaxBytes,
                  maxNodes: SessionControlsWire.choicesFrameMaxNodes
              ),
              let object = json.objectValue,
              case .string(let type)? = object.value(for: "type"),
              type == "session_choices_response",
              case .string(let id)? = object.value(for: "id"),
              case .string(let timestamp)? = object.value(for: "timestamp"),
              case .string(let requestId)? = object.value(for: "requestId"),
              case .string(let profileId)? = object.value(for: "profileId"),
              case .string(let harness)? = object.value(for: "harness"),
              case .string(let rawStatus)? = object.value(for: "status"),
              case .string(let observedAt)? = object.value(for: "observedAt"),
              case .array(let rawModels)? = object.value(for: "models"),
              SessionControlsWire.isText(id),
              SessionControlsWire.isText(requestId),
              SessionControlsWire.isProfileID(profileId),
              WireGuards.isHarnessName(harness),
              let status = SessionChoicesStatus(rawValue: rawStatus),
              rawModels.count <= SessionControlsWire.modelsMax
        else { return nil }
        var models: [SessionModelChoice] = []
        var seenIDs: Set<String> = []
        models.reserveCapacity(rawModels.count)
        for item in rawModels {
            guard let model = SessionModelChoice.decode(from: item),
                  seenIDs.insert(model.id).inserted
            else { return nil }
            models.append(model)
        }
        guard status == .listed || models.isEmpty else { return nil }
        return SessionChoicesResponseMessage(
            id: id,
            timestamp: timestamp,
            requestId: requestId,
            profileId: profileId,
            harness: harness,
            status: status,
            models: models,
            observedAt: observedAt
        )
    }

    /// Extracts `requestId` from an unreadable `session_choices_response` so the waiting request
    /// settles as unavailable instead of timing out, without closing the socket.
    public static func unreadableRequestID(from data: Data) -> String? {
        guard let json = try? WireJSON.parse(
                  data,
                  maxBytes: SessionControlsWire.choicesFrameMaxBytes,
                  maxNodes: SessionControlsWire.choicesFrameMaxNodes
              ),
              let object = json.objectValue,
              case .string("session_choices_response")? = object.value(for: "type"),
              case .string(let requestId)? = object.value(for: "requestId"),
              SessionControlsWire.isText(requestId)
        else { return nil }
        return requestId
    }
}

/// The person's current model and effort choice in the new-session form.
public struct SessionChoiceSelection: Sendable, Equatable {
    public let model: String?
    public let effort: String?

    public static let defaultChoice = SessionChoiceSelection(model: nil, effort: nil)

    public init(model: String? = nil, effort: String? = nil) {
        self.model = model
        self.effort = effort
    }

    public func selectedModel(in models: [SessionModelChoice]) -> SessionModelChoice? {
        guard let model else { return nil }
        return models.first { WireGuards.same($0.id, model) }
    }

    /// What goes on `create_session_request` (ADR 0056, web `launchChoice`):
    /// "Default" sends neither model nor effort; a chosen model sends effort only when it differs
    /// from that model's default effort and is offered by that model.
    public func launchChoice(in models: [SessionModelChoice]) -> SessionChoiceSelection {
        guard let chosen = selectedModel(in: models) else { return .defaultChoice }
        let wireEffort: String?
        if let effort,
           chosen.defaultEffort.map({ !WireGuards.same(effort, $0) }) ?? true,
           chosen.efforts.contains(where: { WireGuards.same($0, effort) }) {
            wireEffort = effort
        } else {
            wireEffort = nil
        }
        return SessionChoiceSelection(model: chosen.id, effort: wireEffort)
    }
}

/// Shared formatting and exact web copy for model/effort choices and reported session controls.
public enum SessionChoicesCopy {
    public static let choiceUnavailableCode = "CHOICE_UNAVAILABLE"
    public static let choiceRefusal = "That model is no longer offered. Pick another one."
    public static let effortReset = "That effort is no longer offered. Pick another one."
    public static let notOfferedAfterReconnect = "Model choices are no longer offered for this agent. You can start with the default or type a model."
    public static let asking = "Asking for the models..."
    public static let unavailable = "The models could not be read. You can start with the default."
    public static let defaultTitle = "Default"
    public static let defaultSubtitle = "The model this profile starts with"
    public static let defaultModelMarker = "Default model"
    public static let searchPlaceholder = "Search models"
    public static let noMatchingModels = "No matching models."
    public static let notReported = "Model not reported"

    public static func signedOut(machineLabel: String) -> String {
        "This profile is signed out. Sign in on \(choiceText(machineLabel))."
    }

    public static func connectionLost(machineLabel: String) -> String {
        "The connection to \(choiceText(machineLabel)) was lost."
    }

    /// Bounded to 128 UTF-16 code units and escaped on one line, matching web's `choiceText`.
    public static func choiceText(_ text: String) -> String {
        let limit = SessionControlsWire.textMax
        var pieces: [String] = []
        var length = 0
        for scalar in text.unicodeScalars {
            let piece: String
            switch scalar {
            case "\n": piece = "\\u000A"
            case "\t": piece = "\\u0009"
            default: piece = PushDisplayText.escape(String(scalar))
            }
            let pieceLength = piece.utf16.count
            if length + pieceLength > limit {
                if length == limit { _ = pieces.popLast() }
                return pieces.joined() + "…"
            }
            pieces.append(piece)
            length += pieceLength
        }
        return pieces.joined()
    }

    /// Escaped effort label with a leading ASCII lowercase letter capitalized (`effortLabel` in web).
    public static func effortLabel(_ effort: String) -> String {
        let text = choiceText(effort)
        guard let first = text.unicodeScalars.first, (0x61...0x7A).contains(first.value) else {
            return text
        }
        return String(first).uppercased() + String(text.unicodeScalars.dropFirst())
    }

    /// Reported session controls formatted for session details: `"GPT-6 Luna · High"` or `"GPT-6 Luna"`.
    public static func reportedControlsLabel(_ controls: SessionControls) -> String {
        let rawModel = (controls.model.label?.isEmpty == false ? controls.model.label : nil) ?? controls.model.id
        let model = choiceText(rawModel)
        if let effort = controls.effort, !effort.isEmpty {
            return "\(model) · \(effortLabel(effort))"
        }
        return model
    }
}
