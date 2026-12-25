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

    public var resetDate: Date? { resetsAt.map(Date.init(timeIntervalSince1970:)) }
    public var observationDate: Date { Date(timeIntervalSince1970: observedAt / 1_000) }
}

public struct ProfileUsageRow: Decodable, Sendable, Equatable, Identifiable {
    public struct Bucket: Decodable, Sendable, Equatable, Identifiable {
        public let id: String
        public let windows: [ProfileUsageWindow]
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

    public var displayLabel: String {
        let cleaned = ProfileLabelPrivacy.sanitized(label: label, id: id)
        return cleaned.isEmpty || ProfileLabelPrivacy.isEmailShaped(cleaned) ? "Profile" : cleaned
    }

    public var refreshDate: Date? { refreshedAt.map { Date(timeIntervalSince1970: $0 / 1_000) } }
    public var allWindows: [ProfileUsageWindow] { windows + (buckets ?? []).flatMap(\.windows) }
    public var offersRefresh: Bool {
        billing.known != .apiKey && billing.known != .unreported && !allWindows.isEmpty
            && refreshSource?.known != nil
    }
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
}

public struct ProfileUsageUpdateMessage: Decodable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let profiles: [ProfileUsageRow]
}
