import UIKit
import UserNotifications
import Observation
import RemiKit
import RemiPush

@MainActor
@Observable
final class PhoneNotificationRouter {
    static let shared = PhoneNotificationRouter()
    var destination: RemiNavigationDestination?
    /// Why a local notification could not be shown or its button could not answer.
    var notice: String?
}

final class PhoneNotificationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        PhoneBackgroundSuspensionCoordinator.install(on: NativeRelayNotifications.shared)
        return true
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        NativeRelayNotifications.shared.activate()
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NativeRelayNotifications.shared.acceptPushToken(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        NativeRelayNotifications.shared.pushRegistrationFailed()
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard userInfo["remiPush"] != nil else { completionHandler(.noData); return }
        let carrier = NativeRelayNotifications.carrier(from: userInfo)
        let completion = PhoneBackgroundFetchCompletion(completionHandler)
        NativeRelayNotifications.receiveDismiss(carrier: carrier) { result in
            // RemiPush bounds the delivered-notification callback at two seconds.
            Task { @MainActor in completion.finish(result) }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        if RemiPushStore.isSecureNotification(content: notification.request.content) {
            guard NativeRelayNotifications.allowsPresentation(notification.request.content) else { return [] }
        } else if !(UserDefaults.standard.object(
            forKey: PhonePreferenceKey.questionNotifications
        ) as? Bool ?? true) { return [] }
        let soundEnabled = UserDefaults.standard.object(
            forKey: PhonePreferenceKey.notificationSounds
        ) as? Bool ?? true
        return soundEnabled ? [.banner, .sound] : [.banner]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping @Sendable () -> Void
    ) {
        // UIKit updates its snapshot when this completion runs. The Swift async
        // delegate bridge can invoke it on a worker after the method returns.
        let action: PhoneNotificationResponse
        let content = response.notification.request.content
        if RemiPushStore.isSecureNotification(content: content, identifier: response.actionIdentifier) {
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier ||
                RemiPushStore.isForegroundNotificationAction(response.actionIdentifier) {
                action = .open(NativeRelayNotifications.carrier(from: content.userInfo))
            } else if response.actionIdentifier != UNNotificationDismissActionIdentifier {
                action = .answer(NativeRelayActionDelivery(content: content, identifier: response.actionIdentifier))
            } else { action = .none }
        } else if let destination = PhoneNotificationCoordinator.destination(from: content.userInfo) {
            if LocalQuestionNotificationActions.isAnswerAction(response.actionIdentifier) {
                action = .localAnswer(PhoneLocalAnswer(id: response.notification.request.identifier,
                    category: content.categoryIdentifier, identifier: response.actionIdentifier,
                    title: content.title, body: content.body, destination: destination))
            } else if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
                action = .navigate(destination)
            } else { action = .none }
        } else { action = .none }
        NotificationResponseCompletion.perform({ await action.handle() }, completion: completionHandler)
    }
}

/// A tapped Yes or No on a local question notification, with what the notification showed.
private struct PhoneLocalAnswer: Sendable {
    let id: String
    let category: String
    let identifier: String
    let title: String
    let body: String
    let destination: RemiNavigationDestination
}

private enum PhoneNotificationResponse: Sendable {
    case open(Data?)
    case answer(NativeRelayActionDelivery)
    case localAnswer(PhoneLocalAnswer)
    case navigate(RemiNavigationDestination)
    case none

    @MainActor
    func handle() async {
        switch self {
        case .open(let carrier): NativeRelayNotifications.shared.openDefaultTap(carrier: carrier)
        case .answer(let delivery): _ = await NativeRelayNotifications.shared.receiveAction(delivery)
        case .localAnswer(let tap):
            let outcome = await LocalQuestionNotificationActions.shared.answer(id: tap.id, category: tap.category,
                identifier: tap.identifier, title: tap.title, body: tap.body, destination: tap.destination)
            guard let notice = LocalQuestionNotificationActions.notice(for: outcome) else { return }
            PhoneNotificationRouter.shared.notice = notice
            PhoneNotificationRouter.shared.destination = tap.destination
        case .navigate(let destination): PhoneNotificationRouter.shared.destination = destination
        case .none: break
        }
    }
}

/// UIKit supplies a non-Sendable callback. Keep it on the main actor and invoke
/// it at most once after the bounded RemiPush operation returns.
@MainActor
private final class PhoneBackgroundFetchCompletion {
    private var handler: ((UIBackgroundFetchResult) -> Void)?
    init(_ handler: @escaping (UIBackgroundFetchResult) -> Void) { self.handler = handler }
    func finish(_ result: Bool?) {
        guard let handler else { return }
        self.handler = nil
        handler(result == true ? .newData : result == false ? .noData : .failed)
    }
}

enum PhoneNotificationCoordinator {
    /// Hands the sounds setting to the notification service extension, which cannot read the
    /// app's own defaults. Called at launch, so a setting made before the extension read it still
    /// reaches it.
    static func shareSoundsPreference() {
        RemiPushPresentation.shareSoundsPreference(
            soundsEnabled, with: UserDefaults(suiteName: RemiPushPresentation.sharedDefaultsSuite))
    }

    static func requestAuthorization() async -> NotificationAuthorizationState {
        guard notificationsEnabled || turnCompleteEnabled else { return await authorizationState() }
        _ = try? await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound])
        return await authorizationState()
    }

    static func authorizationState() async -> NotificationAuthorizationState {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return NotificationAuthorizationState(settings.authorizationStatus)
    }

    @MainActor
    static func openSystemSettings() async {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        await UIApplication.shared.open(url)
    }

    /// Posts an awake question notification. A plain held permission gets Yes and No buttons through
    /// the shared `LocalQuestionNotificationActions`, the same path the Mac app uses; its body is then
    /// the exact question, never a summary.
    @MainActor
    static func notify(
        id: String,
        title: String,
        body: String,
        destination: RemiNavigationDestination,
        message: QuestionMessage,
        store: MachineStore
    ) async {
        guard notificationsEnabled else { return }
        guard await authorizationState().isAllowed else { return }
        let actions = LocalQuestionNotificationActions.shared
        let plan = await actions.actionablePlan(for: destination, store: store)
        let shownBody: String
        if let plan { shownBody = plan.body }
        else {
            shownBody = summariesEnabled
                ? await QuestionNotificationSummarizer.shared.summary(questionID: id, text: body)
                : QuestionNotificationSummarizer.fallback(for: body)
        }
        guard notificationsEnabled,
              store.machine(withIdentifier: destination.machineID)?.questions.contains(message) == true else { return }
        let content = UNMutableNotificationContent()
        actions.apply(id: id, title: title, body: shownBody, plan: plan, destination: destination,
            store: store, to: content)
        content.userInfo = destinationUserInfo(destination)
        RemiPushPresentation.apply(
            .question, sessionID: destination.sessionID, sound: soundsEnabled, to: content)
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        if await !actions.deliver(request) {
            PhoneNotificationRouter.shared.notice = LocalQuestionNotificationActions.unshownNotice
        }
    }

    static func destinationUserInfo(_ destination: RemiNavigationDestination) -> [AnyHashable: Any] {
        guard let data = try? JSONEncoder().encode(destination),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return [:] }
        return object
    }

    static func destination(from userInfo: [AnyHashable: Any]) -> RemiNavigationDestination? {
        var object: [String: Any] = [:]
        for (key, value) in userInfo {
            guard let key = key as? String else { continue }
            object[key] = value
        }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object)
        else { return nil }
        return try? JSONDecoder().decode(RemiNavigationDestination.self, from: data)
    }

    @MainActor
    static func remove(ids: [String]) {
        LocalQuestionNotificationActions.shared.remove(ids: ids)
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    private static var notificationsEnabled: Bool {
        UserDefaults.standard.object(forKey: PhonePreferenceKey.questionNotifications) as? Bool ?? true
    }

    private static var turnCompleteEnabled: Bool {
        UserDefaults.standard.object(forKey: NativeNotificationPreferences.turnCompleteKey) as? Bool ?? false
    }

    private static var soundsEnabled: Bool {
        UserDefaults.standard.object(forKey: PhonePreferenceKey.notificationSounds) as? Bool ?? true
    }

    private static var summariesEnabled: Bool {
        UserDefaults.standard.object(forKey: QuestionNotificationSummarizer.preferenceKey) as? Bool ?? true
    }
}

enum NotificationAuthorizationState: Equatable {
    case unknown
    case notDetermined
    case denied
    case authorized
    case provisional
    case ephemeral

    init(_ status: UNAuthorizationStatus) {
        switch status {
        case .notDetermined: self = .notDetermined
        case .denied: self = .denied
        case .authorized: self = .authorized
        case .provisional: self = .provisional
        case .ephemeral: self = .ephemeral
        @unknown default: self = .unknown
        }
    }

    var title: String {
        switch self {
        case .unknown: "Checking…"
        case .notDetermined: "Not enabled"
        case .denied: "Off in Settings"
        case .authorized: "Allowed"
        case .provisional: "Delivered quietly"
        case .ephemeral: "Temporarily allowed"
        }
    }

    var systemImage: String {
        switch self {
        case .unknown: "ellipsis.circle"
        case .notDetermined: "bell.badge"
        case .denied: "bell.slash.fill"
        case .authorized: "checkmark.circle.fill"
        case .provisional, .ephemeral: "bell.badge.fill"
        }
    }

    var detail: String {
        switch self {
        case .unknown:
            "Remi is checking whether iOS can show question alerts."
        case .notDetermined:
            "Allow Remi to show the alerts you choose."
        case .denied:
            "iOS is blocking Remi alerts. You can allow them in Notification Settings."
        case .authorized:
            "iOS can show the Remi alerts you choose."
        case .provisional:
            "iOS delivers Remi alerts quietly without interrupting you."
        case .ephemeral:
            "iOS can show Remi alerts temporarily for this app session."
        }
    }

    var isAllowed: Bool {
        switch self {
        case .authorized, .provisional, .ephemeral: true
        case .unknown, .notDetermined, .denied: false
        }
    }
}
