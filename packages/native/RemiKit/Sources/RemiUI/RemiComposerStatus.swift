import RemiKit
import SwiftUI

/// The line under the message field of a session on the composer contract (ADR 0053). The session
/// screen, the Mac detail and the Board tile show this one view.
struct RemiComposerSentence: View {
    let composer: ComposerPresentation
    /// The tile says it here. On the session screen the message field has its own line for it.
    var showsWaitingPrompt = false
    var onReconnect: (() -> Void)?

    private var text: String? {
        composer.promptWaiting && showsWaitingPrompt && composer.notice == nil && composer.state == .ready
            ? ComposerCopy.waitingPrompt : composer.sentence
    }

    private var isWarning: Bool { composer.needsReconnect || (composer.notice != nil && composer.state == .ready) }

    var body: some View {
        if let text {
            HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
                if isWarning {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(RemiTheme.Color.attention)
                        .accessibilityHidden(true)
                }
                Text(text)
                    .foregroundStyle(isWarning ? .primary : .secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if composer.needsReconnect, let onReconnect {
                    Button("Reconnect", action: onReconnect)
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        #if os(iOS)
                        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                        #endif
                }
            }
            .font(.footnote)
            .padding(.horizontal, RemiTheme.Spacing.xs)
        }
    }
}

/// On the older path: the image that the draft still has, and what to do about it.
struct RemiHeldImage: View {
    /// Nil where the image cannot be removed, as on a Board tile.
    var onRemove: (() -> Void)?

    var body: some View {
        RemiComposerImageChip(image: .expired, onRemove: onRemove)
        Text(ComposerCopy.removeImage)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, RemiTheme.Spacing.xs)
    }
}

/// The image that goes out with the next message, or why it cannot.
struct RemiComposerImageChip: View {
    let image: ComposerImage
    /// Nil where the image cannot be removed, as on a Board tile.
    var onRemove: (() -> Void)?

    private var text: String {
        switch image {
        case .none: ""
        case .uploading(let sent, let total?): "Uploading image (\(sent * 100 / max(total, 1))%)"
        case .uploading: "Preparing image"
        case .ready: "Image attached"
        case .sending: "Sending image"
        case .expired: ComposerCopy.imageExpired
        case .failed(let message): message
        }
    }

    var body: some View {
        if image != .none {
            HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
                icon
                Text(text).fixedSize(horizontal: false, vertical: true)
                if let onRemove, image != .sending {
                    Button("Remove image", systemImage: "xmark", action: onRemove)
                        .labelStyle(.iconOnly)
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(.rect)
                }
            }
            .font(.footnote)
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xxs)
            .background(RemiTheme.Color.elevatedSurface, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .overlay {
                RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                    .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
    }

    @ViewBuilder private var icon: some View {
        switch image {
        case .uploading, .sending: ProgressView().controlSize(.mini).accessibilityHidden(true)
        case .expired, .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(RemiTheme.Color.attention)
                .accessibilityHidden(true)
        case .ready, .none: Image(systemName: "photo").foregroundStyle(.secondary).accessibilityHidden(true)
        }
    }
}
