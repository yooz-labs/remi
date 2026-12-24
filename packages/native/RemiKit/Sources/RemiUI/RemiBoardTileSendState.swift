import RemiKit

/// Transient send feedback held only in memory and never persisted. A tile owns its local fallback,
/// while a containing screen may own keyed state when layout changes can rebuild the tile. A
/// retry sets `isSending` and preserves an earlier failure notice; a failure completion keeps that
/// notice, while a successful completion clears the state. The screen drops the entry when the
/// session is pruned. If both flags are true, sending wins.
public struct RemiBoardTileSendState: Equatable, Sendable {
    /// Whether the tile's current message is still being sent, even if an earlier failure remains visible.
    public let isSending: Bool
    /// Whether the most recent completed send failed; a retry preserves this notice while in flight.
    public let sendFailed: Bool

    /// Creates send feedback for a tile.
    /// - Parameters:
    ///   - isSending: Whether a send is in flight.
    ///   - sendFailed: Whether the most recent send failed.
    public init(isSending: Bool = false, sendFailed: Bool = false) {
        self.isSending = isSending
        self.sendFailed = sendFailed
    }
}

/// Pure decisions shared by Board tiles and their containing screens.
public enum RemiBoardTileStateRules {
    /// Returns whether a live tile may send its current draft.
    /// - Parameters:
    ///   - draft: The text currently in the tile's composer.
    ///   - isLive: Whether the session can accept a message.
    ///   - state: The tile's current transient send feedback.
    ///   - acceptsTypedChat: Whether the native store permits Send on this session’s route.
    ///   - composer: The session's message box on the composer contract, which then decides alone.
    static func canSend(
        draft: String, isLive: Bool, state: RemiBoardTileSendState, acceptsTypedChat: Bool = true,
        structuredChat: Bool = false, composer: ComposerPresentation? = nil
    ) -> Bool {
        if let composer { return isLive && !state.isSending && composer.allowsSend(draft) }
        return isLive
            && acceptsTypedChat
            && !state.isSending
            && (structuredChat ? !draft.isEmpty : !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    /// The tile's text once a send has ended. Only a taken message leaves it, and text typed in the
    /// meantime is not the sent one.
    static func draft(_ current: String, afterSending sent: String, taken: Bool) -> String {
        taken && current.utf8.elementsEqual(sent.utf8) ? "" : current
    }

    /// Chooses screen-owned state when supplied, preserving a tile's local state otherwise.
    /// - Parameters:
    ///   - external: Optional state owned by a containing screen.
    ///   - fallback: The tile's own state when no external state is supplied.
    static func selectedSendState(
        external: RemiBoardTileSendState?,
        fallback: RemiBoardTileSendState
    ) -> RemiBoardTileSendState {
        external ?? fallback
    }

    /// Applies one send-state update without recreating a key after its entry was pruned.
    /// Sending takes precedence when both flags are set. A failure only replaces an existing entry,
    /// so a late failure completion cannot resurrect a dropped session; an idle state removes it.
    /// - Parameters:
    ///   - state: The incoming send state.
    ///   - key: The tile key that owns the state.
    ///   - states: The current in-memory send-state dictionary.
    /// - Returns: The updated dictionary.
    public static func storing(
        _ state: RemiBoardTileSendState,
        forKey key: String,
        in states: [String: RemiBoardTileSendState]
    ) -> [String: RemiBoardTileSendState] {
        var updated = states
        if state.isSending {
            updated[key] = state
        } else if state.sendFailed {
            if updated[key] != nil { updated[key] = state }
        } else {
            updated[key] = nil
        }
        return updated
    }

    /// Keeps focus only when that key still has a composer after a layout change.
    /// - Parameters:
    ///   - focusedKey: The key focused before the tile container changed.
    ///   - composerKeys: Keys with working composers in the new layout.
    public static func focusAfterLayoutChange(focusedKey: String?, composerKeys: Set<String>) -> String? {
        guard let focusedKey, composerKeys.contains(focusedKey) else { return nil }
        return focusedKey
    }

    /// The tile focus moves to after a send, read from the composer order current when the send
    /// returns, never from one captured before it: a session-list update during the send can make
    /// the next tile read-only (#1881 P2).
    /// - Parameters:
    ///   - key: The tile that sent.
    ///   - composerOrder: The current order of tiles with a working composer.
    public static func focusAfterSend(from key: String, composerOrder: [String]) -> String? {
        RemiBoardOrder.next(after: key, in: composerOrder)
    }

    /// Whether a pending focus target still has a composer at the moment focus is assigned; checked
    /// again after the scroll delay, because the tile can turn read-only during it (#1881 P2).
    public static func canFocus(_ key: String, composerOrder: [String]) -> Bool {
        composerOrder.contains(key)
    }
}
