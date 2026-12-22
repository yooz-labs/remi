import Foundation

/// Explicit remote chat mode for a session (`SessionChatMode` in `packages/shared/src/harness.ts`).
/// Additive under `protocolVersion = 1`; unknown wire values decode to `nil` on containing messages.
public enum SessionChatMode: String, Codable, Sendable, Equatable, CaseIterable {
    case ptyGuarded = "pty_guarded"
    case structured = "structured"
    case acpPrompt = "acp_prompt"
    case readOnly = "read_only"

    /// Derives the chat mode for an older daemon that omits `chatMode` or sends an unknown value.
    public static func legacy(harness: String?, acceptsTypedChat: Bool?) -> SessionChatMode {
        switch harness?.lowercased() {
        case "codex":
            return acceptsTypedChat == false ? .readOnly : .structured
        case "agy":
            return acceptsTypedChat == true ? .acpPrompt : .readOnly
        case nil, "claude":
            return acceptsTypedChat == false ? .readOnly : .ptyGuarded
        default:
            return acceptsTypedChat == true ? .ptyGuarded : .readOnly
        }
    }
}

/// Transport route category used by unified composer readiness.
public enum ComposerRouteMode: String, Sendable, Equatable {
    case direct
    case relay
    case offline
}

/// Transport connection state used by unified composer readiness.
public enum ComposerConnectionState: String, Sendable, Equatable {
    case connected
    case connecting
    case offline
}

/// One unified composer readiness state across Claude (`pty_guarded`), Codex (`structured`),
/// Antigravity ACP (`acp_prompt`), and read-only (`read_only`) sessions on Direct and Relay routes.
public enum UnifiedComposerReadiness: Sendable, Equatable {
    case ready(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case connecting(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case waitingForThread(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case submitting(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case needsReconnect(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case readOnly(chatMode: SessionChatMode, routeMode: ComposerRouteMode)
    case unavailable(chatMode: SessionChatMode, routeMode: ComposerRouteMode)

    public var isReady: Bool {
        if case .ready = self { return true }
        return false
    }

    public var chatMode: SessionChatMode {
        switch self {
        case .ready(let mode, _),
             .connecting(let mode, _),
             .waitingForThread(let mode, _),
             .submitting(let mode, _),
             .needsReconnect(let mode, _),
             .readOnly(let mode, _),
             .unavailable(let mode, _):
            return mode
        }
    }

    public var routeMode: ComposerRouteMode {
        switch self {
        case .ready(_, let route),
             .connecting(_, let route),
             .waitingForThread(_, let route),
             .submitting(_, let route),
             .needsReconnect(_, let route),
             .readOnly(_, let route),
             .unavailable(_, let route):
            return route
        }
    }

    /// Projects unified composer readiness from resolved chat mode, route mode, and attachment state.
    public static func project(
        chatMode: SessionChatMode,
        routeMode: ComposerRouteMode,
        connectionState: ComposerConnectionState = .connected,
        isLiveSession: Bool,
        isQueued: Bool = false,
        acceptsTypedChat: Bool?,
        signedDirectAttached: Bool,
        structuredState: StructuredChatComposerState?
    ) -> UnifiedComposerReadiness {
        switch chatMode {
        case .structured:
            guard isLiveSession, !isQueued else {
                return .readOnly(chatMode: .structured, routeMode: routeMode)
            }
            switch structuredState {
            case .ready:
                return .ready(chatMode: .structured, routeMode: routeMode)
            case .connecting:
                return .connecting(chatMode: .structured, routeMode: routeMode)
            case .waitingForThread:
                return .waitingForThread(chatMode: .structured, routeMode: routeMode)
            case .submitting:
                return .submitting(chatMode: .structured, routeMode: routeMode)
            case .needsReconnect:
                return .needsReconnect(chatMode: .structured, routeMode: routeMode)
            case .unavailable, nil:
                return .unavailable(chatMode: .structured, routeMode: routeMode)
            }

        case .acpPrompt:
            guard isLiveSession else {
                return .readOnly(chatMode: .acpPrompt, routeMode: routeMode)
            }
            if routeMode == .relay {
                return .unavailable(chatMode: .acpPrompt, routeMode: .relay)
            }
            if acceptsTypedChat == false {
                return .unavailable(chatMode: .acpPrompt, routeMode: routeMode)
            }
            if isQueued {
                return .readOnly(chatMode: .acpPrompt, routeMode: routeMode)
            }
            if connectionState == .connecting {
                return .connecting(chatMode: .acpPrompt, routeMode: routeMode)
            }
            if connectionState != .connected {
                return .unavailable(chatMode: .acpPrompt, routeMode: routeMode)
            }
            if routeMode == .direct && signedDirectAttached {
                return .ready(chatMode: .acpPrompt, routeMode: .direct)
            }
            return .unavailable(chatMode: .acpPrompt, routeMode: routeMode)

        case .ptyGuarded:
            guard isLiveSession, !isQueued, acceptsTypedChat != false else {
                return .readOnly(chatMode: .ptyGuarded, routeMode: routeMode)
            }
            if connectionState == .connecting {
                return .connecting(chatMode: .ptyGuarded, routeMode: routeMode)
            }
            if connectionState != .connected {
                return .unavailable(chatMode: .ptyGuarded, routeMode: routeMode)
            }
            return .ready(chatMode: .ptyGuarded, routeMode: routeMode)

        case .readOnly:
            return .readOnly(chatMode: .readOnly, routeMode: routeMode)
        }
    }
}
