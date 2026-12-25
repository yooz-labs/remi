#if os(macOS) && DEBUG
import Foundation
import Security
import Testing
import UserNotifications
@testable import RemiKit
@testable import RemiPush

/// An app's Keychain in memory, behind the same calls.
final class FixtureOperations {
    var values: [String: Data] = [:]
    var requests: [[String: Any]] = []
    func key(_ query: [String: Any]) -> String {
        [query[kSecAttrService as String] as? String ?? "", query[kSecAttrAccount as String] as? String ?? "",
         query[kSecAttrAccessGroup as String] as? String ?? ""].joined(separator: "|")
    }
    var operations: NativeKeychainOperations {
        .init(copyMatching: { query, output in
            let q = query as! [String: Any]; self.requests.append(q)
            guard let data = self.values[self.key(q)] else { return errSecItemNotFound }
            output?.pointee = data as CFData; return errSecSuccess
        }, add: { query, _ in
            let q = query as! [String: Any]; self.requests.append(q)
            let key = self.key(q)
            guard self.values[key] == nil else { return errSecDuplicateItem }
            guard let data = q[kSecValueData as String] as? Data else { return errSecParam }
            self.values[key] = data; return errSecSuccess
        }, update: { query, attributes in
            let q = query as! [String: Any]; self.requests.append(q)
            guard self.values[self.key(q)] != nil,
                  let data = (attributes as! [String: Any])[kSecValueData as String] as? Data else { return errSecItemNotFound }
            self.values[self.key(q)] = data; return errSecSuccess
        })
    }
}

struct NativeIdentityIsolationTests {
    private let marker = "--remi-debug-fixture-keychain"
    private func scope(_ id: String, groups: [String]? = nil, arguments: [String]? = nil,
                       bundleID: String? = nil, image: String? = nil, appGroups: [String] = []) throws -> NativeFixtureKeychainScope {
        let base = "TESTTEAM.live.yooz.remi.fixture.\(id)"
        return try .validate(arguments: arguments ?? [marker], bundleID: bundleID ?? "live.yooz.remi.fixture.\(id)",
            identifier: id, identityGroup: base + ".identity", imageGroup: image ?? base + ".image",
            pushGroup: base + ".push", entitledGroups: groups ?? [base + ".identity", base + ".image", base + ".push"], applicationGroups: appGroups)
    }

    @Test func rolesAndSecondNamespaceStayInFixtureGroups() throws {
        let first = try scope(UUID().uuidString.lowercased())
        let second = try scope(UUID().uuidString.lowercased())
        let boundary = FixtureOperations()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-x2-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let authorityStore = try RemiPushStore.ownedTestStore(file: directory.appendingPathComponent("state.sqlite"),
            service: "live.yooz.remi.tests." + UUID().uuidString, account: UUID().uuidString)
        for fixture in [first, second] {
            let item = fixture.identity
            let authority = NativePushAuthorityAdapter(authorityStore)
            _ = try NativeIdentityRecordStore.loadOrCreate(authority: authority, accessGroup: item.accessGroup,
                service: item.service, account: item.account, operations: boundary.operations, allowLegacyMigration: false)
            _ = try NativeIdentityRecordStore.currentRecord(accessGroup: item.accessGroup, service: item.service,
                account: item.account, operations: boundary.operations)
            let push = NativePushKeyStore.fixture(fixture, operations: boundary.operations)
            _ = try push.loadOrCreate()
            _ = try push.load()
            #expect(try fixture.readImage(operations: boundary.operations) == nil)
        }
        let groups = Set([first.identity.accessGroup, first.image.accessGroup, first.push.accessGroup,
                          second.identity.accessGroup, second.image.accessGroup, second.push.accessGroup])
        #expect(first.identity.service != second.identity.service)
        #expect(boundary.requests.count > 0)
        for request in boundary.requests {
            #expect(request[kSecUseDataProtectionKeychain as String] as? Bool == true)
            #expect(groups.contains(request[kSecAttrAccessGroup as String] as? String ?? ""))
            #expect((request[kSecAttrService as String] as? String ?? "").hasPrefix("live.yooz.remi.fixture."))
        }
        for group in groups {
            #expect(boundary.requests.contains { $0[kSecAttrAccessGroup as String] as? String == group })
        }
        let counts = [first, second].map { fixture in
            [fixture.identity.accessGroup, fixture.image.accessGroup, fixture.push.accessGroup].map { group in
                boundary.requests.filter { $0[kSecAttrAccessGroup as String] as? String == group }.count
            }
        }
        #expect(counts == [[5, 1, 5], [5, 1, 5]])
        print("N2 injected identity=10 image=2 push=10 shipping=0")
    }

    @MainActor @Test func invalidFixtureDoesNotOpenNotificationPreferences() {
        var opens = 0
        let result = NativeRelayNotifications.fixturePreferences(requested: true,
            validate: { throw RemiPushError.unavailable }, open: { opens += 1; return nil })
        #expect(result == nil)
        #expect(opens == 0)
    }

    @Test func productionStoresSelectFixtureAndRejectMismatchedPush() throws {
        let first = try scope(UUID().uuidString.lowercased())
        let second = try scope(UUID().uuidString.lowercased())
        let boundary = FixtureOperations()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("remi-fixture-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let push = try RemiPushStore.configured(fixture: first, root: root, operations: boundary.operations)
        #expect(push.matchesFixture(first))
        #expect(!push.matchesFixture(second))
        let identity = ClientIdentityStore(fixture: first, pushStore: push, operations: boundary.operations)
        #expect(try identity.loadCurrent() == nil)
        let created = try identity.loadOrCreate()
        #expect(try identity.load()?.publicKeyRaw == created.publicKeyRaw)
        #expect(try identity.loadCurrent()?.publicKeyRaw == created.publicKeyRaw)
        _ = try created.signature(for: Data("fixture-validation".utf8))
        _ = try push.recipient(createIfMissing: true)
        let wrong = ClientIdentityStore(fixture: second, pushStore: push, operations: boundary.operations)
        let count = boundary.requests.count
        #expect(throws: RemiPushError.self) { _ = try wrong.loadOrCreate() }
        #expect(boundary.requests.count == count)
        for request in boundary.requests {
            let group = request[kSecAttrAccessGroup as String] as? String
            let service = request[kSecAttrService as String] as? String
            let account = request[kSecAttrAccount as String] as? String
            #expect(request[kSecUseDataProtectionKeychain as String] as? Bool == true)
            #expect((group == first.identity.accessGroup && service == first.identity.service && account == first.identity.account) ||
                    (group == first.push.accessGroup && service == first.push.service && account == first.push.account))
        }
    }

    @MainActor @Test func fixtureNotificationEntriesRefuseBeforeEffects() async {
        let notifications = NativeRelayNotifications(fixtureNotificationsForTesting: ())
        var visits: [String] = []
        notifications.fixtureEntryProbe = { visits.append($0) }
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: 9)
        #expect(!(await notifications.mergeLocalNotificationCategories([])))
        notifications.enable(on: endpoint)
        notifications.revoke(on: endpoint)
        notifications.acceptPushToken(Data([1]))
        notifications.pushRegistrationFailed()
        notifications.notificationPreferencesDidChange()
        notifications.openDefaultTap(carrier: nil)
        let content = UNMutableNotificationContent()
        let delivery = NativeRelayActionDelivery(content: content, identifier: "owned")
        #expect(await notifications.receiveAction(delivery) == .refused)
        #expect(await notifications.receiveAction(content: content, identifier: "owned") == .refused)
        notifications.exerciseFixtureRegistrationForTesting()
        var staticVisits = 0
        #expect(!NativeRelayNotifications.fixturePresentation(requested: true) { staticVisits += 1; return true })
        #expect(!NativeRelayNotifications.fixtureDismiss(requested: true) { staticVisits += 1 })
        #expect(staticVisits == 0)
        #expect(visits.isEmpty)
        #expect(notifications.ownedPushRegistrationRequestCount == 0)
    }

    @Test func importAndUnlockNeverReadLegacyWhenDisabled() throws {
        let fixture = try scope(UUID().uuidString.lowercased())
        let boundary = FixtureOperations()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-x2-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let push = try RemiPushStore.ownedTestStore(file: directory.appendingPathComponent("state.sqlite"),
            service: "live.yooz.remi.tests." + UUID().uuidString, account: UUID().uuidString)
        let authority = NativePushAuthorityAdapter(push)
        let fresh = ClientIdentity()
        #expect(throws: NativeIdentityError.self) {
            _ = try NativeIdentityRecordStore.requireAppUnlock(authority: authority, accessGroup: fixture.identity.accessGroup,
                revision: fresh.revision, publicKey: fresh.publicKeyRaw, service: fixture.identity.service,
                account: fixture.identity.account, operations: boundary.operations, allowLegacyMigration: false)
        }
        _ = try NativeIdentityRecordStore.importIdentity(authority: authority, accessGroup: fixture.identity.accessGroup,
            pkcs8: Ed25519PKCS8.encode(fresh.privateKey), publicKey: fresh.publicKeyRaw,
            service: fixture.identity.service, account: fixture.identity.account,
            operations: boundary.operations, allowLegacyMigration: false)
        #expect(boundary.requests.allSatisfy { $0[kSecUseDataProtectionKeychain as String] as? Bool == true })
    }

    @MainActor @Test func invalidFixtureKeepsRefusalAfterActivateAndRetry() {
        let notifications = NativeRelayNotifications(fixtureRequested: true, validate: { throw RemiPushError.unavailable })
        #expect(notifications.startupError == "The fixture configuration is unavailable.")
        notifications.activate()
        #expect(notifications.startupError == "The fixture configuration is unavailable.")
        notifications.retryStartup()
        #expect(notifications.startupError == "The fixture configuration is unavailable.")
    }

    @Test func startupGateRejectsInvalidFixtureBeforeOpeningApp() {
        var validations = 0
        #expect(NativeRelayNotifications.fixtureStartupAllowed(requested: false) { validations += 1; throw RemiPushError.unavailable })
        #expect(validations == 0)
        #expect(!NativeRelayNotifications.fixtureStartupAllowed(requested: true) { validations += 1; throw RemiPushError.unavailable })
        #expect(NativeRelayNotifications.fixtureStartupAllowed(requested: true) { validations += 1 })
        #expect(validations == 2)
    }

    private func nativeSource(_ relative: String) throws -> String {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        return try String(contentsOf: root.appendingPathComponent(relative), encoding: .utf8)
    }

    @Test func appGatesFixtureBeforeCreatingNotificationStore() throws {
        let source = try nativeSource("Mac/RemiMacApp.swift")
        let gate = try #require(source.range(of: "guard NativeRelayNotifications.fixtureStartupAllowed() else {"))
        #expect(source.contains("Remi fixture keychain configuration refused; exiting."))
        #expect(source.contains("exit(EXIT_FAILURE)"))
        let store = try #require(source.range(of: "_notifications = State(initialValue: NativeRelayNotifications.shared)"))
        #expect(gate.lowerBound < store.lowerBound)
    }

    @Test func visualGuideRequiresExtensionRemovalBeforeSigning() throws {
        let source = try nativeSource("VISUAL-ACCEPTANCE.md")
        #expect(source.contains("Before signing the disposable fixture, remove `MacPushService.appex`"))
        #expect(source.contains("`Contents/PlugIns` contains no `.appex` bundle"))
        #expect(source.contains("without the fixture launch argument"))
        #expect(source.contains("exit with status 1 before creating"))
        #expect(source.contains("NativeFixtureKeychainScope.validate"))
    }

    @Test func invalidSelectionsRefuseBeforeAnyOperation() throws {
        let id = UUID().uuidString.lowercased()
        let base = "TESTTEAM.live.yooz.remi.fixture.\(id)"
        let valid = [base + ".identity", base + ".image", base + ".push"]
        let boundary = FixtureOperations()
        func attempt(_ groups: [String], image: String? = nil, arguments: [String]? = nil, bundleID: String? = nil, appGroups: [String] = []) throws {
            let selected = try scope(id, groups: groups, arguments: arguments, bundleID: bundleID, image: image, appGroups: appGroups)
            _ = try selected.readImage(operations: boundary.operations)
        }
        #expect(throws: RemiPushError.self) { try attempt(Array(valid.dropLast())) }
        #expect(throws: RemiPushError.self) { try attempt(valid + ["TESTTEAM.live.yooz.remi.secure-push"]) }
        #expect(throws: RemiPushError.self) { try attempt(valid, image: "TESTTEAM.live.yooz.remi") }
        #expect(throws: RemiPushError.self) { try attempt(valid, arguments: [marker, marker]) }
        #expect(throws: RemiPushError.self) { try attempt(valid, arguments: []) }
        #expect(throws: RemiPushError.self) { try attempt(valid, bundleID: "live.yooz.remi") }
        #expect(throws: RemiPushError.self) { try attempt(valid, appGroups: ["TESTTEAM.live.yooz.remi"]) }
        #expect(boundary.requests.isEmpty)
        print("N2 rejected operations=0")
    }
}
#endif
