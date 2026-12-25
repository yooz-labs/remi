import Foundation
import Observation

/// One tap on Send, taken down before anything else can happen: the text, the revision of the draft that
/// held it, and the image that was on it. The send reads only this, never the draft.
public struct SessionSendIntent: Sendable {
    let id = UUID()
    public let key: MachineSessionKey
    public let text: String
    let revision: UInt64
    let image: AttachedImage
    let modelChoice: ComposerDraftModelChoice?
}

/// The chip of a draft at one moment, and which upload it stands for. A chip without one can not go out.
struct AttachedImage: Sendable {
    var state = ImageAttachmentState.idle
    var uploadID: UUID?

    var isOnDraft: Bool { ComposerImage(state) != .none }
}

/// The text in one session's message box. Every view of the session shares this one object: the Board
/// tile, the session screen, and the screen that opens after it. So what a late answer does to the
/// draft shows in whichever of them is on screen by then.
@MainActor @Observable
public final class SessionDraft {
    private let key: MachineSessionKey
    private var value: String
    /// Observed apart from the text, so that a view that only asks this is not drawn for every key.
    public private(set) var isEmpty: Bool
    /// Grows with every change: typed text, also only a space, an image that a person adds or removes,
    /// and a message that is taken out or put back. An image that expires is no change.
    @ObservationIgnored public private(set) var revision: UInt64 = 0
    /// The one message of this session that is being sent, from the tap until its first result.
    private var sending: UUID?
    public internal(set) var modelChoice: ComposerDraftModelChoice?
    public internal(set) var modelChoiceNotice: String?
    @ObservationIgnored fileprivate var changed: (() -> Void)?
    @ObservationIgnored fileprivate var attachedImage: (() -> AttachedImage)?

    public init(_ text: String = "", key: MachineSessionKey = MachineSessionKey(machineID: "", sessionID: "")) {
        self.key = key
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

    public var isSending: Bool { sending != nil }

    /// A person tapped Send, on any screen that shows this draft. Nil while another message of the session
    /// is being sent. `text` is the draft as the message box prepared it.
    public func beginSend(_ text: String) -> SessionSendIntent? {
        guard sending == nil else { return nil }
        let intent = SessionSendIntent(key: key, text: text, revision: revision, image: attachedImage?() ?? AttachedImage(),
                                       modelChoice: modelChoice)
        sending = intent.id
        return intent
    }

    func isSending(_ intent: SessionSendIntent) -> Bool { sending == intent.id }

    /// The first result of that message is there. A taken one leaves the draft, unless that is a newer one.
    public func endSend(_ intent: SessionSendIntent, taken: Bool) {
        guard isSending(intent) else { return }
        sending = nil
        if taken { clear(ifUntouchedSince: intent.revision) }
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
    @ObservationIgnored private var ended: Set<MachineSessionKey> = []
    @ObservationIgnored var attachedImage: ((MachineSessionKey) -> AttachedImage)?
    /// Grows with every change of any draft.
    public private(set) var changes: UInt64 = 0

    public init() {}

    public subscript(key: MachineSessionKey) -> SessionDraft {
        if let draft = drafts[key] { return draft }
        let draft = SessionDraft(key: key)
        draft.changed = { [weak self] in self?.changes &+= 1 }
        draft.attachedImage = { [weak self] in self?.attachedImage?(key) ?? AttachedImage() }
        drafts[key] = draft
        return draft
    }

    func existing(_ key: MachineSessionKey) -> SessionDraft? { drafts[key] }

    /// The drafts that hold text.
    public var texts: [MachineSessionKey: String] { drafts.compactMapValues { $0.isEmpty ? nil : $0.text } }

    /// Text from an earlier run. It never replaces what this run already did with the draft, and it does
    /// not come back for a session that ended in this run.
    public func restore(_ text: String, for key: MachineSessionKey) {
        guard !ended.contains(key) else { return }
        let draft = self[key]
        if draft.revision == 0 { draft.text = text }
    }

    /// The session has ended for certain. A session that is missing from a list, or whose connection was
    /// lost, has not.
    func end(_ key: MachineSessionKey) {
        ended.insert(key)
        forget { $0 == key }
    }

    /// Empties them first, so that every screen and every stored copy follows.
    func forget(where gone: (MachineSessionKey) -> Bool) {
        for key in Array(drafts.keys) where gone(key) { drafts.removeValue(forKey: key)?.text = "" }
    }
}
