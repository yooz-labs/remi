import RemiKit
import RemiUI
import SwiftUI

/// Machine- and route-qualified terminal pane bridge handed from `MacLiveRootView`
/// to `MacSessionDetail` (#1641). Default is chat only, which draws no pane switcher.
struct MacSessionPanes {
    var route: RemiSessionPaneRoute
    var availability: RemiPaneAvailability
    var terminal: TerminalViewController?
    var openTerminal: () -> MachineStore.PaneStart
    var leaveTerminalForRoute: (RemiSessionPaneRoute) -> Void
    var tick: () -> Void

    init(
        route: RemiSessionPaneRoute = RemiSessionPaneRoute(machineID: "", sessionID: "", routeGeneration: nil),
        availability: RemiPaneAvailability = RemiPaneAvailability(ack: nil, isConnected: false),
        terminal: TerminalViewController? = nil,
        openTerminal: @escaping () -> MachineStore.PaneStart = { .blocked("Not available.") },
        leaveTerminalForRoute: @escaping (RemiSessionPaneRoute) -> Void = { _ in },
        tick: @escaping () -> Void = {}
    ) {
        self.route = route
        self.availability = availability
        self.terminal = terminal
        self.openTerminal = openTerminal
        self.leaveTerminalForRoute = leaveTerminalForRoute
        self.tick = tick
    }

    var offeredPanes: [RemiSessionPane] {
        RemiSessionPaneRouter.offeredMacPanes(for: availability)
    }

    static var chatOnly: MacSessionPanes { MacSessionPanes() }
}

/// Compact segmented switcher between Chat and read-only Terminal on Mac (#1641).
/// Not drawn when only Chat is offered; file downloads stay disabled.
struct MacSessionPanePicker: View {
    let offered: [RemiSessionPane]
    @Binding var selection: RemiSessionPane

    var body: some View {
        if offered.count > 1 {
            Picker("View", selection: $selection) {
                ForEach(offered, id: \.self) { pane in
                    Text(Self.title(pane)).tag(pane)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            .accessibilityLabel("Session view")
        }
    }

    static func title(_ pane: RemiSessionPane) -> LocalizedStringKey {
        switch pane {
        case .chat: "Chat"
        case .terminal: "Terminal"
        case .files: "Files"
        }
    }

    static func systemImage(_ pane: RemiSessionPane) -> String {
        switch pane {
        case .chat: "bubble.left.and.bubble.right"
        case .terminal: "terminal"
        case .files: "arrow.down.doc"
        }
    }
}

/// Strictly read-only terminal surface for a qualified direct WSS session on Mac (#1641).
///
/// Zero keyboard events reach the PTY: there is no input field, no PTY write path, and no remote
/// resize. Escape returns to Chat locally. The shared `RemiTerminalScreenView` blanks the grid
/// when the app resigns active or hides, or when its containing window miniaturizes.
struct MacSessionTerminalPane: View {
    let panes: MacSessionPanes
    let startIssue: String?
    let onRetry: () -> Void
    let onReturnToChat: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            headerBar
            terminalBody
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(RemiTheme.Spacing.m)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .focusable(false)
        .task(id: panes.route) {
            guard panes.availability.terminal.isAvailable else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                panes.tick()
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: RemiTheme.Spacing.s) {
            Label("Read only. To answer or type, use Chat.", systemImage: "eye")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Spacer(minLength: RemiTheme.Spacing.s)
            Button("Return to Chat", action: onReturnToChat)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut(.cancelAction)
                .help("Close the read-only terminal view and return to Chat (Escape)")
        }
    }

    @ViewBuilder
    private var terminalBody: some View {
        if let reason = panes.availability.terminal.reason {
            ContentUnavailableView(
                "Terminal not available",
                systemImage: "terminal",
                description: Text(reason)
            )
        } else if let startIssue {
            retryView(startIssue)
        } else if let controller = panes.terminal {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                if let screen = controller.screen {
                    RemiTerminalScreenView(snapshot: screen)
                        .opacity(Self.isOpen(controller) ? 1 : 0.55)
                }
                if let status = controller.statusText {
                    if controller.isActive {
                        HStack(spacing: RemiTheme.Spacing.xs) {
                            ProgressView().controlSize(.small)
                            Text(status)
                        }
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    } else {
                        retryView(status)
                    }
                }
            }
        } else {
            ProgressView("Opening the terminal")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private static func isOpen(_ controller: TerminalViewController) -> Bool {
        if case .open = controller.state { return true }
        return false
    }

    private func retryView(_ message: String) -> some View {
        VStack(spacing: RemiTheme.Spacing.s) {
            Text(message)
                .font(.subheadline)
                .multilineTextAlignment(.center)
            Button("Try again", systemImage: "arrow.clockwise", action: onRetry)
                .buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(RemiTheme.Spacing.m)
    }
}

#if DEBUG
#Preview("Mac terminal pane · Unavailable") {
    MacSessionTerminalPane(
        panes: MacSessionPanes(
            availability: RemiPaneAvailability(
                ack: nil,
                isConnected: true,
                terminalBlock: "Use a secure (WSS) connection to view this terminal.",
                filesBlock: "File downloads are not enabled."
            )
        ),
        startIssue: nil,
        onRetry: {},
        onReturnToChat: {}
    )
    .frame(width: 680, height: 360)
}
#endif
