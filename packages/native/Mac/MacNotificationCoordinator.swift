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
    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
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

/// Lives in the menu-bar label, whose lifetime is independent of the optional main window.
struct MacMenuBarLabel: View {
    let store: MachineStore?
    @Environment(\.openWindow) private var openWindow
    @State private var notificationRouter = MacNotificationRouter.shared
    @State private var relayNotifications = NativeRelayNotifications.shared

    var body: some View {
        MacMenuBarStatusLabel(
            pendingCount: pendingCount,
            identityAvailable: store != nil
        )
            .background {
                if let store {
                    MacQuestionNotificationMonitor(store: store)
                }
            }
            .onChange(of: notificationRouter.destination, initial: true) { _, destination in
                guard destination != nil else { return }
                openWindow(id: "main")
                NSApp.activate()
            }
            .onChange(of: relayNotifications.notificationPresentationID, initial: true) { _, presentation in
                guard presentation != nil else { return }
                openWindow(id: "main")
                NSApp.activate()
            }
    }

    private var pendingCount: Int {
        store?.machines.reduce(0) { $0 + $1.questions.count } ?? 0
    }
}

private struct MacMenuBarStatusLabel: View {
    let pendingCount: Int
    let identityAvailable: Bool

    /// The letter's shape, read once from the asset catalog (`nil`, not a crash, if it is missing).
    private static let glyphMask: NSImage? = NSImage(named: "MenuBarGlyph")

    private var status: RemiMenuBarStatus {
        RemiMenuBarStatus(pendingCount: pendingCount, identityAvailable: identityAvailable)
    }

    var body: some View {
        HStack(spacing: RemiTheme.Spacing.xxs) {
            icon
            if let count = status.count {
                Text(count, format: .number)
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(status.accessibilityLabel))
    }

    /// Remi's "r" in a square, outlined while nothing waits and filled while something does (a
    /// template image, so the menu bar tints it). Without an identity, or if the mask cannot be
    /// read, the symbols the item used before.
    @ViewBuilder
    private var icon: some View {
        if !identityAvailable {
            Image(systemName: "exclamationmark.triangle")
        } else if let mask = Self.glyphMask,
                  let image = RemiMenuBarIcon.image(needsYou: status.needsYou, mask: mask) {
            // Explicitly a template, so the bar's tint applies even beside the count.
            Image(nsImage: image).renderingMode(.template)
        } else {
            Image(systemName: status.needsYou ? "questionmark.bubble.fill" : "questionmark.bubble")
        }
    }
}

private struct MacQuestionNotificationMonitor: View {
    let store: MachineStore
    @State private var knownQuestions: Set<RemiNavigationDestination> = []
    @State private var notificationIDs: [RemiNavigationDestination: String] = [:]
    @State private var baselineEstablished = false

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: Set(pending.map(\.destination)), initial: true) { _, newValue in
                guard baselineEstablished else {
                    knownQuestions = newValue
                    baselineEstablished = true
                    return
                }

                let removed = knownQuestions.subtracting(newValue).compactMap { notificationIDs.removeValue(forKey: $0) }
                MacNotificationCoordinator.remove(ids: removed)
                for destination in newValue.subtracting(knownQuestions) {
                    guard let item = pending.first(where: {
                        $0.destination == destination
                    }) else { continue }
                    let id = "remi.mac.question.\(UUID().uuidString.lowercased())"
                    notificationIDs[destination] = id
                    let sessionName = item.machine.sessions.first(where: {
                        $0.sessionId == item.message.sessionId
                    })?.name ?? "A session"
                    Task {
                        await MacNotificationCoordinator.notify(
                            id: id,
                            // The full session name: a notification shows no machine beside it,
                            // so the machine prefix is what says where the session runs (#1647).
                            title: "\(sessionName) needs you",
                            body: item.message.question.text,
                            destination: destination,
                            message: item.message,
                            store: store
                        )
                    }
                }
                knownQuestions = newValue
            }
    }

    private var pending: [(machine: MachineState, message: QuestionMessage, destination: RemiNavigationDestination)] {
        store.machines.flatMap { machine in
            machine.questions.map { message in
                (machine, message, RemiNavigationDestination(machineID: machine.id, sessionID: message.sessionId,
                    questionID: message.question.id, agentID: message.question.agentId))
            }
        }
    }
}
