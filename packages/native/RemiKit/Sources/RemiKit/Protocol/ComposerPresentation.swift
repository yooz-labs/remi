import Foundation

/// The sentences of the message box, for every harness and every surface (ADR 0053).
/// `packages/web` uses the same ones.
public enum ComposerCopy {
    public static let connecting = "Connecting"
    public static let sending = "Sending"
    public static let sendingElsewhere = "Another message to this machine is being sent."
    public static let unavailable = "This session takes no messages from Remi."
    public static let offline = "This session is not connected."
    public static let waitingPrompt = "Answer the waiting prompt before sending another message."
    public static let queued = "Queued. It will be sent when this turn ends."
    public static let lostWhileQueued = "Connection lost while queued. Check the session before you send again."
    public static let imageExpired = "Image expired. Add it again."
    /// On the older path, which sends no image of the message box.
    public static let removeImage = "Remove the image to send the text alone."
    public static let computerDraft = "There is unsent text at the computer."
    public static let clearConfirm = "Text typed at the computer will be lost."
    public static let clearingComputerDraft = "Clearing the message box at the computer."
    public static let clearAction = "Clear it..."
    public static let clearConfirmAction = "Clear"
    public static let keepAction = "Keep"
    public static let closeAction = "Close"

    public static func sentence(_ outcome: ComposerClearOutcome) -> String? {
        switch outcome {
        case .cleared: nil
        case .uncertain: "Check the computer to see whether its message box cleared."
        case .refused(.busy): "Wait until the agent is idle before clearing its message box."
        case .refused(.promptUp): "Answer the waiting prompt before clearing the message box."
        case .refused(.tooSoon): "Wait five seconds after Ctrl-C before trying again."
        case .refused(.notNeeded): "The message box at the computer is already empty."
        case .refused(.unsupported): "This agent does not support clearing its message box remotely."
        case .refused(.unavailable): "The message box at the computer is unavailable."
        }
    }

    public static func sentence(_ code: ComposerRefusal) -> String {
        switch code {
        case .malformed: "This message could not be read. Your message was not sent."
        case .unavailable: "This session cannot take a message right now. Your message was not sent."
        case .starting: "The agent is still starting. Your message was not sent."
        case .bindingChanged: "The conversation has changed. Check it first. Your message was not sent."
        case .promptUp: "Answer the waiting prompt first. Your message was not sent."
        case .tuiBusy: "There may be unsent text in the terminal. Clear it there, or send a short message there. Your message was not sent."
        case .busy: "The agent is working. Your message was not sent."
        case .queueFull: "Too many messages are waiting. Your message was not sent."
        case .queueExpired: "The message waited too long. Your message was not sent."
        case .conflict: "The session already had this message. It was not sent again."
        case .sequence: "This connection cannot send any more. Reconnect first. Your message was not sent."
        case .unsupported: "This agent takes no images. Your message was not sent."
        case .attachmentUnavailable: "The image is no longer there. Add it again. Your message was not sent."
        case .shellText: "A message that starts with ! would run as a shell command. Your message was not sent."
        }
    }

    public static func sentence(_ code: ComposerUncertainty) -> String {
        switch code {
        case .partialInput: "Some text may be in the terminal. Check it before you send again."
        case .deliveryUnknown, .receiptExpired, .conflict:
            "The message may have arrived. Check the session before you send again."
        }
    }
}

/// What the message box says after a send that did not go out. The draft is still there.
public enum ComposerNotice: Sendable, Equatable {
    case refused(ComposerRefusal)
    case connecting, stillSending, clearing, tooLong, historyFull
    case imageNotReady, imageFailed, imageExpired
    /// The stored device key is not the one that this connection was made with, or cannot be read.
    case deviceKeyUnproven

    public var sentence: String {
        switch self {
        case .refused(let code): ComposerCopy.sentence(code)
        case .connecting: "Still connecting to this session. Your message was not sent."
        case .stillSending: "Another message is still being sent. Your message was not sent."
        case .clearing: "The message box is being cleared. Your message was not sent."
        case .tooLong: "A message can have at most 16 KB of text. Your message was not sent."
        case .historyFull: MachineStore.outgoingCapacityMessage
        case .imageNotReady: "The image is not ready yet. Your message was not sent."
        case .imageFailed: "The image did not upload. Remove it or add it again. Your message was not sent."
        case .imageExpired: "\(ComposerCopy.imageExpired) Your message was not sent."
        case .deviceKeyUnproven: "Remi could not confirm this device's identity key. Quit Remi and open it again. Your message was not sent."
        }
    }
}

/// The inline clear-the-computer-draft notice shown above the message box (#2008).
public struct ComposerClearPresentation: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case offer
        case confirm
        case waiting
        case finished(ComposerClearOutcome)
    }

    public let id: UUID
    public let phase: Phase

    public init(id: UUID = UUID(), phase: Phase) {
        self.id = id
        self.phase = phase
    }

    public var sentence: String? {
        switch phase {
        case .offer: ComposerCopy.computerDraft
        case .confirm: ComposerCopy.clearConfirm
        case .waiting: ComposerCopy.clearingComputerDraft
        case .finished(let outcome): ComposerCopy.sentence(outcome)
        }
    }

    /// Whether "Clear it..." stays available in this state.
    public var canRetry: Bool {
        switch phase {
        case .offer, .finished(.uncertain): true
        case .finished(.refused(let code)):
            code == .busy || code == .promptUp || code == .tooSoon
        case .confirm, .waiting, .finished(.cleared): false
        }
    }

    public var isWaiting: Bool { phase == .waiting }
}

/// The image on the draft. It goes out with the text, or not at all.
public enum ComposerImage: Sendable, Equatable {
    case none
    case uploading(sentBytes: Int, totalBytes: Int?)
    case ready
    /// On its way with a message, so it can neither be removed nor go out again.
    case sending
    case expired
    case failed(String)

    /// The chip of a session that is reached through the composer, from its attachment state.
    init(_ state: ImageAttachmentState) {
        self = switch state.phase {
        // A message that was sent, or waits in the harness, has taken its image along.
        case .idle, .cancelled, .sendRequested, .inserted, .inserting, .insertedExpired, .sendUncertain: .none
        case .preparing, .checking, .cancelling: .uploading(sentBytes: 0, totalBytes: nil)
        case .sendSubmitting: .sending
        case .uploading(let sent, let total): .uploading(sentBytes: sent, totalBytes: total)
        case .staged: .ready
        case .expired: .expired
        case .refused(let message, _), .insertionRefused(let message, _, _), .uncertain(let message, _): .failed(message)
        }
    }

    /// Whether a message may go out: nothing is attached, or what is attached is there.
    var allowsSend: Bool { self == .none || self == .ready }
}

/// The message box of one session that is reached through the composer contract. The session screen,
/// the Mac detail and the Board tile all draw this one value.
///
/// It comes from the route, the attachment and the session's own `composer`, never from the harness's
/// name.
public struct ComposerPresentation: Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case connecting, ready, sending, sendingElsewhere, needsReconnect(String), unavailable, offline
    }

    public let state: State
    public let notice: ComposerNotice?
    public let clear: ComposerClearPresentation?
    public let promptWaiting: Bool
    /// The session takes images on this connection, so the pickers show.
    public let takesImages: Bool
    public let image: ComposerImage

    public init(state: State, notice: ComposerNotice? = nil, clear: ComposerClearPresentation? = nil,
                promptWaiting: Bool = false, takesImages: Bool = false, image: ComposerImage = .none) {
        self.state = state
        self.notice = notice
        self.clear = clear
        self.promptWaiting = promptWaiting
        self.takesImages = takesImages
        self.image = image
    }

    /// The text field stays while the session can take a message now or after a wait, so that a draft
    /// is never out of sight.
    public var showsField: Bool { state != .unavailable && state != .offline }

    public var needsReconnect: Bool {
        if case .needsReconnect = state { return true }
        return false
    }

    /// The one line under the field. A waiting prompt has its own line, which the field shows.
    public var sentence: String? {
        switch state {
        case .needsReconnect(let reason): reason
        case .unavailable: ComposerCopy.unavailable
        case .offline: ComposerCopy.offline
        case .connecting: notice?.sentence ?? ComposerCopy.connecting
        case .sending: ComposerCopy.sending
        case .sendingElsewhere: ComposerCopy.sendingElsewhere
        case .ready: clear == nil ? notice?.sentence : nil
        }
    }

    /// Whether Send is on for `draft`. A text over the limit keeps it on, so that a tap says why.
    public func allowsSend(_ draft: String) -> Bool {
        state == .ready && !promptWaiting && clear?.isWaiting != true && image.allowsSend
            && (StructuredChatFrame.hasVisibleText(draft) || image == .ready)
    }
}
