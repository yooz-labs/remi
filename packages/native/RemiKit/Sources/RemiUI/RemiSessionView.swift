import SwiftUI

/// What a live session shows above its message box.
public enum RemiSessionView: String, CaseIterable, Sendable {
    case chat, terminal, both

    public var title: String {
        switch self {
        case .chat: "Chat"
        case .terminal: "Terminal"
        case .both: "Both"
        }
    }

    var symbol: String {
        switch self {
        case .chat: "bubble.left"
        case .terminal: "terminal"
        case .both: "rectangle.split.2x1"
        }
    }
}

/// How much of a session fits, from the width that the session itself has. Never from the device.
public struct RemiSessionViewWidth: Equatable, Sendable {
    public static let words: CGFloat = 600
    public static let both: CGFloat = 900

    public var width: CGFloat
    public init(_ width: CGFloat) { self.width = width }

    /// The switch's segments, always in this order. A finished session has no terminal and no switch.
    public func offered(isLive: Bool) -> [RemiSessionView] {
        guard isLive else { return [] }
        return width >= Self.both ? [.chat, .terminal, .both] : [.chat, .terminal]
    }

    public var usesWords: Bool { width >= Self.words }

    /// The choice as it can be shown now. Both comes back with the room for it.
    public func shown(_ choice: RemiSessionView, isLive: Bool) -> RemiSessionView {
        offered(isLive: isLive).contains(choice) ? choice : .chat
    }

    /// The conversation's part of Both; the terminal takes the rest.
    public var chatWidth: CGFloat { min(480, max(420, (width * 0.36).rounded())) }
}

/// The one switch of a live session. It has the same place whatever is chosen, and is never disabled:
/// when the terminal cannot open, the terminal's own place says why.
public struct RemiSessionViewSwitch: View {
    let offered: [RemiSessionView]
    let usesWords: Bool
    @Binding var selection: RemiSessionView

    public init(offered: [RemiSessionView], usesWords: Bool, selection: Binding<RemiSessionView>) {
        self.offered = offered
        self.usesWords = usesWords
        _selection = selection
    }

    public var body: some View {
        if !offered.isEmpty {
            Picker("Session view", selection: $selection) {
                ForEach(offered, id: \.self) { view in
                    if usesWords {
                        Text(verbatim: view.title).tag(view)
                    } else {
                        Image(systemName: view.symbol).accessibilityLabel(view.title).tag(view)
                    }
                }
            }
            // The Mac's control keeps the symbols of its parts when they become words.
            .id(usesWords)
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            .accessibilityLabel("Session view")
            .accessibilityValue(selection.title)
        }
    }
}

/// Chat, Terminal or both above one message box. The box and the conversation are the same views in
/// each choice, so a draft, the keyboard and the reading position stay where they are.
public struct RemiSessionPanes<Chat: View, Terminal: View>: View {
    let shown: RemiSessionView
    let width: RemiSessionViewWidth
    let chat: Chat
    let terminal: Terminal

    /// `chat` carries the message box as its own bottom inset; `terminal` is placed above that inset.
    public init(shown: RemiSessionView, width: RemiSessionViewWidth,
                @ViewBuilder chat: () -> Chat, @ViewBuilder terminal: () -> Terminal) {
        self.shown = shown
        self.width = width
        self.chat = chat()
        self.terminal = terminal()
    }

    public var body: some View {
        HStack(spacing: 0) {
            chat
                .environment(\.remiScrollColumnWidth, shown == .both ? width.chatWidth : width.width)
                .frame(width: shown == .both ? width.chatWidth : nil)
                .frame(maxWidth: shown == .both ? width.chatWidth : .infinity, maxHeight: .infinity)
            if shown == .both {
                Divider()
                terminal.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

public extension View {
    /// Puts the terminal in the conversation's place. The conversation stays in the tree, unseen, so it
    /// is where it was when it comes back.
    func remiTerminalInPlace<Terminal: View>(_ isShown: Bool, @ViewBuilder _ terminal: () -> Terminal) -> some View {
        ZStack {
            opacity(isShown ? 0 : 1)
                .allowsHitTesting(!isShown)
                .accessibilityHidden(isShown)
            if isShown {
                terminal().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// One line above the message box while a question waits and the conversation is not on screen. The
    /// message box around it learns of it from `remiQuestionLineIsShown`.
    func remiWaitingQuestionLine(_ question: String?, onAnswer: @escaping () -> Void) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            if let question { RemiWaitingQuestionLine(question: question, onAnswer: onAnswer) }
        }
    }
}

struct RemiWaitingQuestionLine: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let question: String
    let onAnswer: () -> Void

    var body: some View {
        let isLarge = dynamicTypeSize.isAccessibilitySize
        // Beside each other the two would leave no room for a word at the largest sizes.
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(HStackLayout(spacing: RemiTheme.Spacing.xs))
        layout {
            if !isLarge { RemiStatusDot(status: .needsYou) }
            Text(verbatim: question)
                // Only the terminal is above it, so a large text may take the room that it needs.
                .lineLimit(isLarge ? 6 : 1)
                .padding(.top, isLarge ? RemiTheme.Spacing.xs : 0)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Answer", action: onAnswer)
                .lineLimit(1)
                .fixedSize()
                .buttonStyle(.plain)
                .fontWeight(.semibold)
                .foregroundStyle(RemiTheme.Color.accentText)
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
                .accessibilityHint("Goes to the question in Chat")
        }
        .font(.subheadline)
        .padding(.horizontal, RemiTheme.Spacing.s)
        .background(RemiTheme.Color.attentionWash, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        .background(.background, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.top, RemiTheme.Spacing.xs)
        .remiReadableColumn()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("A question waits")
    }
}
