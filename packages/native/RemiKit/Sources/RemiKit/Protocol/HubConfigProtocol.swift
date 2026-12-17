import Foundation

public enum HubConfigCapability {
    public static let settings = "config"
    public static let keepAwake = "keep_awake_status"
}

public enum HubConfigValue: Codable, Equatable, Sendable {
    case boolean(Bool)
    case integer(Int)
    case unsupported

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let flag = try? value.decode(Bool.self) { self = .boolean(flag) }
        else if let number = try? value.decode(Int.self) { self = .integer(number) }
        else { self = .unsupported }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .boolean(let value): try container.encode(value)
        case .integer(let value): try container.encode(value)
        case .unsupported:
            throw EncodingError.invalidValue(self, .init(codingPath: encoder.codingPath,
                debugDescription: "Unsupported hub setting value"))
        }
    }
}

public struct HubConfigProblem: Decodable, Equatable, Sendable {
    public let code: String
    public let message: String
    public let key: String?
}

public struct HubConfigFile: Decodable, Equatable, Sendable {
    public let exists: Bool
    public let valid: Bool
    public let error: HubConfigProblem?
}

public struct HubConfigSetting: Decodable, Equatable, Sendable, Identifiable {
    public var id: String { key }
    public let key: String
    public let title: String
    public let description: String
    public let group: String
    public let order: Int
    public let type: String
    public let defaultValue: HubConfigValue
    public let min: Int?
    public let max: Int?
    public let unit: String?
    public let appliesAt: String
    public let access: String
    public let platform: String
    public let value: HubConfigValue
    public let setInFile: Bool
    public let modified: Bool
    public let writable: Bool
    public let invalidInFile: Bool?
    public let overriddenBy: String?

    private enum CodingKeys: String, CodingKey {
        case key, title, description, group, order, type, min, max, unit, appliesAt, access, platform
        case value, setInFile, modified, writable, invalidInFile, overriddenBy
        case defaultValue = "default"
    }

    public var supportsEditing: Bool {
        guard access == "app", appliesAt == "new-session", platform == "macos" || platform == "all" else {
            return false
        }
        switch (type, value, defaultValue) {
        case ("boolean", .boolean, .boolean), ("integer", .integer, .integer): return true
        default: return false
        }
    }

    public func accepts(_ value: HubConfigValue) -> Bool {
        guard supportsEditing else { return false }
        switch (type, value) {
        case ("boolean", .boolean): return true
        case ("integer", .integer(let number)):
            let limit = 9_007_199_254_740_991
            return Swift.max(min ?? -limit, -limit) <= number && number <= Swift.min(max ?? limit, limit)
        default: return false
        }
    }

}

public struct HubConfigSnapshot: Decodable, Equatable, Sendable {
    public let file: HubConfigFile
    public let revision: String
    public let settings: [HubConfigSetting]
    public let unknownKeys: [String]
    public let canWrite: Bool
}

struct HubConfigReadRequest: Codable, Sendable {
    var type = "config_read_request"
    let id: String
    let timestamp: String
}

public enum HubConfigChange: Codable, Equatable, Sendable {
    case set(key: String, value: HubConfigValue)
    case reset(key: String)

    public var key: String {
        switch self {
        case .set(let key, _), .reset(let key): key
        }
    }

    private enum CodingKeys: String, CodingKey { case key, value, reset }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let key = try values.decode(String.self, forKey: .key)
        if try values.decodeIfPresent(Bool.self, forKey: .reset) == true, !values.contains(.value) {
            self = .reset(key: key)
        } else {
            self = .set(key: key, value: try values.decode(HubConfigValue.self, forKey: .value))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(key, forKey: .key)
        switch self {
        case .set(_, let value): try values.encode(value, forKey: .value)
        case .reset: try values.encode(true, forKey: .reset)
        }
    }
}

struct HubConfigWriteRequest: Codable, Sendable {
    var type = "config_write_request"
    let id: String
    let timestamp: String
    let revision: String
    let dryRun: Bool?
    let changes: [HubConfigChange]
}

public struct HubConfigReadResponse: Decodable, Equatable, Sendable {
    public let requestId: String
    public let snapshot: HubConfigSnapshot?
    public let error: HubConfigProblem?

    private enum CodingKeys: String, CodingKey { case requestId, ok, error }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try values.decode(String.self, forKey: .requestId)
        if try values.decode(Bool.self, forKey: .ok) {
            snapshot = try HubConfigSnapshot(from: decoder)
            error = nil
        } else {
            snapshot = nil
            error = try values.decode(HubConfigProblem.self, forKey: .error)
        }
    }
}

public struct HubConfigWriteResponse: Decodable, Equatable, Sendable {
    public struct AppliedChange: Decodable, Equatable, Sendable {
        public let key: String
        public let value: HubConfigValue
        public let reset: Bool?
        public let appliesAt: String
    }

    public let requestId: String
    public let ok: Bool
    public let dryRun: Bool?
    public let revision: String?
    public let changes: [AppliedChange]?
    public let errors: [HubConfigProblem]

    func confirms(_ change: HubConfigChange) -> Bool {
        guard let changes, changes.count == 1, let applied = changes.first,
              applied.key == change.key, applied.appliesAt == "new-session" else { return false }
        switch change {
        case .set(_, let value): return applied.reset == nil && applied.value == value
        case .reset: return applied.reset == true
        }
    }

    private enum CodingKeys: String, CodingKey { case requestId, ok, dryRun, revision, changes, errors }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try values.decode(String.self, forKey: .requestId)
        ok = try values.decode(Bool.self, forKey: .ok)
        dryRun = ok ? try values.decode(Bool.self, forKey: .dryRun) : nil
        revision = ok ? try values.decode(String.self, forKey: .revision) : nil
        changes = ok ? try values.decode([AppliedChange].self, forKey: .changes) : nil
        errors = ok ? [] : try values.decode([HubConfigProblem].self, forKey: .errors)
    }
}
