import Foundation

/// Why Terminal shows no picture, as a closed list (T1b). Each has a title, one sentence and one action,
/// and none claims more than this app or the machine can prove: what nobody can name is `unavailable`.
///
/// A busy machine is not in the list until the app has asked again three times.
public enum TerminalReason: String, Sendable, Equatable, CaseIterable {
    /// The app has no connection to the computer.
    case offline
    /// The computer waits for its owner to allow this device.
    case approval
    /// The key, the profile or the session is not the one this app had before.
    case identityChanged
    /// The computer's remi does not route terminals, or speaks an older protocol.
    case machineOutdated
    /// The session was started by a remi that knows no terminals.
    case sessionOutdated
    /// The computer uses a newer protocol than this app supports.
    case appOutdated
    /// Chat is on a plain connection and this computer is not paired over the relay.
    case needsEncryption
    /// The person allows this computer only connections that cannot carry a picture.
    case relayNotAllowed
    /// The relay did not reach the computer.
    case relayUnreachable
    /// The computer answers, and the session does not.
    case sessionUnreachable
    /// The agent has not named its conversation yet.
    case notStarted
    /// `[daemon.panes].terminal_view` was off when the session started.
    case viewingOff
    /// The session started without a capture of its screen, or lost it.
    case notCaptured
    /// The agent runs without a terminal.
    case noTerminal
    /// Every place for a captured screen was taken when the session started.
    case allPlacesTaken
    case storageUnavailable
    case busy
    /// The screen holds something that the read-only view cannot show safely.
    case unsupportedScreen
    /// The session went on to another conversation while the view was open.
    case conversationChanged
    /// The view ended: its time was over, or no answer came.
    case stopped
    /// Screen capture paused temporarily after heavy output or out-of-range window dimensions; resumes on a full-viewport reset.
    case suspended
    /// Chat is on an unencrypted non-Tailscale direct route and a permitted plain Tailscale route is configured.
    case useTailscale
    case sessionEnded
    /// The computer gave no reason.
    case unavailable

    /// The one thing to do about it.
    public enum Action: Sendable, Equatable {
        case reconnect
        case checkApproval
        case tryAgain
        case pairRelay
        case allowRelay
        case useTailscale
        case copySetting
        case openChat

        public var title: String {
            switch self {
            case .reconnect: "Reconnect"
            case .checkApproval: "Check again"
            case .tryAgain: "Try again"
            case .pairRelay: "Pair over the relay"
            case .allowRelay: "Allow the relay"
            case .useTailscale: "Switch to Tailscale"
            case .copySetting: "Copy the setting"
            case .openChat: "Open Chat"
            }
        }
    }

    /// The lines for the computer's settings file. The only place where the app shows a config key.
    public static let setting = "[daemon.panes]\nterminal_view = true"

    public var action: Action {
        switch self {
        case .offline, .identityChanged: .reconnect
        case .approval: .checkApproval
        case .needsEncryption: .pairRelay
        case .relayNotAllowed: .allowRelay
        case .useTailscale: .useTailscale
        case .viewingOff: .copySetting
        case .relayUnreachable, .sessionUnreachable, .notStarted, .busy, .conversationChanged, .stopped, .suspended: .tryAgain
        case .machineOutdated, .sessionOutdated, .appOutdated, .notCaptured, .noTerminal,
             .allPlacesTaken, .storageUnavailable, .unsupportedScreen, .sessionEnded, .unavailable: .openChat
        }
    }

    /// `machine` is the computer's name as the app shows it.
    public func title(machine: String) -> String {
        switch self {
        case .offline: "\(machine) is offline"
        case .approval: "Allow this device on \(machine)"
        case .identityChanged: "\(machine) could not be verified"
        case .machineOutdated: "Update remi on \(machine)"
        case .sessionOutdated: "This session is from an older remi"
        case .appOutdated: "Update this app"
        case .needsEncryption: "Terminal needs an encrypted connection"
        case .relayNotAllowed: "Terminal needs the relay"
        case .useTailscale: "Switch to Tailscale for Terminal"
        case .relayUnreachable: "The relay did not reach \(machine)"
        case .sessionUnreachable: "This session does not answer"
        case .notStarted: "No conversation yet"
        case .viewingOff: "Terminal viewing is off on \(machine)"
        case .notCaptured, .unavailable: "Terminal is not available for this session"
        case .noTerminal: "This session has no terminal"
        case .allPlacesTaken: "Too many terminals"
        case .storageUnavailable: "Terminal storage is unavailable"
        case .busy: "Terminal is busy"
        case .unsupportedScreen: "This screen cannot be shown"
        case .conversationChanged: "The conversation changed"
        case .stopped: "Terminal stopped"
        case .suspended: "Terminal is paused"
        case .sessionEnded: "This session has ended"
        }
    }

    public func sentence(machine: String) -> String {
        switch self {
        case .offline: "Terminal comes back with the connection."
        case .approval: "\(machine) waits for you to allow this device there."
        case .identityChanged: "Its key or this session is not the one from before."
        case .machineOutdated: "Its version cannot show a terminal here."
        case .sessionOutdated: "Sessions you start after the update show their terminal."
        case .appOutdated: "This version and \(machine) do not understand each other."
        case .needsEncryption: "Pair \(machine) over the relay to see it. Chat stays as it is."
        case .relayNotAllowed: "You chose to reach \(machine) without it."
        case .useTailscale: "This direct connection is unencrypted, and \(machine) has a Tailscale address configured."
        case .relayUnreachable: "Check that the relay is on there."
        case .sessionUnreachable: "\(machine) is connected, but this session is not."
        case .notStarted: "The agent has not started one. It may be waiting for an answer on \(machine)."
        case .viewingOff: "Turn it on in the settings file on \(machine). It works for sessions you start after that."
        case .notCaptured: "Start a new session to see its terminal."
        case .noTerminal: "The agent runs without one."
        case .allPlacesTaken: "Free a terminal slot on \(machine), then start a new session."
        case .storageUnavailable: "Check the terminal status on \(machine)."
        case .busy: "\(machine) is busy with other terminals. Try again in a moment."
        case .unsupportedScreen: "Open the terminal on \(machine) to see this screen."
        case .conversationChanged: "Open the terminal again for the new one."
        case .stopped: "No picture came for a while."
        case .suspended: "Capture paused during heavy output or a window size limit and returns on the next full reset."
        case .sessionEnded: "Its terminal is gone. The conversation is in Chat."
        case .unavailable: "\(machine) did not say why."
        }
    }
}

/// Why a session offers no terminal, as its own `hello_ack` says it (`terminalUnavailable`). A name that
/// this app does not know is read as no reason.
public enum TerminalUnavailable: String, Sendable, Equatable, CaseIterable {
    case off
    case notCaptured = "not_captured"
    case noTerminal = "no_terminal"
    case noPlace = "no_place"
    case storageUnavailable = "storage_unavailable"
    case unsupportedScreen = "unsupported_screen"
    case suspended
}

extension TerminalReason {
    init(_ unavailable: TerminalUnavailable) {
        self = switch unavailable {
        case .off: .viewingOff
        case .notCaptured: .notCaptured
        case .noTerminal: .noTerminal
        case .noPlace: .allPlacesTaken
        case .storageUnavailable: .storageUnavailable
        case .unsupportedScreen: .unsupportedScreen
        case .suspended: .suspended
        }
    }
}
