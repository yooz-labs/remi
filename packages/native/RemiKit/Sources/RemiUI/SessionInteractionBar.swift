import Observation
import RemiKit
import SwiftUI

public enum RemiSessionInteractionState: Equatable, Sendable {
    case liveMain(promptWaiting: Bool)
    case liveSubagent
    /// A live session without chat delivery from this app.
    case liveReadOnly(harness: String)
    case finished
}

public extension RemiSessionInteractionState {
    static func resolve(
        sessionIsLive: Bool,
        selectedViewID: String,
        hasWaitingQuestions: Bool,
        acceptsTypedChat: Bool = true,
        harness: String = LegacyComposer.unnamedHarness
    ) -> Self {
        guard sessionIsLive else { return .finished }
        guard selectedViewID.isEmpty else { return .liveSubagent }
        guard acceptsTypedChat else { return .liveReadOnly(harness: harness) }
        return .liveMain(promptWaiting: hasWaitingQuestions)
    }
}

/// The notice shown in place of the native composer.
public enum RemiReadOnlyChat {
    public static func notice(harness: String) -> String {
        LegacyComposer.sendsStructured(harness)
            ? "Codex chat is unavailable on this connection."
            : "This \(RemiHarnessDisplay.name(harness)) session is read-only from Remi."
    }

    static func symbol(harness: String) -> String {
        "eye"
    }
}

struct RemiStructuredChatNotice: View {
    let state: StructuredChatComposerState
    var onReconnect: (() -> Void)?

    static func message(for state: StructuredChatComposerState) -> String {
        switch state {
        case .connecting: "Connecting to Codex chat…"
        case .waitingForThread: "Waiting for Codex to bind a thread."
        case .ready: "Codex chat is ready."
        case .submitting: "Waiting for the Codex submission result…"
        case .unavailable: "Codex chat is unavailable on this connection."
        case .needsReconnect: "Check the conversation and reconnect to send a new message."
        }
    }

    var body: some View {
        HStack(spacing: RemiTheme.Spacing.s) {
            Text(Self.message(for: state))
                .font(.subheadline)
                .foregroundStyle(.secondary)
            if state == .needsReconnect, let onReconnect {
                Button("Reconnect", action: onReconnect)
                    .buttonStyle(.bordered)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            }
        }
    }
}

enum RemiComposerSubmission {
    static func content(from draft: String) -> String? {
        let content = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return content.isEmpty ? nil : content
    }

    /// Preserves text-only validation while permitting an empty-content Send ONLY when a
    /// confirmed, unexpired image reference is in the draft (#1313).
    static func submissionContent(from draft: String, hasConfirmedImageDraft: Bool) -> String? {
        if let text = content(from: draft) { return text }
        return hasConfirmedImageDraft ? "" : nil
    }
}

/// The image action currently explains its unavailable state; it grants no picker or send
/// authority. A future transfer owner must replace it only after the secure route is qualified.
struct RemiImageAttachmentNotice {
    static let message = "Image attachments are not available in this version of the app."

    static func isOffered(for state: RemiSessionInteractionState, structuredChat: StructuredChatComposerState?) -> Bool {
        structuredChat == nil && RemiImageAttachmentNotice.isOffered(for: state)
    }

    static func isOffered(for state: RemiSessionInteractionState) -> Bool {
        if case .liveMain = state { return isOffered(isLiveMain: true) }
        return isOffered(isLiveMain: false)
    }

    static func isOffered(isLiveMain: Bool) -> Bool { isLiveMain }

    private(set) var isPresented = false

    mutating func explain() { isPresented = true }
    mutating func dismiss() { isPresented = false }
}

/// Shared by chat and Board when no session-owned image attachment control is wired.
/// A Board tile may explain availability or open the owning session without owning a transfer (#1313).
struct RemiImageAttachmentButton: View {
    var compact = false
    var availability: RemiBoardTileImageAvailability? = nil
    var onOpenSession: (() -> Void)? = nil
    @ScaledMetric(relativeTo: .body) private var controlSize: CGFloat = RemiTheme.Size.minimumTapTarget
    @State private var notice = RemiImageAttachmentNotice()

    init(
        compact: Bool = false,
        availability: RemiBoardTileImageAvailability? = nil,
        onOpenSession: (() -> Void)? = nil
    ) {
        self.compact = compact
        self.availability = availability
        self.onOpenSession = onOpenSession
    }

    private var diameter: CGFloat {
        #if os(macOS)
        compact ? controlSize * (28 / RemiTheme.Size.minimumTapTarget) : controlSize
        #else
        controlSize
        #endif
    }

    private var alertTitle: String {
        if case .openSession = availability {
            return "Attach an image in the session"
        }
        return "Image attachments unavailable"
    }

    private var alertMessage: String {
        switch availability {
        case .openSession:
            "Open this conversation to paste or attach an image."
        case .unavailable(let reason):
            reason
        case nil:
            RemiImageAttachmentNotice.message
        }
    }

    var body: some View {
        Button { notice.explain() } label: {
            Image(systemName: "paperclip")
                .font(.body.weight(.semibold))
                .frame(width: diameter, height: diameter)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .foregroundStyle(availability == .openSession ? Color.primary : Color.secondary)
        .accessibilityLabel(availability == .openSession ? "Open session to attach image" : "Image attachments unavailable")
        .accessibilityHint(availability == .openSession
            ? "Opens this conversation to attach or paste an image"
            : "Shows why image attachments are unavailable")
        .help(availability == nil ? RemiImageAttachmentNotice.message : alertMessage)
        .alert(alertTitle, isPresented: Binding(
            get: { notice.isPresented },
            set: { if !$0 { notice.dismiss() } }
        )) {
            if case .openSession = availability, let onOpenSession {
                Button("Open conversation") {
                    notice.dismiss()
                    onOpenSession()
                }
            }
            Button("OK", role: .cancel) { notice.dismiss() }
        } message: {
            if availability == nil {
                Text(RemiImageAttachmentNotice.message)
            } else {
                Text(alertMessage)
            }
        }
    }
}

/// Tracks in-flight chat submission across pane switches (#1641).
///
/// Hoisting this controller to the session detail prevents Chat -> Terminal -> Chat transitions
/// from unmounting and resetting `isSending` while a send is in flight. The draft is the session's
/// own (`SessionDraft`), so a taken message leaves it also when the screen that sent it is gone.
@MainActor
@Observable
public final class RemiSessionSendController {
    public private(set) var isSending = false
    public private(set) var sendFailed = false
    /// Counts failures, so a second one restarts the notice's timer.
    public private(set) var sendFailureCount = 0
    private var inFlightTask: Task<Void, Never>?

    public init() {}

    public func clearFailure() {
        sendFailed = false
    }

    @discardableResult
    public func submit(
        state: RemiSessionInteractionState,
        draft: SessionDraft,
        hasConfirmedImageDraft: Bool,
        preserveText: Bool = false,
        onSend: @escaping (SessionSendIntent) async -> Bool
    ) -> Bool {
        let promptWaiting: Bool
        if case .liveMain(let waiting) = state { promptWaiting = waiting } else { return false }
        guard !promptWaiting else { return false }
        let draftText = draft.text
        let content: String
        if preserveText {
            guard !draftText.isEmpty || hasConfirmedImageDraft else { return false }
            content = draftText
        } else {
            guard let prepared = RemiComposerSubmission.submissionContent(
                from: draftText, hasConfirmedImageDraft: hasConfirmedImageDraft
            ) else { return false }
            content = prepared
        }
        guard !isSending, let intent = draft.beginSend(content) else { return false }

        isSending = true
        sendFailed = false

        inFlightTask = Task { @MainActor [weak self] in
            let sent = await onSend(intent)
            // Only the exact submitted revision leaves the draft, also when this screen is gone.
            draft.endSend(intent, taken: sent)
            guard let self else { return }
            if !sent {
                self.sendFailed = true
                self.sendFailureCount += 1
            }
            self.isSending = false
            self.inFlightTask = nil
        }
        return true
    }

    /// Awaits any in-flight submission (used by unit tests).
    func waitForInFlightSubmission() async {
        await inFlightTask?.value
    }
}

public struct RemiSessionInteractionBar: View {
    struct FailureNoticeTaskID: Equatable {
        let failureCount: Int
        let voiceOverEnabled: Bool
        let switchControlEnabled: Bool

        var permitsDismissal: Bool { !voiceOverEnabled && !switchControlEnabled }
    }

    @Environment(\.accessibilityReduceTransparency) private var systemReduceTransparency
    @Environment(\.remiOpaqueSurfaces) private var opaqueSurfaces
    private var reduceTransparency: Bool { systemReduceTransparency || opaqueSurfaces }
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControlEnabled
    private let draft: SessionDraft
    private let state: RemiSessionInteractionState
    /// The box of a session on the composer contract. Then `structuredChat` is nil and unused.
    private let composer: ComposerPresentation?
    private let clearComputerDraft: RemiComposerClearActions
    private let structuredChat: StructuredChatComposerState?
    private let onReconnect: (() -> Void)?
    private let onSend: (SessionSendIntent) async -> Bool
    private let onInterrupt: (() -> Void)?
    private let atLatest: Bool
    private let onJumpToLatest: (() -> Void)?
    private let imageAttachment: RemiImageAttachmentActions?
    private let controls: SessionControls?
    private let modelActions: RemiComposerModelActions?
    private let profileUsage: RemiSessionProfileUsage?
    private let sendController: RemiSessionSendController?
    @State private var fallbackSendController = RemiSessionSendController()

    /// How long the "not sent" notice stays before it clears itself. The draft is untouched, and
    /// the notice can be dismissed sooner.
    public static let failureNoticeDuration: Duration = .seconds(12)

    public init(
        draft: SessionDraft,
        state: RemiSessionInteractionState,
        composer: ComposerPresentation? = nil,
        clearComputerDraft: RemiComposerClearActions = RemiComposerClearActions(),
        structuredChat: StructuredChatComposerState? = nil,
        onReconnect: (() -> Void)? = nil,
        atLatest: Bool = true,
        onJumpToLatest: (() -> Void)? = nil,
        imageAttachment: RemiImageAttachmentActions? = nil,
        controls: SessionControls? = nil,
        modelActions: RemiComposerModelActions? = nil,
        profileUsage: RemiSessionProfileUsage? = nil,
        sendController: RemiSessionSendController? = nil,
        onSend: @escaping (SessionSendIntent) async -> Bool,
        onInterrupt: (() -> Void)?
    ) {
        self.draft = draft
        self.state = state
        self.composer = composer
        self.clearComputerDraft = clearComputerDraft
        self.structuredChat = structuredChat
        self.onReconnect = onReconnect
        self.atLatest = atLatest
        self.onJumpToLatest = onJumpToLatest
        self.imageAttachment = imageAttachment
        self.controls = controls
        self.modelActions = modelActions
        self.profileUsage = profileUsage
        self.sendController = sendController
        self.onSend = onSend
        self.onInterrupt = onInterrupt
    }

    private var activeSendController: RemiSessionSendController {
        sendController ?? fallbackSendController
    }

    public var body: some View {
        Group {
            switch state {
            case .liveMain(let promptWaiting):
                // One stack, so the banner sits under the composer and the bar's padding, column and
                // material apply to the pair once.
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    if let clear = composer?.clear {
                        RemiComposerClearNotice(clear: clear, actions: clearComputerDraft)
                    }
                    imageStatus(promptWaiting: promptWaiting)
                    if let notice = draft.modelChoiceNotice {
                        Text(verbatim: notice).font(.caption).foregroundStyle(.secondary)
                    }
                    let showsModelChip = controls != nil || modelActions?.target != nil
                    RemiComposer(
                        text: draft.binding,
                        promptWaiting: promptWaiting,
                        isSending: activeSendController.isSending,
                        hasConfirmedImageDraft: hasConfirmedImageDraft(promptWaiting: promptWaiting),
                        // Another screen of this session may be the one that sends.
                        sendDisabled: draft.isSending || (composer.map { !$0.allowsSend(draft.text) } ?? imageHoldsText),
                        atLatest: atLatest,
                        onJumpToLatest: onJumpToLatest,
                        onPasteImage: composerPasteImageAction(promptWaiting: promptWaiting),
                        onSend: sendDraft,
                        onInterrupt: onInterrupt,
                        controlsBelowField: showsModelChip
                    ) {
                        HStack(spacing: RemiTheme.Spacing.xxs) {
                            attachControl
                            if showsModelChip {
                                RemiComposerModelChip(controls: controls, draft: draft, actions: modelActions, usage: profileUsage)
                            }
                        }
                    }
                    if let composer, !promptWaiting {
                        RemiComposerSentence(composer: composer, onReconnect: onReconnect)
                    }
                    if structuredChat == .ready, !promptWaiting, !imageHoldsText, !draft.isSending,
                       RemiComposerSubmission.content(from: draft.text) == nil, StructuredChatFrame.validText(draft.text) {
                        Button("Send message", action: sendDraft)
                            .buttonStyle(.bordered)
                    }
                    if activeSendController.sendFailed, composer == nil {
                        RemiFeedbackBanner(
                            message: Self.failureMessage,
                            tone: .error,
                            onDismiss: { activeSendController.clearFailure() }
                        )
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                    }
                }
                .onChange(of: modelActions?.target, initial: true) {
                    modelActions?.reconcile()
                }
                #if os(macOS)
                .remiEscapeScope()
                #endif
            case .liveSubagent:
                readOnlyLabel(
                    "Subagent conversations are read-only",
                    systemImage: "eye"
                )
            case .liveReadOnly(let harness):
                if let composer {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        if let clear = composer.clear {
                            RemiComposerClearNotice(clear: clear, actions: clearComputerDraft)
                        }
                        RemiComposerSentence(composer: composer, onReconnect: onReconnect)
                            .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
                    }
                } else if let structuredChat {
                    RemiStructuredChatNotice(state: structuredChat, onReconnect: onReconnect)
                        .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
                } else {
                    Label(
                        RemiReadOnlyChat.notice(harness: harness),
                        systemImage: RemiReadOnlyChat.symbol(harness: harness)
                    )
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
                }
            case .finished:
                readOnlyLabel(
                    "Finished conversation · Read only",
                    systemImage: "checkmark.circle"
                )
            }
        }
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.vertical, RemiTheme.Spacing.xs)
        // The bar's material spans the canvas; the controls stay in the readable column.
        .remiReadableColumn()
        // Only the live composer floats: its glass controls carry their own surface. Plain text
        // (read-only notes, the send-failure caption) keeps the bar material so it stays legible
        // over transcript content scrolling underneath.
        .background(floatsOverTranscript ? AnyShapeStyle(.clear) : barMaterial)
        .animation(RemiTheme.Motion.quick, value: activeSendController.sendFailed)
        // Said once when it appears, so VoiceOver does not depend on landing on the banner.
        .onChange(of: activeSendController.sendFailureCount) { _, _ in
            guard composer?.clear == nil else { return }
            AccessibilityNotification.Announcement(composer?.sentence ?? Self.failureMessage).post()
        }
        // Clears itself; a new failure restarts the wait. A dismiss or a send clears the flag, so
        // the timer finds nothing left to do. Not while VoiceOver or Switch Control is on: those
        // users may need longer than any fixed time to reach it, and Dismiss is there.
        .task(id: failureNoticeTaskID) {
            guard activeSendController.sendFailed, failureNoticeTaskID.permitsDismissal else { return }
            try? await Task.sleep(for: Self.failureNoticeDuration)
            guard !Task.isCancelled else { return }
            activeSendController.clearFailure()
        }
    }

    static let failureMessage = "Message wasn’t sent. Your draft is still here."

    private var failureNoticeTaskID: FailureNoticeTaskID {
        FailureNoticeTaskID(
            failureCount: activeSendController.sendFailureCount,
            voiceOverEnabled: voiceOverEnabled,
            switchControlEnabled: switchControlEnabled
        )
    }

    @ViewBuilder private func imageStatus(promptWaiting: Bool) -> some View {
        if let composer {
            RemiComposerImageChip(image: composer.image, onRemove: removeImage)
        } else if imageHoldsText {
            RemiHeldImage(onRemove: removeImage)
        } else if structuredChat == nil, let imageAttachment, imageAttachment.state.phase != .idle {
            RemiImageAttachmentStatusStrip(actions: imageAttachment, promptWaiting: promptWaiting)
        }
    }

    @ViewBuilder private var attachControl: some View {
        if let composer {
            if composer.takesImages, let imageAttachment { RemiImageAttachmentControl(actions: imageAttachment) }
        } else if RemiImageAttachmentNotice.isOffered(for: state, structuredChat: structuredChat) {
            if let imageAttachment {
                RemiImageAttachmentControl(actions: imageAttachment)
            } else {
                RemiImageAttachmentButton()
            }
        }
    }

    /// Only on the older path: with the composer the image is part of `ComposerPresentation`.
    private var imageHoldsText: Bool { composer == nil && imageAttachment?.state.holdsText == true }

    private func removeImage() {
        guard let imageAttachment else { return }
        if imageAttachment.state.isInFlight { imageAttachment.onCancel?() } else { imageAttachment.onClearStatus?(false) }
    }

    private var floatsOverTranscript: Bool {
        if let composer, composer.sentence != nil || composer.clear != nil || composer.image != .none { return false }
        let hasImageStrip = imageAttachment.map { $0.state.phase != .idle } ?? false
        guard !reduceTransparency, !activeSendController.sendFailed, !hasImageStrip else { return false }
        if case .liveMain = state { return true }
        return false
    }

    private var barMaterial: AnyShapeStyle {
        reduceTransparency ? AnyShapeStyle(.background) : AnyShapeStyle(.bar)
    }

    private func readOnlyLabel(_ title: LocalizedStringKey, systemImage: String) -> some View {
        Label(title, systemImage: systemImage)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
    }

    private func hasConfirmedImageDraft(promptWaiting: Bool) -> Bool {
        if let composer { return !promptWaiting && composer.image == .ready }
        guard structuredChat == nil, !promptWaiting, let imageAttachment else { return false }
        return imageAttachment.canSendImageOnly && imageAttachment.state.canSendImageOnly
    }

    private func composerPasteImageAction(promptWaiting: Bool) -> (() -> Void)? {
        guard structuredChat == nil, composer?.takesImages != false, !promptWaiting,
              !activeSendController.isSending,
              let imageAttachment,
              imageAttachment.unavailableReason == nil,
              !imageAttachment.state.isInFlight,
              imageAttachment.state.canStartNewSelection
        else { return nil }
        return imageAttachment.onPasteImage
    }

    private func sendDraft() {
        let promptWaiting: Bool
        if case .liveMain(let waiting) = state { promptWaiting = waiting } else { return }
        if let composer, !composer.allowsSend(draft.text) { return }
        if imageHoldsText { return }
        let allowEmpty = hasConfirmedImageDraft(promptWaiting: promptWaiting)
        _ = activeSendController.submit(
            state: state,
            draft: draft,
            hasConfirmedImageDraft: allowEmpty,
            preserveText: structuredChat != nil || composer != nil,
            onSend: onSend
        )
    }
}

public extension View {
    func remiSessionInteractionBar(
        draft: SessionDraft,
        state: RemiSessionInteractionState,
        composer: ComposerPresentation? = nil,
        clearComputerDraft: RemiComposerClearActions = RemiComposerClearActions(),
        structuredChat: StructuredChatComposerState? = nil,
        onReconnect: (() -> Void)? = nil,
        atLatest: Bool = true,
        onJumpToLatest: (() -> Void)? = nil,
        imageAttachment: RemiImageAttachmentActions? = nil,
        controls: SessionControls? = nil,
        modelActions: RemiComposerModelActions? = nil,
        profileUsage: RemiSessionProfileUsage? = nil,
        sendController: RemiSessionSendController? = nil,
        onSend: @escaping (SessionSendIntent) async -> Bool,
        onInterrupt: (() -> Void)?
    ) -> some View {
        scrollEdgeEffectStyle(.soft, for: .bottom)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                RemiSessionInteractionBar(
                    draft: draft,
                    state: state,
                    composer: composer,
                    clearComputerDraft: clearComputerDraft,
                    structuredChat: structuredChat,
                    onReconnect: onReconnect,
                    atLatest: atLatest,
                    onJumpToLatest: onJumpToLatest,
                    imageAttachment: imageAttachment,
                    controls: controls,
                    modelActions: modelActions,
                    profileUsage: profileUsage,
                    sendController: sendController,
                    onSend: onSend,
                    onInterrupt: onInterrupt
                )
            }
    }
}
