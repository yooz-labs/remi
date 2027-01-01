import Foundation
import RemiPush

/// The protocol version and the capabilities a daemon advertises on `hello_ack` (#1237, ADR 0035),
/// and how the app decides whether a machine can do what a screen needs.
///
/// Swift counterpart of `packages/shared/src/protocol-version.ts`. Decide with `HubSupport.check`,
/// never by comparing `daemonVersion`.
public enum ProtocolVersion {
    /// The wire's version. It changes only on a breaking change; an additive change never changes it.
    public static let current = 1

    /// The version of an ack that names none: a daemon older than #1237, whose wire is the baseline.
    public static let versionlessAck = 1
}

/// Every capability name a daemon may list in `hello_ack.capabilities`.
public enum HubCapability: String, Sendable, Equatable, CaseIterable {
    case workspaces
    case imageStaging = "image_staging"
    case imageInsertion = "image_insertion"
    case structuredChat = "structured_chat"
    case chatAcceptance = "chat_acceptance"
    case browserLinks = "browser_links"
    case fileDownload = "file_download"
    case notifications
    case sessionProfiles = "session_profiles"
    /// Sign-in status, Check, settings and guides of a machine's profiles (#1789). Only a hub lists it.
    case profileStatus = "profile_status"
    case profileUsage = "profile_usage"
    /// Listed by a session with `[daemon.panes].terminal_view` on and a usable capture, to a signed
    /// public WSS connection (#1641) or an enrolled relay device (ADR 0047).
    case terminalView = "terminal_view"
    case terminalViewStyled = "terminal_view_styled"
    case terminalViewHistory = "terminal_view_history"
    /// The hub routes terminal views over the relay (ADR 0047). The session's own ack still has to list
    /// `terminal_view`.
    case terminalViewRelay = "terminal_view_relay"
    /// The daemon accepts bounded interactive terminal input (`session_terminal_input`) for this session (ADR 0047/0048).
    case terminalInput = "terminal_input"
    /// The Board's delegated-worker wire (M2). Listing it describes wire support only: a takeover
    /// additionally needs a signed direct connection attached to the worker.
    case subagentBoard = "subagent_board"
    /// The daemon speaks the composer contract (ADR 0053). Listed on every ack of such a daemon, also
    /// for a session that takes no message; `HelloAckMessage.composer` says that.
    case unifiedComposer = "unified_composer"
    /// The daemon clears unsent terminal text on explicit request (#2008). On Relay, both the hub and
    /// the session ack must list it.
    case composerClear = "composer_clear"
    /// ADR 0054: announce and serve the images of the attached session's history.
    case chatMedia = "chat_media"
    /// ADR 0056: list model/effort choices for a profile and report configured session controls.
    case sessionControls = "session_controls"
    /// ADR 0056 amendment: update model and effort for the attached session mid-session.
    case sessionControlsUpdate = "session_controls_update"
    case handoffBrief = "handoff_brief"
    case sessionActionsRelay = "session_actions_relay"
    case sessionContextUsage = "session_context_usage"
    case sessionCompaction = "session_compaction"

    /// Whether `packages/shared`'s `PROTOCOL_CAPABILITIES` lists it.
    public var isAdvertisedByDaemons: Bool { true }

    /// What a daemon that lists it does, phrased to follow "cannot" in a message to the person.
    public var cannotText: String {
        switch self {
        case .workspaces: "start a session in a new git worktree"
        case .imageStaging: "upload an image to the attached Claude session"
        case .imageInsertion: "add an image to the attached Claude draft"
        case .structuredChat: "send chat to the attached Codex session"
        case .chatAcceptance: "confirm that the attached Claude session accepted a sent chat message"
        case .browserLinks: "receive browser links from the attached Claude session"
        case .fileDownload: "download a file from the attached session"
        case .notifications: "manage paired-device background notifications"
        case .sessionProfiles: "list profiles and start a session in a chosen profile"
        case .profileStatus: "show or check the sign-in of its profiles"
        case .profileUsage: "show or refresh profile usage"
        case .terminalView: "show the terminal of the attached session"
        case .terminalViewStyled: "read terminal colors and cell positions"
        case .terminalViewHistory: "page terminal history"
        case .terminalViewRelay: "route terminal views through Relay"
        case .terminalInput: "type into the terminal of the attached session"
        case .subagentBoard: "show delegated workers, or take over and hand back a worker"
        case .unifiedComposer: "take a message through the shared message box"
        case .composerClear: "clear unsent text at the computer"
        case .chatMedia: "show the images of the attached session"
        case .sessionControls: "list launch choices and report session model and effort"
        case .sessionControlsUpdate: "update model and effort for the attached session"
        case .handoffBrief: "read a handoff brief for the attached session"
        case .sessionActionsRelay: "forward actions to an attached session"
        case .sessionContextUsage: "report the context used by a session"
        case .sessionCompaction: "compact the attached session on its current account"
        }
    }

    /// The text for any capability name: the table's phrase, or the name itself when unknown.
    public static func cannotText(forName name: String) -> String {
        allCases.first { WireGuards.same($0.rawValue, name) }?.cannotText ?? name
    }
}

/// The `hello_ack` fields `HubSupport.check` reads, as a client receives them.
public struct HubSupportAck: Sendable, Equatable {
    public enum Version: Sendable, Equatable {
        /// No `protocolVersion`: an ack from a daemon older than #1237.
        case absent
        case number(Double)
        /// Present but not a number (null, text, a list, a boolean).
        case unreadable
    }

    public let protocolVersion: Version
    /// Capability names; non-text entries are dropped, and a field that is not a list counts as none.
    public let capabilities: [String]
    public let daemonVersion: String?
    public let composerModelSelection: ComposerModelSelectionMode?

    public init(protocolVersion: Version = .absent, capabilities: [String] = [], daemonVersion: String? = nil,
                composerModelSelection: ComposerModelSelectionMode? = nil) {
        self.protocolVersion = protocolVersion
        self.capabilities = capabilities
        self.daemonVersion = daemonVersion
        self.composerModelSelection = composerModelSelection
    }

    public init(_ ack: HelloAckMessage) {
        self.init(
            protocolVersion: ack.protocolVersion.map { .number(Double($0)) } ?? .absent,
            capabilities: ack.capabilities ?? [],
            daemonVersion: ack.daemonVersion, composerModelSelection: ack.composerModelSelection)
    }

    /// Reads the three fields from a raw `hello_ack` object, tolerating the shapes a hostile or
    /// newer daemon could send. Anything else about the ack is ignored.
    public init(json: WireJSON) {
        guard let object = json.objectValue else {
            self.init(protocolVersion: .unreadable)
            return
        }
        let version: Version
        switch object.value(for: "protocolVersion") {
        case nil: version = .absent
        case .number(let number)?: version = .number(number)
        default: version = .unreadable
        }
        var names: [String] = []
        if case .array(let items)? = object.value(for: "capabilities") {
            for case .string(let name) in items { names.append(name) }
        }
        var daemonVersion: String?
        if case .string(let text)? = object.value(for: "daemonVersion") { daemonVersion = text }
        var composerModelSelection: ComposerModelSelectionMode?
        if case .string(let mode)? = object.value(for: "composerModelSelection") {
            composerModelSelection = ComposerModelSelectionMode(rawValue: mode)
        }
        self.init(protocolVersion: version, capabilities: names, daemonVersion: daemonVersion,
                  composerModelSelection: composerModelSelection)
    }
}

/// Whether a machine supports what a screen needs, from its `hello_ack`.
public enum HubSupport: Sendable, Equatable {
    case supported
    /// `reason` says what failed; `missing` lists the needed capabilities the machine does not
    /// list (empty for a version mismatch); `message` is for the person and names the side to update.
    case unsupported(reason: Reason, missing: [String], message: String)

    public enum Reason: Sendable, Equatable {
        /// The versions differ or cannot be read.
        case protocolVersion
        /// One or more needed capabilities are missing.
        case capabilities
    }

    public var isSupported: Bool { self == .supported }

    public var message: String? {
        if case .unsupported(_, _, let message) = self { return message }
        return nil
    }

    private static let updateMachine = "Update remi on that machine and restart it."
    private static let maxQuotedVersion = 40

    /// Whether the machine behind `ack` supports `needs` for a client that speaks `clientVersion`.
    ///
    /// - No `protocolVersion` is version 1 with no capabilities (a legacy ack).
    /// - A version other than the client's, in either direction, or one that is not a positive
    ///   integer, is unsupported, and the message names the side to update. There is no range.
    /// - A needed capability the machine does not list is unsupported, named by what it does.
    ///
    /// Capability names the client does not know are ignored, so a newer daemon's additions
    /// cannot break an older client.
    public static func check(
        _ ack: HubSupportAck,
        needs: [String] = [],
        clientVersion: Int = ProtocolVersion.current
    ) -> HubSupport {
        let remi = quotedRemi(ack.daemonVersion)
        let version: Double
        switch ack.protocolVersion {
        case .absent: version = Double(ProtocolVersion.versionlessAck)
        case .number(let number): version = number
        case .unreadable: version = .nan
        }
        guard version.isFinite, version == version.rounded(), version >= 1, version <= 9_007_199_254_740_991 else {
            return .unsupported(
                reason: .protocolVersion, missing: [],
                message: "\(remi) sent a protocol version this app cannot read. \(updateMachine) Update this app too.")
        }
        let theirs = Int(version)
        if theirs != clientVersion {
            let update = theirs > clientVersion ? "Update this app." : updateMachine
            return .unsupported(
                reason: .protocolVersion, missing: [],
                message: "\(remi) speaks protocol version \(theirs), and this app speaks version \(clientVersion). \(update)")
        }

        var missing: [String] = []
        for name in needs
        where !missing.contains(where: { WireGuards.same($0, name) })
            && !ack.capabilities.contains(where: { WireGuards.same($0, name) }) {
            missing.append(name)
        }
        if missing.isEmpty { return .supported }
        let cannot = missing.map(HubCapability.cannotText(forName:)).joined(separator: "; ")
        return .unsupported(
            reason: .capabilities, missing: missing, message: "\(remi) cannot \(cannot). \(updateMachine)")
    }

    public static func check(
        _ ack: HubSupportAck,
        needs: [HubCapability],
        clientVersion: Int = ProtocolVersion.current
    ) -> HubSupport {
        check(ack, needs: needs.map(\.rawValue), clientVersion: clientVersion)
    }

    /// "This machine's remi (<version>)", the version escaped and cut, or without it when absent or empty.
    private static func quotedRemi(_ daemonVersion: String?) -> String {
        guard let daemonVersion, !daemonVersion.isEmpty else { return "This machine's remi" }
        return "This machine's remi (\(HubText.oneLine(daemonVersion, limit: maxQuotedVersion)))"
    }
}

/// Text a machine sent, made safe to show.
public enum HubText {
    /// `text` on one line: at most `limit` code points and then "...", with each control and
    /// bidirectional character in its visible form (`PushDisplayText.escape`, plus the newline and tab
    /// that it leaves alone).
    public static func oneLine(_ text: String, limit: Int = 4096) -> String {
        // Cut before escaping, by code point, so the cut never lands inside an escape or a pair.
        let points = text.unicodeScalars
        let isLong = points.count > limit
        return PushDisplayText.escape(isLong ? String(points.prefix(limit)) : text)
            .replacingOccurrences(of: "\n", with: "\\u000A")
            .replacingOccurrences(of: "\t", with: "\\u0009") + (isLong ? "..." : "")
    }
}
