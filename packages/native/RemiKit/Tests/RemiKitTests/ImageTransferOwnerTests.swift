import CryptoKit
import Darwin
import Dispatch
import Foundation
import Security
import Testing
@testable import RemiKit
@testable import RemiPush

#if os(macOS)
private actor ImageBeginObservations {
    private var admitted = false
    func receive(_ event: RemiInboundEvent) { if case .hello = event { admitted = true } }
    func isAdmitted() -> Bool { admitted }
}

private struct PreparedTransferFixture: @unchecked Sendable {
    let parent: URL
    let selected: URL
    let service: String
    let account: String
    let installation: ImageInstallationOwner
    let id: UUID
    let copyByteCount: Int
    let copyDigest: Data
}

/// The peer and all files/Keychain items are isolated synthetic fixtures. This exercises the
/// actual composed owner and connection, not a production WSS qualification or real daemon.
@Suite(.serialized) struct ImageTransferOwnerTests {
    private enum Failure: Error { case missingKey }

    private static func keychainQuery(service: String, account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    private static func prepareFixture(bytes: Data, machineKey: Data, sessionID: String,
                                       binding: AttachedBinding) async throws -> PreparedTransferFixture {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let parent = FileManager.default.temporaryDirectory.appendingPathComponent("remi-image-begin-\(UUID().uuidString)")
                let root = parent.appendingPathComponent("images")
                let service = "live.yooz.remi.tests.image-begin.\(UUID().uuidString)"
                let account = UUID().uuidString
                let query = keychainQuery(service: service, account: account)
                do {
                    try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
                    let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
                    guard parentFD >= 0, rootFD >= 0 else {
                        if parentFD >= 0 { close(parentFD) }
                        if rootFD >= 0 { close(rootFD) }
                        throw POSIXError(.EIO)
                    }
                    defer { close(parentFD); close(rootFD) }
                    let system = NativeKeychainOperations.system
                    func redirected(_ input: CFDictionary) -> CFDictionary {
                        var values = input as! [String: Any]
                        values.removeValue(forKey: kSecAttrAccessGroup as String)
                        values.removeValue(forKey: kSecUseDataProtectionKeychain as String)
                        return values as CFDictionary
                    }
                    let operations = NativeKeychainOperations(copyMatching: { system.copyMatching(redirected($0), $1) },
                        add: { system.add(redirected($0), $1) }, update: { system.update(redirected($0), $1) })
                    let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
                    let keys = ImageInstallationKeyStore(lease: lease, accessGroup: "owned", service: service,
                                                         account: account, operations: operations)
                    let installation = try ImageInstallationOwner.open(lease: lease, keys: keys)
                    let selected = parent.appendingPathComponent("synthetic")
                    try bytes.write(to: selected)
                    let input = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
                    guard input >= 0 else { throw POSIXError(.EIO) }
                    defer { close(input) }
                    let id = try installation.journal.reserveCopy()
                    let copy = try installation.snapshots.capture(id: id, source: input)
                    guard let key = try keys.load() else { throw Failure.missingKey }
                    let fingerprint = try ImageRecoveryFingerprint.make(secret: key.secret, machineKey: machineKey,
                        sessionID: sessionID, binding: binding, imageDigest: copy.digest)
                    try installation.journal.finishCopy(id, fingerprint: fingerprint)
                    continuation.resume(returning: PreparedTransferFixture(
                        parent: parent, selected: selected, service: service, account: account,
                        installation: installation, id: id, copyByteCount: copy.byteCount, copyDigest: copy.digest))
                } catch {
                    _ = SecItemDelete(query as CFDictionary)
                    try? FileManager.default.removeItem(at: parent)
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func cleanupFixture(_ fixture: PreparedTransferFixture, abandon: Bool) async -> (status: OSStatus, error: (any Error)?) {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                var abandonError: (any Error)?
                if abandon {
                    do { try fixture.installation.snapshots.abandon(id: fixture.id, confirmed: true) }
                    catch { abandonError = error }
                }
                let query = keychainQuery(service: fixture.service, account: fixture.account)
                let status = SecItemDelete(query as CFDictionary)
                try? FileManager.default.removeItem(at: fixture.parent)
                continuation.resume(returning: (status, abandonError))
            }
        }
    }

    @MainActor
    private static func verifyUnavailableTransfer(fixture: PreparedTransferFixture, client: RemiConnection,
                                                  begin: ImageUploadBegin, wrong: ImageUploadBegin,
                                                  machineKey: Data) async throws {
        #expect(throws: (any Error).self) {
            try ImageTransferOwner(installation: fixture.installation, connection: client, recordID: fixture.id,
                                   begin: wrong, machineKey: machineKey, now: 0)
        }
        let transfer = try ImageTransferOwner(installation: fixture.installation, connection: client, recordID: fixture.id,
                                              begin: begin, machineKey: machineKey, now: 0)
        await transfer.begin()
        #expect(transfer.state == .unavailable)
    }

    @Test func unqualifiedDirectSocketCannotBeginOrChangeThePreparedRecord() async throws {
        let bytes = Data([1, 2, 3])
        let binding = AttachedBinding(harness: .claude, harnessSessionId: "09a9e195-b1af-4bd5-b9bf-e64855b16d36")
        let peer = try OwnedAnswerPeer(mode: "image-ingress")
        peer.start()
        var connection: RemiConnection?
        var prepared: PreparedTransferFixture?
        do {
            let port = try await peer.waitForPort()
            let machineKey = try #require(Data(base64Encoded: peer.pinnedPublicKey))
            let fixture = try await Self.prepareFixture(bytes: bytes, machineKey: machineKey,
                                                        sessionID: peer.sessionID, binding: binding)
            prepared = fixture
            let observations = ImageBeginObservations()
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "ws://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: peer.pinnedPublicKey),
                identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { event in
                    Task { await observations.receive(event) }
                })
            connection = client
            await client.start()
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while ContinuousClock.now < deadline, !(await observations.isAdmitted()) {
                try await Task.sleep(for: .milliseconds(10))
            }
            #expect(await observations.isAdmitted())
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z",
                                    sessionId: peer.sessionID)
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png, byteLength: fixture.copyByteCount,
                                         digest: WireGuards.encodeBase64URL(fixture.copyDigest))
            let wrong = ImageUploadBegin(header: header, binding: binding, mediaType: .png, byteLength: fixture.copyByteCount,
                                         digest: WireGuards.encodeBase64URL(Data(repeating: 9, count: 32)))
            try await Self.verifyUnavailableTransfer(fixture: fixture, client: client, begin: begin, wrong: wrong, machineKey: machineKey)
            #expect(peer.snapshot().images == 0)
            #expect(fixture.installation.journal.snapshot.records.first?.exposure == .prepared)
            #expect(try Data(contentsOf: fixture.selected) == bytes)
            await client.stop()
        } catch {
            await connection?.stop()
            #expect(await peer.stop())
            if let prepared {
                let result = await Self.cleanupFixture(prepared, abandon: false)
                #expect(result.status == errSecSuccess || result.status == errSecItemNotFound)
            }
            throw error
        }
        #expect(await peer.stop())
        if let prepared {
            let result = await Self.cleanupFixture(prepared, abandon: true)
            #expect(result.status == errSecSuccess || result.status == errSecItemNotFound)
            if let abandonError = result.error { throw abandonError }
        }
    }
}
#endif
