import CryptoKit
import Foundation
import Security
import Testing
import UserNotifications
import RemiUI
@testable import RemiPush
@testable import RemiKit

struct NativePushActionTests {
    @Test func foregroundPreferencesUseVerifiedKindAndRefuseFallbacks() async throws {
        try await OwnedBlockingWork.runKeychain {
            let oracle = try NativePushOracle.load("push-vectors.json")
            let vectors = try #require(oracle["cases"] as? [[String: Any]])
            for name in ["question", "informational-question-no-authority", "turn_complete", "subagent_alert", "harness_denied", "turn_failed"] {
                let vector = try #require(vectors.first(where: { $0["name"] as? String == name }))
                let context = try OwnedPushContext(vector: vector, oracle: oracle)
                defer { try? context.cleanup() }
                let payload = try RelayOracle.hex(#require(vector["payloadHex"] as? String))
                let carrier = try OwnedPushContext.resealed(vector, oracle: oracle, payload: payload,
                    now: UInt64(Date().timeIntervalSince1970))
                let opened = try context.store.open(carrier: carrier)
                let content = UNMutableNotificationContent()
                content.title = opened.title; content.body = opened.body
                content.userInfo = ["remiPush": try JSONSerialization.jsonObject(with: carrier)]
                #expect(!context.store.allowsPresentation(content, policy: .selected(questions: false, turnComplete: false, usageWarning: false)))
                let questionsOnly = context.store.allowsPresentation(content, policy: .selected(questions: true, turnComplete: false, usageWarning: false))
                let turnsOnly = context.store.allowsPresentation(content, policy: .selected(questions: false, turnComplete: true, usageWarning: false))
                #expect(questionsOnly == ["question", "informational-question-no-authority", "subagent_alert"].contains(name))
                #expect(turnsOnly == ["turn_complete", "subagent_alert"].contains(name))
                content.title = "Remi needs your attention"
                content.body = "Open Remi to view this notification."
                #expect(!context.store.allowsPresentation(content, policy: .selected(questions: true, turnComplete: true, usageWarning: true)))
                content.userInfo = ["remiPush": ["v": 2]]
                #expect(!context.store.allowsPresentation(content, policy: .selected(questions: true, turnComplete: true, usageWarning: true)))
            }
        }
    }

    static func inputs(category: String = "REMI_YN", change: String? = nil) throws -> (OwnedPushContext, Data) {
        let oracle = try NativePushOracle.load("push-vectors.json")
        let vector = try #require((oracle["cases"] as? [[String: Any]])?.first)
        let context = try OwnedPushContext(vector: vector, oracle: oracle)
        do {
            let payloadHex = try #require(vector["payloadHex"] as? String)
            let payloadBytes = try RelayOracle.hex(payloadHex)
            var payload = try #require(try JSONSerialization.jsonObject(with: payloadBytes) as? [String: Any])
            payload["category"] = category
            if change == "unicode" { payload["title"] = "\u{00e9}" }
            var yes: [String: Any] = ["value": "yes", "label": "Yes", "isYes": true, "isNo": false, "description": NSNull(), "standingGrant": NSNull()]
            var no: [String: Any] = ["value": "no", "label": "No", "isYes": false, "isNo": true, "description": NSNull(), "standingGrant": NSNull()]
            var standing: [String: Any] = ["value": "always", "label": "Allow", "isYes": true, "isNo": false, "description": "x", "standingGrant": "addRules"]
            if change == "long" { yes["label"] = String(repeating: "Y", count: 81) }
            if change == "boundary" { yes["label"] = String(repeating: "Y", count: 80) }
            if change == "control" { no["description"] = "\u{202e}" }
            if change == "empty" { yes["description"] = " " }
            if change == "duplicate" { no["value"] = "yes" }
            if change == "setMode" { standing["standingGrant"] = "setMode" }
            if change == "daemonStanding" {
                standing["label"] = "Yes, allow x for this session"
                standing["description"] = NSNull()
            }
            if change == "missingStandingScope" { standing["description"] = NSNull() }
            if change == "claudeStandingRule" || change == "claudeStandingNoRule" {
                // The label hook-event-bridge.ts gives a Claude session rule.
                standing["label"] = "Yes, allow Bash(git status) for this session"
                standing["description"] = NSNull()
                let ask = try #require(payload["body"] as? String)
                // The daemon's buildSecurePushText ends a REMI_YNA body with the grant line.
                if change == "claudeStandingRule" { payload["body"] = ask + "\nYes, allow Bash(git status) for this session" }
            }
            if change == "claudeStandingRange" {
                // A complete rule that contains "..." is not a truncation mark.
                let label = "Yes, allow Bash(git diff main...HEAD) for this session"
                standing["label"] = label
                standing["description"] = NSNull()
                let ask = try #require(payload["body"] as? String)
                payload["body"] = ask + "\n" + label
            }
            if change == "claudeStandingTruncated" {
                // The exact label hook-event-bridge.ts gives the daemon test's long rule; an older daemon
                // still signs that label as the body's grant line.
                let label = "Yes, allow npm run build && curl -s https://example.com/... for this session"
                standing["label"] = label
                standing["description"] = NSNull()
                let ask = try #require(payload["body"] as? String)
                payload["body"] = ask + "\n" + label
            }
            payload["options"] = category == "REMI_YNA" ? [yes, standing, no] : [yes, no]
            if change == "appOnly" {
                payload = ["type": "informational", "actionable": false, "sessionId": try #require(payload["sessionId"]),
                    "title": try #require(payload["title"]), "body": "A request needs your review."]
            }
            let carrier = try OwnedPushContext.resealed(vector, oracle: oracle,
                payload: JSONSerialization.data(withJSONObject: payload), now: UInt64(Date().timeIntervalSince1970))
            return (context, carrier)
        } catch { try? context.cleanup(); throw error }
    }

    @Test func longStandingGrantStaysWholeInAppAndRequiresReview() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: "REMI_YNA", change: "daemonStanding")
            defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(try context.store.actionSet(for: opened) == nil)
            #expect(opened.nativeAnswerChoices.first(where: { $0.value == "always" })?.label == "Yes, allow x for this session")
            #expect(opened.nativeAnswerChoices.count == 3)
        }
    }
    /// A real Claude grant label is longer than a lock-screen button. When the signed body ends with
    /// the rule, the lock screen offers Allow once, a short session grant that needs unlock, and Deny;
    /// the app still shows the full label.
    @Test func claudeStandingGrantWithSignedRuleGetsShortUnlockedAction() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: "REMI_YNA", change: "claudeStandingRule")
            defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(opened.body.hasSuffix("\nYes, allow Bash(git status) for this session"))
            let set = try #require(try context.store.actionSet(for: opened))
            #expect(set.actions.map(\.title) == ["Deny", "Allow once", "Allow \u{00b7} This session"])
            #expect(set.actions.map(\.value) == ["no", "yes", "always"])
            #expect(set.actions.map(\.authenticationRequired) == [false, false, true])
            #expect(set.actions.allSatisfy { $0.title.count <= 24 })
            #expect(set.category.actions.last?.options.contains(.authenticationRequired) == true)
            #expect(opened.nativeAnswerChoices.map(\.label) == ["Yes", "Yes, allow Bash(git status) for this session", "No"])
            let content = try Self.content(opened, set: set)
            let standing = try #require(set.actions.last)
            let action = try context.store.verifyAction(content: content, identifier: standing.identifier)
            #expect(action.action.value == "always")
            try context.store.recheckAction(action)
            content.body = try #require(content.body.components(separatedBy: "\n").first)
            #expect(throws: (any Error).self) { try context.store.verifyAction(content: content, identifier: standing.identifier) }
        }
    }

    /// Without the rule in the signed body (an older daemon), the grant still goes to the app.
    @Test func claudeStandingGrantWithoutSignedRuleStaysInApp() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: "REMI_YNA", change: "claudeStandingNoRule")
            defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(try context.store.actionSet(for: opened) == nil)
            #expect(opened.nativeAnswerChoices.count == 3)
        }
    }

    /// A rule the daemon truncated never gets a lock-screen grant, even when the signed body ends
    /// with it (an older daemon); the app still offers all three choices.
    @Test func truncatedStandingRuleStaysInApp() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: "REMI_YNA", change: "claudeStandingTruncated")
            defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(opened.body.hasSuffix("... for this session"))
            #expect(try context.store.actionSet(for: opened) == nil)
            #expect(opened.nativeAnswerChoices.count == 3)
        }
    }

    /// A complete rule that only contains "..." (`git diff main...HEAD`) keeps its short lock-screen grant.
    @Test func completeRuleWithEllipsisKeepsLockScreenGrant() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: "REMI_YNA", change: "claudeStandingRange")
            defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try #require(try context.store.actionSet(for: opened))
            #expect(set.actions.map(\.title) == ["Deny", "Allow once", "Allow \u{00b7} This session"])
        }
    }

    static func content(_ notification: VerifiedPushNotification, set: VerifiedPushActionSet) throws -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = notification.title; content.body = notification.body
        content.categoryIdentifier = set.categoryIdentifier
        content.userInfo = ["remiPush": try JSONSerialization.jsonObject(with: notification.originalCarrier)]
        return content
    }

    @Test(arguments: ["REMI_YN", "REMI_YNA"])
    func signedFullTitlesNoFirstAndStandingUnlock(category: String) async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(category: category); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try #require(try context.store.actionSet(for: opened))
            let tuple = try RelayCrypto.tuple(Data("remi-native-v2 short-actions".utf8), opened.machine.room,
                opened.machine.machinePublicKey, opened.machine.authority.publicKey,
                Data(opened.machine.authority.revision.utf8), opened.contentDigest)
            let digest = RelayCrypto.hex(Data(SHA256.hash(data: tuple)))
            #expect(set.categoryIdentifier == NativePushActionPolicy.prefix + String(opened.expiresAt) + "." + digest)
            #expect(set.actions.count == (category == "REMI_YNA" ? 3 : 2))
            #expect(set.actions.first?.value == "no")
            #expect(set.actions.first?.title == "Deny" && set.actions.first?.authenticationRequired == false)
            #expect(set.actions.first(where: { $0.value == "yes" })?.title == "Allow once")
            #expect(Set(set.actions.map(\.identifier)).count == set.actions.count)
            #expect(set.actions.allSatisfy { $0.identifier.hasPrefix(set.categoryIdentifier + ".a.") })
            if category == "REMI_YNA" {
                let standing = try #require(set.actions.first { $0.value == "always" })
                #expect(standing.title == "Allow \u{2014} x · This session" && standing.authenticationRequired)
            }
            let native = set.category
            #expect(native.options == [.customDismissAction])
            #expect(native.actions.allSatisfy { !$0.options.contains(.foreground) && !$0.options.contains(.destructive) })
            #expect(native.actions.map { $0.options.contains(.authenticationRequired) } == set.actions.map(\.authenticationRequired))
            let repeated = try context.store.open(carrier: opened.originalCarrier)
            #expect(try context.store.actionSet(for: repeated) == set)
            let content = try Self.content(opened, set: set)
            let action = try context.store.verifyAction(content: content, identifier: try #require(set.actions.first).identifier)
            #expect(action.action.value == "no")
            try context.store.recheckAction(action)
            #expect(context.store.allowsPresentation(content))
            content.categoryIdentifier = ""
            #expect(context.store.allowsPresentation(content), "A verified no-action fallback remains readable")
            content.body += " forged"
            #expect(!context.store.allowsPresentation(content))
        }
    }

    @Test(arguments: ["long", "control", "empty", "duplicate", "setMode", "multi", "missingStandingScope"])
    func unsupportedSignedShapesHaveNoCategory(change: String) async throws {
        try await OwnedBlockingWork.runKeychain {
            let category = ["setMode", "missingStandingScope"].contains(change) ? "REMI_YNA" : change == "multi" ? "REMI_MULTI" : "REMI_YN"
            let (context, carrier) = try Self.inputs(category: category, change: change); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(try context.store.actionSet(for: opened) == nil)
            #expect(opened.nativeAnswerChoices.isEmpty)
        }
    }

    @Test(arguments: ["boundary", "long"])
    func completeTitleBoundaryNeverTruncates(change: String) async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(change: change); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try context.store.actionSet(for: opened)
            if change == "boundary" {
                #expect(set == nil)
                let yes = try #require(opened.nativeAnswerChoices.first { $0.value == "yes" })
                #expect(yes.label == String(repeating: "Y", count: 80))
            } else { #expect(set == nil) }
        }
    }

    @Test func reviewIsAnExplicitForegroundOpenAndCanNeverVerifyAsAnAnswer() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(change: "long"); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let category = RemiPushStore.reviewCategory
            #expect(category.actions.count == 1)
            #expect(category.actions[0].title == "Review request")
            #expect(category.actions[0].options == [.foreground])
            let content = UNMutableNotificationContent()
            content.title = opened.title; content.body = opened.body
            content.categoryIdentifier = category.identifier
            content.userInfo = ["remiPush": try JSONSerialization.jsonObject(with: carrier)]
            #expect(context.store.allowsPresentation(content))
            #expect(throws: (any Error).self) {
                try context.store.verifyAction(content: content, identifier: RemiPushStore.reviewActionIdentifier)
            }
            #expect(RemiPushStore.isSecureNotification(content: content, identifier: RemiPushStore.reviewActionIdentifier))
            content.body += " forged"
            #expect(!context.store.allowsPresentation(content))
            try context.store.forgetMachine(room: context.room)
            #expect(!context.store.allowsPresentation(content))
        }
    }

    @Test func signedAppOnlyQuestionsKeepTheirImportanceWithoutAnswerAuthority() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(change: "appOnly"); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            #expect(opened.kind == .question)
            #expect(RemiPushPresentation.importance(for: opened.kind) == .question)
            #expect(opened.questionID == nil && opened.nativeAnswerChoices.isEmpty)
            #expect(try context.store.actionSet(for: opened) == nil)
            let content = UNMutableNotificationContent()
            content.title = opened.title; content.body = opened.body
            content.categoryIdentifier = RemiPushStore.reviewCategoryIdentifier
            content.userInfo = ["remiPush": try JSONSerialization.jsonObject(with: carrier)]
            #expect(context.store.allowsPresentation(content))
            #expect(throws: (any Error).self) {
                try context.store.verifyAction(content: content, identifier: RemiPushStore.reviewActionIdentifier)
            }
        }
    }

    @MainActor @Test func notificationOnlyQuestionNavigatesToItsPairedSession() async throws {
        let (context, carrier, fullTrust) = try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs()
            do {
                let fullTrust = try #require(try context.store.machine(room: context.room))
                try context.store.forgetMachine(room: context.room)
                try context.store.commitNotificationMachine(room: context.room, machinePublicKey: fullTrust.machinePublicKey,
                    origin: fullTrust.origin, relayURL: fullTrust.relayURL, authority: context.authority, generation: context.generation)
                return (context, carrier, fullTrust)
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        do {
            let endpoint = MachineEndpoint(host: "review.example", port: 18790,
                expectedPublicKey: fullTrust.machinePublicKey.base64EncodedString())
            let profile = MachineRouteProfile(machineID: RelayCrypto.hex(context.room), routes: [endpoint],
                connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(fullTrust.machinePublicKey))
            let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "owned-notification-navigation",
                clientId: UUID().uuidString.lowercased(), pushStore: context.store)
            store.openRelayNotification(carrier: carrier)
            let opened = try #require(store.verifiedRelayNotification)
            let destination = try #require(store.notificationSessionDestination)
            #expect(opened.machine.notificationOnly)
            #expect(store.relayNotificationNotice == nil)
            #expect(store.relayNotificationChoices.count == 2)
            #expect(destination.machineID == store.machines[0].id)
            #expect(destination.sessionID == opened.sessionID)
            #expect(store.machines[0].connectionPreference == .localOnly)
            #expect(store.machines[0].routes == [endpoint])
            #expect(try context.store.completedMachines().isEmpty)
            var shell = PhoneShellState()
            let route = PhoneSessionRoute(machineKey: destination.machineID, sessionID: destination.sessionID)
            let questionID = try #require(opened.questionID)
            #expect(store.notificationQuestionID(for: destination) == questionID)
            shell.openFromNotification(route: route, questionID: store.notificationQuestionID(for: destination))
            #expect(shell.focusQuestionID(for: route) == questionID)
            let wrongSession = MachineSessionKey(machineID: destination.machineID, sessionID: "another-session")
            #expect(store.notificationQuestionID(for: wrongSession) == nil)
            try context.store.forgetMachine(room: context.room)
            #expect(store.notificationQuestionID(for: destination) == nil)
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
            throw error
        }
    }

    @MainActor @Test func reviewNavigationRequiresAnExistingMatchingMachineAndCurrentTrust() async throws {
        let (context, carrier, trust) = try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(change: "appOnly")
            do {
                let trust = try #require(try context.store.machine(room: context.room))
                return (context, carrier, trust)
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        do {
            let endpoint = MachineEndpoint(host: "review.example", port: 18790, expectedPublicKey: trust.machinePublicKey.base64EncodedString())
            let profile = MachineRouteProfile(machineID: RelayCrypto.hex(context.room), routes: [endpoint],
                connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(trust.machinePublicKey))
            // Navigation does not read or use a device signing key; no connection is started.
            let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "owned-review-navigation",
                clientId: UUID().uuidString.lowercased(), pushStore: context.store)
            store.openRelayNotification(carrier: carrier)
            let destination = try #require(store.notificationSessionDestination)
            #expect(destination.machineID == store.machines[0].id)
            #expect(destination.sessionID == store.verifiedRelayNotification?.sessionID)
            #expect(store.notificationQuestionID(for: destination) == nil)
            #expect(store.machines[0].connectionPreference == .localOnly)
            let otherKey = ClientIdentity().publicKeyRaw
            let otherProfile = MachineRouteProfile(machineID: RelayCrypto.hex(RelayCrypto.room(otherKey)),
                routes: [MachineEndpoint(host: "other.example", port: 18790, expectedPublicKey: otherKey.base64EncodedString())],
                machinePublicKey: RelayCrypto.b64(otherKey))
            let wrong = MachineStore(profiles: [otherProfile], identity: ClientIdentity(), clientVersion: "owned-review-navigation",
                clientId: UUID().uuidString.lowercased(), pushStore: context.store)
            wrong.openRelayNotification(carrier: carrier)
            #expect(wrong.notificationSessionDestination == nil)
            try context.store.forgetMachine(room: context.room)
            #expect(store.notificationSessionDestination == nil)
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
            throw error
        }
    }

    @Test func shippingSnapshotPreservesExactUntrustedOSValues() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try #require(try context.store.actionSet(for: opened))
            let content = try Self.content(opened, set: set)
            // These deliberately invalid display fields must reach verification as
            // received, rather than being normalized or reconstructed from the capsule.
            content.title = "e\u{0301}"; content.body = "left\u{202e}right"
            content.subtitle = "untrusted subtitle"
            let identifier = try #require(set.actions.first).identifier
            let snapshot = NativeRelayActionDelivery(content: content, identifier: identifier)
            #expect(snapshot.carrier == opened.originalCarrier)
            #expect(Data(snapshot.title.utf8) == Data(content.title.utf8))
            #expect(Data(snapshot.body.utf8) == Data(content.body.utf8))
            #expect(Data(snapshot.subtitle.utf8) == Data(content.subtitle.utf8))
            #expect(Data(snapshot.categoryIdentifier.utf8) == Data(content.categoryIdentifier.utf8))
            #expect(Data(snapshot.identifier.utf8) == Data(identifier.utf8))
            content.userInfo = [:]
            #expect(NativeRelayActionDelivery(content: content, identifier: identifier).carrier == nil)
        }
    }

    @Test(arguments: ["title", "body", "subtitle", "category", "action", "carrier", "unsafe-display", "canonical-title"])
    func actualOSContentMustMatchOriginalSignedDisplay(change: String) async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(change: change == "canonical-title" ? "unicode" : nil); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try #require(try context.store.actionSet(for: opened))
            let content = try Self.content(opened, set: set)
            var identifier = try #require(set.actions.first).identifier
            switch change {
            case "title": content.title += " altered"
            case "body": content.body += " altered"
            case "subtitle": content.subtitle = "outer grant"
            case "category": content.categoryIdentifier = "REMI_YNA"
            case "action": identifier += ".altered"
            case "carrier": content.userInfo = [:]
            case "canonical-title": content.title = "e\u{0301}"
                #expect(content.title == opened.title && Data(content.title.utf8) != Data(opened.title.utf8))
            default: content.title += "\u{202e}"
            }
            #expect(throws: (any Error).self) { try context.store.verifyAction(content: content, identifier: identifier) }
            if change != "action" { #expect(!context.store.allowsPresentation(content)) }
        }
    }

    @Test func opaqueContextIsBoundToFacadeAndDurableTrust() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(); defer { try? context.cleanup() }
            let opened = try context.store.open(carrier: carrier)
            let set = try #require(try context.store.actionSet(for: opened))
            let action = try context.store.verifyAction(content: Self.content(opened, set: set), identifier: try #require(set.actions.first).identifier)
            let separate = try RemiPushStore.ownedTestStore(file: context.directory.appendingPathComponent("public.sqlite"),
                service: context.service, account: context.account)
            #expect(throws: (any Error).self) { try separate.recheckAction(action) }
            try context.store.forgetMachine(room: context.room)
            #expect(throws: (any Error).self) { try context.store.recheckAction(action) }
        }
    }

    @Test func protectedAuthorityOffersNoBackgroundAction() async throws {
        try await OwnedBlockingWork.runKeychain {
            let (context, carrier) = try Self.inputs(); defer { try? context.cleanup() }
            let machine = try #require(try context.store.machine(room: context.room))
            let protected = PushDeviceAuthority(publicKey: context.authority.publicKey,
                revision: context.authority.revision, requiresAppUnlock: true)
            let lease = try context.store.acquireIdentityMutation(); defer { lease.release() }
            let generation = try lease.invalidate(); try lease.install(protected, generation: generation)
            try context.store.commitMachine(room: machine.room, machinePublicKey: machine.machinePublicKey,
                origin: machine.origin, relayURL: machine.relayURL, authority: protected, generation: generation)
            let opened = try context.store.open(carrier: carrier)
            #expect(try context.store.actionSet(for: opened) == nil)
        }
    }

    @Test func secureMarkersConsumeMissingMalformedCapsulesWithoutLegacyRouting() async throws {
        try await OwnedBlockingWork.runKeychain {
            let content = UNMutableNotificationContent()
            #expect(!RemiPushStore.isSecureNotification(content: content))
            content.categoryIdentifier = NativePushActionPolicy.prefix + "invalid"
            #expect(RemiPushStore.isSecureNotification(content: content))
            content.categoryIdentifier = ""
            #expect(RemiPushStore.isSecureNotification(content: content, identifier: NativePushActionPolicy.prefix + "invalid"))
            content.userInfo = ["remiPush": "invalid"]
            #expect(RemiPushStore.isSecureNotification(content: content))
            let (context, _) = try Self.inputs(); defer { try? context.cleanup() }
            #expect(throws: (any Error).self) { try context.store.verifyAction(content: content, identifier: "invalid") }
        }
    }

    @Test func categoryMergePrunesExpiryCapsCountAndPreservesObservedOthers() throws {
        let now: Int64 = 1_700_000_000
        func category(_ expiry: Int64, index: Int) -> UNNotificationCategory {
            UNNotificationCategory(identifier: NativePushActionPolicy.prefix + String(expiry) + "." + String(format: "%064x", index),
                actions: [], intentIdentifiers: [])
        }
        let foreign = UNNotificationCategory(identifier: "other-app-feature", actions: [], intentIdentifiers: [])
        let expired = category(now, index: 1), incoming = category(now + 300, index: 2)
        let observed = Set((3..<140).map { category(now + Int64($0), index: $0) }).union([expired, foreign])
        let merged = try NativePushActionPolicy.merge(observed, adding: [incoming], now: now)
        #expect(merged.contains(foreign) && merged.contains(incoming) && !merged.contains(expired))
        #expect(merged.filter { NativePushActionPolicy.expiry($0.identifier) != nil }.count == 128)
        #expect(throws: (any Error).self) { try NativePushActionPolicy.merge(observed, adding: Set((200..<329).map { category(now + 300, index: $0) }), now: now) }
        #expect(throws: (any Error).self) {
            try NativePushActionPolicy.merge(Set((0..<513).map {
                UNNotificationCategory(identifier: "other-\($0)", actions: [], intentIdentifiers: [])
            }), adding: [], now: now)
        }
    }

    @Test @MainActor func unverifiedCooperativeCallCannotPublishSecureIDs() async throws {
        let (context, _) = try await OwnedBlockingWork.runKeychain { try Self.inputs() }
        let category = UNNotificationCategory(identifier: NativePushActionPolicy.prefix + "forged", actions: [], intentIdentifiers: [])
        #expect(!NativePushActionPolicy.acceptsUnverifiedCategories([category]))
        let foreign = UNNotificationCategory(identifier: "other-feature", actions: [], intentIdentifiers: [])
        #expect(NativePushActionPolicy.acceptsUnverifiedCategories([foreign]))
        let accepted = await withCheckedContinuation { continuation in
            context.store.mergeNotificationCategories([foreign]) { continuation.resume(returning: $0) }
        }
        #expect(!accepted, "The owned facade refuses before the OS boundary, independent of secure-ID validation")
        await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
    }

    @Test(arguments: ["missing", "raw", "corrupt", "protected"])
    @MainActor func actualColdCoordinatorNeverCreatesMigratesOrUnlocks(kind: String) async throws {
        let setup = try await OwnedBlockingWork.runKeychain { () throws -> OwnedBlockingWork.UncheckedTransfer<(OwnedPushContext, Data, [String: Any], Data?, UNMutableNotificationContent, VerifiedPushActionSet, Int64, PushDeviceAuthority?)> in
            let (context, carrier) = try Self.inputs()
            do {
                let oracle = try NativePushOracle.load("push-vectors.json")
                let seedHex = try #require(oracle["deviceSeedHex"] as? String)
                let seed = try RelayOracle.hex(seedHex)
                let original = ClientIdentity(privateKey: try Curve25519.Signing.PrivateKey(rawRepresentation: seed), revision: context.authority.revision)
                let service = "live.yooz.remi.tests.cold.\(UUID().uuidString)", account = UUID().uuidString
                let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: service, kSecAttrAccount as String: account]
                let bytes: Data?
                if kind == "raw" { bytes = seed }
                else if kind == "corrupt" { bytes = Data("{\"version\":2}".utf8) }
                else if kind == "protected" {
                    struct Record: Encodable { let version: Int; let pkcs8: Data; let publicKey: Data; let revision: String; let requiresAppUnlock: Bool }
                    bytes = try JSONEncoder().encode(Record(version: 2, pkcs8: Ed25519PKCS8.encode(original.privateKey),
                        publicKey: original.publicKeyRaw, revision: original.revision, requiresAppUnlock: true))
                } else { bytes = nil }
                if let bytes {
                    var item = query; item[kSecValueData as String] = bytes
                    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                    try #require(SecItemAdd(item as CFDictionary, nil) == errSecSuccess)
                }
                let opened = try context.store.open(carrier: carrier)
                let set = try #require(try context.store.actionSet(for: opened))
                let content = try Self.content(opened, set: set)
                let generation = try context.store.generation(), authority = try context.store.authority()
                return OwnedBlockingWork.UncheckedTransfer((context, carrier, query, bytes, content, set, generation, authority))
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        let (context, _, query, bytes, content, set, generation, authority) = setup.value
        let service = query[kSecAttrService as String] as! String
        let account = query[kSecAttrAccount as String] as! String
        let cleanupBox = OwnedBlockingWork.UncheckedTransfer(query)
        func cleanup() async {
            await OwnedBlockingWork.runKeychainNoThrow {
                SecItemDelete(cleanupBox.value as CFDictionary)
                try? context.cleanup()
            }
        }
        do {
            let identityStore = ClientIdentityStore(service: service, account: account, pushStore: context.store)
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.store, ownedIdentityStore: identityStore, defaultsSuite: suite)
            coordinator.activate() // Owned mode must not bootstrap the OS or identity.
            let outcome = await coordinator.receiveAction(content: content, identifier: try #require(set.actions.first).identifier)
            #expect(outcome == .refused && coordinator.lastBackgroundActionOutcome == .refused)
            #expect(coordinator.store == nil && !coordinator.presentsRelayNotification)
            try await OwnedBlockingWork.runKeychain {
                let currentGeneration = try context.store.generation()
                let currentAuthority = try context.store.authority()
                #expect(currentGeneration == generation && currentAuthority == authority)
                var read = cleanupBox.value; read[kSecReturnData as String] = true
                var actual: CFTypeRef?
                let status = SecItemCopyMatching(read as CFDictionary, &actual)
                if let bytes { #expect(status == errSecSuccess && actual as? Data == bytes) }
                else { #expect(status == errSecItemNotFound) }
            }
            await cleanup()
        } catch {
            await cleanup()
            throw error
        }
    }
}
