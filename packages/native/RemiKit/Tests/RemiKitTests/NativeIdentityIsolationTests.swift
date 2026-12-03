#if os(macOS) && DEBUG
import Foundation
import Security
import Testing
@testable import RemiKit
@testable import RemiPush

private final class FixtureOperations {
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
        let notifications = NativeRelayNotifications(invalidFixtureForTesting: ())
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
