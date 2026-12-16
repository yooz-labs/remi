import Foundation
import Testing
import UserNotifications
@testable import RemiKit
@testable import RemiPush

struct LocalQuestionNotificationTests {
    @Test func realPermissionFixtureOffersSemanticChoices() throws {
        let message = try fixture()
        let generation = UUID()
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: generation))
        #expect(plan.body == message.question.text)
        #expect(plan.destination.sessionID == message.sessionId)
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.yesIdentifier,
            current: message, machineID: "studio", generation: generation) == "yes")
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.noIdentifier,
            current: message, machineID: "studio", generation: generation) == "no")
    }

    @Test func categoryRequiresUnlockWithoutOpeningTheApp() {
        let category = LocalQuestionNotificationPlan.category
        #expect(category.actions.map(\.title) == ["No", "Yes"])
        #expect(category.actions.allSatisfy { $0.options.contains(.authenticationRequired) })
        #expect(category.actions.allSatisfy { !$0.options.contains(.foreground) })
    }

    @Test func actualLegacyHeldClaudeShapeKeepsItsLiteralChoices() throws {
        let legacy = try fixture { $0.removeValue(forKey: "kind") }
        let generation = UUID()
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: legacy, generation: generation))
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.noIdentifier,
            current: legacy, machineID: "studio", generation: generation) == "no")
        let unknown = try fixture { $0.removeValue(forKey: "kind"); $0.removeValue(forKey: "held") }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: unknown, generation: generation) == nil)
    }

    @Test func reversedPositionsStillSendTheOriginalSemanticValues() throws {
        let message = try fixture { question in
            var options = question["options"] as! [[String: Any]]
            options[0]["value"] = "allow-once"
            options[1]["value"] = "deny-once"
            question["options"] = Array(options.reversed())
        }
        let generation = UUID()
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: generation))
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.noIdentifier,
            current: message, machineID: "studio", generation: generation) == "deny-once")
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.yesIdentifier,
            current: message, machineID: "studio", generation: generation) == "allow-once")
    }

    @Test(arguments: ["terminalOnly", "isAnswered", "allowsFreeText"])
    func guardedCardsHaveNoLocalActions(field: String) throws {
        let message = try fixture { $0[field] = true }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()) == nil)
    }

    @Test(arguments: ["none", "keystroke", "future-path"])
    func onlyTheStructuredAnswerPathIsActionable(path: String) throws {
        let message = try fixture { $0["answerPath"] = path }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()) == nil)
    }

    @Test(arguments: ["plan_approval", "multi_question", "future-kind"])
    func otherKindsOpenTheApp(kind: String) throws {
        let message = try fixture { $0["kind"] = kind }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()) == nil)
    }

    @Test(arguments: ["standingGrant", "sessionGrant", "description", "suggestionIndex"])
    func grantsAndHiddenOptionExplanationsAreNotPlainYes(field: String) throws {
        let message = try fixture { question in
            var options = question["options"] as! [[String: Any]]
            options[0][field] = field == "suggestionIndex" ? 0 : "future-value"
            question["options"] = options
        }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()) == nil)
    }

    @Test func extraDuplicateOrAmbiguousChoicesAreRefused() throws {
        for mutation in 0..<4 {
            let message = try fixture { question in
                var options = question["options"] as! [[String: Any]]
                switch mutation {
                case 0: options.append(options[0])
                case 1: options[1]["value"] = options[0]["value"]
                case 2: options[0]["isNo"] = true
                default: options[0]["label"] = "Yes, trust this folder"
                }
                question["options"] = options
            }
            #expect(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()) == nil)
        }
    }

    @Test func unseenDetailOrLongBodyHasNoActions() throws {
        let detail = try fixture { $0["detail"] = "Full command" }
        let long = try fixture { $0["text"] = String(repeating: "x", count: 141) }
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: detail, generation: UUID()) == nil)
        #expect(LocalQuestionNotificationPlan(machineID: "studio", message: long, generation: UUID()) == nil)
    }

    @Test func displayEscapesUntrustedText() throws {
        let message = try fixture { $0["text"] = "Allow \u{202e} Bash?" }
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()))
        #expect(plan.body == "Allow \\u202E Bash?")
    }

    @Test func changedQuestionMachineOrConnectionCannotApplyAnOldChoice() throws {
        let original = try fixture()
        let changed = try fixture { $0["text"] = "A different command" }
        let generation = UUID()
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: original, generation: generation))
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.yesIdentifier,
            current: changed, machineID: "studio", generation: generation) == nil)
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.yesIdentifier,
            current: original, machineID: "other", generation: generation) == nil)
        #expect(plan.answerValue(identifier: LocalQuestionNotificationPlan.yesIdentifier,
            current: original, machineID: "studio", generation: UUID()) == nil)
        #expect(plan.answerValue(identifier: "OPT_0", current: original, machineID: "studio", generation: generation) == nil)
    }

    @Test @MainActor func unavailableLiveStoreRefusesAnAction() async throws {
        let message = try fixture()
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: closedLoopbackPort)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let plan = try #require(LocalQuestionNotificationPlan(machineID: endpoint.id, message: message, generation: UUID()))
        #expect(store.localQuestionNotification(for: plan.destination) == nil)
        #expect(await store.answerLocalNotification(plan, identifier: LocalQuestionNotificationPlan.yesIdentifier) == .refused)
    }

    private func fixture(change: (inout [String: Any]) -> Void = { _ in }) throws -> QuestionMessage {
        var object = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("question_claude_permission")) as? [String: Any])
        var question = try #require(object["question"] as? [String: Any])
        change(&question)
        object["question"] = question
        return try JSONDecoder().decode(QuestionMessage.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

#if os(macOS)
/// The shared awake Yes/No path the Mac and iPhone apps both call (N1), over a real connected
/// store and an owned answer peer. Only the OS boundaries (category registry, notification add)
/// are supplied by the test.
@MainActor
struct LocalQuestionNotificationActionsTests {
    private final class Published { var categories: [Set<UNNotificationCategory>] = [] }
    private struct DeliveryRefused: Error {}

    private func connected(_ peer: OwnedAnswerPeer) async throws -> (MachineStore, RemiNavigationDestination) {
        let port = try await peer.waitForPort()
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port), expectedPublicKey: peer.pinnedPublicKey)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "owned", clientId: "owned")
        store.start()
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(5))
        while clock.now < deadline {
            if store.machines.first?.status == .connected, store.machines.first?.questions.count == 1 { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let machine = try #require(store.machines.first)
        #expect(machine.status == .connected)
        return (store, RemiNavigationDestination(machineID: machine.id, sessionID: peer.sessionID, questionID: peer.questionID))
    }

    private func actions(store: MachineStore?, published: Published, publishes: Bool = true) -> LocalQuestionNotificationActions {
        LocalQuestionNotificationActions(currentStore: { store }, publishCategories: {
            published.categories.append($0); return publishes
        })
    }

    @Test func boundNotificationCarriesTheCategoryAndAnswersOnce() async throws {
        let peer = try OwnedAnswerPeer(mode: "delivered")
        peer.start()
        var owned: MachineStore?
        do {
            let (store, destination) = try await connected(peer)
            owned = store
            let published = Published()
            let actions = actions(store: store, published: published)
            let plan = try #require(await actions.actionablePlan(for: destination, store: store))
            #expect(published.categories == [[LocalQuestionNotificationPlan.category]])
            let content = UNMutableNotificationContent()
            #expect(actions.apply(id: "n1", title: "Studio \u{202e} needs you", body: "summary must not show",
                plan: plan, destination: destination, store: store, to: content))
            #expect(content.categoryIdentifier == LocalQuestionNotificationPlan.categoryIdentifier)
            #expect(content.body == plan.body)
            #expect(content.title == "Studio \\u202E needs you")
            // A changed title or body is not what the person saw.
            #expect(await actions.answer(id: "n1", category: content.categoryIdentifier,
                identifier: LocalQuestionNotificationPlan.noIdentifier, title: content.title,
                body: content.body + " ", destination: destination) == .refused)
            #expect(actions.apply(id: "n1", title: "Studio \u{202e} needs you", body: plan.body,
                plan: plan, destination: destination, store: store, to: content))
            #expect(await actions.answer(id: "n1", category: content.categoryIdentifier,
                identifier: LocalQuestionNotificationPlan.noIdentifier, title: content.title,
                body: content.body, destination: destination) == .delivered)
            #expect(peer.snapshot().answers == 1)
            #expect(await actions.answer(id: "n1", category: content.categoryIdentifier,
                identifier: LocalQuestionNotificationPlan.noIdentifier, title: content.title,
                body: content.body, destination: destination) == .refused)
            #expect(peer.snapshot().answers == 1, "A binding answers once")
            store.stop()
        } catch { owned?.stop(); #expect(await peer.stop()); throw error }
        #expect(await peer.stop())
    }

    @Test func refusedDeliveryOrAnotherStoreLeavesNothingToAnswer() async throws {
        let peer = try OwnedAnswerPeer(mode: "delivered")
        peer.start()
        var owned: MachineStore?
        do {
            let (store, destination) = try await connected(peer)
            owned = store
            let published = Published()
            let actions = actions(store: store, published: published)
            let plan = try #require(await actions.actionablePlan(for: destination, store: store))
            let content = UNMutableNotificationContent()
            #expect(actions.apply(id: "n1", title: "t", body: plan.body, plan: plan, destination: destination,
                store: store, to: content))
            let request = UNNotificationRequest(identifier: "n1", content: content, trigger: nil)
            #expect(await !actions.deliver(request, add: { _ in throw DeliveryRefused() }))
            #expect(actions.bindingCount == 0)
            #expect(await actions.answer(id: "n1", category: content.categoryIdentifier,
                identifier: LocalQuestionNotificationPlan.yesIdentifier, title: content.title,
                body: content.body, destination: destination) == .refused)

            let elsewhere = self.actions(store: nil, published: published)
            #expect(elsewhere.apply(id: "n2", title: "t", body: plan.body, plan: plan, destination: destination,
                store: store, to: UNMutableNotificationContent()))
            #expect(await elsewhere.answer(id: "n2", category: LocalQuestionNotificationPlan.categoryIdentifier,
                identifier: LocalQuestionNotificationPlan.yesIdentifier, title: "t", body: plan.body,
                destination: destination) == .refused)
            #expect(peer.snapshot().answers == 0)

            let unpublished = self.actions(store: store, published: published, publishes: false)
            #expect(await unpublished.actionablePlan(for: destination, store: store) == nil)
            let plain = UNMutableNotificationContent()
            #expect(!unpublished.apply(id: "n3", title: "t", body: "Summary", plan: nil, destination: destination,
                store: store, to: plain))
            #expect(plain.categoryIdentifier.isEmpty && plain.body == "Summary")
            store.stop()
        } catch { owned?.stop(); #expect(await peer.stop()); throw error }
        #expect(await peer.stop())
    }

    @Test func bindingsAreBounded() throws {
        let message = try #require(try? JSONDecoder().decode(QuestionMessage.self,
            from: FixtureConformanceTests.fixture("question_claude_permission")))
        let plan = try #require(LocalQuestionNotificationPlan(machineID: "studio", message: message, generation: UUID()))
        let store = MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "owned", clientId: "owned")
        let actions = LocalQuestionNotificationActions(currentStore: { store }, publishCategories: { _ in true })
        for index in 0..<LocalQuestionNotificationActions.maximumBindings {
            #expect(actions.bind(id: "n\(index)", plan: plan, store: store, title: "t"))
        }
        #expect(!actions.bind(id: "overflow", plan: plan, store: store, title: "t"))
        actions.remove(ids: ["n0"])
        #expect(actions.bind(id: "overflow", plan: plan, store: store, title: "t"))
    }

    /// The local Yes/No category joins the registry beside live secure R5 categories, never replacing them.
    @Test func localCategoryMergeKeepsSecureCategories() throws {
        let now: Int64 = 1_900_000_000
        let secure = UNNotificationCategory(identifier: NativePushActionPolicy.prefix + String(now + 300) + "." +
            String(repeating: "a", count: 64), actions: [], intentIdentifiers: [])
        let review = UNNotificationCategory(identifier: RemiPushStore.reviewCategoryIdentifier, actions: [], intentIdentifiers: [])
        let merged = try NativePushActionPolicy.merge([secure, review], adding: [LocalQuestionNotificationPlan.category], now: now)
        #expect(Set(merged.map(\.identifier)) == [secure.identifier, review.identifier, LocalQuestionNotificationPlan.categoryIdentifier])
        #expect(NativePushActionPolicy.acceptsUnverifiedCategories([LocalQuestionNotificationPlan.category]))
    }

    @Test func outcomesMapToNotices() {
        #expect(LocalQuestionNotificationActions.notice(for: .delivered) == nil)
        #expect(LocalQuestionNotificationActions.notice(for: .uncertain)?.contains("couldn't be confirmed") == true)
        for outcome in [LocalNotificationAnswerOutcome.stale, .busy, .refused] {
            #expect(LocalQuestionNotificationActions.notice(for: outcome)?.contains("can no longer answer") == true)
        }
        #expect(LocalQuestionNotificationActions.isAnswerAction(LocalQuestionNotificationPlan.yesIdentifier))
        #expect(LocalQuestionNotificationActions.isAnswerAction(LocalQuestionNotificationPlan.noIdentifier))
        #expect(!LocalQuestionNotificationActions.isAnswerAction(UNNotificationDefaultActionIdentifier))
    }
}
#endif
