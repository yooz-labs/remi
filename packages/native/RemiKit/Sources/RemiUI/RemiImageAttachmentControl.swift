import RemiKit
import SwiftUI

/// Explicit image-attachment callbacks and state supplied by a live session screen (#1313).
public struct RemiImageAttachmentActions {
    public var state: ImageAttachmentState
    public var unavailableReason: String?
    public var canSendImageOnly: Bool
    public var onChoosePhoto: (() -> Void)?
    public var onChooseFile: (() -> Void)?
    public var onPasteImage: (() -> Void)?
    public var onCancel: (() -> Void)?
    public var onAddToDraft: (() -> Void)?
    public var onClearStatus: ((Bool) -> Void)?

    public init(
        state: ImageAttachmentState = .idle,
        unavailableReason: String? = nil,
        canSendImageOnly: Bool = false,
        onChoosePhoto: (() -> Void)? = nil,
        onChooseFile: (() -> Void)? = nil,
        onPasteImage: (() -> Void)? = nil,
        onCancel: (() -> Void)? = nil,
        onAddToDraft: (() -> Void)? = nil,
        onClearStatus: ((Bool) -> Void)? = nil
    ) {
        self.state = state
        self.unavailableReason = unavailableReason
        self.canSendImageOnly = canSendImageOnly
        self.onChoosePhoto = onChoosePhoto
        self.onChooseFile = onChooseFile
        self.onPasteImage = onPasteImage
        self.onCancel = onCancel
        self.onAddToDraft = onAddToDraft
        self.onClearStatus = onClearStatus
    }
}

/// Decides whether an explicit Command-V key press in the Mac composer should route to
/// direct Claude image paste rather than standard text paste (#1313, #1641).
public enum RemiImagePastePolicy {
    public static func shouldHandleComposerPaste(
        hasPlainText: Bool,
        hasImageData: Bool,
        canPasteImage: Bool
    ) -> Bool {
        canPasteImage && hasImageData && !hasPlainText
    }
}

/// How a Board tile responds to its image-attachment button (#1313).
/// A Board tile never owns a parallel upload or insertion flow; it either explains why
/// attachments are unavailable or offers to open the owning session.
public enum RemiBoardTileImageAvailability: Equatable, Sendable {
    case openSession
    case unavailable(String)
}

/// Leading composer control for explicit direct Claude image paste and attach (#1313).
public struct RemiImageAttachmentControl: View {
    let actions: RemiImageAttachmentActions
    @ScaledMetric(relativeTo: .body) private var controlSize: CGFloat = RemiTheme.Size.minimumTapTarget
    @State private var showingUnavailable = false

    public init(actions: RemiImageAttachmentActions) {
        self.actions = actions
    }

    private var canPick: Bool {
        actions.unavailableReason == nil
            && !actions.state.isInFlight
            && actions.state.canStartNewSelection
    }

    public var body: some View {
        if let reason = actions.unavailableReason {
            unavailableButton(reason: reason)
        } else {
            attachMenu
        }
    }

    private func unavailableButton(reason: String) -> some View {
        Button { showingUnavailable = true } label: {
            Image(systemName: "paperclip")
                .font(.body.weight(.semibold))
                .frame(width: controlSize, height: controlSize)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
        .accessibilityLabel("Image attachments unavailable")
        .accessibilityHint("Shows why image attachments are unavailable")
        .help(reason)
        .alert("Image attachments unavailable", isPresented: $showingUnavailable) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(reason)
        }
    }

    private var attachMenu: some View {
        Menu {
            if let onChoosePhoto = actions.onChoosePhoto {
                Button("Choose Photo", systemImage: "photo.on.rectangle") {
                    onChoosePhoto()
                }
            }
            if let onChooseFile = actions.onChooseFile {
                Button("Choose File", systemImage: "doc") {
                    onChooseFile()
                }
            }
            if let onPasteImage = actions.onPasteImage {
                Button("Paste Image", systemImage: "doc.on.clipboard") {
                    onPasteImage()
                }
            }
        } label: {
            Image(systemName: "paperclip")
                .font(.body.weight(.semibold))
                .frame(width: controlSize, height: controlSize)
                .contentShape(.circle)
        }
        #if os(macOS)
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(canPick
            ? "Attach or paste an image for this Claude session"
            : "Finish or clear the current image attachment first")
        #else
        .buttonStyle(.plain)
        #endif
        .foregroundStyle(canPick ? Color.primary : Color.secondary)
        .opacity(canPick ? 1 : 0.45)
        .disabled(!canPick)
        .accessibilityLabel("Attach image")
        .accessibilityHint(canPick
            ? "Choose a photo, file, or paste an image to stage for this Claude session"
            : "Finish or clear the current image attachment first")
    }
}

/// Compact status card above the composer showing staging progress, explicit Add to draft,
/// original host expiry, uncertainty, and clear-status confirmation (#1313).
public struct RemiImageAttachmentStatusStrip: View {
    let actions: RemiImageAttachmentActions
    let promptWaiting: Bool
    @State private var confirmingClear = false

    public init(actions: RemiImageAttachmentActions, promptWaiting: Bool = false) {
        self.actions = actions
        self.promptWaiting = promptWaiting
    }

    public var body: some View {
        if actions.state.phase != .idle {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                headerRow
                transformationCaption
                expiryCaption
                actionRow
            }
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RemiTheme.Color.elevatedSurface, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .overlay {
                RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                    .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                    .allowsHitTesting(false)
            }
            .confirmationDialog(
                "Clear image status?",
                isPresented: $confirmingClear,
                titleVisibility: .visible
            ) {
                Button("Clear status", role: .destructive) {
                    actions.onClearStatus?(true)
                }
                Button("Keep status", role: .cancel) {}
            } message: {
                Text(clearConfirmationMessage)
            }
        }
    }

    @ViewBuilder private var headerRow: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.xs) {
            leadingIcon
            VStack(alignment: .leading, spacing: 2) {
                Text(headlineText)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.primary)
                if let detail = detailText {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if case .uploading(let sent, let total) = actions.state.phase, total > 0 {
                    ProgressView(value: Double(min(sent, total)), total: Double(total))
                        .tint(RemiTheme.Color.attention)
                        .accessibilityLabel("Image upload progress")
                        .accessibilityValue("\(Self.formatBytes(sent)) of \(Self.formatBytes(total))")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailingDismissButton
        }
    }

    @ViewBuilder private var leadingIcon: some View {
        switch actions.state.phase {
        case .preparing, .uploading, .checking, .cancelling, .inserting, .sendSubmitting:
            ProgressView()
                .controlSize(.small)
                .padding(.top, 2)
        case .staged, .inserted, .sendRequested:
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
                .accessibilityHidden(true)
        case .refused, .insertionRefused, .uncertain, .sendUncertain, .expired, .insertedExpired:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(RemiTheme.Color.attention)
                .accessibilityHidden(true)
        case .cancelled, .idle:
            Image(systemName: "photo")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder private var trailingDismissButton: some View {
        if actions.state.isInFlight {
            if canCancelInFlight, let onCancel = actions.onCancel {
                Button("Cancel") { onCancel() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
            }
        } else if actions.onClearStatus != nil {
            Button {
                if actions.state.requiresClearConfirmation {
                    confirmingClear = true
                } else {
                    actions.onClearStatus?(false)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .frame(minWidth: 28, minHeight: 28)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Clear image status")
        }
    }

    @ViewBuilder private var transformationCaption: some View {
        if !actions.state.transformations.isEmpty {
            Text(actions.state.transformations.joined(separator: ". ") + ".")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var expiryCaption: some View {
        if let expiry = actions.state.expiresAt, showsExpiryCaption {
            Text("Send before \(Self.formattedExpiry(expiry)), before this session ends.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var actionRow: some View {
        if case .staged = actions.state.phase, let onAddToDraft = actions.onAddToDraft {
            HStack(spacing: RemiTheme.Spacing.s) {
                Button("Add to draft") { onAddToDraft() }
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(RemiTheme.Color.attention)
                    .foregroundStyle(RemiTheme.Color.attentionInk)
                    .disabled(promptWaiting)
                if promptWaiting {
                    Text("Answer the waiting prompt first.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var canCancelInFlight: Bool {
        switch actions.state.phase {
        case .preparing, .uploading, .checking:
            true
        default:
            false
        }
    }

    private var showsExpiryCaption: Bool {
        switch actions.state.phase {
        case .staged, .inserting, .inserted, .sendSubmitting, .sendRequested, .sendUncertain, .insertionRefused, .uncertain:
            true
        default:
            false
        }
    }

    private var headlineText: String {
        switch actions.state.phase {
        case .idle:
            ""
        case .preparing:
            "Preparing image..."
        case .uploading(let sent, let total):
            "Uploading image (\(Self.formatBytes(sent)) / \(Self.formatBytes(total)))"
        case .checking:
            "Checking uploaded image..."
        case .cancelling:
            "Cancelling upload..."
        case .staged:
            "Image ready"
        case .inserting:
            "Adding image to draft..."
        case .inserted(let expiry):
            "Added to draft. Send before \(Self.formattedExpiry(expiry))."
        case .insertedExpired:
            "Image reference expired"
        case .sendSubmitting:
            "Sending image draft..."
        case .sendRequested:
            "Send request received"
        case .sendUncertain:
            "Send was not confirmed"
        case .refused:
            "Image upload unavailable"
        case .insertionRefused:
            "Could not add image to draft"
        case .uncertain:
            "Image status is unclear"
        case .expired:
            "Image expired"
        case .cancelled:
            "Image upload cancelled"
        }
    }

    private var detailText: String? {
        switch actions.state.phase {
        case .staged:
            "Add to draft first, then use Send when ready. Staging does not send to Claude."
        case .inserted:
            "Use Send when ready, with or without text."
        case .insertedExpired:
            "If you have not sent it, remove the expired reference from the terminal draft and upload again."
        case .sendRequested:
            "Check the session to confirm Claude received the draft."
        case .sendUncertain:
            "Check the session and message status before retrying; the original image deadline still applies."
        case .refused(let message, _):
            message
        case .insertionRefused(let message, _, _):
            message
        case .uncertain(let message, _):
            message
        case .expired(let message):
            message
        default:
            nil
        }
    }

    private var clearConfirmationMessage: String {
        if let expiry = actions.state.expiresAt {
            return "Clearing this status does not remove any image reference from the terminal draft. Its file expires at \(Self.formattedExpiry(expiry)). Check the session and remove any unsent reference before uploading again."
        }
        return "Clearing this status does not remove any image reference from the terminal draft. Check the session and remove any unsent reference before uploading again."
    }

    static func formattedExpiry(_ isoTimestamp: String) -> String {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        guard let date = try? style.parse(isoTimestamp) else { return isoTimestamp }
        return date.formatted(date: .abbreviated, time: .shortened)
    }

    static func formatBytes(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 { return String(format: "%.1f KiB", Double(bytes) / 1024.0) }
        return String(format: "%.1f MiB", Double(bytes) / (1024.0 * 1024.0))
    }
}
