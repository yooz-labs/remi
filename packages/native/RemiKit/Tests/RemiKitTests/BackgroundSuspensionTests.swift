import CryptoKit
import Darwin
import Foundation
import Network
import Security
import SQLite3
import Testing
import UserNotifications
@testable import RemiPush
@testable import RemiKit

#if os(macOS)
private enum SuspensionPeerError: Error {
    case timedOut(String)
}

@MainActor
private final class OwnedBackgroundTaskController: NativeBackgroundTaskControlling {
    var backgroundTimeRemaining: TimeInterval
    private var nextRawValue = 1
    private var active: Set<NativeBackgroundTaskToken> = []
    private var handlers: [NativeBackgroundTaskToken: @MainActor @Sendable () -> Void] = [:]
    private(set) var begunTokens: [NativeBackgroundTaskToken] = []
    private(set) var endedTokens: [NativeBackgroundTaskToken] = []
    private(set) var endTimestamps: [ContinuousClock.Instant] = []
    var lastToken: NativeBackgroundTaskToken? { begunTokens.last }

    init(backgroundTimeRemaining: TimeInterval = .greatestFiniteMagnitude) {
        self.backgroundTimeRemaining = backgroundTimeRemaining
    }

    func beginBackgroundTask(
        withName taskName: String?,
        expirationHandler handler: (@MainActor @Sendable () -> Void)?
    ) -> NativeBackgroundTaskToken {
        _ = taskName
        let token = NativeBackgroundTaskToken(rawValue: nextRawValue)
        nextRawValue += 1
        active.insert(token)
        if let handler {
            handlers[token] = handler
        }
        begunTokens.append(token)
        return token
    }

    func endBackgroundTask(_ identifier: NativeBackgroundTaskToken) {
        endedTokens.append(identifier)
        endTimestamps.append(.now)
        active.remove(identifier)
        handlers.removeValue(forKey: identifier)
    }

    func triggerExpiration(for token: NativeBackgroundTaskToken) {
        let handler = handlers[token]
        handler?()
    }

    func triggerLastExpiration() {
        guard let token = lastToken else { return }
        triggerExpiration(for: token)
    }
}

private actor SuspensionAsyncGate {
    private var entered = false
    private var released = false
    private var enteredWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func enterAndWait() async {
        entered = true
        for waiter in enteredWaiters { waiter.resume() }
        enteredWaiters.removeAll()
        if released { return }
        await withCheckedContinuation { continuation in
            releaseWaiters.append(continuation)
        }
    }

    func waitUntilEntered(timeout: Duration = .seconds(5)) async throws {
        if entered { return }
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while !entered && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        if !entered {
            throw SuspensionPeerError.timedOut("OwnedSuspensionActionGate entry")
        }
    }

    func release() {
        released = true
        for waiter in releaseWaiters { waiter.resume() }
        releaseWaiters.removeAll()
    }
}

/// Real loopback WebSocket peer for testing suspension grace, drain, and recovery.
private final class OwnedSuspensionPeer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "remi.test.suspension-peer")
    private let lock = NSLock()
    private let listener: NWListener
    private let key = Curve25519.Signing.PrivateKey()
    private let challenge = Data(repeating: 0x31, count: 32)
    private let signature: Data
    private var port: UInt16?
    private var acceptedConnections: [NWConnection] = []
    private var acceptedCount = 0
    private var stopped = false
    private var failed = false

    init() throws {
        signature = try key.signature(for: challenge)
        let websocket = NWProtocolWebSocket.Options()
        websocket.maximumMessageSize = 65_536
        websocket.setClientRequestHandler(queue) { _, _ in
            NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
        }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        listener = try NWListener(using: parameters)
    }

    var acceptedConnectionCount: Int {
        lock.lock(); defer { lock.unlock() }; return acceptedCount
    }
    var publicKeyBase64: String {
        key.publicKey.rawRepresentation.base64EncodedString()
    }

    func start() async throws -> UInt16 {
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            self.lock.lock(); defer { self.lock.unlock() }
            switch state {
            case .ready:
                self.port = self.listener.port?.rawValue
            case .failed:
                self.failed = true
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { connection.cancel(); return }
            self.accept(connection)
        }
        listener.start(queue: queue)
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while ContinuousClock.now < deadline {
            let snapshot: (UInt16?, Bool) = {
                lock.lock(); defer { lock.unlock() }; return (port, failed)
            }()
            if snapshot.1 { throw SuspensionPeerError.timedOut("NWListener failed") }
            if let bound = snapshot.0 { return bound }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw SuspensionPeerError.timedOut("NWListener port")
    }

    func stop() async {
        let connections: [NWConnection] = {
            lock.lock(); defer { lock.unlock() }
            stopped = true
            let list = acceptedConnections
            acceptedConnections.removeAll()
            return list
        }()
        for connection in connections {
            connection.cancel()
        }
        listener.cancel()
    }

    private func accept(_ incoming: NWConnection) {
        lock.lock()
        guard !stopped else { lock.unlock(); incoming.cancel(); return }
        acceptedCount += 1
        acceptedConnections.append(incoming)
        lock.unlock()
        incoming.stateUpdateHandler = { [weak self, weak incoming] state in
            guard let self, let incoming, case .ready = state else { return }
            let fingerprint = SHA256.hash(data: self.key.publicKey.rawRepresentation)
                .map { String(format: "%02x", $0) }.joined()
            self.send("auth_challenge", fields: [
                "challenge": self.challenge.base64EncodedString(),
                "serverPublicKey": self.key.publicKey.rawRepresentation.base64EncodedString(),
                "serverFingerprint": String(fingerprint.prefix(16)),
            ], on: incoming)
            self.receive(on: incoming)
        }
        incoming.start(queue: queue)
    }

    private func receive(on connection: NWConnection) {
        connection.receiveMessage { [weak self, weak connection] data, _, complete, error in
            guard let self, let connection, error == nil, complete, let data else {
                connection?.cancel()
                return
            }
            guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = object["type"] as? String else {
                connection.cancel()
                return
            }
            switch type {
            case "auth_response":
                self.send("auth_result", fields: [
                    "success": true,
                    "serverSignature": self.signature.base64EncodedString(),
                ], on: connection)
                self.send("hello_ack", fields: [
                    "serverVersion": "1.0.0",
                    "protocolVersion": 1,
                    "capabilities": [],
                    "daemonVersion": "0.7.16-test",
                ], on: connection)
            case "session_list_request":
                if let requestID = object["id"] as? String {
                    self.send("session_list_response", fields: [
                        "requestId": requestID,
                        "sessions": [],
                    ], on: connection)
                }
            default:
                break
            }
            self.receive(on: connection)
        }
    }

    private func send(_ type: String, fields: [String: Any], on connection: NWConnection) {
        var frame: [String: Any] = [
            "type": type,
            "id": UUID().uuidString.lowercased(),
            "timestamp": Date().ISO8601Format(),
        ]
        frame.merge(fields) { _, next in next }
        guard let data = try? JSONSerialization.data(withJSONObject: frame) else { return }
        let context = NWConnection.ContentContext(
            identifier: "suspension-peer",
            metadata: [NWProtocolWebSocket.Metadata(opcode: .text)]
        )
        connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}

private struct OwnedActionNotificationHarness: @unchecked Sendable {
    let directory: URL
    let identityService: String
    let identityAccount: String
    let pushService: String
    let pushAccount: String
    let defaultsSuite: String
    let pushStore: RemiPushStore
    let identityStore: ClientIdentityStore
    let content: UNMutableNotificationContent
    let actionIdentifier: String

    init() throws {
        let oracle = try NativePushOracle.load("push-vectors.json")
        let vector = try #require((oracle["cases"] as? [[String: Any]])?.first(where: { $0["name"] as? String == "question" }))
        let contentFields = try #require(vector["content"] as? [String: Any])
        let seedHex = try #require(oracle["deviceSeedHex"] as? String)
        let seed = try RelayOracle.hex(seedHex)
        let original = try ClientIdentity(rawPrivateKey: seed)

        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-x2-action-suspension-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        identityService = "live.yooz.remi.tests.action-id.\(UUID().uuidString)"
        identityAccount = UUID().uuidString
        pushService = "live.yooz.remi.tests.action-push.\(UUID().uuidString)"
        pushAccount = UUID().uuidString
        defaultsSuite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"

        let recipientKey = try P256.KeyAgreement.PrivateKey(
            rawRepresentation: RelayOracle.hex(#require(oracle["recipientScalarHex"] as? String))
        )
        struct RecipientRecord: Encodable {
            let version: Int
            let privateDER: Data
            let publicKey: Data
            let keyVersion: Int
        }
        var recipientItem: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: pushService,
            kSecAttrAccount as String: pushAccount,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        recipientItem[kSecValueData as String] = try JSONEncoder().encode(
            RecipientRecord(
                version: 1,
                privateDER: recipientKey.derRepresentation,
                publicKey: recipientKey.publicKey.x963Representation,
                keyVersion: 3
            )
        )
        #expect(SecItemAdd(recipientItem as CFDictionary, nil) == errSecSuccess)

        let idFile = directory.appendingPathComponent("secure-push.sqlite")
        let push = try RemiPushStore.ownedTestStore(file: idFile, service: pushService, account: pushAccount)
        let idStore = ClientIdentityStore(service: identityService, account: identityAccount, pushStore: push)

        struct IdentityRecord: Encodable {
            let version: Int
            let pkcs8: Data
            let publicKey: Data
            let revision: String
            let requiresAppUnlock: Bool
        }
        let encodedIdentity = try JSONEncoder().encode(
            IdentityRecord(
                version: 2,
                pkcs8: Ed25519PKCS8.encode(original.privateKey),
                publicKey: original.publicKeyRaw,
                revision: original.revision,
                requiresAppUnlock: false
            )
        )
        let idItem: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: identityService,
            kSecAttrAccount as String: identityAccount,
            kSecValueData as String: encodedIdentity,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        #expect(SecItemAdd(idItem as CFDictionary, nil) == errSecSuccess)

        let loaded = try #require(try idStore.load())
        let room = try RelayOracle.hex(#require(contentFields["rid"] as? String))
        let lease = try push.acquireIdentityMutation()
        defer { lease.release() }
        let generation = try lease.invalidate()
        try lease.install(loaded.pushAuthority, generation: generation)
        try push.commitMachine(
            room: room,
            machinePublicKey: try RelayCrypto.unb64(#require(contentFields["machinePublicKey"] as? String)),
            origin: "https://127.0.0.1:\(closedLoopbackPort)",
            relayURL: "wss://127.0.0.1:\(closedLoopbackPort)",
            authority: loaded.pushAuthority,
            generation: generation
        )

        let payloadHex = try #require(vector["payloadHex"] as? String)
        var payload = try #require(
            try JSONSerialization.jsonObject(with: try RelayOracle.hex(payloadHex)) as? [String: Any]
        )
        payload["category"] = "REMI_YN"
        payload["options"] = [
            ["value": "yes", "label": "Yes", "isYes": true, "isNo": false, "description": NSNull(), "standingGrant": NSNull()],
            ["value": "no", "label": "No", "isYes": false, "isNo": true, "description": NSNull(), "standingGrant": NSNull()],
        ]
        let carrier = try OwnedPushContext.resealed(
            vector,
            oracle: oracle,
            payload: JSONSerialization.data(withJSONObject: payload),
            now: UInt64(Date().timeIntervalSince1970)
        )
        let opened = try push.open(carrier: carrier)
        let set = try #require(try push.actionSet(for: opened))
        let noAction = try #require(set.actions.first)
        let unContent = try NativePushActionTests.content(opened, set: set)

        pushStore = push
        identityStore = idStore
        content = unContent
        actionIdentifier = noAction.identifier
    }

    func cleanup() {
        pushStore.prepareForSuspension()
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: identityService,
            kSecAttrAccount as String: identityAccount,
        ] as CFDictionary)
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: pushService,
            kSecAttrAccount as String: pushAccount,
        ] as CFDictionary)
        UserDefaults(suiteName: defaultsSuite)?.removePersistentDomain(forName: defaultsSuite)
        try? FileManager.default.removeItem(at: directory)
    }
}

private final class TimestampRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var timestamp: ContinuousClock.Instant?
    private(set) var invoked = false

    func record() {
        lock.lock()
        timestamp = .now
        invoked = true
        lock.unlock()
    }
}

@MainActor
private func waitUntil(
    _ description: String,
    timeout: Duration = .seconds(10),
    _ predicate: @MainActor () async -> Bool
) async throws {
    let deadline = ContinuousClock.now.advanced(by: timeout)
    while await !predicate() {
        guard ContinuousClock.now < deadline else {
            throw SuspensionPeerError.timedOut(description)
        }
        try await Task.sleep(for: .milliseconds(10))
    }
}

private func posixPermissions(of url: URL) -> Int? {
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    return (try? FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions]) as? Int
}

@MainActor
@Suite(.serialized)
struct BackgroundSuspensionTests {
    @Test func graceWindowDurationClampsBackgroundTimeRemaining() {
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: .greatestFiniteMagnitude) == .seconds(20))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: .infinity) == .seconds(20))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 180) == .seconds(20))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 30) == .seconds(20))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 25) == .seconds(20))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 18) == .seconds(13))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 6) == .seconds(1))
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 5.0) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 4.9) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 1.0) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 0) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: -2) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: .nan) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 4.9, requestedSeconds: 0.08) == nil)
        #expect(NativeRelayNotifications.graceWindowDuration(backgroundTimeRemaining: 5.05, requestedSeconds: 0.1) == .milliseconds(50))
    }

    @Test func sqliteHandleClosesOnPrepareForSuspensionAndReopensLazily() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-x2-suspension-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: directory) }

        let file = directory.appendingPathComponent("secure-push.sqlite")
        let state = try NativePushState(file: file)
        let identity = ClientIdentity()
        let lease = try state.acquireIdentityMutation()
        #expect(state.hasActiveIdentityMutationLease)
        let generation = try lease.invalidateIdentityAuthority()
        try lease.installIdentityAuthority(
            publicKey: identity.publicKeyRaw,
            revision: identity.revision,
            requiresAppUnlock: false,
            generation: generation
        )
        lease.release()
        #expect(!state.hasActiveIdentityMutationLease)

        #expect(state.isDatabaseOpen)
        #expect(!openFilePaths(in: directory).isEmpty)
        #expect(posixPermissions(of: directory) == 0o700)
        #expect(posixPermissions(of: file) == 0o600)
        let walFile = URL(fileURLWithPath: file.path + "-wal")
        let shmFile = URL(fileURLWithPath: file.path + "-shm")
        #expect(posixPermissions(of: walFile).map { $0 == 0o600 } ?? true)
        #expect(posixPermissions(of: shmFile).map { $0 == 0o600 } ?? true)

        // First call checkpoints WAL and closes all SQLite descriptors on secure-push.sqlite.
        state.prepareForSuspension()
        #expect(!state.isDatabaseOpen)
        #expect(openFilePaths(in: directory).isEmpty, "Zero App Group descriptors may remain open across suspension")

        // Second call is an idempotent no-op.
        state.prepareForSuspension()
        #expect(!state.isDatabaseOpen)
        #expect(openFilePaths(in: directory).isEmpty)

        // Lazy reopen on next access restores authority and generation cleanly and protects recreated WAL/SHM files.
        let authority = try state.currentAuthority()
        #expect(state.isDatabaseOpen)
        #expect(authority == .init(publicKey: identity.publicKeyRaw, revision: identity.revision, requiresAppUnlock: false))
        #expect(try state.authorityGeneration() == generation)
        #expect(posixPermissions(of: directory) == 0o700)
        #expect(posixPermissions(of: file) == 0o600)
        #expect(posixPermissions(of: shmFile) == 0o600)

        let postReopenLease = try state.acquireIdentityMutation()
        let nextGeneration = try postReopenLease.invalidateIdentityAuthority()
        try postReopenLease.installIdentityAuthority(
            publicKey: identity.publicKeyRaw,
            revision: identity.revision,
            requiresAppUnlock: false,
            generation: nextGeneration
        )
        postReopenLease.release()
        #expect(posixPermissions(of: walFile) == 0o600)
        #expect(posixPermissions(of: shmFile) == 0o600)

        // Permissive companion modes introduced while open are repaired back to 0o600 by transactions and reads.
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: walFile.path)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: shmFile.path)
        _ = try state.currentAuthority()
        #expect(posixPermissions(of: walFile) == 0o600)
        #expect(posixPermissions(of: shmFile) == 0o600)

        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: walFile.path)
        let repairLease = try state.acquireIdentityMutation()
        _ = try repairLease.invalidateIdentityAuthority()
        repairLease.release()
        #expect(posixPermissions(of: walFile) == 0o600)

        // Symlinked companion WAL or DB files are refused on reopen.
        state.prepareForSuspension()
        let symlinkTarget = directory.appendingPathComponent("target.txt")
        try Data("x".utf8).write(to: symlinkTarget)
        if FileManager.default.fileExists(atPath: walFile.path) {
            try FileManager.default.removeItem(at: walFile)
        }
        try FileManager.default.createSymbolicLink(at: walFile, withDestinationURL: symlinkTarget)
        #expect(throws: (any Error).self) {
            try state.reopenIfNeeded()
        }
        #expect(!state.isDatabaseOpen)
        try FileManager.default.removeItem(at: walFile)
        try FileManager.default.removeItem(at: symlinkTarget)
        try state.reopenIfNeeded()

        // Symlinked SQLite path is also refused.
        let symlinkDBDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-x2-symlink-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: symlinkDBDir,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: symlinkDBDir) }
        let symlinkDB = symlinkDBDir.appendingPathComponent("secure-push.sqlite")
        try FileManager.default.createSymbolicLink(at: symlinkDB, withDestinationURL: file)
        #expect(throws: (any Error).self) {
            _ = try NativePushState(file: symlinkDB)
        }

        // Passive WAL checkpoint never blocks even if another connection holds an exclusive transaction.
        var external: OpaquePointer?
        #expect(sqlite3_open_v2(file.path, &external, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        #expect(sqlite3_exec(external, "BEGIN EXCLUSIVE", nil, nil, nil) == SQLITE_OK)
        let checkpointStart = ContinuousClock.now
        state.prepareForSuspension()
        let checkpointElapsed = checkpointStart.duration(to: .now)
        #expect(checkpointElapsed < .seconds(1), "Passive WAL checkpoint must stay non-blocking under busy lock")
        #expect(!state.isDatabaseOpen)
        #expect(!state.hasActiveIdentityMutationLease)
        if let external {
            _ = sqlite3_exec(external, "ROLLBACK", nil, nil, nil)
            _ = sqlite3_close(external)
        }
        #expect(openFilePaths(in: directory).isEmpty)
    }

    private static func withIdentityContext(
        _ body: @MainActor (OwnedIdentityContext, ClientIdentity) async throws -> Void
    ) async throws {
        let (context, identity) = try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext()
            do {
                let identity = try context.store.loadOrCreate()
                return (context, identity)
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        do {
            try await body(context, identity)
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
            throw error
        }
    }

    private static func withActionHarness(
        _ body: @MainActor (OwnedActionNotificationHarness) async throws -> Void
    ) async throws {
        let harness = try await OwnedBlockingWork.runKeychain {
            try OwnedActionNotificationHarness()
        }
        do {
            try await body(harness)
            await OwnedBlockingWork.runKeychainNoThrow { harness.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { harness.cleanup() }
            throw error
        }
    }

    @Test func remiPushStorePrepareForSuspensionAndReopenWorks() async throws {
        try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext()
            defer { try? context.cleanup() }
            let identity = try context.store.loadOrCreate()
            let before = try context.push.generation()
            #expect(context.push.isDatabaseOpen)
            context.push.prepareForSuspension()
            #expect(!context.push.isDatabaseOpen)
            #expect(openFilePaths(in: context.directory).isEmpty)
            try context.push.reopenIfNeeded()
            #expect(context.push.isDatabaseOpen)
            #expect(try context.push.generation() == before)
            #expect(try context.store.loadCurrent()?.publicKeyRaw == identity.publicKeyRaw)
        }
    }

    @Test func quickForegroundReturnCancelsGraceWithoutDisconnectingAndRunsRecovery() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        var flushCalls = 0
        var activateReconcileCalls = 0
        notifications.backgroundGraceDurationOverride = .milliseconds(120)
        notifications.configureBackgroundSuspension(
            controller: controller,
            onFlushProfiles: { _ in flushCalls += 1 },
            onForegroundActivate: { _ in activateReconcileCalls += 1 }
        )

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("quick return connected") { store.machines.first?.status == .connected }
        let initialConnectionID = try #require(store.ownedConnectionID(endpoint))
        let initialGenerations = store.connectionGenerations
        #expect(activateReconcileCalls == 1)

        notifications.background()
        #expect(!notifications.isForeground)
        #expect(notifications.gracePending)
        #expect(controller.begunTokens.count == 1)
        #expect(controller.endedTokens.isEmpty)
        #expect(store.ownedConnectionID(endpoint) == initialConnectionID)
        #expect(store.connectionGenerations == initialGenerations)
        #expect(store.machines.first?.status == .connected)

        // Return to foreground before the grace window expires.
        notifications.activate()
        #expect(notifications.isForeground)
        #expect(!notifications.gracePending)
        #expect(controller.endedTokens == controller.begunTokens)
        #expect(store.ownedConnectionID(endpoint) == initialConnectionID)
        #expect(store.connectionGenerations == initialGenerations)
        #expect(store.machines.first?.status == .connected)
        #expect(store.ownedForegroundRecoveryActivationCount == 1)
        #expect(activateReconcileCalls == 2)
        #expect(peer.acceptedConnectionCount == 1)

        // Wait past the original grace deadline; cancelled timer must never tear down healthy connections.
        try await Task.sleep(for: .milliseconds(180))
        #expect(store.ownedConnectionID(endpoint) == initialConnectionID)
        #expect(store.connectionGenerations == initialGenerations)
        #expect(controller.endedTokens.count == 1)

        store.stop()
        await notifications.waitForBackgroundQuiesce()
        #expect(flushCalls == 1)
        }
    }

    @Test func graceExpiryDrainsStopBeforeEndingTaskFlushesProfilesAndClosesSQLite() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        var flushCalls = 0
        notifications.backgroundGraceDurationOverride = .milliseconds(80)
        notifications.backgroundDrainTimeout = .seconds(3)
        notifications.configureBackgroundSuspension(
            controller: controller,
            onFlushProfiles: { _ in flushCalls += 1 },
            onForegroundActivate: { _ in }
        )

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("grace expiry connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        let recorder = TimestampRecorder()
        await connection.beforeOwnedStop {
            try await Task.sleep(for: .milliseconds(60))
            recorder.record()
        }

        notifications.background()
        #expect(!notifications.isForeground)
        #expect(notifications.gracePending)
        #expect(controller.endedTokens.isEmpty)

        await notifications.waitForBackgroundQuiesce()

        let stopInstant = recorder.timestamp
        let endInstant = try #require(controller.endTimestamps.first)
        #expect(!notifications.gracePending)
        #expect(!notifications.isForeground)
        #expect(store.connectionGenerations.isEmpty)
        #expect(store.connections.isEmpty)
        #expect(store.machines.first?.status == .disconnected)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(try #require(stopInstant) <= endInstant, "connection.stop() must finish before endBackgroundTask")
        #expect(flushCalls >= 2)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)
        #expect(controller.endedTokens == controller.begunTokens)

        // Late expiration callback must not double-end the background task identifier.
        controller.triggerLastExpiration()
        #expect(controller.endedTokens.count == 1)
        }
    }

    @Test func osExpirationHandlerDuringGraceTearsDownAndEndsTaskOnce() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: 180)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        var flushCalls = 0
        notifications.backgroundGraceDurationOverride = .seconds(20)
        notifications.configureBackgroundSuspension(
            controller: controller,
            onFlushProfiles: { _ in flushCalls += 1 },
            onForegroundActivate: { _ in }
        )

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("expiration handler connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        notifications.background()
        #expect(notifications.gracePending)
        controller.triggerLastExpiration()
        await notifications.waitForBackgroundQuiesce()

        #expect(!notifications.gracePending)
        #expect(store.connectionGenerations.isEmpty)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(flushCalls >= 2)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)
        #expect(controller.endedTokens.count == 1)

        // Second expiration invocation must not double-end.
        controller.triggerLastExpiration()
        #expect(controller.endedTokens.count == 1)
        }
    }

    @Test(arguments: [4.9, 1.0])
    func shortRemainingTimeSkipsGraceAndQuiescesImmediately(remaining: TimeInterval) async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: remaining)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        var flushCalls = 0
        notifications.backgroundGraceDurationOverride = .seconds(20)
        notifications.configureBackgroundSuspension(
            controller: controller,
            onFlushProfiles: { _ in flushCalls += 1 },
            onForegroundActivate: { _ in }
        )

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("short remaining connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        notifications.background()
        #expect(!notifications.gracePending, "Remaining <= 5s must skip grace and quiesce immediately")
        await notifications.waitForBackgroundQuiesce()

        #expect(store.connectionGenerations.isEmpty)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(flushCalls >= 2)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)
        #expect(controller.endedTokens.count == 1)
        }
    }

    @Test func receiveActionShieldedDuringGraceExpiryAndClosedOnCompletion() async throws {
        try await Self.withActionHarness { harness in

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: harness.pushStore,
            ownedIdentityStore: harness.identityStore,
            defaultsSuite: harness.defaultsSuite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundGraceDurationOverride = .milliseconds(50)
        notifications.actionShieldTimeout = .seconds(5)
        notifications.configureBackgroundSuspension(controller: controller)

        let gate = SuspensionAsyncGate()
        notifications.ownedBeforeActionAnswer = {
            await gate.enterAndWait()
        }

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("action shield connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        notifications.background()
        #expect(notifications.gracePending)

        let actionTask = Task {
            await notifications.receiveAction(content: harness.content, identifier: harness.actionIdentifier)
        }
        try await gate.waitUntilEntered()

        // Wait until grace expires into the action shield wait while receiveAction() is still running.
        try await waitUntil("grace entered shield wait") { !notifications.gracePending }
        await Task.yield()
        #expect(!notifications.gracePending)
        #expect(controller.endedTokens.isEmpty, "Grace expiry must shield active receiveAction() before ending task")
        #expect(!store.connectionGenerations.isEmpty, "Foreground connections must remain sheltered until action settles")
        #expect(harness.pushStore.isDatabaseOpen)

        await gate.release()
        _ = await actionTask.value
        await notifications.waitForBackgroundQuiesce()

        #expect(store.connectionGenerations.isEmpty)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(!harness.pushStore.isDatabaseOpen)
        #expect(openFilePaths(in: harness.directory).isEmpty)
        #expect(controller.endedTokens.count == 1)
        }
    }

    @Test func osExpirationDuringShieldedActionUnblocksTeardownAndClosesSQLiteAfterAction() async throws {
        try await Self.withActionHarness { harness in

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: harness.pushStore,
            ownedIdentityStore: harness.identityStore,
            defaultsSuite: harness.defaultsSuite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundGraceDurationOverride = .milliseconds(50)
        notifications.actionShieldTimeout = .seconds(25)
        notifications.configureBackgroundSuspension(controller: controller)

        let gate = SuspensionAsyncGate()
        notifications.ownedBeforeActionAnswer = {
            await gate.enterAndWait()
        }

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("expiration shield connected") { store.machines.first?.status == .connected }

        notifications.background()
        let actionTask = Task {
            await notifications.receiveAction(content: harness.content, identifier: harness.actionIdentifier)
        }
        try await gate.waitUntilEntered()

        // Wait until grace expires into shield wait, then OS fires expirationHandler.
        try await waitUntil("grace entered shield wait") { !notifications.gracePending }
        await Task.yield()
        #expect(!notifications.gracePending)
        #expect(controller.endedTokens.isEmpty)
        controller.triggerLastExpiration()
        await notifications.waitForBackgroundQuiesce()

        #expect(controller.endedTokens.count == 1)
        #expect(store.connectionGenerations.isEmpty)
        #expect(!harness.pushStore.isDatabaseOpen)

        // Release action afterward: lazy reopen prevents crash, then defer closes SQLite again.
        await gate.release()
        _ = await actionTask.value
        #expect(!harness.pushStore.isDatabaseOpen)
        #expect(openFilePaths(in: harness.directory).isEmpty)
        }
    }

    @Test func coldBackgroundActionClosesSQLiteOnCompletion() async throws {
        try await Self.withActionHarness { harness in
        harness.pushStore.prepareForSuspension()
        #expect(!harness.pushStore.isDatabaseOpen)

        let notifications = try NativeRelayNotifications(
            ownedPushStore: harness.pushStore,
            ownedIdentityStore: harness.identityStore,
            defaultsSuite: harness.defaultsSuite,
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        let start = ContinuousClock.now
        let outcome = await notifications.receiveAction(content: harness.content, identifier: harness.actionIdentifier)
        let elapsed = start.duration(to: .now)
        #expect(outcome == .refused)
        #expect(elapsed < .seconds(5), "Offline one-shot relay wait must fail fast instead of stalling 23s")
        #expect(!notifications.isForeground)
        #expect(!harness.pushStore.isDatabaseOpen)
        #expect(openFilePaths(in: harness.directory).isEmpty)
        }
    }

    @Test func macSuspendFalseKeepsConnectionsAndStartsNoBackgroundTask() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController()
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.configureBackgroundSuspension(controller: controller)
        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("mac policy connected") { store.machines.first?.status == .connected }
        let generations = store.connectionGenerations

        notifications.background(suspendForegroundConnections: false)
        #expect(controller.begunTokens.isEmpty)
        #expect(!notifications.gracePending)
        #expect(!notifications.isForeground)
        #expect(store.connectionGenerations == generations)
        #expect(store.machines.first?.status == .connected)
        store.stop()
        }
    }

    @Test func drainTimeoutBoundsStalledStopAndCancelsSocket() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: 1.0)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundDrainTimeout = .milliseconds(70)
        notifications.configureBackgroundSuspension(controller: controller)
        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("drain timeout connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])
        await connection.beforeOwnedStop {
            try await Task.sleep(for: .seconds(5))
        }

        let start = ContinuousClock.now
        notifications.background()
        await notifications.waitForBackgroundQuiesce()
        let elapsed = start.duration(to: .now)

        #expect(elapsed < .seconds(2), "Drain timeout must bound stalled stop() without waiting 5s")
        #expect(controller.endedTokens.count == 1)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(!context.push.isDatabaseOpen)
        }
    }

    @Test func queuedStartCannotResurrectAfterStopAndOfflineRevivalStaysNonBlocking() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        // 1. startIf vs concurrent stop() race prevention: stop() interrupting shouldStart() wins cleanly.
        let unreachable = MachineEndpoint(host: "127.0.0.1", port: closedLoopbackPort)
        let connection = RemiConnection(
            configuration: .init(url: try #require(unreachable.webSocketURL), clientVersion: "test", clientId: "test"),
            identity: ClientIdentity(),
            stateHandler: { _ in },
            eventHandler: { _ in }
        )
        let startGate = SuspensionAsyncGate()
        let startTask = Task {
            await connection.startIf {
                await startGate.enterAndWait()
                return true
            }
        }
        try await startGate.waitUntilEntered()
        await connection.stop()
        await startGate.release()
        await startTask.value
        let stoppedState = await connection.ownedCurrentState
        #expect(stoppedState == .stopped)

        // 2. Offline background -> suspend -> wake cycle does not open SQLite unnecessarily or stall.
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: 1.0)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [unreachable],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.configureBackgroundSuspension(controller: controller)
        context.push.prepareForSuspension()
        #expect(!context.push.isDatabaseOpen)

        notifications.activate()
        let store = try #require(notifications.store)
        #expect(!context.push.isDatabaseOpen, "Non-relay direct connect must not synchronously reopen SQLite on MainActor")

        notifications.background()
        await notifications.waitForBackgroundQuiesce()
        #expect(controller.endedTokens.count == 1)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)

        // Revive again offline after full suspension.
        notifications.activate()
        #expect(notifications.isForeground)
        #expect(!context.push.isDatabaseOpen)
        store.stop()
        }
    }

    @Test func waitForRelayReadyFailsFastWhenOfflineConnectionStops() async throws {
        let pin = try RelayMachinePin(
            relayURL: "wss://127.0.0.1:\(closedLoopbackPort)",
            machinePublicKey: RelayCrypto.b64(ClientIdentity().publicKeyRaw)
        )
        let connection = RemiConnection(
            configuration: .init(
                url: try #require(pin.clientURL),
                clientVersion: "test",
                clientId: "test",
                relayPin: pin
            ),
            identity: ClientIdentity(),
            stateHandler: { _ in },
            eventHandler: { _ in }
        )
        try await connection.configureOneShot()
        await connection.start()
        try await waitUntil("offline connection rejected") {
            if case .rejected = await connection.ownedCurrentState {
                return true
            }
            return false
        }

        let start = ContinuousClock.now
        var caughtFailure: RelayFailure?
        do {
            try await connection.waitForRelayReady(until: .now.advanced(by: .seconds(20)))
        } catch let failure as RelayFailure {
            caughtFailure = failure
        }
        let elapsed = start.duration(to: .now)
        #expect(caughtFailure == .closed)
        #expect(elapsed < .seconds(2), "waitForRelayReady must not hang for 20s once offline connection already exited")
        await connection.stop()
    }

    @Test func quickForegroundReturnDuringActionRunsRecoveryAfterActionSettles() async throws {
        try await Self.withActionHarness { harness in

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: harness.pushStore,
            ownedIdentityStore: harness.identityStore,
            defaultsSuite: harness.defaultsSuite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundGraceDurationOverride = .seconds(2)
        notifications.configureBackgroundSuspension(controller: controller)

        let gate = SuspensionAsyncGate()
        notifications.ownedBeforeActionAnswer = {
            await gate.enterAndWait()
        }

        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("foreground return action recovery connected") { store.machines.first?.status == .connected }

        notifications.background()
        let actionTask = Task {
            await notifications.receiveAction(content: harness.content, identifier: harness.actionIdentifier)
        }
        try await gate.waitUntilEntered()

        // User foregrounds app while action is still settling inside grace window.
        notifications.activate()
        #expect(notifications.isForeground)
        #expect(!notifications.gracePending)
        #expect(store.ownedForegroundRecoveryActivationCount == 0)

        await gate.release()
        _ = await actionTask.value
        #expect(store.ownedForegroundRecoveryActivationCount == 1)
        #expect(harness.pushStore.isDatabaseOpen, "Returning to foreground keeps push store open for active session")
        store.stop()
        }
    }

    @Test func coldInitAndEarlyRefusedDeliveryLeaveZeroSQLiteDescriptors() async throws {
        // 1. Cold store initialization when identity.loadCurrent() throws still closes SQLite via defer.
        let throwingContext = try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext()
            do {
                let corruptItem: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: context.service,
                    kSecAttrAccount as String: context.account,
                    kSecValueData as String: Data("corrupt-identity".utf8),
                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]
                #expect(SecItemAdd(corruptItem as CFDictionary, nil) == errSecSuccess)
                return context
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        do {
            let throwingSuite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: throwingSuite)?.removePersistentDomain(forName: throwingSuite) }
            let coldThrowing = try NativeRelayNotifications(
                ownedColdDefaultsSuite: throwingSuite,
                loadPushStore: {
                    try throwingContext.push.reopenIfNeeded()
                    return throwingContext.push
                },
                service: throwingContext.service,
                account: throwingContext.account
            )
            #expect(coldThrowing.startupError != nil)
            #expect(!coldThrowing.isForeground)
            #expect(!throwingContext.push.isDatabaseOpen)
            #expect(openFilePaths(in: throwingContext.directory).isEmpty)
            await OwnedBlockingWork.runKeychainNoThrow { try? throwingContext.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? throwingContext.cleanup() }
            throw error
        }

        // 2. Cold store initialization with present Keychain identity closes SQLite cleanly.
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coldValid = try NativeRelayNotifications(
                ownedColdDefaultsSuite: suite,
                loadPushStore: {
                    try context.push.reopenIfNeeded()
                    return context.push
                },
                service: context.service,
                account: context.account
            )
            #expect(coldValid.startupError == nil)
            #expect(!context.push.isDatabaseOpen)
            #expect(openFilePaths(in: context.directory).isEmpty)

            // 3. Early-refused receiveAction(_ delivery:) with nil carrier closes open SQLite before returning.
            try context.push.reopenIfNeeded()
            #expect(context.push.isDatabaseOpen)
            let delivery = NativeRelayActionDelivery(content: UNMutableNotificationContent(), identifier: "YES")
            let outcome = await coldValid.receiveAction(delivery)
            #expect(outcome == .refused)
            #expect(!context.push.isDatabaseOpen)
            #expect(openFilePaths(in: context.directory).isEmpty)
        }
    }

    @Test func rapidBackgroundForegroundBackgroundExpiresActiveQuiesceEpochWithoutTokenLeak() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: 1.0)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundGraceDurationOverride = .seconds(20)
        notifications.configureBackgroundSuspension(controller: controller)
        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("rapid lifecycle connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        let enteredFirstStop = TimestampRecorder()
        await connection.beforeOwnedStop {
            enteredFirstStop.record()
            try await Task.sleep(for: .milliseconds(250))
        }

        // First background enters quiesce immediately (remaining = 1.0s) and stalls in drain.
        notifications.background()
        try await waitUntil("first quiesce entered stop") { enteredFirstStop.invoked }
        #expect(controller.begunTokens.count == 1)

        // Rapid return to foreground then second background while epoch 1 quiesceTask is still active.
        controller.backgroundTimeRemaining = 180
        notifications.activate()
        #expect(controller.endedTokens.count == 1)

        notifications.background()
        #expect(controller.begunTokens.count == 2)
        #expect(notifications.gracePending)

        // OS expires the second background task while epoch 1's quiesceTask is still active.
        controller.triggerLastExpiration()
        await notifications.waitForBackgroundQuiesce()

        #expect(!notifications.gracePending)
        #expect(controller.endedTokens == controller.begunTokens)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)
        }
    }

    @Test func osExpirationMidDrainCancelsStalledDrainWithinBudget() async throws {
        try await Self.withIdentityContext { context, _ in
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let controller = OwnedBackgroundTaskController(backgroundTimeRemaining: .greatestFiniteMagnitude)
        let notifications = try NativeRelayNotifications(
            ownedPushStore: context.push,
            ownedIdentityStore: context.store,
            defaultsSuite: suite,
            ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: true,
            ownedAPNsEnvironment: "sandbox"
        )
        notifications.backgroundGraceDurationOverride = .milliseconds(20)
        notifications.backgroundDrainTimeout = .seconds(3)
        notifications.configureBackgroundSuspension(controller: controller)
        notifications.activate()
        let store = try #require(notifications.store)
        try await waitUntil("mid-drain expiration connected") { store.machines.first?.status == .connected }
        let connection = try #require(store.connections[endpoint])

        let enteredStop = TimestampRecorder()
        await connection.beforeOwnedStop {
            enteredStop.record()
            try await Task.sleep(for: .seconds(5))
        }

        notifications.background()
        try await waitUntil("entered stalled drain") { enteredStop.invoked }
        #expect(controller.endedTokens.isEmpty)

        let expiredAt = ContinuousClock.now
        controller.triggerLastExpiration()
        await notifications.waitForBackgroundQuiesce()
        let elapsed = expiredAt.duration(to: .now)

        #expect(elapsed < .milliseconds(500), "OS expiration mid-drain must complete teardown within 500ms")
        #expect(controller.endedTokens == controller.begunTokens)
        #expect(await connection.ownedCurrentState == .stopped)
        #expect(!context.push.isDatabaseOpen)
        #expect(openFilePaths(in: context.directory).isEmpty)
        }
    }

    @Test func stoppedConnectionCannotResurrectAndDrainWaitsForPairingCancellation() async throws {
        // 1. One-way hasStopped refuses late start() calls (such as queued broker adoption).
        let unreachable = MachineEndpoint(host: "127.0.0.1", port: closedLoopbackPort)
        let connection = RemiConnection(
            configuration: .init(url: try #require(unreachable.webSocketURL), clientVersion: "test", clientId: "test"),
            identity: ClientIdentity(),
            stateHandler: { _ in },
            eventHandler: { _ in }
        )
        await connection.stop(retire: true)
        await connection.start()
        #expect(!(await connection.ownedShouldRun))
        await Task.yield()
        #expect(await connection.ownedCurrentState == .stopped)

        // 2. suspendForegroundConnectionsAndDrain cancels and awaits active pairing retirement.
        let peer = try OwnedSuspensionPeer()
        let port = try await peer.start()
        defer { Task { await peer.stop() } }

        let expiry = Int64(Date().timeIntervalSince1970) + 300
        let nonce = RelayCrypto.b64(Data(repeating: 7, count: 16))
        let canonical = #"{"v":1,"name":"test-mac","host":"127.0.0.1","port":\#(port),"key":"\#(peer.publicKeyBase64)","nonce":"\#(nonce)","exp":\#(expiry),"proto":1}"#
        let payload = try PairingPayload(scannedValue: "remi://pair#" + RelayCrypto.b64(Data(canonical.utf8)))
        let store = MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let pairingGate = SuspensionAsyncGate()
        store.ownedBeforePairingAdmission = {
            await pairingGate.enterAndWait()
        }
        let attemptID = store.beginPairing(payload, label: "test-phone")
        try await pairingGate.waitUntilEntered()
        #expect(store.connections.isEmpty)

        await store.suspendForegroundConnectionsAndDrain(timeout: .seconds(2))
        await pairingGate.release()
        #expect(store.pairingAttempt(id: attemptID)?.phase == .cancelled)
        #expect(store.connections.isEmpty)
    }
}

private func openFilePaths(in directory: URL) -> [String] {
    let resolvedDirectory = directory.resolvingSymlinksInPath().path
    let entries = (try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd")) ?? []
    var matches: [String] = []
    var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    for entry in entries {
        guard let fd = Int32(entry) else { continue }
        if fcntl(fd, F_GETPATH, &buffer) == 0 {
            let raw = buffer.withUnsafeBufferPointer { pointer -> String in
                guard let base = pointer.baseAddress else { return "" }
                return String(cString: base)
            }
            let resolved = URL(fileURLWithPath: raw).resolvingSymlinksInPath().path
            if resolved == resolvedDirectory || resolved.hasPrefix(resolvedDirectory + "/") {
                matches.append(resolved)
            }
        }
    }
    return matches
}
#endif
