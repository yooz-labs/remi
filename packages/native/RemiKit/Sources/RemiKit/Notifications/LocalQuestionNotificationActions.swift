import Foundation
import RemiPush
import UserNotifications

/// Yes and No buttons on an awake local question notification, shared by the Mac and iPhone apps.
///
/// A notification carries the buttons only when its plan is still current, the category was
/// published through the shared merge (which keeps every secure R5 category), and a binding was
/// recorded for its identifier. A tap answers only through that binding, with the exact title and
/// body that were shown, and only while the store that made it is the app's current store (#1141).
@MainActor
public final class LocalQuestionNotificationActions {
    public static let shared = LocalQuestionNotificationActions()
    nonisolated public static let maximumBindings = 128
    nonisolated public static let unshownNotice = "The notification couldn't be shown. The request is still available in Remi."

    private struct Binding {
        let plan: LocalQuestionNotificationPlan
        let store: MachineStore
        let title: String
    }
    private var bindings: [String: Binding] = [:]
    private let currentStore: @MainActor () -> MachineStore?
    private let publishCategories: @MainActor (Set<UNNotificationCategory>) async -> Bool

    /// - Parameters:
    ///   - currentStore: the store a tap may answer through; a binding made by any other store is refused.
    ///   - publishCategories: adds categories to the OS registry, keeping the ones already there.
    public init(
        currentStore: @escaping @MainActor () -> MachineStore? = { NativeRelayNotifications.shared.store },
        publishCategories: @escaping @MainActor (Set<UNNotificationCategory>) async -> Bool = {
            await NativeRelayNotifications.shared.mergeLocalNotificationCategories($0)
        }
    ) {
        self.currentStore = currentStore
        self.publishCategories = publishCategories
    }

    var bindingCount: Int { bindings.count }

    nonisolated public static func isAnswerAction(_ identifier: String) -> Bool {
        identifier == LocalQuestionNotificationPlan.yesIdentifier || identifier == LocalQuestionNotificationPlan.noIdentifier
    }

    /// What to tell the person after a tapped answer, or nil when it was delivered.
    nonisolated public static func notice(for outcome: LocalNotificationAnswerOutcome) -> String? {
        switch outcome {
        case .delivered: nil
        case .uncertain: "Delivery couldn't be confirmed. Check the current request before answering again."
        case .stale, .busy, .refused: "This notification can no longer answer the request. Review it in Remi."
        }
    }

    /// The plan for a question that can take a button answer, once its category is published.
    /// Nil means the notification opens the app, and its body may be summarized.
    public func actionablePlan(for destination: RemiNavigationDestination,
                               store: MachineStore) async -> LocalQuestionNotificationPlan? {
        guard let plan = store.localQuestionNotification(for: destination),
              await publishCategories([LocalQuestionNotificationPlan.category]) else { return nil }
        return plan
    }

    /// Fills the title and body (escaped) and, when the plan is still current and can be bound,
    /// the Yes/No category with the plan's exact body. Returns whether the buttons were attached.
    @discardableResult
    public func apply(id: String, title: String, body: String, plan: LocalQuestionNotificationPlan?,
                      destination: RemiNavigationDestination, store: MachineStore,
                      to content: UNMutableNotificationContent) -> Bool {
        content.title = PushDisplayText.escape(title)
        content.body = PushDisplayText.escape(body)
        guard let plan, store.localQuestionNotification(for: destination) == plan,
              bind(id: id, plan: plan, store: store, title: content.title) else { return false }
        content.categoryIdentifier = LocalQuestionNotificationPlan.categoryIdentifier
        content.body = plan.body
        return true
    }

    /// Adds the request, removing its binding when the OS refuses it. Returns whether it was added.
    public func deliver(
        _ request: UNNotificationRequest,
        add: @MainActor (UNNotificationRequest) async throws -> Void = {
            try await UNUserNotificationCenter.current().add($0)
        }
    ) async -> Bool {
        do {
            try await add(request)
            return true
        } catch {
            remove(ids: [request.identifier])
            return false
        }
    }

    func bind(id: String, plan: LocalQuestionNotificationPlan, store: MachineStore, title: String) -> Bool {
        guard bindings.count < Self.maximumBindings else { return false }
        bindings[id] = Binding(plan: plan, store: store, title: title)
        return true
    }

    public func remove(ids: [String]) {
        for id in ids { bindings.removeValue(forKey: id) }
    }

    /// Answers a tapped Yes or No. The binding is used once, whatever the outcome.
    public func answer(id: String, category: String, identifier: String, title: String, body: String,
                       destination: RemiNavigationDestination) async -> LocalNotificationAnswerOutcome {
        guard category == LocalQuestionNotificationPlan.categoryIdentifier,
              let binding = bindings.removeValue(forKey: id), binding.plan.destination == destination,
              binding.title == title, binding.plan.body == body,
              let current = currentStore(), binding.store === current else { return .refused }
        return await binding.store.answerLocalNotification(binding.plan, identifier: identifier)
    }
}
