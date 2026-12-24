import Foundation
import Observation

/// The text in one session's message box. Every view of the session shares this one object: the Board
/// tile, the session screen, and the screen that opens after it. So what a late answer does to the
/// draft shows in whichever of them is on screen by then.
@MainActor @Observable
public final class SessionDraft {
    private var value: String
    /// Observed apart from the text, so that a view that only asks this is not drawn for every key.
    public private(set) var isEmpty: Bool
    /// Grows with every change: typed text, also only a space, an image that a person adds or removes,
    /// and a message that is taken out or put back. An image that expires is no change.
    @ObservationIgnored public private(set) var revision: UInt64 = 0
    @ObservationIgnored private var sendRevision: UInt64?
    @ObservationIgnored fileprivate var changed: (() -> Void)?

    public init(_ text: String = "") {
        value = text
        isEmpty = text.isEmpty
    }

    public var text: String {
        get { value }
        set {
            guard !value.utf8.elementsEqual(newValue.utf8) else { return }
            value = newValue
            if isEmpty != newValue.isEmpty { isEmpty = newValue.isEmpty }
            touch()
        }
    }

    func touch() {
        revision &+= 1
        changed?()
    }

    /// A person tapped Send. The send itself starts a moment later, and a key pressed in between already
    /// makes a newer draft.
    public func beginSend() -> UInt64 {
        sendRevision = revision
        return revision
    }

    /// The revision that the send which starts now was tapped at.
    func takeSendRevision() -> UInt64 {
        defer { sendRevision = nil }
        return sendRevision ?? revision
    }

    /// Takes a sent message out, unless the draft changed after `revision`: then what is there is not
    /// the sent text any more. False when it stays.
    @discardableResult
    public func clear(ifUntouchedSince revision: UInt64) -> Bool {
        guard self.revision == revision else { return false }
        text = ""
        return true
    }
}

/// The draft of each session. In memory only; a window that stores the text follows `changes`.
@MainActor @Observable
public final class SessionDrafts {
    @ObservationIgnored private var drafts: [MachineSessionKey: SessionDraft] = [:]
    /// Grows with every change of any draft.
    public private(set) var changes: UInt64 = 0

    public init() {}

    public subscript(key: MachineSessionKey) -> SessionDraft {
        if let draft = drafts[key] { return draft }
        let draft = SessionDraft()
        draft.changed = { [weak self] in self?.changes &+= 1 }
        drafts[key] = draft
        return draft
    }

    /// The drafts that hold text.
    public var texts: [MachineSessionKey: String] { drafts.compactMapValues { $0.isEmpty ? nil : $0.text } }

    /// Text from an earlier run. It never replaces what this run already did with the draft.
    public func restore(_ text: String, for key: MachineSessionKey) {
        let draft = self[key]
        if draft.revision == 0 { draft.text = text }
    }

    func forget(where gone: (MachineSessionKey) -> Bool) {
        for key in Array(drafts.keys) where gone(key) { drafts[key] = nil }
    }
}
