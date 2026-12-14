import CryptoKit
import Darwin
import Foundation
import Security
import Testing
@testable import RemiKit
@testable import RemiPush

/// Verifies iOS at-rest file protection, backup exclusion, atomic replacement verification,
/// app-only Keychain access group enforcement, locked-Keychain fail-closed behavior and
/// simulated lock/background recovery without resending (#1313).
///
/// Simulator attribute checks and injected Keychain errors verify fail-closed code paths;
/// physical device Release acceptance (OG-DIRECT-IMAGE) separately proves real locked-device
/// Data Protection behavior.
@Suite(.serialized) struct ImageIOSProtectionTests {
    private func withTempRoot(_ body: (URL, URL, ImageDirectoryLease) throws -> Void) throws {
        let parent = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-ios-prot-\(UUID().uuidString)")
        let root = parent.appendingPathComponent("images")
        try FileManager.default.createDirectory(
            at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: parent) }
        try FileManager.default.createDirectory(
            at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard parentFD >= 0, rootFD >= 0 else {
            if parentFD >= 0 { close(parentFD) }
            if rootFD >= 0 { close(rootFD) }
            throw POSIXError(.EIO)
        }
        defer { close(parentFD); close(rootFD) }
        let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
        try body(parent, root, lease)
    }

    private func makeControlledOperations(
        backend: TestImageKeychainBackend = TestImageKeychainBackend(),
        onAdd: ((CFDictionary) -> Void)? = nil
    ) -> NativeKeychainOperations {
        let backing = backend.operations
        func stripEntitlements(_ input: CFDictionary) -> CFDictionary {
            var values = input as! [String: Any]
            values.removeValue(forKey: kSecAttrAccessGroup as String)
            #if os(macOS)
            values.removeValue(forKey: kSecUseDataProtectionKeychain as String)
            #endif
            return values as CFDictionary
        }
        return NativeKeychainOperations(
            copyMatching: { backing.copyMatching(stripEntitlements($0), $1) },
            add: { query, result in
                onAdd?(query)
                return backing.add(stripEntitlements(query), result)
            },
            update: { backing.update(stripEntitlements($0), $1) }
        )
    }

    @Test func rejectsEmptyOrSharedSecurePushAccessGroupWithoutTouchingKeychain() throws {
        try withTempRoot { _, _, lease in
            var calls = 0
            let ops = NativeKeychainOperations(
                copyMatching: { _, _ in calls += 1; return errSecItemNotFound },
                add: { _, _ in calls += 1; return errSecSuccess },
                update: { _, _ in calls += 1; return errSecSuccess }
            )
            for forbidden in ["", "9DQ459HAZB.live.yooz.remi.secure-push", "TEAM123456.live.yooz.remi.secure-push"] {
                let store = ImageInstallationKeyStore(
                    lease: lease, accessGroup: forbidden,
                    service: "live.yooz.remi.tests.group.\(UUID().uuidString)",
                    account: UUID().uuidString, operations: ops)
                #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecMissingEntitlement)) {
                    _ = try store.load()
                }
                #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecMissingEntitlement)) {
                    _ = try store.beginPending()
                }
            }
            #expect(calls == 0)
        }
    }

    @Test func lockedKeychainFailsClosedWithoutRegeneratingOrWeakeningClass() throws {
        try withTempRoot { _, _, lease in
            var addAttempts = 0
            var seenAccessibility: [String] = []
            let lockedOps = NativeKeychainOperations(
                copyMatching: { _, _ in errSecInteractionNotAllowed },
                add: { query, _ in
                    addAttempts += 1
                    if let acc = (query as NSDictionary)[kSecAttrAccessible as String] as? String {
                        seenAccessibility.append(acc)
                    }
                    return errSecSuccess
                },
                update: { _, _ in errSecInteractionNotAllowed }
            )
            let store = ImageInstallationKeyStore(
                lease: lease, accessGroup: "9DQ459HAZB.live.yooz.remi",
                service: "live.yooz.remi.tests.locked.\(UUID().uuidString)",
                account: UUID().uuidString, operations: lockedOps)
            #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecInteractionNotAllowed)) {
                _ = try store.load()
            }
            #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecInteractionNotAllowed)) {
                _ = try store.beginPending()
            }
            #expect(throws: (any Error).self) {
                _ = try ImageInstallationOwner.open(lease: lease, keys: store)
            }
            #expect(addAttempts == 0)
            #expect(seenAccessibility.isEmpty)
        }
    }

    @Test func installationKeyUsesWhenUnlockedThisDeviceOnlyAndAppOnlyGroup() throws {
        try withTempRoot { _, _, lease in
            let service = "live.yooz.remi.tests.class.\(UUID().uuidString)"
            let account = UUID().uuidString
            let deleteQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            let backend = TestImageKeychainBackend()
            defer { _ = backend.delete(deleteQuery) }

            var observedGroup: String?
            var observedAccessible: String?
            let expectedGroup = "9DQ459HAZB.live.yooz.remi.dev"
            let ops = makeControlledOperations(backend: backend) { query in
                let dict = query as NSDictionary
                observedGroup = dict[kSecAttrAccessGroup as String] as? String
                observedAccessible = dict[kSecAttrAccessible as String] as? String
            }
            let store = ImageInstallationKeyStore(
                lease: lease, accessGroup: expectedGroup,
                service: service, account: account, operations: ops)
            _ = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(observedGroup == expectedGroup)
            #expect(observedAccessible == (kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String))
        }
    }

    @Test func simulatedLockAndRelaunchPreservesUncertainInsertionWithoutReplay() throws {
        try withTempRoot { _, _, lease in
            let service = "live.yooz.remi.tests.relaunch.\(UUID().uuidString)"
            let account = UUID().uuidString
            let deleteQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            let backend = TestImageKeychainBackend()
            defer { _ = backend.delete(deleteQuery) }

            let ops = makeControlledOperations(backend: backend)
            let store = ImageInstallationKeyStore(
                lease: lease, accessGroup: "9DQ459HAZB.live.yooz.remi",
                service: service, account: account, operations: ops)
            let machineKey = Data(repeating: 0x33, count: 32)
            let sessionID = UUID().uuidString.lowercased()
            let binding = AttachedBinding(harness: .claude, harnessSessionId: "owned-claude-thread")
            let expiry = "2026-12-15T12:00:00.000Z"
            let payload = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4])

            let recordID: UUID = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let id = try owner.journal.reserveCopy()
                let copy = try owner.snapshots.capture(id: id, data: payload)
                let fp = try owner.fingerprint(
                    machineKey: machineKey, sessionID: sessionID, binding: binding, imageDigest: copy.digest)
                try owner.journal.finishCopy(id, fingerprint: fp)
                try owner.journal.markPartialPossible(id)
                try owner.journal.markStagingPossible(id)
                try owner.journal.markStaged(id, expiry: expiry)
                try owner.snapshots.clearAfterStaging(id: id)
                try owner.journal.markInsertionPossible(id)
                // Simulate app termination / lock while insertion result is in flight (no confirm).
                return id
            }()

            // Simulated locked state: Keychain returns errSecInteractionNotAllowed.
            let lockedStore = ImageInstallationKeyStore(
                lease: lease, accessGroup: "9DQ459HAZB.live.yooz.remi",
                service: service, account: account,
                operations: NativeKeychainOperations(
                    copyMatching: { _, _ in errSecInteractionNotAllowed },
                    add: { _, _ in errSecInteractionNotAllowed },
                    update: { _, _ in errSecInteractionNotAllowed }
                ))
            #expect(throws: (any Error).self) {
                _ = try ImageInstallationOwner.open(lease: lease, keys: lockedStore)
            }

            // Reopen after unlock: in-flight insertion becomes durably uncertain, blocking replay.
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            let record = try #require(reopened.journal.snapshot.records.first { $0.id == recordID })
            #expect(record.exposure == .insertionUncertain(expiry: expiry))

            let retryID = try reopened.journal.reserveCopy()
            let retryCopy = try reopened.snapshots.capture(id: retryID, data: payload)
            let retryFP = try reopened.fingerprint(
                machineKey: machineKey, sessionID: sessionID, binding: binding, imageDigest: retryCopy.digest)
            #expect(throws: ImageRecoveryLedger.Failure.sameImageInsertionUncertain) {
                try reopened.journal.finishCopy(retryID, fingerprint: retryFP)
            }
            try reopened.snapshots.abandon(id: retryID, confirmed: true)
        }
    }

    #if os(iOS)
    @Test func iOSRootMarkerJournalAndSnapshotCarryCompleteProtectionAndBackupExclusion() throws {
        try withTempRoot { _, root, lease in
            let service = "live.yooz.remi.tests.ios-prot.\(UUID().uuidString)"
            let account = UUID().uuidString
            let deleteQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            let backend = TestImageKeychainBackend()
            defer { _ = backend.delete(deleteQuery) }

            let ops = makeControlledOperations(backend: backend)
            let store = ImageInstallationKeyStore(
                lease: lease, accessGroup: "9DQ459HAZB.live.yooz.remi",
                service: service, account: account, operations: ops)
            let owner = try ImageInstallationOwner.open(lease: lease, keys: store)

            func assertProtected(_ url: URL, isDirectory: Bool = false) throws {
                var target = url
                target.removeAllCachedResourceValues()
                let values = try target.resourceValues(forKeys: [.fileProtectionKey, .isExcludedFromBackupKey])
                if !isDirectory {
                    #if targetEnvironment(simulator)
                    #expect(values.fileProtection == .complete || values.fileProtection == .completeUntilFirstUserAuthentication,
                            "Expected complete protection for \(url.lastPathComponent)")
                    #else
                    #expect(values.fileProtection == .complete, "Expected complete protection for \(url.lastPathComponent)")
                    #endif
                }
                #expect(values.isExcludedFromBackup == true, "Expected backup exclusion for \(url.lastPathComponent)")
            }

            try assertProtected(root, isDirectory: true)
            try assertProtected(root.appendingPathComponent(".image-installation"))
            try assertProtected(root.appendingPathComponent(".image-journal"))

            // Reserve + capture snapshot: triggers atomic journal replace + new snapshot file.
            let id = try owner.journal.reserveCopy()
            let snapshotURL = root.appendingPathComponent("image-\(id.uuidString.lowercased())")
            let bytes = Data(repeating: 0xAB, count: 4096)
            let captured = try owner.snapshots.capture(id: id, data: bytes)
            #expect(captured.byteCount == bytes.count)

            // Verify protection survived atomic journal replacement AND applies to the snapshot file.
            try assertProtected(root.appendingPathComponent(".image-journal"))
            try assertProtected(snapshotURL)

            // Tampering backup exclusion on the journal must fail closed on subsequent load.
            var journalURL = root.appendingPathComponent(".image-journal")
            var tampered = URLResourceValues()
            tampered.isExcludedFromBackup = false
            try journalURL.setResourceValues(tampered)
            #expect(throws: (any Error).self) {
                _ = try owner.journal.markPartialPossible(id)
            }
        }
    }
    #endif
}
