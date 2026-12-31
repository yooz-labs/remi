import RemiKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// What the terminal's place needs from the app: the store's words about one session, and the steps
/// that a reason offers.
@MainActor
public struct RemiSessionTerminal {
    let machineName: String
    /// Read inside the pane, so that a new picture redraws the pane and nothing around it.
    let pane: () -> TerminalPane
    let open: (UUID) -> Void
    let leave: (UUID) -> Void
    let tick: () -> Void
    let history: () -> TerminalHistoryDisplay?
    let historyIntent: (Bool) -> Void
    let act: (TerminalReason.Action) -> Void

    public init(machineName: String, pane: @escaping () -> TerminalPane, open: @escaping (UUID) -> Void = { _ in },
                leave: @escaping (UUID) -> Void = { _ in }, tick: @escaping () -> Void = {},
                act: @escaping (TerminalReason.Action) -> Void = { _ in },
                history: @escaping () -> TerminalHistoryDisplay? = { nil },
                historyIntent: @escaping (Bool) -> Void = { _ in }) {
        self.machineName = machineName
        self.pane = pane
        self.open = open
        self.leave = leave
        self.tick = tick
        self.act = act
        self.history = history
        self.historyIntent = historyIntent
    }

    /// `onPairRelay` shows the app's own way to pair a computer over the relay.
    public init(store: MachineStore, machineID: String, sessionID: String, onPairRelay: @escaping () -> Void) {
        let endpoint = { store.machine(withIdentifier: machineID)?.endpoint }
        self.init(
            machineName: store.machine(withIdentifier: machineID)?.displayName ?? "this computer",
            pane: { store.terminalPane(machineID: machineID, sessionID: sessionID) },
            open: { store.openTerminal(machineID: machineID, sessionID: sessionID, viewer: $0) },
            leave: { store.leaveTerminal(machineID: machineID, sessionID: sessionID, viewer: $0) },
            tick: { store.tickPanes() },
            act: { action in
                switch action {
                case .reconnect: if let endpoint = endpoint() { store.retryConnection(for: endpoint) }
                case .checkApproval: if let endpoint = endpoint() { store.retryApproval(for: endpoint) }
                case .allowRelay: if let endpoint = endpoint() { store.setConnectionPreference(.automatic, for: endpoint) }
                case .useTailscale: if let endpoint = endpoint() { store.setConnectionPreference(.tailscaleOnly, for: endpoint) }
                case .pairRelay: onPairRelay()
                case .copySetting: RemiClipboard.copy(TerminalReason.setting)
                // The pane asks again, and the session screen goes to Chat.
                case .tryAgain, .openChat: break
                }
            },
            history: { store.terminalHistory(machineID: machineID, sessionID: sessionID) },
            historyIntent: { store.terminalHistoryIntent(machineID: machineID, sessionID: sessionID, earlier: $0) })
    }

    /// For a screen without a store, as in a preview.
    public static let none = RemiSessionTerminal(machineName: "this computer", pane: { .reason(.unavailable) })
}

@MainActor enum RemiClipboard {
    static func copy(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}

/// The terminal's place in a session: the picture, or one reason with one step.
///
/// It asks for pictures only while it is on screen and the app is in front. In the app switcher, behind
/// another app, hidden or in the Dock it shows nothing and its view is closed (`shouldConcealDisplay`).
public struct RemiTerminalPaneView: View {
    let terminal: RemiSessionTerminal
    let onOpenChat: () -> Void

    @Environment(\.scenePhase) private var scenePhase
    @State private var viewer = UUID()
    @State private var appResignedActive = false
    @State private var appHidden = false
    @State private var windowMiniaturized = false

    public init(terminal: RemiSessionTerminal, onOpenChat: @escaping () -> Void) {
        self.terminal = terminal
        self.onOpenChat = onOpenChat
    }

    private var isConcealed: Bool {
        RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: scenePhase, resignedActive: appResignedActive,
            hiddenOrBackgrounded: appHidden, windowMiniaturized: windowMiniaturized)
    }

    public var body: some View {
        Group {
            if isConcealed {
                Color.clear.accessibilityElement().accessibilityLabel("Terminal hidden")
            } else {
                RemiTerminalPaneContent(pane: terminal.pane(), machineName: terminal.machineName, act: act,
                                        history: terminal.history(), historyIntent: terminal.historyIntent)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: isConcealed) {
            guard !isConcealed else { return terminal.leave(viewer) }
            terminal.open(viewer)
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                terminal.tick()
            }
        }
        .onDisappear { terminal.leave(viewer) }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            appResignedActive = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            appResignedActive = false
        }
        #elseif canImport(AppKit)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in
            appResignedActive = true
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            appResignedActive = false
            appHidden = false
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willHideNotification)) { _ in
            appHidden = true
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
            appHidden = false
        }
        .background(
            RemiMacWindowMiniaturizeObserver { windowMiniaturized = $0 }
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
        )
        #endif
    }

    private func act(_ action: TerminalReason.Action) {
        terminal.act(action)
        switch action {
        case .openChat: onOpenChat()
        case .tryAgain, .reconnect, .checkApproval, .allowRelay, .useTailscale: terminal.open(viewer)
        case .copySetting, .pairRelay: break
        }
    }
}

/// The place itself, without the clock. One line on top in every state, so that nothing below it moves
/// when the picture comes, stops or comes back.
struct RemiTerminalPaneContent: View {
    let pane: TerminalPane
    let machineName: String
    let act: (TerminalReason.Action) -> Void
    var history: TerminalHistoryDisplay? = nil
    var historyIntent: (Bool) -> Void = { _ in }

    var body: some View {
        switch pane {
        case .opening:
            VStack(alignment: .leading, spacing: 0) {
                caption("View only")
                HStack(spacing: RemiTheme.Spacing.xs) {
                    ProgressView().controlSize(.small)
                    Text("Opening the terminal")
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        case .picture(let snapshot, let staleSince):
            VStack(alignment: .leading, spacing: 0) {
                if let staleSince {
                    TimelineView(.periodic(from: staleSince, by: 1)) { context in
                        caption(Self.age(since: staleSince, now: context.date))
                    }
                } else {
                    caption("View only · \(snapshot.columns) × \(snapshot.rows)", short: "View only")
                }
                RemiTerminalScreenView(snapshot: snapshot, history: history, historyIntent: historyIntent)
                    .opacity(staleSince == nil ? 1 : 0.5)
            }
        case .reason(let reason):
            RemiTerminalReasonView(reason: reason, machineName: machineName, act: act)
        }
    }

    static func age(since: Date, now: Date) -> String {
        "Reconnecting · \(max(0, Int(now.timeIntervalSince(since)))) s ago"
    }

    /// `short` is for a text size at which the whole line has no room.
    private func caption(_ text: String, short: String? = nil) -> some View {
        ViewThatFits(in: .horizontal) {
            captionLine(text).lineLimit(1)
            captionLine(short ?? text)
        }
    }

    private func captionLine(_ text: String) -> some View {
        Label { Text(verbatim: text).monospacedDigit() } icon: { Image(systemName: "eye") }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.xs)
    }
}

/// Why there is no picture: a title, one sentence and one step.
struct RemiTerminalReasonView: View {
    let reason: TerminalReason
    let machineName: String
    let act: (TerminalReason.Action) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var copied = false

    var body: some View {
        GeometryReader { place in
            ScrollView {
                VStack(spacing: RemiTheme.Spacing.s) {
                    if !dynamicTypeSize.isAccessibilitySize {
                        Image(systemName: "terminal")
                            .font(.largeTitle.weight(.light))
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                    }
                    Text(verbatim: reason.title(machine: name))
                        .font(.headline)
                    Text(verbatim: reason.sentence(machine: name))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if reason.action == .copySetting {
                        Text(verbatim: TerminalReason.setting)
                            .font(.system(.footnote, design: .monospaced))
                            // A longer line would be broken inside a word that has to be typed as it is.
                            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(RemiTheme.Spacing.s)
                            .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
                            .textSelection(.enabled)
                            .multilineTextAlignment(.leading)
                    }
                    Button(copied ? "Copied" : reason.action.title) {
                        copied = reason.action == .copySetting
                        act(reason.action)
                    }
                    .buttonStyle(.plain)
                    .font(.headline)
                    .foregroundStyle(RemiTheme.Color.accentText)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    .contentShape(.rect)
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 340)
                .padding(RemiTheme.Spacing.l)
                .frame(maxWidth: .infinity, minHeight: place.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onChange(of: reason) { _, _ in copied = false }
    }

    private var name: String { HubText.oneLine(machineName, limit: 60) }
}

#if DEBUG
#Preview("Terminal, live") {
    RemiTerminalPaneContent(pane: .picture(RemiPreviewData.wideTerminalSnapshot, staleSince: nil), machineName: "Studio", act: { _ in })
}

#Preview("Terminal, off on the computer") {
    RemiTerminalPaneContent(pane: .reason(.viewingOff), machineName: "Studio", act: { _ in })
}
#endif
