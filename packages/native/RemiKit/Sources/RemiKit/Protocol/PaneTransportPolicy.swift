import Foundation

/// Which routes may carry the terminal-view, file-download and image families
/// (#1639, #1641, #1313, ADR 0053).
///
/// Generic send paths (`RemiConnection.send`, `sendEncodedFrame`) always refuse image-family
/// frames independently; only `RemiConnection`'s dedicated image sender may transmit them, on an
/// admitted signed direct `wss://` child or on a relay child whose own ack takes images.
///
/// ADR 0041, ADR 0042, ADR 0045 and ADR 0047 allow pane/image families only on qualified
/// encrypted transports: a signed, admitted direct `wss://` connection, or the end-to-end
/// encrypted relay. This version enables terminal views (`session_terminal_*`) on direct `wss://`,
/// staged images (`image_upload_*`) on direct `wss://` and on the relay, and insertion into a draft
/// (`image_insert_*`) on direct `wss://`. Plain `ws://`, file downloads (`file_fetch_*`) and
/// terminal views on the relay stay off. Tests inject another policy through the store's internal
/// seam; public callers always use `current`.
public struct PaneTransportPolicy: Sendable, Equatable {
    /// Opt-in capability declared in `hello.clientCapabilities` and required as a positive server
    /// echo on the exact signed WSS attached Claude child (#1313).
    public static let nativeImageIngressCapability = "native_image_ingress"

    /// Whether an admitted direct `wss://` route may carry `session_terminal_*`.
    public let directTerminalView: Bool
    /// Whether an admitted direct `wss://` route may carry `file_fetch_*`.
    public let directFileDownload: Bool
    /// Whether an admitted direct `wss://` child may carry native image staging and insertion.
    public let directImages: Bool
    /// Whether a relay child may carry staged images (Q3). A flag of its own: `relaySemanticChild`
    /// would open terminal views and file downloads on the relay too.
    public let relayImages: Bool
    /// The app can open a relay child that carries terminal views and file downloads.
    public let relaySemanticChild: Bool

    /// Convenience summary: true only when direct WSS may carry both terminal and file pane families.
    public var directSecureTransport: Bool { directTerminalView && directFileDownload }

    public init(
        directTerminalView: Bool,
        directFileDownload: Bool,
        directImages: Bool = false,
        relayImages: Bool = false,
        relaySemanticChild: Bool
    ) {
        self.directTerminalView = directTerminalView
        self.directFileDownload = directFileDownload
        self.directImages = directImages
        self.relayImages = relayImages
        self.relaySemanticChild = relaySemanticChild
    }

    init(directSecureTransport: Bool, relaySemanticChild: Bool) {
        self.init(
            directTerminalView: directSecureTransport,
            directFileDownload: directSecureTransport,
            directImages: directSecureTransport,
            relaySemanticChild: relaySemanticChild
        )
    }

    public static let current = PaneTransportPolicy(
        directTerminalView: true,
        directFileDownload: false,
        directImages: true,
        relayImages: true,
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
    static let imageRelayBlockedReason =
        "Image attachments do not yet work over the relay in this version of the app."
    static let imageInsecureDirectReason =
        "Image attachments need a signed secure connection."
    static let imageDisabledReason =
        "Image attachments are disabled in this version of the app."

    /// Why a route cannot carry the requested capability (or all pane families when nil), or nil when eligible.
    func reason(viaRelay: Bool, secure: Bool = false, needs capability: HubCapability? = nil) -> String? {
        let isImage = capability == .imageStaging || capability == .imageInsertion
        if viaRelay {
            // A staged image alone: writing one into a draft stays a direct route's.
            if capability == .imageStaging { return relayImages ? nil : Self.imageRelayBlockedReason }
            if capability == .imageInsertion { return Self.imageRelayBlockedReason }
            return relaySemanticChild ? nil : Self.relayBlockedReason
        }
        guard secure else {
            return isImage ? Self.imageInsecureDirectReason : Self.insecureDirectReason
        }
        switch capability {
        case .terminalView:
            return directTerminalView ? nil : Self.terminalDisabledReason
        case .fileDownload:
            return directFileDownload ? nil : Self.fileDownloadDisabledReason
        case .imageStaging, .imageInsertion:
            return directImages ? nil : Self.imageDisabledReason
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
