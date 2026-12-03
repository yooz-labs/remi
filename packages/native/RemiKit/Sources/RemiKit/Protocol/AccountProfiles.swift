import Foundation

// Account profiles on the wire (#1749, #1788, ADR 0051 A5 and A15), capability `session_profiles`.
// Named "account profile" here so it is never confused with `MachineRouteProfile`, which is a
// saved route to a machine. The oracle is `packages/shared/src/protocol.ts` and `types.ts`, and
// the golden fixtures in `packages/shared/tests/fixtures/protocol/`.

/// The built-in default profile's id. A session in it carries no `profile` ref.
public enum AccountProfileID {
    public static let builtInDefault = "default"
}

/// `SessionProfileRef.state`. Absent reads as `current`; an unknown value decodes to nil, never
/// to the best case (A15). `removed` is reserved: this daemon build never sends it.
public enum AccountProfileState: String, Codable, Sendable, Equatable {
    case current
    case changed
    case removed
}

/// The visible configured profile of a session (`SessionProfileRef` in `types.ts`), as a
/// session-list entry, a `hello_ack` or a create result carries it.
public struct SessionProfileRef: Codable, Sendable, Equatable {
    public let id: String
    /// The profile's current label, text the machine chose.
    public let label: String
    /// Nil when absent or unknown.
    public let state: AccountProfileState?

    public init(id: String, label: String, state: AccountProfileState? = nil) {
        self.id = id
        self.label = label
        self.state = state
    }

    enum CodingKeys: String, CodingKey { case id, label, state }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        label = try values.decode(String.self, forKey: .label)
        // A future state, or one of another type, is unknown: the label still shows.
        state = (try? values.decodeIfPresent(String.self, forKey: .state))
            .flatMap { $0 }
            .flatMap(AccountProfileState.init(rawValue:))
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(label, forKey: .label)
        try values.encodeIfPresent(state, forKey: .state)
    }
}

/// `{ "type": "session_profiles_request" }`: which profiles a device may start a session in.
/// An omitted `directory` means the machine's home directory and stays omitted on the wire.
public struct SessionProfilesRequestMessage: Codable, Sendable, Equatable {
    public let type = "session_profiles_request"
    public let id: String
    public let timestamp: String
    public let directory: String?

    public init(id: String, timestamp: String, directory: String? = nil) {
        self.id = id
        self.timestamp = timestamp
        self.directory = directory
    }

    enum CodingKeys: String, CodingKey { case type, id, timestamp, directory }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        timestamp = try values.decode(String.self, forKey: .timestamp)
        directory = try values.decodeIfPresent(String.self, forKey: .directory)
    }
}

/// One selectable profile in a lookup reply. `harnesses` keeps every name the machine sent; a
/// name this app does not know never makes the profile eligible for Claude Code or Codex.
public struct AccountProfileOffer: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let harnesses: [String]

    public init(id: String, label: String, harnesses: [String]) {
        self.id = id
        self.label = label
        self.harnesses = harnesses
    }

    /// Whether a session of `harness` may start in this profile: an exact name match only.
    public func offers(harness: String) -> Bool {
        harnesses.contains { WireGuards.same($0, harness) }
    }
}

/// Why the lookup's default applies (`default.source`). An unknown source decodes to nil.
public enum AccountProfileDefaultSource: String, Sendable, Equatable {
    case folder
    case machineDefault = "machine_default"
    case builtIn = "built_in"
}

/// The profile a create in the directory gets. Present with an unknown source is distinct from
/// absent: the machine resolved a selectable default and did not say why in words this app knows.
public struct AccountProfileDefault: Codable, Sendable, Equatable {
    public let id: String
    /// The source exactly as sent, so a reply round-trips; nil when it was not text.
    public let sourceName: String?

    public init(id: String, sourceName: String?) {
        self.id = id
        self.sourceName = sourceName
    }

    public var source: AccountProfileDefaultSource? { sourceName.flatMap(AccountProfileDefaultSource.init(rawValue:)) }

    enum CodingKeys: String, CodingKey { case id, source }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        sourceName = (try? values.decodeIfPresent(String.self, forKey: .source)).flatMap { $0 }
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encodeIfPresent(sourceName, forKey: .source)
    }
}

/// A lookup refusal. Any present value refuses, including one this app does not know.
public enum AccountProfileRefusal: Sendable, Equatable {
    case directoryInvalid
    case profilesInvalid
    /// A refusal code this app does not know, or one that was not text; it still refuses.
    case unknown(String?)

    init(name: String?) {
        switch name {
        case "directory_invalid": self = .directoryInvalid
        case "profiles_invalid": self = .profilesInvalid
        default: self = .unknown(name)
        }
    }

    /// The web picker's copy (`ProfilePicker.tsx`, `refusalText`).
    public var text: String {
        switch self {
        case .directoryInvalid: "That folder is not a valid directory on this machine."
        case .profilesInvalid: "This machine's profile settings have an error. Run remi profile ls on the machine."
        case .unknown: "The machine refused this request."
        }
    }
}

/// `{ "type": "session_profiles_response" }`: the selectable profiles for a directory, the
/// default the machine resolves there, or a refusal.
public struct SessionProfilesResponseMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    /// The built-in default first, then every selectable profile in configuration order.
    public let profiles: [AccountProfileOffer]
    /// Absent when the profile a create would get is not selectable (the machine never names a
    /// hidden one), so the person chooses.
    public let defaultProfile: AccountProfileDefault?
    /// Present, with no profiles, when the machine refuses the lookup.
    public let refusal: AccountProfileRefusal?
    /// The refusal exactly as sent, for a round trip.
    private let refusedName: String?

    public init(
        id: String,
        timestamp: String,
        requestId: String,
        profiles: [AccountProfileOffer],
        defaultProfile: AccountProfileDefault? = nil,
        refused: String? = nil
    ) {
        type = "session_profiles_response"
        self.id = id
        self.timestamp = timestamp
        self.requestId = requestId
        self.profiles = profiles
        self.defaultProfile = defaultProfile
        refusedName = refused
        refusal = refused.map { AccountProfileRefusal(name: $0) }
    }

    enum CodingKeys: String, CodingKey {
        case type, id, timestamp, requestId, profiles, refused
        case defaultProfile = "default"
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(String.self, forKey: .type)
        id = try values.decode(String.self, forKey: .id)
        timestamp = try values.decode(String.self, forKey: .timestamp)
        requestId = try values.decode(String.self, forKey: .requestId)
        profiles = try values.decode([AccountProfileOffer].self, forKey: .profiles)
        defaultProfile = try values.decodeIfPresent(AccountProfileDefault.self, forKey: .defaultProfile)
        // Fail closed: a present key refuses whatever it holds, null included.
        if values.contains(.refused) {
            refusedName = try? values.decode(String.self, forKey: .refused)
            refusal = AccountProfileRefusal(name: refusedName)
        } else {
            refusedName = nil
            refusal = nil
        }
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(type, forKey: .type)
        try values.encode(id, forKey: .id)
        try values.encode(timestamp, forKey: .timestamp)
        try values.encode(requestId, forKey: .requestId)
        try values.encode(profiles, forKey: .profiles)
        try values.encodeIfPresent(defaultProfile, forKey: .defaultProfile)
        try values.encodeIfPresent(refusedName, forKey: .refused)
    }

    /// The profiles a session of `harness` may start in, in the machine's order. None when refused.
    public func eligibleProfiles(for harness: String) -> [AccountProfileOffer] {
        guard refusal == nil else { return [] }
        return profiles.filter { $0.offers(harness: harness) }
    }

    /// The default, only when it is offered and eligible for `harness`. Never a guessed id.
    public func offeredDefault(for harness: String) -> AccountProfileOffer? {
        guard let id = defaultProfile?.id else { return nil }
        return eligibleProfiles(for: harness).first { $0.id == id }
    }

    /// Whether the reply shows a profile other than the built-in default (badge evidence).
    public var offersNondefaultProfile: Bool {
        refusal == nil && profiles.contains { $0.id != AccountProfileID.builtInDefault }
    }
}
