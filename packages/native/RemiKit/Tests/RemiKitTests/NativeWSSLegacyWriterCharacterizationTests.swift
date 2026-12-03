import Foundation
import Testing
@testable import RemiKit

/// Characterizes the currently shipped reader/writer before proposing any WSS schema.
/// Each test owns a random defaults key and never starts a connection.
@Suite(.serialized)
struct NativeWSSLegacyWriterCharacterizationTests {
    private func profile() throws -> MachineRouteProfile {
        let key = ClientIdentity().publicKeyRaw
        return MachineRouteProfile(
            machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
            routes: [MachineEndpoint(host: "owned.example", port: 18443)],
            displayName: "Owned", connectionPreference: .localOnly,
            machinePublicKey: RelayCrypto.b64(key), navigationID: "owned.example:18443"
        )
    }

    private func records(_ profile: MachineRouteProfile) throws -> [[String: Any]] {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode([profile])) as? [[String: Any]])
    }

    @Test func unknownSecureFieldsAreDroppedByTheActualLegacyWriter() throws {
        let key = "remi.owned-wss-characterization.\(UUID())"
        let defaults = UserDefaults.standard
        defer { defaults.removeObject(forKey: key) }
        let configuration = MachineConfigurationStore(key: key)
        var input = try records(profile())
        var routes = try #require(input[0]["routes"] as? [[String: Any]])
        routes[0]["transport"] = "wss"
        input[0]["routes"] = routes
        input[0]["secureIntent"] = true
        defaults.set(try JSONSerialization.data(withJSONObject: input), forKey: key)

        let oldProfiles = try configuration.loadProfilesValidated()
        let route = try #require(oldProfiles.first?.routes.first)
        #expect(oldProfiles.first?.connectionPreference == .localOnly)
        #expect(oldProfiles.first?.navigationID == "owned.example:18443")
        #expect(route.webSocketURL?.scheme == "ws")
        configuration.saveProfiles(oldProfiles)

        let rewritten = try #require(defaults.data(forKey: key))
        let output = try #require(JSONSerialization.jsonObject(with: rewritten) as? [[String: Any]])
        let outputRoutes = try #require(output.first?["routes"] as? [[String: Any]])
        #expect(output.first?["secureIntent"] == nil)
        #expect(outputRoutes.first?["transport"] == nil)
    }

    @Test func incompatibleRouteFieldCanBeOverwrittenAfterLegacyLoadFails() throws {
        let key = "remi.owned-wss-characterization.\(UUID())"
        let defaults = UserDefaults.standard
        defer { defaults.removeObject(forKey: key) }
        let configuration = MachineConfigurationStore(key: key)
        var input = try records(profile())
        var routes = try #require(input[0]["routes"] as? [[String: Any]])
        routes[0]["port"] = "wss:18443"
        input[0]["routes"] = routes
        defaults.set(try JSONSerialization.data(withJSONObject: input), forKey: key)

        #expect(throws: (any Error).self) { try configuration.loadProfilesValidated() }
        #expect(configuration.loadProfiles().isEmpty)
        configuration.saveProfiles(configuration.loadProfiles())
        let rewritten = try #require(defaults.data(forKey: key))
        let output = try #require(JSONSerialization.jsonObject(with: rewritten) as? [[String: Any]])
        #expect(output.isEmpty)
    }

    @Test func alreadyRunningLegacyWriterCanOverwriteAnIncompatibleMigration() throws {
        let key = "remi.owned-wss-characterization.\(UUID())"
        let defaults = UserDefaults.standard
        defer { defaults.removeObject(forKey: key) }
        let configuration = MachineConfigurationStore(key: key)
        let original = try profile()
        configuration.saveProfiles([original])
        let alreadyLoaded = try configuration.loadProfilesValidated()

        var migrated = try records(original)
        var routes = try #require(migrated[0]["routes"] as? [[String: Any]])
        routes[0]["port"] = "wss:18443"
        migrated[0]["routes"] = routes
        migrated[0]["secureIntent"] = true
        defaults.set(try JSONSerialization.data(withJSONObject: migrated), forKey: key)
        #expect(throws: (any Error).self) { try configuration.loadProfilesValidated() }

        configuration.saveProfiles(alreadyLoaded)
        let recovered = try configuration.loadProfilesValidated()
        #expect(recovered.first?.routes.first?.webSocketURL?.scheme == "ws")
        let data = try #require(defaults.data(forKey: key))
        let rewritten = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        #expect(rewritten.first?["secureIntent"] == nil)
    }

    /// #1641 (J1): the secure profile is a separate entry in a separate file. The actual legacy
    /// writer, given a store that holds both, writes only the plain entry; an already-running
    /// writer replaying its stale snapshot cannot reach the secure file at all.
    @Test @MainActor func legacyWriterNeverReceivesTheSeparateSecureProfile() throws {
        let key = "remi.owned-wss-characterization.\(UUID())"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-wss-char-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer {
            UserDefaults.standard.removeObject(forKey: key)
            try? FileManager.default.removeItem(at: directory)
        }
        let configuration = MachineConfigurationStore(key: key)
        let original = try profile()
        configuration.saveProfiles([original])
        let stale = try configuration.loadProfilesValidated()
        let secure = SecureDirectProfileStore(directory: directory)
        try secure.save([SecureDirectProfileRecord(identity: .init(id: UUID(), incarnation: 1), host: "owned.example",
            port: 18443, machinePublicKey: original.machinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString())],
            incarnationFloor: 1, expectedRevision: 0)
        let before = try Data(contentsOf: secure.fileURL)
        let store = MachineStore(profiles: stale, identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        store.reconcileSecureProfiles(from: secure)
        configuration.saveProfiles(store.persistableProfiles)
        configuration.saveProfiles(stale)
        let data = try #require(UserDefaults.standard.data(forKey: key))
        let records = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        #expect(records.count == 1)
        #expect(!String(decoding: data, as: UTF8.self).contains("wss"))
        #expect(try Data(contentsOf: secure.fileURL) == before)
        #expect(try secure.load().profiles.first.map { $0.endpoint.webSocketURL?.scheme } == "wss")
    }
}
