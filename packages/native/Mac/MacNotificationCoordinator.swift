import AppKit
import Observation
import RemiKit
import RemiPush
import RemiUI
import SwiftUI
import UserNotifications

@MainActor
@Observable
final class MacNotificationRouter {
    static let shared = MacNotificationRouter()
    var destination: RemiNavigationDestination?
    var notice: String?
}

enum MacNotificationAccess: Sendable, Equatable {
    case unknown
    case notDetermined
    case allowed
    case denied
}

@MainActor
@Observable
final class MacNotificationPermission {
    static let shared = MacNotificationPermission()
    private(set) var access: MacNotificationAccess

    init(access: MacNotificationAccess = .unknown) {
        self.access = access
    }

    func refresh() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        access = Self.access(for: settings.authorizationStatus)
    }

    func request() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound])
        }
        await refresh()
    }

    func openSystemSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") else { return }
        if !NSWorkspace.shared.open(url), let fallback = URL(string: "x-apple.systempreferences:") {
            NSWorkspace.shared.open(fallback)
        }
    }

    nonisolated static func access(for status: UNAuthorizationStatus) -> MacNotificationAccess {
        switch status {
        case .denied: .denied
        case .authorized, .provisional, .ephemeral: .allowed
        case .notDetermined: .notDetermined
        @unknown default: .unknown
        }
    }
}

final class MacNotificationDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    /// The app's shared discovery, available from launch rather than from a window, so the Dock menu
    /// reports This Mac with no window open.
    @MainActor var localDiscovery: MacThisMacDiscovery { .app }
    var openMainWindow: (() -> Void)?
    private var monitor: Task<Void, Never>?
    private var navigation: Task<Void, Never>?

    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
        monitor = Task {
            let monitor = MacQuestionNotificationMonitor()
            for await store in Observations({
                let store = NativeRelayNotifications.shared.store
                _ = store?.machines
                return store
            }) {
                monitor.update(store: store)
            }
        }
        navigation = Task { [weak self] in
            for await shouldOpen in Observations({
                MacNotificationRouter.shared.destination != nil ||
                    NativeRelayNotifications.shared.notificationPresentationID != nil ||
                    NativeRelayNotifications.shared.notificationUsageNavigation != nil
            }) where shouldOpen {
                self?.openMainWindow?()
                NSApp.activate()
            }
        }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let status = MacThisMacStatusText(store: NativeRelayNotifications.shared.store, discovery: localDiscovery)
        let menu = NSMenu()
        menu.autoenablesItems = false
        for title in [status.hub, status.keepAwake] {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        Task { await localDiscovery.scan() }
        return menu
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        NativeRelayNotifications.shared.activate()
    }

    func application(
        _ application: NSApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        NativeRelayNotifications.shared.acceptPushToken(deviceToken)
    }

    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        NativeRelayNotifications.shared.pushRegistrationFailed()
    }

    func application(_ application: NSApplication, didReceiveRemoteNotification userInfo: [String: Any]) {
        guard userInfo["remiPush"] != nil else { return }
        NativeRelayNotifications.receiveDismiss(carrier: NativeRelayNotifications.carrier(from: userInfo)) { _ in }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        if RemiPushStore.isSecureNotification(content: notification.request.content) {
            guard NativeRelayNotifications.allowsPresentation(notification.request.content) else { return [] }
        } else if !NativeNotificationPreferences.read(from: .standard).questions {
            return []
        }
        return [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        if RemiPushStore.isSecureNotification(content: response.notification.request.content, identifier: response.actionIdentifier) {
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier ||
                RemiPushStore.isForegroundNotificationAction(response.actionIdentifier) {
                let carrier = NativeRelayNotifications.carrier(from: response.notification.request.content.userInfo)
                await NativeRelayNotifications.shared.openDefaultTap(carrier: carrier)
            } else if response.actionIdentifier != UNNotificationDismissActionIdentifier {
                let delivery = NativeRelayActionDelivery(content: response.notification.request.content,
                    identifier: response.actionIdentifier)
                _ = await NativeRelayNotifications.shared.receiveAction(delivery)
            }
            return
        }
        guard let destination = MacNotificationCoordinator.destination(
            from: response.notification.request.content.userInfo
        ) else { return }
        if LocalQuestionNotificationActions.isAnswerAction(response.actionIdentifier) {
            let content = response.notification.request.content
            let outcome = await LocalQuestionNotificationActions.shared.answer(id: response.notification.request.identifier,
                category: content.categoryIdentifier, identifier: response.actionIdentifier,
                title: content.title, body: content.body, destination: destination)
            guard let notice = LocalQuestionNotificationActions.notice(for: outcome) else { return }
            await MainActor.run {
                MacNotificationRouter.shared.notice = notice
                MacNotificationRouter.shared.destination = destination
            }
            return
        }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        await MainActor.run {
            MacNotificationRouter.shared.destination = destination
        }
    }
}

enum MacNotificationCoordinator {
    @MainActor static func notify(
        id: String,
        title: String,
        body: String,
        destination: RemiNavigationDestination,
        message: QuestionMessage,
        store: MachineStore
    ) async {
        guard NativeNotificationPreferences.read(from: .standard).questions else { return }
        let actions = LocalQuestionNotificationActions.shared
        let plan = await actions.actionablePlan(for: destination, store: store)
        let summariesEnabled = UserDefaults.standard.object(
            forKey: QuestionNotificationSummarizer.preferenceKey
        ) as? Bool ?? true
        // A body behind Yes/No buttons is the exact question, never a summary.
        let shownBody: String
        if let plan { shownBody = plan.body }
        else {
            shownBody = summariesEnabled
                ? await QuestionNotificationSummarizer.shared.summary(questionID: id, text: body)
                : QuestionNotificationSummarizer.fallback(for: body)
        }
        guard NativeNotificationPreferences.read(from: .standard).questions,
              store.machine(withIdentifier: destination.machineID)?.questions.contains(message) == true else { return }
        let content = UNMutableNotificationContent()
        actions.apply(id: id, title: title, body: shownBody, plan: plan, destination: destination,
            store: store, to: content)
        RemiPushPresentation.apply(.question, sessionID: destination.sessionID, to: content)
        content.userInfo = destinationUserInfo(destination)
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        if await !actions.deliver(request) {
            MacNotificationRouter.shared.notice = LocalQuestionNotificationActions.unshownNotice
        }
    }

    static func destinationUserInfo(_ destination: RemiNavigationDestination) -> [AnyHashable: Any] {
        guard let data = try? JSONEncoder().encode(destination),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return [:] }
        return object
    }

    static func destination(from userInfo: [AnyHashable: Any]) -> RemiNavigationDestination? {
        let object = userInfo.reduce(into: [String: Any]()) { result, element in
            guard let key = element.key as? String else { return }
            result[key] = element.value
        }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object)
        else { return nil }
        return try? JSONDecoder().decode(RemiNavigationDestination.self, from: data)
    }

    @MainActor static func remove(ids: [String]) {
        LocalQuestionNotificationActions.shared.remove(ids: ids)
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }
}

struct MacMenuBarLabel: View {
    let store: MachineStore?
    let discovery: MacThisMacDiscovery
    @Environment(\.colorSchemeContrast) private var contrast

    private static let mask = NSImage(named: "MenuBarGlyph")

    var body: some View {
        let status = RemiMenuBarStatus(
            pendingCount: store?.machines.reduce(0) { $0 + $1.questions.count } ?? 0,
            identityAvailable: store != nil,
            anyConnected: store?.machines.contains { $0.status == .connected } ?? false,
            level1: store?.localHubLevel1(discovery.responder) ?? .unknown
        )
        HStack(spacing: RemiTheme.Spacing.xxs) {
            icon(status)
            if let count = status.count {
                Text(count, format: .number).font(.caption.weight(.semibold)).monospacedDigit()
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: status.accessibilityLabel))
        .help(status.accessibilityLabel)
    }

    @ViewBuilder
    private func icon(_ status: RemiMenuBarStatus) -> some View {
        if status.base == .unavailable {
            Image(systemName: "exclamationmark.triangle")
        } else if let mask = Self.mask,
                  let image = RemiMenuBarIcon.image(base: status.base, mask: mask, holding: status.showsHold,
                                                   increasedContrast: contrast == .increased) {
            Image(nsImage: image).renderingMode(.template)
        } else {
            Image(systemName: status.needsYou ? "questionmark.bubble.fill" :
                (status.base == .offline ? "network.slash" : "questionmark.bubble"))
        }
    }
}

@MainActor
private final class MacQuestionNotificationMonitor {
    private weak var observedStore: MachineStore?
    private var knownQuestions: Set<RemiNavigationDestination> = []
    private var notificationIDs: [RemiNavigationDestination: String] = [:]

    func update(store: MachineStore?) {
        let pending = pending(in: store)
        let newValue = Set(pending.map(\.destination))
        if observedStore !== store {
            MacNotificationCoordinator.remove(ids: Array(notificationIDs.values))
            notificationIDs.removeAll()
            observedStore = store
            knownQuestions = newValue
            return
        }
        guard let store, newValue != knownQuestions else { return }
        let removed = knownQuestions.subtracting(newValue).compactMap { notificationIDs.removeValue(forKey: $0) }
        MacNotificationCoordinator.remove(ids: removed)
        let added = newValue.subtracting(knownQuestions)
        for item in pending where added.contains(item.destination) && notificationIDs[item.destination] == nil {
            let id = "remi.mac.question.\(UUID().uuidString.lowercased())"
            notificationIDs[item.destination] = id
            let sessionName = item.machine.sessions.first { $0.sessionId == item.message.sessionId }?.name ?? "A session"
            Task {
                await MacNotificationCoordinator.notify(id: id, title: "\(sessionName) needs you",
                    body: item.message.question.text, destination: item.destination, message: item.message, store: store)
            }
        }
        knownQuestions = newValue
    }

    private func pending(in store: MachineStore?)
        -> [(machine: MachineState, message: QuestionMessage, destination: RemiNavigationDestination)] {
        (store?.machines ?? []).flatMap { machine in
            machine.questions.map { message in
                (machine, message, RemiNavigationDestination(machineID: machine.id, sessionID: message.sessionId,
                    questionID: message.question.id, agentID: message.question.agentId))
            }
        }
    }
}
