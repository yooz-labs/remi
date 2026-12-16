import RemiKit
import RemiUI
import SwiftUI

@main
struct RemiMacApp: App {
    @NSApplicationDelegateAdaptor(MacNotificationDelegate.self) private var notificationDelegate
    @Environment(\.scenePhase) private var scenePhase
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

        MenuBarExtra {
            if let store = notifications.store {
                MacLiveNeedsYouMenu(store: store, localDiscovery: localDiscovery)
            } else {
                Text("Device identity unavailable")
            }
        } label: {
            MacMenuBarLabel(store: notifications.store)
        }
        .menuBarExtraStyle(.window)

        Settings {
            Group {
                if let store = notifications.store {
                    MacPreferencesView(store: store, localDiscovery: localDiscovery)
                } else {
                    identityUnavailableView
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
