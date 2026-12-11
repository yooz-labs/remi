import Foundation

/// Which routes may carry the terminal-view and file-download families (#1639, #1641).
/// Image-family frames have a separate refusal in `RemiConnection` and are not enabled by this policy.
///
/// ADR 0045 and ADR 0047 allow pane families only on qualified encrypted transports: a signed,
/// admitted direct `wss://` connection, or a future end-to-end encrypted relay semantic child
/// (phase B4). This version enables direct `wss://` terminal views (`session_terminal_*`) only,
/// while keeping plain `ws://`, relay routes, file downloads (`file_fetch_*`) and image frames
/// disabled. Tests inject another policy through the store's internal seam; public callers always
/// use `current`.
public struct PaneTransportPolicy: Sendable, Equatable {
    /// Whether an admitted direct `wss://` route may carry `session_terminal_*`.
    public let directTerminalView: Bool
    /// Whether an admitted direct `wss://` route may carry `file_fetch_*`.
    public let directFileDownload: Bool
    /// The app can open a relay child that carries these families end to end encrypted.
    public let relaySemanticChild: Bool

    /// Convenience summary: true only when direct WSS may carry both pane families.
    public var directSecureTransport: Bool { directTerminalView && directFileDownload }

    public init(directTerminalView: Bool, directFileDownload: Bool, relaySemanticChild: Bool) {
        self.directTerminalView = directTerminalView
        self.directFileDownload = directFileDownload
        self.relaySemanticChild = relaySemanticChild
    }

    init(directSecureTransport: Bool, relaySemanticChild: Bool) {
        self.init(
            directTerminalView: directSecureTransport,
            directFileDownload: directSecureTransport,
            relaySemanticChild: relaySemanticChild
        )
    }

    public static let current = PaneTransportPolicy(
        directTerminalView: true,
        directFileDownload: false,
        relaySemanticChild: false
    )

    static let relayBlockedReason =
        "Terminal views and file downloads do not yet work over the relay in this version of the app."
    static let insecureDirectReason =
        "Terminal views need a signed secure connection."
    static let terminalDisabledReason =
        "Terminal views are disabled in this version of the app."
    static let fileDownloadDisabledReason =
        "File downloads are not yet enabled in this version of the app."

    /// Why a route cannot carry the requested capability (or all pane families when nil), or nil when eligible.
    func reason(viaRelay: Bool, secure: Bool = false, needs capability: HubCapability? = nil) -> String? {
        if viaRelay {
            return relaySemanticChild ? nil : Self.relayBlockedReason
        }
        guard secure else {
            return Self.insecureDirectReason
        }
        switch capability {
        case .terminalView:
            return directTerminalView ? nil : Self.terminalDisabledReason
        case .fileDownload:
            return directFileDownload ? nil : Self.fileDownloadDisabledReason
        case nil:
            return directSecureTransport ? nil : Self.fileDownloadDisabledReason
        default:
            return nil
        }
    }

    func reason(for endpoint: MachineEndpoint, needs capability: HubCapability? = nil) -> String? {
        let isSecure = endpoint.relayPin == nil && endpoint.secure && endpoint.webSocketURL?.scheme == "wss"
        return reason(viaRelay: endpoint.relayPin != nil, secure: isSecure, needs: capability)
    }

    public static func blockReason(for endpoint: MachineEndpoint, needs capability: HubCapability) -> String? {
        current.reason(for: endpoint, needs: capability)
    }

    public static func blockReason(for endpoint: MachineEndpoint) -> String? {
        current.reason(for: endpoint)
    }
}

/// A gated frame was refused before sending because its route or message type is unavailable.
/// Generic senders also throw this when they refuse image-family frames.
public struct PaneTransportBlocked: Error, Sendable, Equatable {
    public let reason: String
}
