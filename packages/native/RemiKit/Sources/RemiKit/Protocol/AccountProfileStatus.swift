import Foundation

// The sign-in status, settings and guides of a machine's profiles (#1789, ADR 0051 A2 to A4 and
// A15), capability `profile_status`. Only a hub serves them. The oracle is
// `packages/shared/src/protocol.ts` and the `profile_*` golden fixtures.

/// A name from a set that may grow. `known` is nil for a name this app does not know, and for a
/// value that was not text, so neither is ever read as the best case (ADR 0051 A15). The name is kept
/// as sent, for a round trip.
public struct OpenWireName<Known: RawRepresentable & Sendable & Equatable>: Codable, Sendable, Equatable
where Known.RawValue == String {
    public let name: String?
    public var known: Known? { name.flatMap(Known.init(rawValue:)) }

    public init(_ name: String?) { self.name = name }
    public init(_ known: Known) { name = known.rawValue }

    public init(from decoder: Decoder) throws {
        name = try? decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(name)
    }
}

// MARK: - Sign-in status

public enum ProfileExpectation: String, Sendable, Equatable, CaseIterable {
    case subscription
    case apiKey = "api_key"
}

public enum ProfileLogin: String, Sendable, Equatable, CaseIterable {
    case signedIn = "signed_in"
    case signedOut = "signed_out"
    case notOwnLogin = "not_own_login"
    case unknown
}

/// Privacy checks for profile labels: replaces an email-shaped label with the profile id before
/// persisting or speaking it (#1789, ADR 0051 Q5).
public enum ProfileLabelPrivacy {
    /// True when any whitespace-separated token looks like an email address (`local@domain.tld`).
    public static func isEmailShaped(_ text: String) -> Bool {
        for token in text.split(whereSeparator: \.isWhitespace) {
            let trimmed = token.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?()[]<>\"'"))
            let parts = trimmed.split(separator: "@", omittingEmptySubsequences: false)
            guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else { continue }
            let domain = parts[1]
            if let dot = domain.firstIndex(of: "."), dot != domain.startIndex, domain.index(after: dot) < domain.endIndex {
                return true
            }
        }
        return false
    }

    /// Plain one-line display text for a profile label, substituting `id` when `label` looks like an email.
    public static func sanitized(label: String, id: String) -> String {
        let clean = HubText.oneLine(label, limit: 128)
        return isEmailShaped(clean) ? HubText.oneLine(id, limit: 128) : clean
    }
}

/// The name of the credential that would be used instead; never its value.
public enum ProfileLoginSource: String, Sendable, Equatable, CaseIterable {
    case anthropicAPIKey = "ANTHROPIC_API_KEY"
    case apiKeyHelper
    case managedKey = "/login managed key"
    case configDirectory
    case other

    /// Plain-language description of what would be used instead of this profile's own sign-in.
    public var plainReason: String {
        switch self {
        case .apiKeyHelper: "Uses an API key from Claude's settings, not this account"
        case .anthropicAPIKey: "Uses an API key from the shell, not this account"
        case .managedKey: "Uses a managed key, not this account"
        case .configDirectory: "Uses another settings folder, not this account"
        case .other: "Uses another sign-in, not this account"
        }
    }
}

/// Why a sign-in is not known.
public enum ProfileLoginReason: String, Sendable, Equatable, CaseIterable {
    case harnessMissing = "harness_missing"
    case timeout
    case notChecked = "not_checked"
    case error
}

/// What a screen may say about one harness of a profile.
public enum ProfileSignIn: Sendable, Equatable {
    case signedIn
    case signedOut
    case notOwnLogin(ProfileLoginSource)
    /// Nil when the machine gave no reason, or one this app does not know.
    case unknown(ProfileLoginReason?)
}

public struct ProfileStatusHarness: Codable, Sendable, Equatable {
    public let harness: String
    public let expects: OpenWireName<ProfileExpectation>
    public let login: OpenWireName<ProfileLogin>
    public let source: OpenWireName<ProfileLoginSource>?
    public let reason: OpenWireName<ProfileLoginReason>?
    /// The machine's own clock, as sent.
    public let checkedAt: String?

    public var checkedDate: Date? { checkedAt.flatMap(WireTimestamp.date(from:)) }

    /// Unknown whenever the expectation, the login or the source is one this app does not know: such a
    /// profile may use a sign-in that this app cannot judge (ADR 0051 A8).
    public var signIn: ProfileSignIn {
        guard expects.known != nil, source.map({ $0.known != nil }) != false else { return .unknown(reason?.known) }
        switch login.known {
        case .signedIn: return .signedIn
        case .signedOut: return .signedOut
        case .notOwnLogin: return source?.known.map(ProfileSignIn.notOwnLogin) ?? .unknown(reason?.known)
        case .unknown, nil: return .unknown(reason?.known)
        }
    }
}

public struct ProfileStatusEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    /// Text the machine chose; show `shownLabel`.
    public let label: String
    public let isDefault: Bool
    /// False for a profile that devices may see and only the machine may start sessions in.
    public let selectable: Bool
    /// Empty for the built-in default, and for a profile whose settings changed during the check.
    public let harnesses: [ProfileStatusHarness]

    public var shownLabel: String { ProfileLabelPrivacy.sanitized(label: label, id: id) }

    /// Copy safe for disk persistence: replaces any email-shaped label with `id`.
    public var sanitizedForStorage: ProfileStatusEntry {
        let safeLabel = ProfileLabelPrivacy.sanitized(label: label, id: id)
        guard safeLabel != label else { return self }
        return ProfileStatusEntry(id: id, label: safeLabel, isDefault: isDefault, selectable: selectable, harnesses: harnesses)
    }
}

public enum ProfileStatusRefusal: String, Sendable, Equatable, CaseIterable {
    case unknownProfile = "unknown_profile"
    case profilesInvalid = "profiles_invalid"
}

extension OpenWireName<ProfileStatusRefusal> {
    public var text: String {
        switch known {
        case .unknownProfile: "This profile was not found on this machine."
        case .profilesInvalid: "This machine's profile settings have an error. Run remi profile ls on the machine."
        case nil: AccountProfileCopy.genericRefusal
        }
    }
}

/// Answers a `profile_status_request` with every profile devices may see, and a
/// `profile_check_request` with the one that was checked.
public struct ProfileStatusResponseMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let profiles: [ProfileStatusEntry]
    public let refused: OpenWireName<ProfileStatusRefusal>?
}

// MARK: - Settings, read only

public struct ProfileSettingsHarness: Codable, Sendable, Equatable {
    public let harness: String
    public let expects: OpenWireName<ProfileExpectation>
}

/// Claude Code's own permission rules in the profile's directory, and how many hooks each event has.
public struct ProfileClaudeRules: Codable, Sendable, Equatable {
    public let allow: [String]
    public let ask: [String]
    public let deny: [String]
    public let hookCounts: [String: Int]
}

public struct ProfileCodexRules: Codable, Sendable, Equatable {
    public let approvalPolicy: String?
    public let sandboxMode: String?
    public let modelProvider: String?
}

public struct ProfileSettingsRules: Codable, Sendable, Equatable {
    public let claude: ProfileClaudeRules?
    public let codex: ProfileCodexRules?

    var areReadable: Bool { claude?.hookCounts.values.allSatisfy { $0 >= 0 } != false }
}

public enum ProfileRulesProblem: String, Sendable, Equatable, CaseIterable {
    case missing
    case invalid
}

public struct ProfileRulesErrors: Codable, Sendable, Equatable {
    public let claude: OpenWireName<ProfileRulesProblem>?
    public let codex: OpenWireName<ProfileRulesProblem>?
}

/// A profile's settings. The machine sends counts for environment variables and folders, and `<path>`
/// in place of a path. Show each text through `HubText.oneLine`.
public struct ProfileSettingsResponseMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let profileId: String
    public let defaultHarness: String?
    public let harnesses: [ProfileSettingsHarness]
    public let args: [String]
    public let envCount: Int
    public let folderCount: Int
    public let isMachineDefault: Bool
    public let visible: Bool
    public let selectable: Bool
    public let rules: ProfileSettingsRules?
    public let rulesError: ProfileRulesErrors?
    /// The machine left rules out to keep the answer small.
    public let rulesTruncated: Bool?
    public let refused: OpenWireName<ProfileStatusRefusal>?
}

// MARK: - Guides

/// What a person wants to do at the machine's terminal. The machine writes the commands; the app shows
/// them and runs none (ADR 0051 A4).
public enum ProfileGuide: Sendable, Equatable {
    /// `directory` adopts an existing directory and goes with exactly one harness.
    case add(id: String, label: String, harnesses: [String], expects: ProfileExpectation, directory: String? = nil)
    case login(id: String)
    case rename(id: String, label: String)
    case remove(id: String)
    case list

    /// The profile ID this guide acts on, when scoped to an existing profile.
    var targetProfileID: String? {
        switch self {
        case .login(let id), .rename(let id, _), .remove(let id): id
        case .add, .list: nil
        }
    }
}

public struct ProfileGuideStep: Codable, Sendable, Equatable {
    public let text: String
    public let command: String?

    public var shownText: String { HubText.oneLine(text) }
    /// Never cut: a shortened command is a different command.
    public var shownCommand: String? { command.map { HubText.oneLine($0, limit: .max) } }

    /// True when `text` contains any default-ignorable, Unicode format, or control scalar (such as
    /// U+034F combining grapheme joiner, zero-width spaces, bidi controls, or line breaks).
    public static func hasInvisibleOrControlScalar(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let props = scalar.properties
            return props.isDefaultIgnorableCodePoint
                || props.generalCategory == .format
                || props.generalCategory == .control
        }
    }

    /// What Copy puts on the pasteboard: the command exactly as sent. Nil when it holds a character
    /// that is hidden, formatted, or shown escaped, because the pasted text would not match what is on screen.
    public var copyText: String? {
        guard let command, command == shownCommand, !Self.hasInvisibleOrControlScalar(command) else { return nil }
        return command
    }

    /// Filters a multi-agent login guide down to the steps targeting `harness` (matching `--harness '<name>'`
    /// or `--harness <name>`). Falls back to all steps if none carry a `--harness` flag.
    public static func steps(forHarness harness: String, in steps: [ProfileGuideStep]) -> [ProfileGuideStep] {
        guard !steps.isEmpty else { return [] }
        let hasHarnessFlags = steps.contains { $0.command?.contains("--harness ") == true }
        guard hasHarnessFlags else { return steps }
        let quoted = "--harness '\(harness)'"
        let bare = "--harness \(harness)"
        let matched = steps.filter { step in
            guard let command = step.command else { return false }
            if command.contains(quoted) { return true }
            guard let range = command.range(of: bare) else { return false }
            return range.upperBound == command.endIndex || command[range.upperBound].isWhitespace
        }
        return matched
    }
}

public enum ProfileGuideRefusal: String, Sendable, Equatable, CaseIterable {
    case idInvalid = "id_invalid"
    case idTaken = "id_taken"
    case labelEmail = "label_email"
    case labelInvalid = "label_invalid"
    case unknownProfile = "unknown_profile"
    case inUse = "in_use"
    case machineDefault = "machine_default"
    case directoryInvalid = "directory_invalid"
    case requestInvalid = "request_invalid"
    case profilesInvalid = "profiles_invalid"
}

extension OpenWireName<ProfileGuideRefusal> {
    /// The web client's words (`profile-status.ts`, `formatProfileGuideRefusal`).
    public var text: String {
        switch known {
        case .idInvalid: "Use lowercase letters, digits and hyphens, up to 32 characters."
        case .idTaken: "That id is taken."
        case .labelEmail: "Use a name such as Work, not an email address."
        case .labelInvalid: "Use a label between 1 and 64 characters."
        case .unknownProfile: "This profile was not found on this machine."
        case .inUse: "A session is running in this profile."
        case .machineDefault: "This is the machine's default profile. Change that at the machine first."
        case .directoryInvalid: "Use an absolute path or one starting with ~/."
        case .profilesInvalid: "This machine's profile settings have an error. Run remi profile ls on the machine."
        case .requestInvalid, nil: AccountProfileCopy.genericRefusal
        }
    }
}

public struct ProfileGuideResponseMessage: Codable, Sendable, Equatable {
    public let type: String
    public let id: String
    public let timestamp: String
    public let requestId: String
    public let steps: [ProfileGuideStep]?
    public let refused: OpenWireName<ProfileGuideRefusal>?
}

// MARK: - Requests

enum ProfileStatusRequest: Sendable, Equatable {
    case status
    case check(profileID: String)
    case settings(profileID: String)
    case guide(ProfileGuide)
}

/// The four `profile_*_request` frames. A field that does not belong to one stays off the wire.
struct ProfileStatusRequestMessage: Encodable, Sendable, Equatable {
    let type: String
    let id: String
    let timestamp: String
    var action: String?
    var profileId: String?
    var label: String?
    var harnesses: [String]?
    var expects: String?
    var directory: String?

    init(_ request: ProfileStatusRequest, id: String = UUID().uuidString.lowercased(),
         timestamp: String = Date().ISO8601Format()) {
        self.id = id
        self.timestamp = timestamp
        switch request {
        case .status:
            type = "profile_status_request"
        case .check(let profileID):
            type = "profile_check_request"
            profileId = profileID
        case .settings(let profileID):
            type = "profile_settings_request"
            profileId = profileID
        case .guide(let guide):
            type = "profile_guide_request"
            switch guide {
            case .add(let id, let label, let harnesses, let expects, let directory):
                action = "add"
                profileId = id
                self.label = label
                self.harnesses = harnesses
                self.expects = expects.rawValue
                self.directory = directory
            case .login(let id):
                action = "login"
                profileId = id
            case .rename(let id, let label):
                action = "rename"
                profileId = id
                self.label = label
            case .remove(let id):
                action = "remove"
                profileId = id
            case .list:
                action = "list"
            }
        }
    }
}

// MARK: - Replies

/// A reply to one of the four requests, decoded and checked as a whole.
public enum ProfileStatusReply: Sendable, Equatable {
    case status(ProfileStatusResponseMessage)
    case settings(ProfileSettingsResponseMessage)
    case guide(ProfileGuideResponseMessage)
    /// An answer this app cannot read. It ends its request and leaves the connection alone.
    case unreadable(requestID: String)

    public var requestID: String {
        switch self {
        case .status(let message): message.requestId
        case .settings(let message): message.requestId
        case .guide(let message): message.requestId
        case .unreadable(let requestID): requestID
        }
    }

    /// The daemon keeps a settings answer under 64 KiB; the others are smaller.
    static let maximumBytes = 262_144

    /// Nil when the frame names no request, so that it can answer none.
    static func decode(type: String, from data: Data) -> ProfileStatusReply? {
        let decoder = JSONDecoder()
        guard let header = try? decoder.decode(Header.self, from: data) else { return nil }
        let unreadable = ProfileStatusReply.unreadable(requestID: header.requestId)
        // A null refusal would read as none.
        guard data.count <= maximumBytes, !header.hasNullRefusal else { return unreadable }
        switch type {
        case "profile_status_response":
            guard let message = try? decoder.decode(ProfileStatusResponseMessage.self, from: data),
                  ProfileStatusEntry.areReadable(message.profiles) else { return unreadable }
            return .status(message)
        case "profile_settings_response":
            guard let message = try? decoder.decode(ProfileSettingsResponseMessage.self, from: data),
                  message.envCount >= 0, message.folderCount >= 0,
                  message.rules?.areReadable != false else { return unreadable }
            return .settings(message)
        case "profile_guide_response":
            guard let message = try? decoder.decode(ProfileGuideResponseMessage.self, from: data),
                  message.steps != nil || message.refused != nil else { return unreadable }
            return .guide(message)
        default:
            return nil
        }
    }

    private struct Header: Decodable {
        let requestId: String
        let hasNullRefusal: Bool

        enum CodingKeys: String, CodingKey { case requestId, refused }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            requestId = try values.decode(String.self, forKey: .requestId)
            hasNullRefusal = try values.contains(.refused) && values.decodeNil(forKey: .refused)
        }
    }
}

extension ProfileStatusEntry {
    /// Rows are found by id and by harness, so each must be named once and shortly.
    static func areReadable(_ entries: [ProfileStatusEntry]) -> Bool {
        func distinct(_ names: [String]) -> Bool {
            Set(names).count == names.count && names.allSatisfy { !$0.isEmpty && $0.utf8.count <= 128 }
        }
        return distinct(entries.map(\.id)) && entries.allSatisfy {
            distinct($0.harnesses.map(\.harness)) && !$0.label.isEmpty && $0.label.utf8.count <= 1024
        }
    }
}
