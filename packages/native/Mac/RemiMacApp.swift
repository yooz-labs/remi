import RemiKit
import RemiUI
import SwiftUI

@main
struct RemiMacApp: App {
    @NSApplicationDelegateAdaptor(MacNotificationDelegate.self) private var notificationDelegate
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("remi.mac.show-menu-bar") private var showMenuBar = true
    @State private var localDiscovery: MacThisMacDiscovery
    @State private var notifications: NativeRelayNotifications

    init() {
        #if os(macOS) && DEBUG
        guard NativeRelayNotifications.fixtureStartupAllowed() else {
            FileHandle.standardError.write(Data("Remi fixture keychain configuration refused; exiting.\n".utf8))
            exit(EXIT_FAILURE)
        }
        #endif
        _notifications = State(initialValue: NativeRelayNotifications.shared)
        // The app delegate reads the same instance before any window mounts (Dock menu at launch).
        let localDiscovery = MacThisMacDiscovery.app
        _localDiscovery = State(initialValue: localDiscovery)
        Task { await localDiscovery.scan() }
    }

    var body: some Scene {
        WindowGroup("Remi", id: "main") {
            Group {
                if let store = notifications.store {
                    MacLiveRootView(store: store, localDiscovery: localDiscovery)
                } else {
                    identityUnavailableView
                }
            }
            .background(MacDelegateWindowLink(delegate: notificationDelegate))
            // Three columns (210 + 380 + the conversation) need about 900 points; narrower left the
            // conversation roughly 170 points wide.
            .frame(minWidth: 900, minHeight: 560)
            .task { if scenePhase == .active { notifications.activate() } }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { notifications.activate() }
                else if phase == .background { notifications.background(suspendForegroundConnections: false) }
            }
        }
        .defaultSize(width: 1280, height: 800)
        .keyboardShortcut(nil)
        .commands { MacCommands() }

        MenuBarExtra(isInserted: $showMenuBar) {
            if let store = notifications.store {
                MacLiveNeedsYouMenu(store: store, localDiscovery: localDiscovery)
            } else {
                Text("Device identity unavailable")
            }
        } label: {
            MacMenuBarLabel(store: notifications.store, discovery: localDiscovery)
                .background(MacDelegateWindowLink(delegate: notificationDelegate))
        }
        .menuBarExtraStyle(.window)

        Settings {
            Group {
                if let store = notifications.store {
                    MacPreferencesView(store: store, localDiscovery: localDiscovery)
                        .task { store.restoreProfileStatus(from: .shared) }
                } else {
                    VStack(spacing: 16) {
                        identityUnavailableView
                        Toggle("Show Remi in the menu bar", isOn: $showMenuBar)
                    }
                    .padding()
                    .frame(width: 520, height: 360)
                }
            }
            .background(MacDelegateWindowLink(delegate: notificationDelegate))
        }
    }

    private var identityUnavailableView: some View {
        ContentUnavailableView {
            Label("Couldn’t load device identity", systemImage: "key.slash")
        } description: {
            Text(notifications.startupError ?? "Unlock this Mac, then try again.")
        } actions: {
            Button("Try again", systemImage: "arrow.clockwise") {
                notifications.retryStartup()
            }
            .buttonStyle(.glassProminent)
            .tint(RemiTheme.Color.accentFill)
        }
    }

}

extension MacThisMacDiscovery {
    /// The one discovery the scenes and the app delegate share, so Dock status works before any window mounts.
    static let app = MacThisMacDiscovery()
}

/// Give the app delegate a way to open the main window from whichever scene mounts first: the main window,
/// the menu bar label or Settings. Notification navigation then works even when the app launched without
/// a main window or with the menu item hidden.
private struct MacDelegateWindowLink: View {
    @Environment(\.openWindow) private var openWindow
    let delegate: MacNotificationDelegate

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onAppear {
                delegate.openMainWindow = { [openWindow] in openWindow(id: "main") }
            }
    }
}
