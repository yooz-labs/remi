import RemiKit
import SwiftUI

/// Actions for the inline clear-the-computer-draft notice (#2008).
public struct RemiComposerClearActions: Sendable {
    public let onConfirm: @MainActor (UUID) -> Void
    public let onClose: @MainActor (UUID) -> Void

    public init(
        onConfirm: @escaping @MainActor (UUID) -> Void = { _ in },
        onClose: @escaping @MainActor (UUID) -> Void = { _ in }
    ) {
        self.onConfirm = onConfirm
        self.onClose = onClose
    }

    @MainActor public init(store: MachineStore, machineID: String, sessionID: String) {
        self.init(
            onConfirm: { store.confirmClearComputerDraft(machineID: machineID, sessionID: sessionID, noticeID: $0) },
            onClose: { store.closeClearComputerDraft(machineID: machineID, sessionID: sessionID, noticeID: $0) }
        )
    }
}

/// Inline notice shown above the message box when unsent text at the computer blocked Send (#2008).
/// Confirmation is local to the view in which the person tapped and bound to the notice's id.
struct RemiComposerClearNotice: View {
    private enum ClearFocus: Hashable { case keep }

    #if os(macOS)
    static let defaultMinimumButtonHeight: CGFloat? = nil
    #else
    static let defaultMinimumButtonHeight: CGFloat? = RemiTheme.Size.minimumTapTarget
    #endif

    let clear: ComposerClearPresentation
    let actions: RemiComposerClearActions
    var minimumButtonHeight: CGFloat? = defaultMinimumButtonHeight

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var confirmingNoticeID: UUID?
    @FocusState private var keyboardFocus: ClearFocus?
    @AccessibilityFocusState private var accessibilityFocus: ClearFocus?

    private var isConfirming: Bool { confirmingNoticeID == clear.id && clear.canRetry }
    private var displayedSentence: String? { isConfirming ? ComposerCopy.clearConfirm : clear.sentence }

    var body: some View {
        if let sentence = displayedSentence {
            RemiClearWrapLayout(spacing: RemiTheme.Spacing.xs, forceWrap: dynamicTypeSize.isAccessibilitySize) {
                HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
                    leadingMark
                    Text(sentence)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if isConfirming {
                    clearButton(ComposerCopy.clearConfirmAction, role: .destructive) {
                        let id = clear.id
                        confirmingNoticeID = nil
                        actions.onConfirm(id)
                    }
                    keepButton
                } else if !clear.isWaiting {
                    if clear.canRetry {
                        clearButton(ComposerCopy.clearAction) {
                            confirmingNoticeID = clear.id
                        }
                    }
                    clearButton(ComposerCopy.closeAction) {
                        confirmingNoticeID = nil
                        actions.onClose(clear.id)
                    }
                }
            }
            .font(.footnote)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .background(RemiTheme.Color.elevatedSurface, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .overlay {
                RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                    .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                    .allowsHitTesting(false)
            }
            #if os(macOS)
            .remiEscapeCancels(isConfirming) { confirmingNoticeID = nil }
            #endif
            .onChange(of: clear) { _, next in
                if confirmingNoticeID != next.id || !next.canRetry {
                    confirmingNoticeID = nil
                }
            }
            .onChange(of: isConfirming, initial: true) { _, confirming in
                guard confirming else { return }
                keyboardFocus = .keep
                accessibilityFocus = .keep
                Task { @MainActor in
                    guard isConfirming else { return }
                    keyboardFocus = .keep
                    accessibilityFocus = .keep
                }
            }
            .onChange(of: displayedSentence, initial: true) { _, next in
                if let next {
                    AccessibilityNotification.Announcement(next).post()
                }
            }
            .onDisappear {
                confirmingNoticeID = nil
            }
        }
    }

    @ViewBuilder private var leadingMark: some View {
        if clear.isWaiting {
            ProgressView()
                .controlSize(.mini)
                .accessibilityHidden(true)
        } else {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(RemiTheme.Color.caution)
                .accessibilityHidden(true)
        }
    }

    private var keepButton: some View {
        clearButton(ComposerCopy.keepAction) { confirmingNoticeID = nil }
            #if os(macOS)
            .focusable()
            #endif
            .focused($keyboardFocus, equals: .keep)
            .accessibilityFocused($accessibilityFocus, equals: .keep)
    }

    @ViewBuilder
    private func clearButton(_ title: String, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        let button = Button(role: role, action: action) {
            Text(title)
                .foregroundStyle(role == .destructive ? RemiTheme.Color.failure : .primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let minimumButtonHeight {
            button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: minimumButtonHeight))
        } else {
            button.buttonStyle(.bordered).controlSize(.small)
        }
    }
}

/// A small capsule to look at with a full touch target around it: `.bordered` would grow with the target.
private struct RemiSmallTouchButtonStyle: ButtonStyle {
    let minimumSize: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .background(.quaternary, in: .capsule)
            .opacity(configuration.isPressed ? 0.6 : 1)
            .frame(minWidth: minimumSize, minHeight: minimumSize)
            .contentShape(.rect)
    }
}

/// Places the sentence beside its buttons when all fit on one line, and otherwise puts the sentence
/// on top and wraps the buttons across as many lines as needed. Every subview exists once so focus
/// and accessibility stay stable across width and Dynamic Type changes.
private struct RemiClearWrapLayout: Layout {
    let spacing: CGFloat
    var forceWrap = false

    private struct Row {
        var items: [(view: LayoutSubview, size: CGSize)] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .greatestFiniteMagnitude
        let rows = computeRows(subviews: subviews, maxWidth: maxWidth)
        let height = rows.reduce(CGFloat(0)) { $0 + $1.height }
            + CGFloat(max(0, rows.count - 1)) * spacing
        return CGSize(width: proposal.width ?? (rows.map(\.width).max() ?? 0), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(subviews: subviews, maxWidth: bounds.width)
        var y = bounds.minY
        for (rowIndex, row) in rows.enumerated() {
            let pushButtons = rowIndex == 0 && rows.count == 1 && row.items.count > 1
            let extra = pushButtons ? max(0, bounds.width - row.width) : 0
            var x = bounds.minX
            for (itemIndex, item) in row.items.enumerated() {
                if pushButtons && itemIndex == 1 { x += extra }
                let itemY = y + (row.height - item.size.height) / 2
                item.view.place(
                    at: CGPoint(x: x, y: itemY),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
                )
                x += item.size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private func computeRows(subviews: Subviews, maxWidth: CGFloat) -> [Row] {
        guard !subviews.isEmpty else { return [] }
        let ideals = subviews.map { view -> (view: LayoutSubview, size: CGSize) in
            let measured = view.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            return (view, CGSize(width: min(measured.width, maxWidth), height: measured.height))
        }
        let singleRowWidth = ideals.reduce(CGFloat(0)) { $0 + $1.size.width }
            + CGFloat(max(0, ideals.count - 1)) * spacing
        if !forceWrap && singleRowWidth <= maxWidth {
            return [Row(items: ideals, width: singleRowWidth, height: ideals.map(\.size.height).max() ?? 0)]
        }
        var rows: [Row] = [Row(items: [ideals[0]], width: ideals[0].size.width, height: ideals[0].size.height)]
        var current = Row()
        for item in ideals.dropFirst() {
            let nextWidth = current.items.isEmpty ? item.size.width : current.width + spacing + item.size.width
            if !current.items.isEmpty && nextWidth > maxWidth {
                rows.append(current)
                current = Row(items: [item], width: item.size.width, height: item.size.height)
            } else {
                current.items.append(item)
                current.width = nextWidth
                current.height = max(current.height, item.size.height)
            }
        }
        if !current.items.isEmpty { rows.append(current) }
        return rows
    }
}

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
                        .foregroundStyle(RemiTheme.Color.caution)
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
                .foregroundStyle(RemiTheme.Color.caution)
                .accessibilityHidden(true)
        case .ready, .none: Image(systemName: "photo").foregroundStyle(.secondary).accessibilityHidden(true)
        }
    }
}
