import RemiKit
import UIKit

@MainActor
final class PhoneBackgroundSuspensionCoordinator: NativeBackgroundTaskControlling {
    static let shared = PhoneBackgroundSuspensionCoordinator()

    private var installed = false
    private var nextToken = 1
    private var activeTasks: [NativeBackgroundTaskToken: UIBackgroundTaskIdentifier] = [:]

    private init() {}

    static func install(on notifications: NativeRelayNotifications) {
        shared.installIfNeeded(on: notifications)
    }

    private func installIfNeeded(on notifications: NativeRelayNotifications) {
        guard !installed else { return }
        installed = true
        notifications.configureBackgroundSuspension(
            controller: self,
            onFlushProfiles: { store in
                Self.flushPendingProfiles(in: store, notifications: notifications)
            },
            onForegroundActivate: { store in
                store.reconcileSecureProfiles(from: .shared)
            }
        )
    }

    static func flushPendingProfiles(in store: MachineStore, notifications: NativeRelayNotifications) {
        MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
        notifications.reconcileEndpoints()
        _ = store.persistSecureProfiles()
    }

    var backgroundTimeRemaining: TimeInterval {
        UIApplication.shared.backgroundTimeRemaining
    }

    func beginBackgroundTask(
        withName taskName: String?,
        expirationHandler handler: (@MainActor @Sendable () -> Void)?
    ) -> NativeBackgroundTaskToken {
        let token = NativeBackgroundTaskToken(rawValue: nextToken)
        nextToken += 1
        let uiIdentifier = UIApplication.shared.beginBackgroundTask(withName: taskName) {
            Self.invokeExpirationOnMainActor(handler)
        }
        guard uiIdentifier != .invalid else {
            return .invalid
        }
        activeTasks[token] = uiIdentifier
        return token
    }

    func endBackgroundTask(_ identifier: NativeBackgroundTaskToken) {
        guard identifier != .invalid,
              let uiIdentifier = activeTasks.removeValue(forKey: identifier),
              uiIdentifier != .invalid
        else { return }
        UIApplication.shared.endBackgroundTask(uiIdentifier)
    }

    private nonisolated static func invokeExpirationOnMainActor(_ handler: (@MainActor @Sendable () -> Void)?) {
        guard let handler else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                handler()
            }
        } else {
            Task { @MainActor in
                handler()
            }
        }
    }
}
