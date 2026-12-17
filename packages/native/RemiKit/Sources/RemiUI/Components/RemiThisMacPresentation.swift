import RemiKit

/// The same copy and actions are used by first run, the menu and Settings.
public struct RemiThisMacPresentation: Equatable, Sendable {
    public enum Action: String, Hashable, Sendable {
        case check = "Check again"
        case add = "Add this Mac"
        case pastePairingLink = "Paste pairing link"
        case open = "Open"
        case forget = "Forget machine…"
        case connectMoved = "Use this port"
    }

    public static let install = "brew install yooz-labs/tap/remi"
    public static let start = "remi start"
    public static let autostart = "remi --install"
    public static let pair = "remi pair"

    public let title: String
    public let detail: String
    public let commands: [String]
    public let actions: [Action]
    public let warning: Bool

    public init(title: String, detail: String, commands: [String] = [], actions: [Action] = [], warning: Bool = false) {
        self.title = title
        self.detail = detail
        self.commands = commands
        self.actions = actions
        self.warning = warning
    }

    public static func resolve(_ responder: LocalHubResponder?, match: LocalHubMatch, appFingerprint: String) -> Self {
        guard let responder else {
            return .init(title: "Remi isn't running on this Mac",
                detail: "Run these commands in Terminal to set up Remi. The last command enables start at login.",
                commands: [install, start, autostart], actions: [.check])
        }
        let address = "Port \(responder.port)"
        guard responder.canAdd, let fingerprint = responder.fingerprint else {
            let warning = responder.authRequired
                ? "Remi did not provide a machine fingerprint. Check its authentication setup."
                : "This Remi listener does not check devices. Enable authentication on this Mac to connect."
            return .init(title: "Remi is running on this Mac", detail: "\(address). \(warning)",
                actions: [.check], warning: true)
        }
        let shortPin = String(fingerprint.prefix(8))
        let hint = "\(address) · Fingerprint \(shortPin)"
        switch match {
        case .unsaved:
            return .init(title: "Remi is running on this Mac", detail: hint, actions: [.add, .check])
        case .changed(_, let savedFingerprint):
            let oldPin = RemiDisplayText.escape(String(savedFingerprint.unicodeScalars.prefix(8)))
            return .init(title: "A different Remi answers on this Mac",
                detail: "\(address). Saved \(oldPin); found \(shortPin). To add the new machine, forget the saved machine first.",
                actions: [.forget, .check], warning: true)
        case .moved(_, let allowsLocal):
            return .init(title: "Remi is running on a new port",
                detail: allowsLocal ? hint : "\(hint). Review the saved machine in Settings to use this port.",
                actions: allowsLocal ? [.connectMoved, .check] : [.check])
        case .saved(_, .waitingForApproval, _):
            return .init(title: "Waiting for approval on this Mac",
                detail: "In Terminal, compare this app's fingerprint (\(appFingerprint.prefix(8))) with the pending key. Approve it, or run remi pair and paste its link.",
                commands: ["remi authorize \(appFingerprint) --label \"Remi for Mac\"", "remi keys", pair],
                actions: [.check, .pastePairingLink])
        case .saved(_, _, .standalone):
            return .init(title: "Remi session on this Mac",
                detail: "\(hint). Start a hub to see this Mac's sessions together.", commands: [start], actions: [.check])
        case .saved(_, _, .hub(let support, let facts)):
            if case .unsupported(let reason, _, let message) = support {
                return .init(title: reason == .protocolVersion ? "Remi protocol mismatch" : "Remi feature unavailable",
                    detail: message, warning: true)
            }
            let version = facts?.hubVersion.map {
                RemiDisplayText.escape(String(String.UnicodeScalarView($0.unicodeScalars.prefix(40))))
            }
            let title = version.flatMap { $0.isEmpty ? nil : "This Mac, remi \($0)" } ?? "This Mac, Remi hub"
            switch facts?.autostart {
            case .installed:
                return .init(title: title, detail: "Set to start at login.", actions: [.open])
            case .some(.none):
                return .init(title: title, detail: "Runs until you log out. To enable start at login, run:",
                    commands: [autostart], actions: [.open])
            case nil:
                return .init(title: title, detail: "Start at login is unknown.", actions: [.open])
            }
        case .saved:
            return .init(title: "Remi is running on this Mac",
                detail: "\(hint). Waiting for a verified hub connection.", actions: [.check])
        }
    }
}

extension RemiThisMacPresentation {
    public static func hubState(_ responder: LocalHubResponder?, match: LocalHubMatch, scanned: Bool) -> String {
        guard scanned else { return "Checking for Remi" }
        guard let responder else { return "Remi not found" }
        guard responder.canAdd else { return "Authentication unavailable" }
        switch match {
        case .saved(_, .connected, .hub(let support, _)):
            return support.isSupported ? "Hub connected" : "Hub protocol mismatch"
        case .saved(_, .connected, .standalone): return "Standalone session"
        case .saved(_, .waitingForApproval, _): return "Waiting for approval"
        case .saved(_, .connecting, _): return "Connecting"
        case .saved: return "Hub disconnected"
        case .changed: return "Hub identity changed"
        case .moved: return "Hub moved to a new port"
        case .unsaved: return "Hub needs pairing"
        }
    }

    public static func keepAwakeState(_ state: LocalHubStatus.Level1) -> String {
        switch state {
        case .holding: "Keeping this Mac awake"
        case .idle: "Idle"
        case .off: "Off"
        case .unsupported: "Unsupported"
        case .unknown: "Unknown"
        }
    }
}
