import Foundation

// Profile usage (#1790, ADR 0051). The shared protocol and its fixtures define the wire.

public enum ProfileUsageSource: String, Sendable, Equatable {
    case claude, codex
}

public enum ProfileUsageBilling: String, Sendable, Equatable {
    case subscription, unknown, unreported
    case apiKey = "api_key"
}

public enum ProfileUsageOutcome: String, Sendable, Equatable, CaseIterable {
    case refreshed, reread, timeout, error
    case tooSoon = "too_soon"
    case noLiveSession = "no_live_session"
    case notApplicable = "not_applicable"
}

public struct ProfileUsageWindow: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let lengthMinutes: Int?
    public let usedPercent: Double?
    public let resetsAt: Double?
    public let source: OpenWireName<ProfileUsageSource>
    public let observedAt: Double

    private enum Key: String, CodingKey { case id, lengthMinutes, usedPercent, resetsAt, source, observedAt }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: Key.self)
        id = try values.decode(String.self, forKey: .id)
        source = try values.decode(OpenWireName<ProfileUsageSource>.self, forKey: .source)
        observedAt = try values.decode(Double.self, forKey: .observedAt)
        guard let name = source.name, id.hasPrefix(name + ":"),
              UsageWire.matches(id, #"[a-zA-Z0-9_-]{1,32}:[a-zA-Z0-9_.:-]{1,82}"#),
              UsageWire.number(observedAt) else { throw UsageWire.invalid }
        lengthMinutes = (try? values.decode(Int.self, forKey: .lengthMinutes)).flatMap {
            UsageWire.number(Double($0)) ? $0 : nil
        }
        usedPercent = (try? values.decode(Double.self, forKey: .usedPercent)).flatMap {
            (0...100).contains($0) ? $0 : nil
        }
        resetsAt = UsageWire.timestamp(try? values.decode(Double.self, forKey: .resetsAt))
    }

    public var resetDate: Date? { resetsAt.map(Date.init(timeIntervalSince1970:)) }
    public var observationDate: Date { Date(timeIntervalSince1970: observedAt / 1_000) }
}

public struct ProfileUsageRow: Decodable, Sendable, Equatable, Identifiable {
    public struct Bucket: Decodable, Sendable, Equatable, Identifiable {
        public let id: String
        public let windows: [ProfileUsageWindow]

        private enum Key: String, CodingKey { case id, windows }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Key.self)
            id = try values.decode(String.self, forKey: .id)
            guard UsageWire.matches(id, #"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}"#) else { throw UsageWire.invalid }
            windows = try UsageWire.items(values.nestedUnkeyedContainer(forKey: .windows), limit: 2)
        }
    }

    public struct Thresholds: Decodable, Sendable, Equatable {
        public let warn: Int
        public let offer: Int
    }

    public let id: String
    public let label: String
    public let refreshSource: OpenWireName<ProfileUsageSource>?
    public let billing: OpenWireName<ProfileUsageBilling>
    public let windows: [ProfileUsageWindow]
    public let buckets: [Bucket]?
    public let ordinaryUsageAllowed: Bool?
    public let limitReached: String?
    public let plan: String?
    public let planDeclared: OpenWireName<ProfileUsageBilling>?
    public let sameAccountAs: [String]?
    public let sameAccount: Bool?
    public let accountChangedAt: Double?
    public let refreshedAt: Double?
    public let thresholds: Thresholds

    private enum Key: String, CodingKey {
        case id, label, refreshSource, billing, windows, buckets, ordinaryUsageAllowed, limitReached
        case plan, planDeclared, sameAccountAs, sameAccount, accountChangedAt, refreshedAt, thresholds
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: Key.self)
        let id = try values.decode(String.self, forKey: .id)
        self.id = id
        label = try values.decode(String.self, forKey: .label)
        thresholds = try values.decode(Thresholds.self, forKey: .thresholds)
        guard UsageWire.profileID(id), label == label.trimmingCharacters(in: .whitespacesAndNewlines),
              (1...64).contains(label.unicodeScalars.count), HubText.oneLine(label) == label,
              !ProfileLabelPrivacy.isEmailShaped(label),
              (50...99).contains(thresholds.warn), (50...99).contains(thresholds.offer) else { throw UsageWire.invalid }
        windows = try UsageWire.items(values.nestedUnkeyedContainer(forKey: .windows), limit: 4)
        buckets = values.contains(.buckets)
            ? try UsageWire.items(values.nestedUnkeyedContainer(forKey: .buckets), limit: 16) : nil
        refreshSource = try? values.decode(OpenWireName<ProfileUsageSource>.self, forKey: .refreshSource)
        billing = (try? values.decode(OpenWireName<ProfileUsageBilling>.self, forKey: .billing)) ?? .init(.unknown)
        ordinaryUsageAllowed = try? values.decode(Bool.self, forKey: .ordinaryUsageAllowed)
        limitReached = try? values.decode(String.self, forKey: .limitReached)
        plan = (try? values.decode(String.self, forKey: .plan)).flatMap {
            UsageWire.matches($0, #"[a-z0-9_]{1,64}"#) ? $0 : nil
        }
        planDeclared = try? values.decode(OpenWireName<ProfileUsageBilling>.self, forKey: .planDeclared)
        sameAccountAs = (try? values.decode([String].self, forKey: .sameAccountAs)).flatMap { ids in
            guard ids.count <= 32 else { return nil }
            var seen = Set([id])
            return ids.filter { UsageWire.profileID($0) && seen.insert($0).inserted }
        }
        sameAccount = try? values.decode(Bool.self, forKey: .sameAccount)
        accountChangedAt = UsageWire.timestamp(try? values.decode(Double.self, forKey: .accountChangedAt))
        refreshedAt = UsageWire.timestamp(try? values.decode(Double.self, forKey: .refreshedAt))
    }

    public var displayLabel: String { label }
    public var refreshDate: Date? { refreshedAt.map { Date(timeIntervalSince1970: $0 / 1_000) } }
    public var allWindows: [ProfileUsageWindow] { windows + (buckets ?? []).flatMap(\.windows) }
    public var offersRefresh: Bool { refreshSource?.known != nil }
}

struct ProfileUsageRequestMessage: Codable, Sendable {
    let type: String
    let id: String
    let timestamp: String
    let profileId: String?

    init(profileID: String?, now: Date) {
        type = profileID == nil ? "profile_usage_request" : "profile_usage_refresh_request"
        id = UUID().uuidString.lowercased()
        timestamp = WireTimestamp.string(from: now)
        profileId = profileID
    }
}

public struct ProfileUsageResponseMessage: Decodable, Sendable, Equatable {
    public struct Refresh: Decodable, Sendable, Equatable {
        public let id: String
        public let outcome: OpenWireName<ProfileUsageOutcome>
    }

    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let profiles: [ProfileUsageRow]
    public let refresh: Refresh?

    public init(from decoder: Decoder) throws {
        let (frame, values) = try UsageWire.envelope(from: decoder)
        type = frame.type
        id = frame.id
        timestamp = frame.timestamp
        profiles = frame.profiles
        requestId = try values.decode(String.self, forKey: .requestId)
        refresh = try values.decodeIfPresent(Refresh.self, forKey: .refresh)
        guard UsageWire.requestID(requestId), refresh.map({ UsageWire.profileID($0.id) }) ?? true
        else { throw UsageWire.invalid }
    }
}

public struct ProfileUsageUpdateMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let profiles: [ProfileUsageRow]

    public init(from decoder: Decoder) throws {
        let (frame, _) = try UsageWire.envelope(from: decoder)
        type = frame.type
        id = frame.id
        timestamp = frame.timestamp
        profiles = frame.profiles
    }
}

private enum UsageWire {
    struct Header: Decodable { let requestId: String }
    enum Key: String, CodingKey { case type, id, timestamp, profiles, requestId, refresh }
    struct Frame { let type: String; let id: String; let timestamp: String; let profiles: [ProfileUsageRow] }
    static let invalid = CocoaError(.coderReadCorrupt)

    static func matches(_ value: String, _ pattern: String) -> Bool {
        value.utf8.count <= 128 && value.range(of: #"\A(?:\#(pattern))\z"#, options: .regularExpression) != nil
    }

    static func profileID(_ value: String) -> Bool { matches(value, #"(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}"#) }
    static func requestID(_ value: String) -> Bool { value.utf8.count == 36 && UUID(uuidString: value) != nil }
    static func number(_ value: Double) -> Bool { (0...9_007_199_254_740_991).contains(value) }
    static func timestamp(_ value: Double?) -> Double? {
        value.flatMap { number($0) && $0.rounded(.towardZero) == $0 ? $0 : nil }
    }

    static func items<Item: Decodable & Identifiable>(_ values: UnkeyedDecodingContainer, limit: Int) throws -> [Item] {
        var values = values
        guard let count = values.count, count <= limit else { throw invalid }
        var items: [Item] = []
        var seen: Set<Item.ID> = []
        while !values.isAtEnd {
            let decoder = try values.superDecoder()
            if let item = try? Item(from: decoder), seen.insert(item.id).inserted { items.append(item) }
        }
        return items
    }

    static func envelope(from decoder: Decoder) throws -> (Frame, KeyedDecodingContainer<Key>) {
        let values = try decoder.container(keyedBy: Key.self)
        let id = try values.decode(String.self, forKey: .id)
        let timestamp = try values.decode(String.self, forKey: .timestamp)
        guard requestID(id), timestamp.utf8.count <= 40, WireTimestamp.date(from: timestamp) != nil
        else { throw invalid }
        return (Frame(type: try values.decode(String.self, forKey: .type), id: id, timestamp: timestamp,
                      profiles: try items(values.nestedUnkeyedContainer(forKey: .profiles), limit: 33)), values)
    }
}

extension RemiInboundEvent {
    static func decodeProfileUsage(type: String, from data: Data) -> Self? {
        let decoder = JSONDecoder()
        if type == "profile_usage_update" {
            guard data.count <= ProfileStatusReply.maximumBytes,
                  let update = try? decoder.decode(ProfileUsageUpdateMessage.self, from: data) else { return nil }
            return .profileUsageUpdate(update)
        }
        if data.count <= ProfileStatusReply.maximumBytes,
           let response = try? decoder.decode(ProfileUsageResponseMessage.self, from: data) {
            return .profileUsageResponse(response)
        }
        guard let header = try? decoder.decode(UsageWire.Header.self, from: data),
              UsageWire.requestID(header.requestId) else { return nil }
        return .profileUsageUnreadable(header.requestId)
    }
}
