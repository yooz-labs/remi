import SwiftUI

public enum RemiSessionInteractionState: Equatable, Sendable {
    case liveMain(promptWaiting: Bool)
    case liveSubagent
    case finished
}

public extension RemiSessionInteractionState {
    static func resolve(
        sessionIsLive: Bool,
        selectedViewID: String,
        hasWaitingQuestions: Bool
    ) -> Self {
        guard sessionIsLive else { return .finished }
        guard selectedViewID.isEmpty else { return .liveSubagent }
        return .liveMain(promptWaiting: hasWaitingQuestions)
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
            "Open this conversation to paste or attach an image for Claude."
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

public struct RemiSessionInteractionBar: View {
    struct FailureNoticeTaskID: Equatable {
        let failureCount: Int
        let voiceOverEnabled: Bool
        let switchControlEnabled: Bool

        var permitsDismissal: Bool { !voiceOverEnabled && !switchControlEnabled }
    }

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControlEnabled
    @Binding private var draft: String
    private let state: RemiSessionInteractionState
    private let onSend: (String) async -> Bool
    private let onInterrupt: (() -> Void)?
    private let atLatest: Bool
    private let onJumpToLatest: (() -> Void)?
    private let imageAttachment: RemiImageAttachmentActions?
    @State private var isSending = false
    @State private var sendFailed = false
    /// Counts failures, so a second one restarts the notice's timer.
    @State private var sendFailureCount = 0

    /// How long the "not sent" notice stays before it clears itself. The draft is untouched, and
    /// the notice can be dismissed sooner.
    public static let failureNoticeDuration: Duration = .seconds(12)

    public init(
        draft: Binding<String>,
        state: RemiSessionInteractionState,
        atLatest: Bool = true,
        onJumpToLatest: (() -> Void)? = nil,
        imageAttachment: RemiImageAttachmentActions? = nil,
        onSend: @escaping (String) async -> Bool,
        onInterrupt: (() -> Void)?
    ) {
        _draft = draft
        self.state = state
        self.atLatest = atLatest
        self.onJumpToLatest = onJumpToLatest
        self.imageAttachment = imageAttachment
        self.onSend = onSend
        self.onInterrupt = onInterrupt
    }

    public var body: some View {
        Group {
            switch state {
            case .liveMain(let promptWaiting):
                // One stack, so the banner sits under the composer and the bar's padding, column and
                // material apply to the pair once.
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    if let imageAttachment, imageAttachment.state.phase != .idle {
                        RemiImageAttachmentStatusStrip(actions: imageAttachment, promptWaiting: promptWaiting)
                    }
                    RemiComposer(
                        text: $draft,
                        promptWaiting: promptWaiting,
                        isSending: isSending,
                        hasConfirmedImageDraft: hasConfirmedImageDraft(promptWaiting: promptWaiting),
                        atLatest: atLatest,
                        onJumpToLatest: onJumpToLatest,
                        onPasteImage: composerPasteImageAction(promptWaiting: promptWaiting),
                        onSend: sendDraft,
                        onInterrupt: onInterrupt
                    ) {
                        if RemiImageAttachmentNotice.isOffered(for: state) {
                            if let imageAttachment {
                                RemiImageAttachmentControl(actions: imageAttachment)
                            } else {
                                RemiImageAttachmentButton()
                            }
                        }
                    }
                    if sendFailed {
                        RemiFeedbackBanner(
                            message: Self.failureMessage,
                            tone: .error,
                            onDismiss: { sendFailed = false }
                        )
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                    }
                }
            case .liveSubagent:
                readOnlyLabel(
                    "Subagent conversations are read-only",
                    systemImage: "eye"
                )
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
        .animation(RemiTheme.Motion.quick, value: sendFailed)
        // Said once when it appears, so VoiceOver does not depend on landing on the banner.
        .onChange(of: sendFailureCount) { _, _ in
            AccessibilityNotification.Announcement(Self.failureMessage).post()
        }
        // Clears itself; a new failure restarts the wait. A dismiss or a send clears the flag, so
        // the timer finds nothing left to do. Not while VoiceOver or Switch Control is on: those
        // users may need longer than any fixed time to reach it, and Dismiss is there.
        .task(id: failureNoticeTaskID) {
            guard sendFailed, failureNoticeTaskID.permitsDismissal else { return }
            try? await Task.sleep(for: Self.failureNoticeDuration)
            guard !Task.isCancelled else { return }
            sendFailed = false
        }
    }

    static let failureMessage = "Message wasn’t sent. Your draft is still here."

    private var failureNoticeTaskID: FailureNoticeTaskID {
        FailureNoticeTaskID(
            failureCount: sendFailureCount,
            voiceOverEnabled: voiceOverEnabled,
            switchControlEnabled: switchControlEnabled
        )
    }

    private var floatsOverTranscript: Bool {
        let hasImageStrip = imageAttachment.map { $0.state.phase != .idle } ?? false
        guard !reduceTransparency, !sendFailed, !hasImageStrip else { return false }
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
        guard !promptWaiting, let imageAttachment else { return false }
        return imageAttachment.canSendImageOnly && imageAttachment.state.canSendImageOnly
    }

    private func composerPasteImageAction(promptWaiting: Bool) -> (() -> Void)? {
        guard !promptWaiting,
              !isSending,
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
        guard !promptWaiting else { return }
        let allowEmpty = hasConfirmedImageDraft(promptWaiting: promptWaiting)
        guard let content = RemiComposerSubmission.submissionContent(
            from: draft,
            hasConfirmedImageDraft: allowEmpty
        ) else { return }
        guard !isSending else { return }
        isSending = true
        sendFailed = false
        Task {
            let sent = await onSend(content)
            if sent {
                if !content.isEmpty { draft = "" }
            } else {
                sendFailed = true
                sendFailureCount += 1
            }
            isSending = false
        }
    }
}

public extension View {
    func remiSessionInteractionBar(
        draft: Binding<String>,
        state: RemiSessionInteractionState,
        atLatest: Bool = true,
        onJumpToLatest: (() -> Void)? = nil,
        imageAttachment: RemiImageAttachmentActions? = nil,
        onSend: @escaping (String) async -> Bool,
        onInterrupt: (() -> Void)?
    ) -> some View {
        scrollEdgeEffectStyle(.soft, for: .bottom)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                RemiSessionInteractionBar(
                    draft: draft,
                    state: state,
                    atLatest: atLatest,
                    onJumpToLatest: onJumpToLatest,
                    imageAttachment: imageAttachment,
                    onSend: onSend,
                    onInterrupt: onInterrupt
                )
            }
    }
}
