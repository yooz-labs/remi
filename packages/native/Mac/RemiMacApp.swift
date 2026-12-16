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
        let localDiscovery = MacThisMacDiscovery()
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
            .background(MacDelegateWindowLink(delegate: notificationDelegate, discovery: localDiscovery))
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
        }
        .menuBarExtraStyle(.window)

        Settings {
            Group {
                if let store = notifications.store {
                    MacPreferencesView(store: store, localDiscovery: localDiscovery)
                } else {
                    VStack(spacing: 16) {
                        identityUnavailableView
                        Toggle("Show Remi in the menu bar", isOn: $showMenuBar)
                    }
                    .padding()
                    .frame(width: 520, height: 360)
                }
            }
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
        }
    }

}

/// Keep Dock status and notification navigation available when the menu extra is hidden.
private struct MacDelegateWindowLink: View {
    @Environment(\.openWindow) private var openWindow
    let delegate: MacNotificationDelegate
    let discovery: MacThisMacDiscovery

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onAppear {
                delegate.localDiscovery = discovery
                delegate.openMainWindow = { [openWindow] in openWindow(id: "main") }
            }
    }
}
