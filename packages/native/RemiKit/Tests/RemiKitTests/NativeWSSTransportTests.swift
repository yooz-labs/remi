import Darwin
import Foundation
import Security
import Testing
@testable import RemiKit
import RemiUI

/// Secure direct (WSS) profiles, transport and admission (#1641). The live cases run the
/// daemon's real TLS `WebSocketServer` and `Authenticator` from source with an owned CA
/// (`Integration/native-wss-source-fixture.ts`): they prove the client mechanics and every
/// refusal, never system trust. The positive system-trust case runs only with the OG-TRUST
/// environment and is reported skipped otherwise; a skip is never qualification.
@MainActor
@Suite(.serialized)
struct NativeWSSTransportTests {
    // MARK: - Routes and URLs

    @Test func secureRoutesBuildOnlyWSSURLsForLiteralsAndDNSNames() throws {
        #expect(MachineEndpoint.secureDirect(host: "192.0.2.7", port: 18799).webSocketURL?.absoluteString == "wss://192.0.2.7:18799/ws")
        #expect(MachineEndpoint.secureDirect(host: "2001:db8::7", port: 18799).webSocketURL?.absoluteString == "wss://[2001:db8::7]:18799/ws")
        #expect(MachineEndpoint.secureDirect(host: "studio.tail0000.ts.net", port: 18799).webSocketURL?.absoluteString
            == "wss://studio.tail0000.ts.net:18799/ws")
        for refused in ["", "fe80::1%en0", "host/path", "user@host", "host:1", "a..b", "-a.example", "1.2.3", "host name", "[::1]"] {
            #expect(MachineEndpoint.secureDirect(host: refused, port: 18799).webSocketURL == nil, "\(refused) must not dial")
        }
        #expect(MachineEndpoint.secureDirect(host: "192.0.2.7", port: 0).webSocketURL == nil)
        let plain = MachineEndpoint(host: "192.0.2.7", port: 18799)
        let secure = MachineEndpoint.secureDirect(host: "192.0.2.7", port: 18799)
        #expect(plain.webSocketURL?.scheme == "ws")
        #expect(plain.id != secure.id, "A secure entry never shares a plain entry's identity")
        #expect(secure.sessionChild(port: 18800).secure && secure.sessionChild(port: 18800).webSocketURL?.scheme == "wss")
        #expect(!plain.sessionChild(port: 18800).secure)
        #expect(secure.withoutPairingContext.secure)
        #expect(MachineEndpoint.secureDirect(host: "::ffff:127.0.0.1", port: 1).secure)
        #expect(SecureDirectHost.isLoopback("127.0.0.9") && SecureDirectHost.isLoopback("::1")
            && SecureDirectHost.isLoopback("::ffff:127.0.0.1") && SecureDirectHost.isLoopback("LOCALHOST"))
        #expect(!SecureDirectHost.isLoopback("100.100.1.2") && !SecureDirectHost.isLoopback("studio.tail0000.ts.net"))
        // S3: unspecified addresses reach this device; they are refused and never eligible.
        for unspecified in ["0.0.0.0", "0.1.2.3", "::", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0"] {
            #expect(SecureDirectHost.isUnspecified(unspecified) && SecureDirectHost.isLoopback(unspecified), "\(unspecified)")
            #expect(MachineEndpoint.secureDirect(host: unspecified, port: 18799).webSocketURL == nil, "\(unspecified) must not dial")
        }
        #expect(!SecureDirectHost.isUnspecified("1.0.0.0") && !SecureDirectHost.isUnspecified("::2"))
    }

    @Test func theLegacyFormatCannotEncodeASecureRoute() throws {
        #expect(throws: EncodingError.self) { try JSONEncoder().encode(MachineEndpoint.secureDirect(host: "192.0.2.7", port: 18799)) }
        let key = "remi.owned-wss-legacy.\(UUID())"
        defer { UserDefaults.standard.removeObject(forKey: key) }
        let legacy = MachineConfigurationStore(key: key)
        let plain = MachineRouteProfile(machineID: nil, routes: [MachineEndpoint(host: "192.0.2.7", port: 18799)])
        let secure = MachineRouteProfile(machineID: nil, routes: [MachineEndpoint.secureDirect(host: "192.0.2.8", port: 18799)])
        legacy.saveProfiles([plain, secure])
        let reloaded = try legacy.loadProfilesValidated()
        #expect(reloaded.count == 1 && reloaded.first?.routes.first?.host == "192.0.2.7")
        legacy.save([MachineEndpoint.secureDirect(host: "192.0.2.8", port: 18799)])
        #expect(try legacy.loadProfilesValidated().isEmpty, "The endpoint writer drops a secure route rather than writing ws://")
    }

    // MARK: - Secure profile file

    private func ownedDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-wss-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return url
    }

    private func record(_ host: String = "192.0.2.7", port: Int = 18799, incarnation: UInt64 = 1,
                        key: String? = nil) -> SecureDirectProfileRecord {
        SecureDirectProfileRecord(identity: .init(id: UUID(), incarnation: incarnation), host: host, port: port,
            displayName: "Owned", connectionPreference: .localOnly, machinePublicKey: key)
    }

    private func mode(_ url: URL) throws -> Int {
        try #require(FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int)
    }

    @Test func profileFileIsPrivateVersionedAndRoundTrips() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = SecureDirectProfileStore(directory: directory)
        #expect(try store.load() == .empty)
        let key = ClientIdentity().publicKeyBase64
        let saved = try store.save([record(key: key)], incarnationFloor: 1, expectedRevision: 0)
        #expect(saved.revision == 1)
        #expect(try mode(store.fileURL) == 0o600)
        let loaded = try store.load()
        #expect(loaded.profiles == saved.profiles && loaded.revision == 1 && loaded.incarnationFloor == 1)
        let text = try String(contentsOf: store.fileURL, encoding: .utf8)
        #expect(text.contains("\"version\":1") && text.contains("\"format\":\"remi.secure-direct-profiles\""))
        #expect(!text.lowercased().contains("private") && !text.lowercased().contains("token"))
    }

    @Test func duplicateOrConflictingProfilesAreRefused() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = SecureDirectProfileStore(directory: directory)
        #expect(throws: SecureDirectProfileStore.Failure.conflictingIdentity) {
            try store.save([record(incarnation: 1), record(incarnation: 2)], incarnationFloor: 2, expectedRevision: 0)
        }
        let key = ClientIdentity().publicKeyBase64
        #expect(throws: SecureDirectProfileStore.Failure.conflictingIdentity) {
            try store.save([record("192.0.2.7", key: key), record("192.0.2.8", incarnation: 2, key: key)],
                incarnationFloor: 2, expectedRevision: 0)
        }
        // A duplicate written by anything else is detected at load, before any dial.
        let first = record("192.0.2.7")
        try store.save([first], incarnationFloor: 1, expectedRevision: 0)
        var object = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: store.fileURL)) as? [String: Any])
        var profiles = try #require(object["profiles"] as? [[String: Any]])
        profiles.append(profiles[0])
        object["profiles"] = profiles
        object["digest"] = nil
        object["digest"] = try SecureDirectProfileStore.digest(of: object)
        try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]).write(to: store.fileURL)
        #expect(throws: SecureDirectProfileStore.Failure.conflictingIdentity) { try store.load() }
    }

    @Test func foreignTornOrLooseFilesFailClosed() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = SecureDirectProfileStore(directory: directory)
        try store.save([record()], incarnationFloor: 1, expectedRevision: 0)
        let original = try Data(contentsOf: store.fileURL)
        // A smuggled secret field is refused, not ignored.
        var object = try #require(JSONSerialization.jsonObject(with: original) as? [String: Any])
        var profiles = try #require(object["profiles"] as? [[String: Any]])
        profiles[0]["devicePrivateKey"] = "AAAA"
        object["profiles"] = profiles
        object["digest"] = nil
        object["digest"] = try SecureDirectProfileStore.digest(of: object)
        try JSONSerialization.data(withJSONObject: object).write(to: store.fileURL)
        #expect(throws: SecureDirectProfileStore.Failure.corrupt) { try store.load() }
        // A torn write.
        try original.prefix(original.count / 2).write(to: store.fileURL)
        #expect(throws: SecureDirectProfileStore.Failure.corrupt) { try store.load() }
        // A changed byte under an unchanged digest.
        try Data(String(decoding: original, as: UTF8.self).replacingOccurrences(of: "18799", with: "18798").utf8).write(to: store.fileURL)
        #expect(throws: SecureDirectProfileStore.Failure.corrupt) { try store.load() }
        // A group- or world-readable file.
        try original.write(to: store.fileURL)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: store.fileURL.path)
        #expect(throws: SecureDirectProfileStore.Failure.insecurePermissions) { try store.load() }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: store.fileURL.path)
        #expect(try store.load().profiles.count == 1)
        // A future version.
        try Data(String(decoding: original, as: UTF8.self).replacingOccurrences(of: "\"version\":1", with: "\"version\":2").utf8)
            .write(to: store.fileURL)
        #expect(throws: SecureDirectProfileStore.Failure.unsupportedVersion) { try store.load() }
    }

    @Test func interruptedSaveKeepsTheCommittedStateAndAStaleWriterIsRefused() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        var store = SecureDirectProfileStore(directory: directory)
        let committed = try store.save([record("192.0.2.7")], incarnationFloor: 1, expectedRevision: 0)
        store.ownedInterruptBeforeRename = true
        #expect(throws: (any Error).self) {
            try store.save([record("192.0.2.9", incarnation: 2)], incarnationFloor: 2, expectedRevision: 1)
        }
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasSuffix(".tmp") }
        #expect(leftovers.count == 1, "The interrupted temporary file is left behind, as after a crash")
        store.ownedInterruptBeforeRename = false
        let recovered = try store.load()
        #expect(recovered.recoveredInterruptedWrite)
        #expect(recovered.profiles == committed.profiles && recovered.revision == 1)
        #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasSuffix(".tmp") }.isEmpty)
        // A writer holding revision 1 commits; a second writer that also read revision 1 cannot overwrite it.
        try store.save([record("192.0.2.10", incarnation: 2)], incarnationFloor: 2, expectedRevision: 1)
        #expect(throws: SecureDirectProfileStore.Failure.staleRevision) {
            try store.save(committed.profiles, incarnationFloor: 1, expectedRevision: 1)
        }
        #expect(try store.load().profiles.first?.host == "192.0.2.10")
    }

    // MARK: - Old writers and the store

    @Test @MainActor func oldWritersNeverSeeOrRestoreASecureProfile() throws {
        let directory = try ownedDirectory()
        let legacyKey = "remi.owned-wss-old-writer.\(UUID())"
        defer {
            try? FileManager.default.removeItem(at: directory)
            UserDefaults.standard.removeObject(forKey: legacyKey)
        }
        let secureStore = SecureDirectProfileStore(directory: directory)
        let legacy = MachineConfigurationStore(key: legacyKey)
        let machineKey = ClientIdentity().publicKeyRaw
        let pinned = MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: machineKey),
            routes: [MachineEndpoint(host: "192.0.2.7", port: 18799)], connectionPreference: .localOnly,
            machinePublicKey: RelayCrypto.b64(machineKey))
        legacy.saveProfiles([pinned])
        let staleLegacySnapshot = try legacy.loadProfilesValidated()
        try secureStore.save([record("192.0.2.7", key: machineKey.base64EncodedString())], incarnationFloor: 1, expectedRevision: 0)
        let secureBytes = try Data(contentsOf: secureStore.fileURL)

        let store = MachineStore(profiles: staleLegacySnapshot, identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        store.reconcileSecureProfiles(from: secureStore)
        #expect(store.secureProfilesReconciled)
        #expect(store.machines.count == 2, "The secure entry is separate from the plain entry for the same machine")
        #expect(store.persistableProfiles.count == 1 && store.persistableProfiles.allSatisfy { !$0.routes.contains(where: \.secure) })
        #expect(store.persistableEndpoints.allSatisfy { !$0.secure })
        legacy.saveProfiles(store.persistableProfiles)
        // An already-running older app writes back what it loaded earlier.
        legacy.saveProfiles(staleLegacySnapshot)
        #expect(try Data(contentsOf: secureStore.fileURL) == secureBytes, "No legacy writer opens the secure file")
        let reloaded = MachineStore(profiles: try legacy.loadProfilesValidated(), identity: ClientIdentity(),
            clientVersion: "test", clientId: "owned")
        reloaded.reconcileSecureProfiles(from: secureStore)
        let secure = try #require(reloaded.machines.first { $0.isSecureProfile })
        #expect(secure.endpoint.webSocketURL?.scheme == "wss")
        #expect(secure.endpoint.expectedPublicKey == machineKey.base64EncodedString())
        #expect(secure.connectionPreference == .localOnly)
        #expect(reloaded.machines.filter { !$0.isSecureProfile }.allSatisfy { $0.endpoint.webSocketURL?.scheme == "ws" })
    }

    @Test @MainActor func aQuarantinedFileIsNeitherDialedNorOverwritten() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let secureStore = SecureDirectProfileStore(directory: directory)
        try secureStore.save([record("192.0.2.7")], incarnationFloor: 1, expectedRevision: 0)
        let torn = try Data(contentsOf: secureStore.fileURL).dropLast(9)
        try torn.write(to: secureStore.fileURL)
        let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        store.reconcileSecureProfiles(from: secureStore)
        #expect(!store.secureProfilesReconciled && store.secureProfileIssue != nil)
        #expect(store.machines.isEmpty)
        store.addMachine(.secureDirect(host: "192.0.2.8", port: 18799))
        #expect(store.machines.isEmpty, "No secure entry is added while the file is unread")
        #expect(store.latestOperationError == SecureDirectProfileStore.notReconciledMessage)
        #expect(!store.persistSecureProfiles())
        #expect(try Data(contentsOf: secureStore.fileURL) == torn)
        store.stop()
    }

    /// S2: an unreadable file is moved aside unchanged only when the person asks, and Remi then
    /// starts with no secure entries. A readable store is never moved.
    @Test @MainActor func theUnreadableFileIsSetAsideOnlyOnRequest() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let secureStore = SecureDirectProfileStore(directory: directory)
        try secureStore.save([record("192.0.2.7")], incarnationFloor: 1, expectedRevision: 0)
        #expect(throws: (any Error).self) { try secureStore.setAsideUnreadable() }
        let torn = try Data(contentsOf: secureStore.fileURL).dropLast(9)
        try torn.write(to: secureStore.fileURL)
        let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        defer { store.stop() }
        store.reconcileSecureProfiles(from: secureStore)
        #expect(store.secureProfileRecoveryAvailable && store.secureProfileIssue?.contains("Remove saved secure connections") == true)
        #expect(try Data(contentsOf: secureStore.fileURL) == torn, "Nothing is rewritten before the person chooses")
        #expect(store.setAsideUnreadableSecureProfiles(from: secureStore))
        let aside = try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.contains(".unreadable-") }
        #expect(aside.count == 1)
        #expect(try Data(contentsOf: directory.appendingPathComponent(try #require(aside.first))) == torn, "Kept unchanged")
        #expect(store.secureProfilesReconciled && store.secureProfileIssue == nil && !store.secureProfileRecoveryAvailable)
        #expect(try secureStore.load() == .empty)
    }

    @Test @MainActor func aFolderWithUnsafePermissionsIsSetAsideAsAWhole() throws {
        let parent = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: parent) }
        let directory = parent.appendingPathComponent("store")
        let secureStore = SecureDirectProfileStore(directory: directory)
        try secureStore.save([record("192.0.2.7")], incarnationFloor: 1, expectedRevision: 0)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
        #expect(throws: SecureDirectProfileStore.Failure.insecurePermissions) { try secureStore.load() }
        let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        defer { store.stop() }
        store.reconcileSecureProfiles(from: secureStore)
        #expect(store.secureProfileRecoveryAvailable)
        #expect(store.setAsideUnreadableSecureProfiles(from: secureStore))
        let names = try FileManager.default.contentsOfDirectory(atPath: parent.path)
        #expect(names.contains { $0.hasPrefix("store.unreadable-") })
        #expect(try secureStore.load() == .empty)
    }

    // MARK: - Admission decision

    private func observation(rootKey: Data?, childKey: Data?, saved: Data, host: String = "100.64.0.9",
                             childOwned: Bool = true) -> SecureDirectObservation {
        let root = MachineEndpoint.secureDirect(host: host, port: 18799, expectedPublicKey: saved.base64EncodedString())
        let child = root.sessionChild(port: 18800)
        let rootGeneration = UUID()
        return SecureDirectObservation(profile: .init(id: UUID(), incarnation: 3), machineID: root.id, sessionID: "owned-session",
            lifetime: UUID(), configurationIssue: false, savedKey: saved,
            root: .init(endpoint: root, generation: rootGeneration, epoch: UUID(), admittedKey: rootKey),
            child: .init(endpoint: child, generation: UUID(), epoch: UUID(), admittedKey: childKey),
            childParent: childOwned ? root : MachineEndpoint.secureDirect(host: host, port: 18801),
            childParentGeneration: rootGeneration, childExpectedKey: saved.base64EncodedString(), fixtureTrust: false)
    }

    @Test func admissionNeedsTheSignedRootAndExactChildUnderTheFullKey() throws {
        let key = ClientIdentity().publicKeyRaw, other = ClientIdentity().publicKeyRaw
        guard case .success(let admission) = SecureDirectAdmissionDecision.evaluate(observation(rootKey: key, childKey: key, saved: key)) else {
            Issue.record("The positive decision must admit"); return
        }
        #expect(admission.machinePublicKey == key && admission.child.port == 18800 && admission.child.secure)
        func refusal(_ value: SecureDirectObservation) -> SecureDirectIneligibility? {
            if case .failure(let reason) = SecureDirectAdmissionDecision.evaluate(value) { return reason }
            return nil
        }
        #expect(refusal(observation(rootKey: nil, childKey: key, saved: key)) == .rootNotAdmitted)
        #expect(refusal(observation(rootKey: other, childKey: key, saved: key)) == .keyMismatch)
        #expect(refusal(observation(rootKey: key, childKey: other, saved: key)) == .keyMismatch)
        #expect(refusal(observation(rootKey: key, childKey: nil, saved: key)) == .childNotAdmitted)
        #expect(refusal(observation(rootKey: key, childKey: key, saved: key, childOwned: false)) == .childNotOwned)
        #expect(refusal(observation(rootKey: key, childKey: key, saved: key, host: "127.0.0.1")) == .loopbackCompanion)
        var plain = observation(rootKey: key, childKey: key, saved: key)
        plain.profile = nil
        #expect(refusal(plain) == .notSecureProfile)
        var fixture = observation(rootKey: key, childKey: key, saved: key)
        fixture.fixtureTrust = true
        #expect(refusal(fixture) == .fixtureTrust)
        var routed = observation(rootKey: key, childKey: key, saved: key)
        routed.child = nil
        #expect(refusal(routed) == .sessionNotRouted)
        var quarantined = observation(rootKey: key, childKey: key, saved: key)
        quarantined.configurationIssue = true
        #expect(refusal(quarantined) == .profileChanged)
        var plainChild = observation(rootKey: key, childKey: key, saved: key)
        plainChild.child = .init(endpoint: MachineEndpoint(host: "100.64.0.9", port: 18800), generation: UUID(), epoch: UUID(), admittedKey: key)
        #expect(refusal(plainChild) == .routeNotSecure)
        #expect(PaneTransportPolicy.current.directTerminalView
            && !PaneTransportPolicy.current.directFileDownload
            && !PaneTransportPolicy.current.relaySemanticChild
            && !PaneTransportPolicy.current.directSecureTransport,
            "Direct WSS enables only terminal_view while keeping file downloads and relay panes off")
    }

    // MARK: - Live owned fixture

    #if os(macOS)
    private struct Fixture {
        let process: Process
        let input: Pipe
        let output: Pipe
        let folder: URL
        let rootPort: Int
        let childPort: Int
        let plainPort: Int
        let publicKey: String
        let otherKey: String
        let sessionID: String
        let caPath: String

        func stats() async throws -> [String: Int] {
            try input.fileHandleForWriting.write(contentsOf: Data("stats\n".utf8))
            let line = try await Self.readLine(output.fileHandleForReading)
            return try #require(JSONSerialization.jsonObject(with: line) as? [String: Int])
        }

        /// Reads one line off the main actor, so a slow fixture never stalls main-actor work in
        /// other suites (NotificationResponseCompletionTests waits on the main queue).
        static func readLine(_ handle: FileHandle) async throws -> Data {
            try await Task.detached {
                var line = Data()
                for try await byte in handle.bytes { if byte == 10 { break }; line.append(byte) }
                return line
            }.value
        }

        func stop() async {
            try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8))
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            while process.isRunning && ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            try? FileManager.default.removeItem(at: folder)
        }
    }

    /// Everything a live case owns. It is stopped and removed on every exit path, including a
    /// failed `#require` (T1).
    @MainActor private final class Owned {
        var stores: [MachineStore] = []
        var directories: [URL] = []
        var fixtures: [Fixture] = []
        func keep(_ store: MachineStore) -> MachineStore { stores.append(store); return store }
        func finish() async {
            for store in stores { store.stop() }
            for fixture in fixtures { await fixture.stop() }
            for directory in directories { try? FileManager.default.removeItem(at: directory) }
        }
    }

    private func live(_ body: (Owned) async throws -> Void) async throws {
        let owned = Owned()
        do { try await body(owned) } catch { await owned.finish(); throw error }
        await owned.finish()
        for fixture in owned.fixtures { #expect(!FileManager.default.fileExists(atPath: fixture.folder.path)) }
        let leaked = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path)
            .filter { $0.hasPrefix("remi-native-wss-") }
        #expect(leaked.isEmpty, "Fixture key material must stay inside the owned scratch folder")
    }

    private func startFixture(_ owned: Owned, _ mode: String, client: ClientIdentity, bind: String = "127.0.0.1",
                              rootPort: Int? = nil) async throws -> Fixture {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/native-wss-source-fixture.ts")
        let process = Process(), input = Pipe(), output = Pipe()
        let folder = try OwnedRecoveryFixture.configure(process, script: script,
            arguments: [mode, client.publicKeyBase64, bind] + (rootPort.map { [String($0)] } ?? []))
        // The fixture's CA, server and machine keys live inside this owned folder only.
        process.environment?["TMPDIR"] = folder.path
        process.standardInput = input; process.standardOutput = output; process.standardError = FileHandle.standardError
        try process.run()
        let partial = Fixture(process: process, input: input, output: output, folder: folder, rootPort: 0, childPort: 0,
            plainPort: 0, publicKey: "", otherKey: "", sessionID: "", caPath: "")
        owned.fixtures.append(partial)
        let line = try await Fixture.readLine(output.fileHandleForReading)
        let info = try #require(JSONSerialization.jsonObject(with: line) as? [String: Any])
        let fixture = Fixture(process: process, input: input, output: output, folder: folder,
            rootPort: try #require(info["rootPort"] as? Int), childPort: try #require(info["childPort"] as? Int),
            plainPort: try #require(info["plainPort"] as? Int), publicKey: try #require(info["publicKey"] as? String),
            otherKey: try #require(info["otherKey"] as? String), sessionID: try #require(info["sessionId"] as? String),
            caPath: try #require(info["caPath"] as? String))
        owned.fixtures[owned.fixtures.count - 1] = fixture
        try #require(fixture.caPath.hasPrefix(folder.resolvingSymlinksInPath().path) || fixture.caPath.hasPrefix(folder.path))
        // Owned ports only: never the owner's hub range.
        for port in [fixture.rootPort, fixture.childPort, fixture.plainPort] {
            try #require(port > 18790 && !(18765...18784).contains(port))
        }
        return fixture
    }

    /// Trusts only the fixture's owned CA and checks the dialed hostname with the OS SSL policy.
    /// When that fails it hands the challenge to the system's default evaluation, so a refusal
    /// takes the production code path and error code. Fixture controls and refusals only (OG-TRUST).
    private final class OwnedCATrust: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
        let anchor: SecCertificate
        init(anchor: SecCertificate) { self.anchor = anchor }
        func disposition(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
            SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, challenge.protectionSpace.host as CFString))
            SecTrustSetAnchorCertificates(trust, [anchor] as CFArray)
            SecTrustSetAnchorCertificatesOnly(trust, true)
            guard SecTrustEvaluateWithError(trust, nil) else { return (.performDefaultHandling, nil) }
            return (.useCredential, URLCredential(trust: trust))
        }
        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
    }

    private func ownedSession(_ fixture: Fixture) throws -> URLSession {
        let pem = try String(contentsOfFile: fixture.caPath, encoding: .utf8)
        let body = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        let der = try #require(Data(base64Encoded: body))
        let anchor = try #require(SecCertificateCreateWithData(nil, der as CFData))
        return URLSession(configuration: .ephemeral, delegate: OwnedCATrust(anchor: anchor), delegateQueue: nil)
    }

    @MainActor
    private func waitFor(_ seconds: Double = 8, _ condition: @MainActor () async throws -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1000)))
        while ContinuousClock.now < deadline {
            if try await condition() { return true }
            try await Task.sleep(for: .milliseconds(20))
        }
        return try await condition()
    }

    @MainActor
    private func makeStore(client: ClientIdentity, directory: URL, session: URLSession?) -> MachineStore {
        let store = MachineStore(profiles: [], identity: client, clientVersion: "test", clientId: "owned-native-wss")
        if let session { store.useOwnedTestSession(session) }
        store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: directory))
        return store
    }

    /// T5: every endpoint the Store dialed is a secure wss:// route.
    @MainActor
    private func expectOnlyWSSDials(_ store: MachineStore, atLeastOne: Bool = true) {
        let dialed = store.ownedDialedEndpoints
        #expect(!atLeastOne || !dialed.isEmpty, "The control must have dialed")
        #expect(dialed.allSatisfy { $0.secure && $0.webSocketURL?.scheme == "wss" }, "Dialed: \(dialed.map(\.displayAddress))")
        #expect(store.connections.keys.allSatisfy { $0.secure })
    }

    /// A refused secure profile: no Hello, no session list, no child, no plaintext request, no
    /// pane route, and only wss:// dials.
    @MainActor
    private func expectRefused(_ store: MachineStore, _ fixture: Fixture, rootAdmitted: Int = 0,
                               reason: String?, dialed: Bool = true) async throws {
        let machine = try #require(store.machines.first)
        if let reason { #expect(machine.status == .unavailable(reason: reason)) }
        let stats = try await fixture.stats()
        #expect(stats["rootAdmitted"] == rootAdmitted)
        #expect(stats["rootLists"] == 0 && stats["childAdmitted"] == 0 && stats["plainRequests"] == 0)
        expectOnlyWSSDials(store, atLeastOne: dialed)
        if case .success = store.secureDirectAdmission(machineID: machine.id, sessionID: fixture.sessionID) {
            Issue.record("A refused route must never reach admission")
        }
    }

    /// A loopback port that was free a moment ago and has no listener now.
    private func closedLoopbackPort() throws -> Int {
        let descriptor = socket(AF_INET, SOCK_STREAM, 0)
        try #require(descriptor >= 0)
        defer { close(descriptor) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(descriptor, $0, size) == 0 && getsockname(descriptor, $0, &size) == 0
            }
        }
        try #require(bound)
        let port = Int(UInt16(bigEndian: address.sin_port))
        try #require(port > 18790 && !(18765...18784).contains(port))
        return port
    }

    /// S1: one secure entry per normalized address. Case, IPv6 spelling and the IPv4-mapped
    /// form are the same address; a refused duplicate never reaches the file, so later saves
    /// (here, a Forget) still persist.
    @Test func aSecureAddressSpelledDifferentlyIsRefusedAndForgetStillPersists() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try closedLoopbackPort(), second = try closedLoopbackPort()
        let store = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { store.stop() }
        for (saved, variant) in [("localhost", "LocalHost"), ("::1", "0:0:0:0:0:0:0:1"), ("127.0.0.1", "::ffff:127.0.0.1")] {
            let before = store.machines.count
            store.addMachine(.secureDirect(host: saved, port: first))
            #expect(store.machines.count == before + 1)
            store.addMachine(.secureDirect(host: variant, port: first))
            #expect(store.machines.count == before + 1, "\(variant) is the address \(saved)")
            #expect(store.latestOperationError?.contains("already saved as the secure connection") == true)
        }
        store.addMachine(.secureDirect(host: "127.0.0.1", port: second))
        #expect(store.persistSecureProfiles(), "\(store.secureProfileIssue ?? "")")
        #expect(try SecureDirectProfileStore(directory: directory).load().profiles.count == 4)
        let third = try #require(store.machines.first { $0.endpoint.port == second }?.endpoint)
        #expect(store.removeMachine(third))
        #expect(store.persistSecureProfiles(), "Forget must persist: \(store.secureProfileIssue ?? "")")
        let reloaded = try SecureDirectProfileStore(directory: directory).load()
        #expect(reloaded.profiles.count == 3 && !reloaded.profiles.contains { $0.port == second })
    }

    // MARK: - Visual round (OG-VIS)

    /// V1: a saved or added secure entry for this device's own address is stopped before any
    /// socket. Its status says why without promising a retry, and Retry dials nothing.
    @Test(arguments: ["localhost", "studio.localhost", "127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"])
    func aLoopbackSecureEntryIsNeverDialedOrRetried(_ host: String) throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        try SecureDirectProfileStore(directory: directory).save([record(host, port: 18801)],
            incarnationFloor: 1, expectedRevision: 0)
        let store = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { store.stop() }
        store.start()
        let saved = try #require(store.machines.first)
        #expect(saved.status == .unavailable(reason: SecureDirectProfileStore.loopbackMessage))
        #expect(!SecureDirectProfileStore.loopbackMessage.contains("retrying"))
        #expect(!saved.allowsConnectionRetry)
        store.retryConnection(for: saved.endpoint)
        store.addMachine(.secureDirect(host: host, port: 18802))
        let added = try #require(store.machines.first { $0.endpoint.port == 18802 })
        #expect(added.status == .unavailable(reason: SecureDirectProfileStore.loopbackMessage))
        #expect(store.ownedDialedEndpoints.isEmpty && store.connections.isEmpty, "Nothing is dialed for this device's address")
        #expect(RemiMachineRecoveryState.resolve(status: added.status, isRelay: false)
            == .retryableUnavailable(reason: SecureDirectProfileStore.loopbackMessage))
    }

    /// V2 and V4: the Add sheet sees a saved secure address before submitting, the refusal names
    /// the real action (Remove), and a refusal shown on the board ends with the entry it names.
    @Test func aDuplicateIsSeenBeforeSubmittingAndItsNoticeEndsWithTheEntry() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { store.stop() }
        store.addMachine(.secureDirect(host: "studio.example.invalid", port: 18801), displayName: "Studio")
        let draft = AddMachineDraft()
        draft.secureTransport = true
        draft.host = "STUDIO.Example.invalid"
        draft.port = 18801
        let endpoint = try #require(draft.makeEndpoint())
        let refusal = try #require(store.secureAddressConflict(endpoint))
        #expect(refusal.contains("\u{201C}Studio\u{201D}") && refusal.contains("Remove it") && !refusal.contains("Forget"))
        #expect(store.secureAddressConflict(MachineEndpoint(host: "studio.example.invalid", port: 18801)) == nil,
            "A plain entry for the same address is a separate entry")
        #expect(store.secureAddressConflict(.secureDirect(host: "studio.example.invalid", port: 18802)) == nil)

        store.addMachine(endpoint)
        #expect(store.machines.count == 1 && store.latestOperationError == refusal)
        #expect(store.removeMachine(try #require(store.machines.first?.endpoint)))
        #expect(store.latestOperationError == nil, "The refusal named the removed entry")
        #expect(store.secureAddressConflict(endpoint) == nil)
    }

    /// V3 (security): a secure entry offers only route choices its own wss:// routes can use,
    /// refuses any other choice, and no choice dials plain ws:// or another route.
    @Test func aSecureEntryOffersOnlyItsOwnRouteChoicesAndNeverDialsWS() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { store.stop() }
        store.addMachine(.secureDirect(host: "192.0.2.10", port: 18801))
        store.addMachine(MachineEndpoint(host: "192.0.2.11", port: 18801))
        let secure = try #require(store.machines.first { $0.isSecureProfile })
        let plain = try #require(store.machines.first { !$0.isSecureProfile })
        #expect(secure.applicableConnectionPreferences == [.automatic, .localOnly])
        #expect(plain.applicableConnectionPreferences == MachineConnectionPreference.allCases)
        for preference in [MachineConnectionPreference.relayOnly, .tailscaleOnly] {
            store.setConnectionPreference(preference, for: secure.endpoint)
            #expect(store.machines.first { $0.isSecureProfile }?.connectionPreference == .automatic,
                "\(preference.title) does not apply to a secure entry")
        }
        store.setConnectionPreference(.localOnly, for: secure.endpoint)
        #expect(store.machines.first { $0.isSecureProfile }?.connectionPreference == .localOnly)
        store.setConnectionPreference(.automatic, for: secure.endpoint)
        let secureDials = store.ownedDialedEndpoints.filter { $0.host == "192.0.2.10" }
        #expect(!secureDials.isEmpty && secureDials.allSatisfy { $0.secure && $0.webSocketURL?.scheme == "wss" })
        #expect(store.connections.keys.filter { $0.host == "192.0.2.10" }.allSatisfy { $0.secure })
        #expect(RemiTransport.of(try #require(store.machines.first { $0.isSecureProfile })) == .secure)
        #expect(RemiTransport.secure.badgeTitle == "Secure (WSS)")
        #expect(RemiTransport.of(try #require(store.machines.first { !$0.isSecureProfile })) == .direct)
    }

    /// C1: a Forget whose save failed is retried on the next activation, so a relaunch does not
    /// restore it.
    @Test func aForgetWhoseSaveFailedIsRetriedBeforeRelaunch() throws {
        let directory = try ownedDirectory()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
            try? FileManager.default.removeItem(at: directory)
        }
        let first = try closedLoopbackPort(), second = try closedLoopbackPort()
        let secureStore = SecureDirectProfileStore(directory: directory)
        let store = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { store.stop() }
        store.addMachine(.secureDirect(host: "127.0.0.1", port: first))
        store.addMachine(.secureDirect(host: "127.0.0.1", port: second))
        #expect(store.persistSecureProfiles())
        let forgotten = try #require(store.machines.first { $0.endpoint.port == first }?.endpoint)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        #expect(store.removeMachine(forgotten))
        #expect(!store.persistSecureProfiles(), "The read-only folder makes this save fail")
        #expect(store.secureProfileIssue?.contains("could not be saved yet") == true)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        store.reconcileSecureProfiles(from: secureStore) // the scene became active
        #expect(store.secureProfileIssue == nil, "A successful retry clears the notice")
        let relaunched = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { relaunched.stop() }
        #expect(relaunched.machines.map(\.endpoint.port) == [second], "The forgotten entry is not restored")
    }

    /// C1: after another process saved first, re-reading the file never restores an entry this
    /// session forgot, and the pending change is then saved.
    @Test func aStaleWriterReReadsWithoutRestoringItsForgottenEntry() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try closedLoopbackPort(), second = try closedLoopbackPort()
        let secureStore = SecureDirectProfileStore(directory: directory)
        let seed = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        seed.addMachine(.secureDirect(host: "127.0.0.1", port: first))
        seed.addMachine(.secureDirect(host: "127.0.0.1", port: second))
        #expect(seed.persistSecureProfiles())
        seed.stop()
        let mine = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        let other = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { mine.stop(); other.stop() }
        #expect(mine.removeMachine(try #require(mine.machines.first { $0.endpoint.port == first }?.endpoint)))
        other.renameMachine(try #require(other.machines.first { $0.endpoint.port == second }?.endpoint), to: "Renamed")
        #expect(other.persistSecureProfiles())
        #expect(!mine.persistSecureProfiles(), "The other process saved first")
        #expect(!mine.secureProfilesReconciled)
        mine.reconcileSecureProfiles(from: secureStore)
        #expect(mine.secureProfilesReconciled && mine.secureProfileIssue == nil)
        #expect(!mine.machines.contains { $0.endpoint.port == first }, "A forgotten entry is never re-added")
        let saved = try secureStore.load()
        #expect(saved.profiles.map(\.port) == [second] && saved.profiles.first?.displayName == "Renamed")
    }

    /// M1: an entry the other writer forgot, unchanged here since the last save, is forgotten
    /// here too and never written back.
    @Test func anotherWritersForgetIsNotUndone() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try closedLoopbackPort(), second = try closedLoopbackPort()
        let secureStore = SecureDirectProfileStore(directory: directory)
        let seed = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        seed.addMachine(.secureDirect(host: "127.0.0.1", port: first))
        seed.addMachine(.secureDirect(host: "127.0.0.1", port: second))
        #expect(seed.persistSecureProfiles())
        seed.stop()
        let mine = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        let other = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { mine.stop(); other.stop() }
        #expect(other.removeMachine(try #require(other.machines.first { $0.endpoint.port == first }?.endpoint)))
        #expect(other.persistSecureProfiles())
        mine.renameMachine(try #require(mine.machines.first { $0.endpoint.port == second }?.endpoint), to: "Mine")
        #expect(!mine.persistSecureProfiles(), "The other writer saved first")
        mine.reconcileSecureProfiles(from: secureStore)
        #expect(mine.machines.map(\.endpoint.port) == [second], "The other writer's Forget is applied here")
        let saved = try secureStore.load()
        #expect(saved.profiles.map(\.port) == [second] && saved.profiles.first?.displayName == "Mine")
        let relaunched = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { relaunched.stop() }
        #expect(relaunched.machines.map(\.endpoint.port) == [second])
    }

    /// M1: a record new to this session that names a current entry's address (spelled
    /// differently) is not loaded as a second entry. Neither is dialed, no save runs, and the
    /// file stays as the other writer wrote it until the person Forgets the local entry.
    @Test func aDuplicateAddressFromTheFileIsNotLoadedTwice() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let port = try closedLoopbackPort()
        let secureStore = SecureDirectProfileStore(directory: directory)
        let mine = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { mine.stop() }
        mine.addMachine(.secureDirect(host: "localhost", port: port))
        #expect(mine.persistSecureProfiles())
        // Another process forgot that entry and saved the same address spelled differently.
        let theirs = record("LocalHost", port: port, incarnation: 2)
        try secureStore.save([theirs], incarnationFloor: 2, expectedRevision: 1)
        let written = try Data(contentsOf: secureStore.fileURL)
        mine.renameMachine(try #require(mine.machines.first?.endpoint), to: "Mine")
        #expect(!mine.persistSecureProfiles())
        mine.reconcileSecureProfiles(from: secureStore)
        #expect(mine.machines.count == 1, "The file's record is not appended next to the local one")
        let local = try #require(mine.machines.first)
        #expect(local.configurationIssue == SecureDirectProfileStore.collisionMessage("Mine"))
        #expect(local.status == .unavailable(reason: SecureDirectProfileStore.collisionMessage("Mine")))
        #expect(mine.connections.isEmpty, "Neither entry is dialed")
        for _ in 0..<3 {
            #expect(!mine.persistSecureProfiles())
            mine.reconcileSecureProfiles(from: secureStore)
        }
        #expect(mine.secureProfileIssue == SecureDirectProfileStore.collisionMessage("Mine"), "No conflictingIdentity save loop")
        #expect(try Data(contentsOf: secureStore.fileURL) == written, "The other writer's file is left as written")
        // Forgetting the local entry releases the hold and the saved one is used.
        #expect(mine.removeMachine(local.endpoint))
        #expect(mine.persistSecureProfiles())
        #expect(mine.machines.map(\.secureProfile?.id) == [theirs.identity.id] && mine.secureProfileIssue == nil)
        #expect(try secureStore.load().profiles == [theirs])
    }

    /// M2: two different keys for one entry stop it, leave the file, and show an issue.
    @Test func differingMachineKeysStopTheEntryAndLeaveTheFile() throws {
        let directory = try ownedDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let port = try closedLoopbackPort()
        let secureStore = SecureDirectProfileStore(directory: directory)
        let original = record("127.0.0.1", port: port, key: ClientIdentity().publicKeyBase64)
        try secureStore.save([original], incarnationFloor: 1, expectedRevision: 0)
        let mine = makeStore(client: ClientIdentity(), directory: directory, session: nil)
        defer { mine.stop() }
        var replaced = original
        replaced.machinePublicKey = ClientIdentity().publicKeyBase64
        try secureStore.save([replaced], incarnationFloor: 1, expectedRevision: 1)
        let written = try Data(contentsOf: secureStore.fileURL)
        mine.renameMachine(try #require(mine.machines.first?.endpoint), to: "Mine")
        #expect(!mine.persistSecureProfiles())
        mine.reconcileSecureProfiles(from: secureStore)
        let entry = try #require(mine.machines.first)
        #expect(entry.configurationIssue == SecureDirectProfileStore.keyConflictMessage("Mine"))
        #expect(mine.secureProfileIssue == SecureDirectProfileStore.keyConflictMessage("Mine"))
        #expect(!mine.persistSecureProfiles())
        #expect(try Data(contentsOf: secureStore.fileURL) == written, "The file is not overwritten")
        #expect(entry.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString() == original.machinePublicKey)
    }

    @Test(arguments: ["127.0.0.1", "::1", "localhost"])
    @MainActor func ownedFixtureAdmitsTheSignedRootAndItsExactChildOverWSS(_ host: String) async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "matching", client: client, bind: host == "::1" ? "::1" : "127.0.0.1")
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            let session = try ownedSession(fixture)
            let store = owned.keep(makeStore(client: client, directory: directory, session: session))
            store.start()
            store.addMachine(.secureDirect(host: host, port: fixture.rootPort), displayName: "Owned secure")
            #expect(store.persistSecureProfiles())
            let root = try #require(store.machines.first)
            #expect(root.isSecureProfile && root.endpoint.webSocketURL?.scheme == "wss")
            let routed = try await waitFor { store.ownedSessionRoutes.values.contains { $0.port == fixture.childPort } }
            try #require(routed, "The signed child must be admitted")
            var stats = try await fixture.stats()
            #expect(stats["rootAdmitted"] == 1 && stats["childAdmitted"] == 1, "One signed admission each")
            #expect(stats["plainRequests"] == 0)
            let child = try #require(store.ownedSessionRoutes.values.first { $0.port == fixture.childPort })
            #expect(child.secure && child.host == host && child.webSocketURL?.scheme == "wss")
            expectOnlyWSSDials(store)
            let childConfiguration = try #require(await store.connections[child]?.ownedConfiguration)
            #expect(childConfiguration.secureTransport && childConfiguration.expectedServerPublicKey == fixture.publicKey)
            let machineID = try #require(store.machines.first?.id)
            let loopback = store.secureDirectAdmission(machineID: machineID, sessionID: fixture.sessionID)
            #expect(loopback == .failure(.loopbackCompanion), "A loopback route is never eligible: \(loopback)")
            store.ownedSecureFixtureAdmissionControl = true
            guard case .success(let admission) = store.secureDirectAdmission(machineID: machineID, sessionID: fixture.sessionID) else {
                Issue.record("The owned fixture control must reach admission"); return
            }
            #expect(admission.machinePublicKey.base64EncodedString() == fixture.publicKey && admission.child == child)
            #expect(store.revalidateSecureDirectAdmission(admission) == nil)
            #expect(store.persistSecureProfiles())
            let saved = try SecureDirectProfileStore(directory: directory).load()
            #expect(saved.profiles.first?.machinePublicKey == fixture.publicKey, "The authenticated full key is saved")
            let identity = try #require(saved.profiles.first?.identity)

            // Restart in place: the new root socket is pinned to the key learned on the first one.
            store.stop()
            #expect(store.revalidateSecureDirectAdmission(admission) != nil, "Stopping ends the admission")
            store.start()
            let restarted = try await waitFor { try await fixture.stats()["childAdmitted"] == 2 }
            try #require(restarted, "The restarted profile must reconnect over WSS")
            let rootEndpoint = try #require(store.machines.first?.endpoint)
            #expect(try #require(await store.connections[rootEndpoint]?.ownedConfiguration).expectedServerPublicKey == fixture.publicKey)
            store.stop()

            // Reload: a new store reads the same profile and reconnects over WSS with its saved key.
            let reloaded = owned.keep(makeStore(client: client, directory: directory, session: session))
            reloaded.ownedSecureFixtureAdmissionControl = true
            #expect(reloaded.machines.first?.secureProfile == identity)
            #expect(reloaded.machines.first?.endpoint.expectedPublicKey == fixture.publicKey)
            reloaded.start()
            let again = try await waitFor { reloaded.ownedSessionRoutes.values.contains { $0.port == fixture.childPort } }
            try #require(again, "The reloaded profile must reconnect over WSS")
            stats = try await fixture.stats()
            #expect(stats["rootAdmitted"] == 3 && stats["childAdmitted"] == 3 && stats["plainRequests"] == 0)
            expectOnlyWSSDials(reloaded)
            guard case .success(let second) = reloaded.secureDirectAdmission(machineID: machineID, sessionID: fixture.sessionID) else {
                Issue.record("The reloaded profile must reach admission"); return
            }
            #expect(second.profile == identity)

            // Forget, then add the same address again: a new profile, and nothing earlier survives.
            let endpoint = try #require(reloaded.machines.first?.endpoint)
            #expect(reloaded.removeMachine(endpoint))
            #expect(reloaded.persistSecureProfiles())
            #expect(try SecureDirectProfileStore(directory: directory).load().profiles.isEmpty, "Forget is durable")
            #expect(reloaded.revalidateSecureDirectAdmission(second) == .profileChanged)
            reloaded.addMachine(.secureDirect(host: host, port: fixture.rootPort))
            let replacement = try #require(reloaded.machines.first?.secureProfile)
            #expect(replacement.id != identity.id && replacement.incarnation > identity.incarnation)
            #expect(reloaded.revalidateSecureDirectAdmission(second) != nil)
        }
    }

    @Test @MainActor func systemTrustRefusesAnOwnedCAChain() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "matching", client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            // The production session: normal OS trust, which does not include the owned CA.
            let store = owned.keep(makeStore(client: client, directory: directory, session: nil))
            store.ownedLoopbackDialControl = true
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort))
            let refused = try await waitFor { if case .unavailable = store.machines.first?.status { return true }; return false }
            #expect(refused)
            try await expectRefused(store, fixture, reason: RemiConnection.secureTransportRejectionDescription(URLError(.serverCertificateUntrusted)))
        }
    }

    @Test(arguments: ["wrong-name", "unsigned", "prehello", "wrong-root", "plaintext", "closed", "route-lock"])
    @MainActor func failingControlsNeverReachAdmissionOrDialWS(_ control: String) async throws {
        try await live { owned in
            let client = ClientIdentity()
            let mode = ["wrong-name", "unsigned", "prehello"].contains(control) ? control : "matching"
            let fixture = try await startFixture(owned, mode, client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            let session = try ownedSession(fixture)
            let secureStore = SecureDirectProfileStore(directory: directory)
            switch control {
            case "wrong-root":
                try secureStore.save([record("127.0.0.1", port: fixture.rootPort, key: ClientIdentity().publicKeyBase64)],
                    incarnationFloor: 1, expectedRevision: 0)
            case "plaintext":
                try secureStore.save([record("127.0.0.1", port: fixture.plainPort)], incarnationFloor: 1, expectedRevision: 0)
            case "closed":
                // Stop the owned listeners first: the saved secure address is then unreachable.
                await fixture.stop()
                try secureStore.save([record("127.0.0.1", port: fixture.rootPort)], incarnationFloor: 1, expectedRevision: 0)
            case "route-lock":
                var locked = record("127.0.0.1", port: fixture.rootPort)
                locked.connectionPreference = .tailscaleOnly
                try secureStore.save([locked], incarnationFloor: 1, expectedRevision: 0)
            default:
                try secureStore.save([record("127.0.0.1", port: fixture.rootPort)], incarnationFloor: 1, expectedRevision: 0)
            }
            let store = owned.keep(makeStore(client: client, directory: directory, session: session))
            store.start()
            let settled = try await waitFor(12) { if case .unavailable = store.machines.first?.status { return true }; return false }
            #expect(settled, "\(control) must end unavailable, not connected")
            let trust = RemiConnection.secureTransportRejectionDescription(URLError(.serverCertificateUntrusted))
            switch control {
            case "closed":
                #expect(store.machines.first?.status == .unavailable(reason: SecureDirectProfileStore.unreachableMessage))
                #expect(store.connections.count == 1, "The same wss:// connection keeps retrying (C3)")
                expectOnlyWSSDials(store)
            case "plaintext":
                // A plaintext listener fails the TLS handshake (-1200): retried on the same URL with
                // its own text, never a certificate verdict and never a plaintext request.
                try await expectRefused(store, fixture, reason: RemiConnection.secureNegotiationDescription)
                #expect(store.connections.count == 1, "The same wss:// connection keeps retrying")
            default:
                let expected: [String: String?] = ["wrong-name": trust, "unsigned": SecureDirectProfileStore.unsignedMessage,
                    "prehello": "The direct connection failed authentication or protocol validation.",
                    "wrong-root": RemiConnection.secureKeyMismatchDescription,
                    "route-lock": "No Tailscale only route is configured. Add that address or pair over that layer."]
                try await expectRefused(store, fixture, rootAdmitted: control == "unsigned" ? 1 : 0,
                    reason: expected[control] ?? nil, dialed: control != "route-lock")
                if control == "prehello" { #expect(try await fixture.stats()["rawOpens"] == 1) }
                if control == "route-lock" { #expect(store.ownedDialedEndpoints.isEmpty, "A route lock is never bypassed") }
            }
            #expect(store.persistableProfiles.isEmpty, "A secure profile never reaches the legacy writer")
        }
    }

    /// C3: a secure address that is unreachable keeps being retried on the same wss:// URL and
    /// connects, with a signed admission, once the machine listens there.
    @Test @MainActor func anUnreachableSecureAddressRecoversOnItsOwnRetry() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let port = try closedLoopbackPort()
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            try SecureDirectProfileStore(directory: directory).save([record("127.0.0.1", port: port)],
                incarnationFloor: 1, expectedRevision: 0)
            // The owned CA comes from the fixture started below; trust is evaluated per handshake.
            let anchorBox = OwnedAnchorBox()
            let session = URLSession(configuration: .ephemeral, delegate: anchorBox, delegateQueue: nil)
            let store = owned.keep(makeStore(client: client, directory: directory, session: session))
            store.start()
            let unreachable = try await waitFor {
                store.machines.first?.status == .unavailable(reason: SecureDirectProfileStore.unreachableMessage)
            }
            try #require(unreachable, "The closed address must first be unreachable")
            let fixture = try await startFixture(owned, "matching", client: client, rootPort: port)
            anchorBox.trust = OwnedCATrust(anchor: try anchor(fixture))
            let recovered = try await waitFor(20) { store.machines.first?.status == .connected }
            #expect(recovered, "The runtime retry must reconnect without a manual Retry")
            let stats = try await fixture.stats()
            #expect(stats["rootAdmitted"] == 1 && stats["plainRequests"] == 0)
            #expect(store.ownedDialedEndpoints.filter { $0.port == port }.count == 1,
                "One connection retried the same URL; nothing new was opened for the root")
            expectOnlyWSSDials(store)
        }
    }

    /// M2: a key the other writer recorded is kept by a stale writer, saved, and pinned: the
    /// root that presents a different key is refused before any signature.
    @Test @MainActor func aKeyTheOtherWriterRecordedIsKeptAndPinned() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "matching", client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            let secureStore = SecureDirectProfileStore(directory: directory)
            let unpinned = record("127.0.0.1", port: fixture.rootPort)
            try secureStore.save([unpinned], incarnationFloor: 1, expectedRevision: 0)
            let mine = owned.keep(makeStore(client: client, directory: directory, session: try ownedSession(fixture)))
            var pinned = unpinned
            let recorded = ClientIdentity().publicKeyBase64 // not the fixture's key
            pinned.machinePublicKey = recorded
            try secureStore.save([pinned], incarnationFloor: 1, expectedRevision: 1)
            mine.renameMachine(try #require(mine.machines.first?.endpoint), to: "Mine")
            #expect(!mine.persistSecureProfiles())
            mine.reconcileSecureProfiles(from: secureStore)
            #expect(mine.secureProfileIssue == nil)
            let entry = try #require(mine.machines.first)
            #expect(entry.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString() == recorded)
            #expect(try secureStore.load().profiles.first?.machinePublicKey == recorded, "The merge kept the recorded key")
            #expect(try secureStore.load().profiles.first?.displayName == "Mine")
            mine.start()
            let refused = try await waitFor { if case .unavailable = mine.machines.first?.status { return true }; return false }
            #expect(refused)
            try await expectRefused(mine, fixture, reason: RemiConnection.secureKeyMismatchDescription)
            let root = try #require(mine.ownedDialedEndpoints.first)
            #expect(root.port == fixture.rootPort)
        }
    }

    /// L1: once the handshake failures stop and the address refuses connections, the status
    /// says unreachable, not TLS.
    @Test @MainActor func aLaterPlainUnreachabilityReplacesTheTLSMessage() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "matching", client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            try SecureDirectProfileStore(directory: directory).save([record("127.0.0.1", port: fixture.plainPort)],
                incarnationFloor: 1, expectedRevision: 0)
            let store = owned.keep(makeStore(client: client, directory: directory, session: try ownedSession(fixture)))
            store.start()
            let tls = try await waitFor {
                store.machines.first?.status == .unavailable(reason: RemiConnection.secureNegotiationDescription)
            }
            try #require(tls, "A plaintext listener first fails the TLS handshake")
            await fixture.stop()
            let unreachable = try await waitFor(15) {
                store.machines.first?.status == .unavailable(reason: SecureDirectProfileStore.unreachableMessage)
            }
            #expect(unreachable, "The refused retry must read as unreachable")
            expectOnlyWSSDials(store)
        }
    }

    /// Lets a session be created before the owned CA exists.
    private final class OwnedAnchorBox: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private var value: OwnedCATrust?
        var trust: OwnedCATrust? {
            get { lock.lock(); defer { lock.unlock() }; return value }
            set { lock.lock(); value = newValue; lock.unlock() }
        }
        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { trust?.disposition(challenge) ?? (.performDefaultHandling, nil) }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { trust?.disposition(challenge) ?? (.performDefaultHandling, nil) }
    }

    private func anchor(_ fixture: Fixture) throws -> SecCertificate {
        let pem = try String(contentsOfFile: fixture.caPath, encoding: .utf8)
        let der = try #require(Data(base64Encoded: pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()))
        return try #require(SecCertificateCreateWithData(nil, der as CFData))
    }

    @Test @MainActor func aChildWithAnotherKeyIsNeverSigned() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "wrong-child", client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            let store = owned.keep(makeStore(client: client, directory: directory, session: try ownedSession(fixture)))
            store.ownedSecureFixtureAdmissionControl = true
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort))
            let issue = try await waitFor { store.machines.first?.sessionConnectionIssue != nil }
            #expect(issue, "The wrong child must be refused visibly")
            #expect(store.machines.first?.sessionConnectionIssue
                == "A session connection failed: \(RemiConnection.secureKeyMismatchDescription) Use Retry connection in machine settings.")
            let stats = try await fixture.stats()
            #expect(stats["rootAdmitted"] == 1 && stats["childAdmitted"] == 0 && stats["plainRequests"] == 0)
            #expect(!store.ownedSessionRoutes.values.contains { $0.port == fixture.childPort })
            expectOnlyWSSDials(store)
            #expect(store.ownedDialedEndpoints.contains { $0.port == fixture.childPort }, "The child was dialed over wss and refused")
            let machineID = try #require(store.machines.first?.id)
            let result = store.secureDirectAdmission(machineID: machineID, sessionID: fixture.sessionID)
            #expect(result == .failure(.sessionNotRouted), "\(result)")
        }
    }

    @Test @MainActor func twoSecureEntriesForOneMachineAreADuplicate() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "matching", client: client)
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            let store = owned.keep(makeStore(client: client, directory: directory, session: try ownedSession(fixture)))
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort))
            let first = try await waitFor { store.machines.first?.status == .connected }
            try #require(first)
            // A different address (no DNS is consulted) that reaches the same machine key.
            store.addMachine(.secureDirect(host: "localhost", port: fixture.rootPort))
            let refused = try await waitFor { store.machines.contains { $0.configurationIssue == SecureDirectProfileStore.duplicateMessage } }
            #expect(refused, "The second entry for the same machine key is refused, not merged")
            #expect(store.machines.count == 2 && store.machines.filter { $0.status == .connected }.count == 1)
            #expect(store.persistSecureProfiles(), "\(store.secureProfileIssue ?? "")")
            let saved = try SecureDirectProfileStore(directory: directory).load()
            #expect(saved.profiles.count == 2 && saved.profiles.compactMap(\.machinePublicKey).count == 1,
                "The duplicate never records the machine key")
            expectOnlyWSSDials(store)
        }
    }

    private actor OwnedEvents {
        var states: [RemiConnectionState] = []
        var events: [RemiInboundEvent] = []
        func record(_ state: RemiConnectionState) { states.append(state) }
        func record(_ event: RemiInboundEvent) { events.append(event) }
    }

    /// T4: the connection itself refuses an unsigned Hello on a secure socket, before any state
    /// or event reaches a Store.
    @Test func aSecureConnectionRefusesAnUnsignedHelloItself() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "unsigned", client: client)
            let observed = OwnedEvents()
            let url = try #require(URL(string: "wss://127.0.0.1:\(fixture.rootPort)/ws"))
            let connection = RemiConnection(configuration: .init(url: url, clientVersion: "test", clientId: "owned-unsigned",
                secureTransport: true), identity: client,
                stateHandler: { state in Task { await observed.record(state) } },
                eventHandler: { event in Task { await observed.record(event) } })
            try await connection.useOwnedTestSession(try ownedSession(fixture))
            await connection.start()
            let rejected = try await waitFor {
                await observed.states.contains { if case .rejected = $0 { return true }; return false }
            }
            #expect(rejected)
            #expect(await observed.states.contains(.rejected(reason: SecureDirectProfileStore.unsignedMessage)))
            #expect(await !observed.states.contains { if case .connected = $0 { return true }; return false })
            #expect(await !observed.events.contains { if case .hello = $0 { return true }; return false })
            await connection.stop()
        }
    }

    /// #1598 and ADR 0045/0047: a pane frame over its own 64 KiB bound closes the socket, while a
    /// larger ordinary transcript frame on the same socket still arrives.
    @Test func paneFramesHaveTheirOwnBoundWithoutLoweringTheTranscriptCeiling() async throws {
        try await live { owned in
            let client = ClientIdentity()
            let fixture = try await startFixture(owned, "pane-bound", client: client)
            let observed = OwnedEvents()
            let url = try #require(URL(string: "ws://127.0.0.1:\(fixture.rootPort)/ws"))
            let connection = RemiConnection(configuration: .init(url: url, clientVersion: "test", clientId: "owned-pane-bound"),
                identity: client, stateHandler: { state in Task { await observed.record(state) } },
                eventHandler: { event in Task { await observed.record(event) } })
            await connection.start()
            let rejected = try await waitFor {
                await observed.states.contains { if case .rejected = $0 { return true }; return false }
            }
            #expect(rejected, "The oversized pane frame must close the socket")
            let events = await observed.events
            #expect(events.contains { if case .transcript(let message) = $0 { return message.content.count == 200 * 1024 }; return false },
                "A 200 KiB transcript frame still arrives")
            #expect(!events.contains { if case .terminalView = $0 { return true }; return false })
            #expect(await observed.states.contains(.rejected(reason: "The incoming frame was oversized or its type could not be verified safely.")))
            await connection.stop()
        }
    }

    /// T3: OG-TRUST inputs without the exact opt-in are an operator mistake, never a silent skip.
    @Test func ogTrustInputsNeedTheExactOptIn() {
        let environment = ProcessInfo.processInfo.environment
        let inputs = environment.keys.filter { $0.hasPrefix("PANE_WSS_") || $0 == "PANE_FIXTURE_SESSION_ID" }
        if !inputs.isEmpty {
            #expect(environment["PANE_SYSTEM_TRUST"] == "1",
                "OG-TRUST inputs are set but PANE_SYSTEM_TRUST is not exactly 1, so the positive test would not run")
        }
    }

    /// OG-TRUST: an owner-provisioned, system-trusted WSS root and child (for example a
    /// `tailscale cert` MagicDNS name). Runs only with PANE_SYSTEM_TRUST=1; inputs come from the
    /// environment and are never printed. The device key is read from PANE_WSS_CLIENT_KEY_FILE
    /// (raw 32-byte Ed25519 seed, mode 0600) because the fixture machine must have authorized it.
    /// Only a local "passed" result counts; a skip never qualifies.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["PANE_SYSTEM_TRUST"] == "1",
                   "OG-TRUST pending: PANE_SYSTEM_TRUST is unset, so the positive system-trust test did not run"))
    @MainActor func systemTrustedRootAndChildAreAdmitted() async throws {
        let environment = ProcessInfo.processInfo.environment
        let root = try #require(environment["PANE_WSS_ROOT_A"].flatMap(URLComponents.init(string:)))
        let child = try #require(environment["PANE_WSS_CHILD_A"].flatMap(URLComponents.init(string:)))
        let rootKey = try #require(environment["PANE_WSS_ROOT_KEY_A"])
        let childKey = try #require(environment["PANE_WSS_CHILD_KEY_A"])
        let sessionID = try #require(environment["PANE_FIXTURE_SESSION_ID"])
        let seedFile = try #require(environment["PANE_WSS_CLIENT_KEY_FILE"])
        try #require(root.scheme == "wss" && child.scheme == "wss" && root.path == "/ws" && child.path == "/ws")
        let host = try #require(root.host), port = try #require(root.port), childPort = try #require(child.port)
        try #require(child.host == host && rootKey == childKey)
        let seedMode = try #require(FileManager.default.attributesOfItem(atPath: seedFile)[.posixPermissions] as? Int)
        try #require(seedMode & 0o077 == 0, "The device seed must be private")
        let client = try ClientIdentity(rawPrivateKey: Data(contentsOf: URL(fileURLWithPath: seedFile)))
        try await live { owned in
            let directory = try ownedDirectory()
            owned.directories.append(directory)
            for round in 1...2 {
                // No owned session: the production URLSession and normal OS trust.
                let store = owned.keep(makeStore(client: client, directory: directory, session: nil))
                store.start()
                if round == 1 { store.addMachine(.secureDirect(host: host, port: port)) }
                let routed = try await waitFor(20) { store.ownedSessionRoutes.values.contains { $0.port == childPort } }
                try #require(routed, "Round \(round): the system-trusted child must be admitted")
                let machineID = try #require(store.machines.first?.id)
                guard case .success(let admission) = store.secureDirectAdmission(machineID: machineID, sessionID: sessionID) else {
                    Issue.record("Round \(round): the system-trusted session must be admitted"); return
                }
                #expect(admission.machinePublicKey.base64EncodedString() == rootKey && admission.child.port == childPort)
                expectOnlyWSSDials(store)
                #expect(store.persistSecureProfiles())
                store.stop()
            }
        }
    }
    #endif
}
