import RemiKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

struct RemiComposerAction {
    enum Role { case send, hideKeyboard, jumpToLatest, interrupt }
    let role: Role
    let label: String
    let isEnabled: Bool

    static func resolve(draft: String, keyboardUp: Bool, atLatest: Bool,
        promptWaiting: Bool = false, isSending: Bool = false, hasJumpHandler: Bool = true,
        hasConfirmedImageDraft: Bool = false, sendDisabled: Bool = false) -> Self {
        if promptWaiting { return Self(role: .interrupt, label: "Interrupt agent", isEnabled: true) }
        if RemiComposerSubmission.content(from: draft) != nil {
            return Self(role: .send, label: "Send message", isEnabled: !isSending && !sendDisabled)
        }
        if hasConfirmedImageDraft {
            return Self(role: .send, label: "Send image draft", isEnabled: !isSending && !sendDisabled)
        }
        if keyboardUp { return Self(role: .hideKeyboard, label: "Hide keyboard", isEnabled: !isSending) }
        return Self(role: .jumpToLatest, label: "Jump to latest", isEnabled: !atLatest && hasJumpHandler && !isSending)
    }
}

public extension EnvironmentValues {
    /// Bumped to ask the composer to take keyboard focus (a hardware-keyboard shortcut).
    /// A composer that cannot take text right now, because a prompt is waiting or a
    /// message is sending, ignores the request.
    @Entry var remiComposerFocusRequest = 0

    /// Bumped to ask the composer to put its keyboard away, keeping its draft. A tap on the
    /// transcript sends it. Only the composer reacts, so a tap that lands on another text field
    /// never takes that field's focus away.
    @Entry var remiComposerDismissRequest = 0
}

/// The message field and its action button.
///
/// `LeadingAccessory` is the seam for controls beside the field. The shared session bar uses
/// it to explain that image attachments are currently unavailable. Accessories should be as
/// tall as the field (see `RemiTheme.Size.minimumTapTarget`) so the row stays aligned.
public struct RemiComposer<LeadingAccessory: View>: View {
    @Environment(\.accessibilityReduceTransparency) private var systemReduceTransparency
    @Environment(\.remiOpaqueSurfaces) private var opaqueSurfaces
    private var reduceTransparency: Bool { systemReduceTransparency || opaqueSurfaces }
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Height of the field and diameter of the action button; grows with Dynamic Type so the
    /// glyph never outgrows its circle.
    @ScaledMetric(relativeTo: .body) private var controlSize: CGFloat = RemiTheme.Size.minimumTapTarget
    @Environment(\.remiComposerFocusRequest) private var focusRequest
    @Environment(\.remiComposerDismissRequest) private var dismissRequest
    @FocusState private var isFocused: Bool
    @Binding private var text: String
    private let promptWaiting: Bool
    private let isSending: Bool
    private let hasConfirmedImageDraft: Bool
    @Environment(\.remiQuestionLineIsShown) private var questionLineIsShown
    /// Send is off, while the field still takes text.
    private let sendDisabled: Bool
    private let onSend: () -> Void
    private let onInterrupt: (() -> Void)?
    private let atLatest: Bool
    private let onJumpToLatest: (() -> Void)?
    private let onPasteImage: (() -> Void)?
    private let controlsBelowField: Bool
    private let leadingAccessory: LeadingAccessory

    public init(
        text: Binding<String>,
        promptWaiting: Bool,
        isSending: Bool = false,
        hasConfirmedImageDraft: Bool = false,
        sendDisabled: Bool = false,
        atLatest: Bool = true,
        onJumpToLatest: (() -> Void)? = nil,
        onPasteImage: (() -> Void)? = nil,
        onSend: @escaping () -> Void,
        onInterrupt: (() -> Void)?,
        controlsBelowField: Bool = false,
        @ViewBuilder leadingAccessory: () -> LeadingAccessory
    ) {
        _text = text
        self.promptWaiting = promptWaiting
        self.isSending = isSending
        self.hasConfirmedImageDraft = hasConfirmedImageDraft
        self.sendDisabled = sendDisabled
        self.atLatest = atLatest
        self.onJumpToLatest = onJumpToLatest
        self.onPasteImage = onPasteImage
        self.onSend = onSend
        self.onInterrupt = onInterrupt
        self.controlsBelowField = controlsBelowField
        self.leadingAccessory = leadingAccessory()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            // The question itself is right above then, and at the accessibility sizes it needs the room.
            if promptWaiting, !(questionLineIsShown && dynamicTypeSize.isAccessibilitySize) {
                Label(ComposerCopy.waitingPrompt, systemImage: "questionmark.bubble")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            GlassEffectContainer(spacing: RemiTheme.Spacing.xs) {
                // Give the field its own line when the controls include a model chip or use large text.
                let layout = controlsBelowField || dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(RemiComposerRows(spacing: RemiTheme.Spacing.xs))
                    : AnyLayout(HStackLayout(alignment: .bottom, spacing: RemiTheme.Spacing.xs))
                layout {
                    leadingAccessory
                        .layoutValue(key: RemiComposerRows.Key.self, value: .leading)

                    TextField("Message", text: $text, axis: .vertical)
                        .lineLimit(1...(dynamicTypeSize.isAccessibilitySize ? 3 : 5))
                        .textFieldStyle(.plain)
                        .focused($isFocused)
                        .padding(.horizontal, RemiTheme.Spacing.m)
                        .padding(.vertical, RemiTheme.Spacing.xs)
                        .frame(minHeight: controlSize)
                        .contentShape(.rect)
                        .modifier(ComposerInputSurface(
                            cornerRadius: controlSize / 2,
                            reduceTransparency: reduceTransparency
                        ))
                        .disabled(promptWaiting || isSending)
                        #if os(macOS)
                        // Explicit Command-V checks eligibility and advertised NSPasteboard types
                        // without materializing image bytes, routing to direct Claude image staging
                        // only when admitted and clipboard carries supported image-only types (#1313, #1641).
                        .onKeyPress(characters: CharacterSet(charactersIn: "vV"), phases: .down) { press in
                            let handling = RemiImagePastePolicy.handleMacComposerPaste(
                                modifiers: press.modifiers,
                                canPasteImage: !promptWaiting && !isSending && onPasteImage != nil,
                                pasteboard: .general
                            ) {
                                onPasteImage?()
                            }
                            return handling == .handled ? .handled : .ignored
                        }
                        // Return sends and Shift+Return is a new line, as in a chat app.
                        .onKeyPress(.return, phases: [.down, .repeat]) { press in
                            let action = RemiComposerReturnKey.action(
                                modifiers: press.modifiers, canSend: canSend, isComposing: isComposingText)
                            switch action {
                            case .send:
                                // Holding Return sends once: a repeat is taken and does nothing.
                                if press.phase == .down { onSend() }
                                return .handled
                            case .ignore: return .handled
                            case .passThrough: return .ignored
                            }
                        }
                        // The same rule if the field takes Return for itself and submits. Submit
                        // carries no modifiers, so it reads the keys held at that moment.
                        .onSubmit {
                            if RemiComposerReturnKey.action(
                                modifiers: Self.heldModifiers, canSend: canSend, isComposing: isComposingText
                            ) == .send { onSend() }
                        }
                        // After a send the field is disabled for a moment; it takes the keyboard back,
                        // so the next message can be typed without a click.
                        .onChange(of: isSending) { was, now in
                            if was && !now && !promptWaiting { isFocused = true }
                        }
                        #endif

                    if !promptWaiting || onInterrupt != nil {
                        actionButton
                            .layoutValue(key: RemiComposerRows.Key.self, value: .trailing)
                    }
                }
            }
        }
        .onChange(of: focusRequest) { _, _ in
            if !promptWaiting && !isSending { isFocused = true }
        }
        .onChange(of: dismissRequest) { _, _ in isFocused = false }
    }

    #if os(macOS)
    /// Whether the field is holding text an input method has not committed yet. Any text input
    /// responder is asked, not only an `NSTextView`, since the field editor's class is the
    /// system's to change.
    private var isComposingText: Bool {
        let responder = (NSApp.keyWindow ?? NSApp.mainWindow)?.firstResponder
        return (responder as? NSTextInputClient)?.hasMarkedText() ?? false
    }

    /// The modifier keys held now, for a handler (`onSubmit`) that is not given them.
    private static var heldModifiers: EventModifiers {
        let flags = NSEvent.modifierFlags
        var modifiers: EventModifiers = []
        if flags.contains(.shift) { modifiers.insert(.shift) }
        if flags.contains(.option) { modifiers.insert(.option) }
        if flags.contains(.command) { modifiers.insert(.command) }
        if flags.contains(.control) { modifiers.insert(.control) }
        return modifiers
    }
    #endif

    private var canSend: Bool {
        !isSending && !promptWaiting && !sendDisabled
            && RemiComposerSubmission.submissionContent(from: text, hasConfirmedImageDraft: hasConfirmedImageDraft) != nil
    }

    private var composerAction: RemiComposerAction {
        #if os(iOS)
        let keyboardUp = isFocused
        #else
        let keyboardUp = false
        #endif
        return .resolve(draft: text, keyboardUp: keyboardUp, atLatest: atLatest,
            promptWaiting: promptWaiting, isSending: isSending, hasJumpHandler: onJumpToLatest != nil,
            hasConfirmedImageDraft: hasConfirmedImageDraft, sendDisabled: sendDisabled)
    }

    private var actionButton: some View {
        let selection = composerAction
        let isActive = selection.isEnabled
        return Button {
            switch selection.role {
            case .send: onSend()
            case .hideKeyboard: isFocused = false
            case .jumpToLatest: onJumpToLatest?()
            case .interrupt: interrupt()
            }
        } label: {
            Group {
                if isSending && !promptWaiting {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: promptWaiting ? "escape" : selection.role == .hideKeyboard ? "keyboard.chevron.compact.down" : selection.role == .jumpToLatest ? "arrow.down" : "arrow.up")
                        .font(.body.weight(.semibold))
                }
            }
            .foregroundStyle(promptWaiting || !isActive ? Color.primary : RemiTheme.Color.attentionInk)
            .frame(width: controlSize, height: controlSize)
            .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .modifier(ComposerButtonSurface(
            tint: promptWaiting || !isActive ? nil : RemiTheme.Color.attention,
            reduceTransparency: reduceTransparency
        ))
        .opacity(isActive || isSending ? 1 : 0.6)
        .disabled(!isActive)
        .animation(RemiTheme.Motion.quick, value: isActive)
        .animation(RemiTheme.Motion.quick, value: selection.role)
        .accessibilityLabel(selection.label)
        .accessibilityValue(isSending ? "Sending" : "")
    }

    private func interrupt() {
        onInterrupt?()
    }
}

public extension RemiComposer where LeadingAccessory == EmptyView {
    init(
        text: Binding<String>,
        promptWaiting: Bool,
        isSending: Bool = false,
        onSend: @escaping () -> Void,
        onInterrupt: (() -> Void)?
    ) {
        self.init(
            text: text,
            promptWaiting: promptWaiting,
            isSending: isSending,
            onSend: onSend,
            onInterrupt: onInterrupt,
            leadingAccessory: { EmptyView() }
        )
    }
}

/// The message box over its buttons: the field across the whole width, and under it the accessory at the
/// start and the action at the end. The three are the same views as in one line, so a change of the text
/// size keeps the draft, the focus and the menu.
struct RemiComposerRows: Layout {
    enum Place { case field, leading, trailing }
    struct Key: LayoutValueKey { static let defaultValue = RemiComposerRows.Place.field }

    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 320
        let field = height(of: subviews.filter { $0[Key.self] == .field }, width: width)
        let leading = height(of: subviews.filter { $0[Key.self] == .leading },
                             width: leadingWidth(width, subviews: subviews))
        let trailing = height(of: subviews.filter { $0[Key.self] == .trailing }, width: nil)
        let buttons = max(leading, trailing)
        return CGSize(width: width, height: field + (buttons > 0 && field > 0 ? spacing : 0) + buttons)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let leading = leadingWidth(bounds.width, subviews: subviews)
        for view in subviews {
            let place = view[Key.self]
            let point: (CGPoint, UnitPoint) = switch place {
            case .field: (CGPoint(x: bounds.minX, y: bounds.minY), .topLeading)
            case .leading: (CGPoint(x: bounds.minX, y: bounds.maxY), .bottomLeading)
            case .trailing: (CGPoint(x: bounds.maxX, y: bounds.maxY), .bottomTrailing)
            }
            let width: CGFloat? = switch place {
            case .field: bounds.width
            case .leading: leading
            case .trailing: nil
            }
            view.place(at: point.0, anchor: point.1, proposal: ProposedViewSize(width: width, height: nil))
        }
    }

    private func leadingWidth(_ width: CGFloat, subviews: Subviews) -> CGFloat {
        let trailingWidth = subviews.first { $0[Key.self] == .trailing }?.sizeThatFits(.unspecified).width
        return max(0, width - (trailingWidth.map { $0 + spacing } ?? 0))
    }

    private func height(of views: [LayoutSubview], width: CGFloat?) -> CGFloat {
        views.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }.max() ?? 0
    }
}

private struct ComposerButtonSurface: ViewModifier {
    let tint: Color?
    let reduceTransparency: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(tint ?? Color.primary.opacity(0.14), in: .circle)
                .overlay {
                    Circle()
                        .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                        .allowsHitTesting(false)
                }
        } else {
            content.glassEffect(.regular.tint(tint).interactive(), in: .circle)
        }
    }
}

private struct ComposerInputSurface: ViewModifier {
    let cornerRadius: CGFloat
    let reduceTransparency: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        // A capsule at one line; the corner radius caps at the line height as the field grows.
        let shape = RoundedRectangle(cornerRadius: cornerRadius)
        if reduceTransparency {
            content.background(.background, in: shape)
                .overlay {
                    shape
                        .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                        .allowsHitTesting(false)
                }
        } else {
            content.glassEffect(.regular, in: shape)
        }
    }
}
