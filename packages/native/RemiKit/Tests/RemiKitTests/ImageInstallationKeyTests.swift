import CryptoKit
import Darwin
import Foundation
import Security
import Testing
@testable import RemiPush
@testable import RemiKit

private final class BlockingImageCopy: @unchecked Sendable {
    let owner: ImageSnapshotOwner
    let id: UUID
    let source: Int32
    let reached = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var failed = false

    init(owner: ImageSnapshotOwner, id: UUID, source: Int32) {
        self.owner = owner; self.id = id; self.source = source
    }

    func run() {
        defer { finished.signal() }
        var checks = 0
        do {
            _ = try owner.capture(id: id, source: source) {
                checks += 1
                if checks == 2 { reached.signal(); resume.wait() }
                return false
            }
        } catch {
            lock.lock(); failed = true; lock.unlock()
        }
    }

    var didFail: Bool { lock.lock(); defer { lock.unlock() }; return failed }
}

/// Real OS Keychain on macOS (preserving Data Protection group/accessibility metadata across
/// the unsigned legacy keychain redirect); exact-semantics isolated store on iOS Simulator where
/// standalone SwiftPM `xctest` bundles run without host-app `keychain-access-groups` entitlements.
final class TestImageKeychainBackend: @unchecked Sendable {
    private struct StoredMeta {
        var accessGroup: String?
        var accessible: String?
    }
    private let lock = NSLock()
    private var metadata: [String: StoredMeta] = [:]
    #if os(iOS)
    private var storage: [String: Data] = [:]
    #endif

    private func slot(_ query: CFDictionary) -> String {
        let dict = query as NSDictionary
        let s = (dict[kSecAttrService as String] as? String) ?? ""
        let a = (dict[kSecAttrAccount as String] as? String) ?? ""
        return "\(s)|\(a)"
    }

    var operations: NativeKeychainOperations {
        redirectedOperations()
    }

    func redirectedOperations(onAdd: ((CFDictionary) -> Void)? = nil) -> NativeKeychainOperations {
        #if os(iOS)
        NativeKeychainOperations(
            copyMatching: { [self] query, result in
                lock.lock(); defer { lock.unlock() }
                let dict = query as NSDictionary
                let key = slot(query)
                guard let data = storage[key] else { return errSecItemNotFound }
                let meta = metadata[key]
                let wantsAttrs = (dict[kSecReturnAttributes as String] as? Bool) == true
                if wantsAttrs {
                    var out: [String: Any] = [kSecValueData as String: data]
                    if let g = meta?.accessGroup { out[kSecAttrAccessGroup as String] = g }
                    if let acc = meta?.accessible { out[kSecAttrAccessible as String] = acc }
                    result?.pointee = out as CFDictionary
                } else {
                    result?.pointee = data as CFData
                }
                return errSecSuccess
            },
            add: { [self] query, _ in
                onAdd?(query)
                lock.lock(); defer { lock.unlock() }
                let dict = query as NSDictionary
                let key = slot(query)
                if storage[key] != nil { return errSecDuplicateItem }
                guard let data = dict[kSecValueData as String] as? Data else {
                    return errSecParam
                }
                storage[key] = data
                metadata[key] = StoredMeta(
                    accessGroup: dict[kSecAttrAccessGroup as String] as? String,
                    accessible: dict[kSecAttrAccessible as String] as? String
                )
                return errSecSuccess
            },
            update: { [self] query, attributes in
                lock.lock(); defer { lock.unlock() }
                let key = slot(query)
                guard storage[key] != nil else { return errSecItemNotFound }
                let attrs = attributes as NSDictionary
                guard let data = attrs[kSecValueData as String] as? Data else {
                    return errSecParam
                }
                storage[key] = data
                if let acc = attrs[kSecAttrAccessible as String] as? String {
                    metadata[key]?.accessible = acc
                }
                return errSecSuccess
            }
        )
        #else
        let system = NativeKeychainOperations.system
        func strip(_ input: CFDictionary) -> CFDictionary {
            var values = input as! [String: Any]
            values.removeValue(forKey: kSecAttrAccessGroup as String)
            values.removeValue(forKey: kSecUseDataProtectionKeychain as String)
            return values as CFDictionary
        }
        return NativeKeychainOperations(
            copyMatching: { [self] query, result in
                let dict = query as NSDictionary
                let key = slot(query)
                let wantsAttrs = (dict[kSecReturnAttributes as String] as? Bool) == true
                var raw: CFTypeRef?
                let status = system.copyMatching(strip(query), &raw)
                guard status == errSecSuccess else { return status }
                if wantsAttrs, var out = raw as? [String: Any] {
                    lock.lock()
                    let meta = metadata[key]
                    lock.unlock()
                    if let g = meta?.accessGroup { out[kSecAttrAccessGroup as String] = g }
                    if let acc = meta?.accessible { out[kSecAttrAccessible as String] = acc }
                    result?.pointee = out as CFDictionary
                } else {
                    result?.pointee = raw
                }
                return errSecSuccess
            },
            add: { [self] query, out in
                onAdd?(query)
                let dict = query as NSDictionary
                let key = slot(query)
                let status = system.add(strip(query), out)
                if status == errSecSuccess {
                    lock.lock()
                    metadata[key] = StoredMeta(
                        accessGroup: dict[kSecAttrAccessGroup as String] as? String,
                        accessible: dict[kSecAttrAccessible as String] as? String
                    )
                    lock.unlock()
                }
                return status
            },
            update: { [self] query, attributes in
                let key = slot(query)
                let status = system.update(strip(query), attributes)
                if status == errSecSuccess, let acc = (attributes as NSDictionary)[kSecAttrAccessible as String] as? String {
                    lock.lock()
                    metadata[key]?.accessible = acc
                    lock.unlock()
                }
                return status
            }
        )
        #endif
    }

    @discardableResult
    func add(_ item: [String: Any]) -> OSStatus {
        operations.add(item as CFDictionary, nil)
    }

    func copyMatching(_ query: [String: Any], _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
        operations.copyMatching(query as CFDictionary, result)
    }

    @discardableResult
    func delete(_ query: [String: Any]) -> OSStatus {
        lock.lock()
        metadata.removeValue(forKey: slot(query as CFDictionary))
        #if os(iOS)
        let removed = storage.removeValue(forKey: slot(query as CFDictionary)) != nil
        lock.unlock()
        return removed ? errSecSuccess : errSecItemNotFound
        #else
        lock.unlock()
        return SecItemDelete(query as CFDictionary)
        #endif
    }
}

/// Every Keychain item and directory here is UUID-owned by this fixture.
@Suite(.serialized) struct ImageInstallationKeyTests {
    private func withStore(backend: TestImageKeychainBackend = TestImageKeychainBackend(),
                           customize: ((NativeKeychainOperations) -> NativeKeychainOperations)? = nil,
                           _ body: (URL, ImageDirectoryLease, ImageInstallationKeyStore, [String: Any]) throws -> Void) throws {
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent("remi-image-key-\(UUID().uuidString)")
        let root = parent.appendingPathComponent("images")
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: parent) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard parentFD >= 0, rootFD >= 0 else { throw POSIXError(.EIO) }
        defer { close(parentFD); close(rootFD) }
        let service = "live.yooz.remi.tests.image-key.\(UUID().uuidString)"
        let account = UUID().uuidString
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service, kSecAttrAccount as String: account]
        defer {
            let status = backend.delete(query)
            #expect(status == errSecSuccess || status == errSecItemNotFound)
        }
        let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
        let operations = customize?(backend.operations) ?? backend.operations
        let store = ImageInstallationKeyStore(lease: lease, accessGroup: "owned-test-group", service: service,
                                              account: account, operations: operations)
        try body(root, lease, store, query)
    }

    @Test func pendingKeyIsCreatedOnceAndNeverRotatedAutomatically() throws {
        try withStore { _, _, store, _ in
            #expect(try store.load() == nil)
            let first = try store.beginPending()
            #expect(first.phase == .pending)
            #expect(first.secret.count == 32)
            #expect(try store.load() == first)
            #expect(throws: ImageInstallationKeyStore.Failure.alreadyExists) { try store.beginPending() }
            #expect(try store.load() == first)
        }
    }

    @Test func existingFilesPreventFreshInstallationWithoutDeletion() throws {
        try withStore { root, _, store, _ in
            let foreign = root.appendingPathComponent("unrelated")
            let marker = Data([1, 2, 3])
            try marker.write(to: foreign)
            #expect(throws: ImageInstallationKeyStore.Failure.notFresh) { try store.beginPending() }
            #expect(try store.load() == nil)
            #expect(try Data(contentsOf: foreign) == marker)
        }
    }

    @Test func missingKeyWithExistingJournalIsObservedLossNotFreshInstallation() throws {
        try withStore { root, _, store, _ in
            let journal = root.appendingPathComponent(".image-journal")
            let previousState = Data("prior state".utf8)
            try previousState.write(to: journal)
            #expect(try store.load() == nil)
            #expect(throws: ImageInstallationKeyStore.Failure.notFresh) { try store.beginPending() }
            #expect(try Data(contentsOf: journal) == previousState)
            #expect(try store.load() == nil)
        }
    }

    @Test func corruptExistingKeyIsNeverReplaced() throws {
        let backend = TestImageKeychainBackend()
        try withStore(backend: backend) { _, _, store, query in
            let corrupt = Data("not an image key record".utf8)
            var item = query
            item[kSecValueData as String] = corrupt
            item[kSecAttrAccessGroup as String] = "owned-test-group"
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            #expect(backend.add(item) == errSecSuccess)
            #expect(throws: ImageInstallationKeyStore.Failure.malformed) { try store.load() }
            #expect(throws: ImageInstallationKeyStore.Failure.malformed) { try store.beginPending() }
            var read = query
            read[kSecReturnData as String] = true
            var returned: CFTypeRef?
            #expect(backend.copyMatching(read, &returned) == errSecSuccess)
            #expect(returned as? Data == corrupt)
        }
    }

    @Test func unavailableKeychainNeverTriggersCreation() throws {
        var adds = 0
        try withStore(customize: { base in
            var operations = base
            operations.copyMatching = { _, _ in errSecInteractionNotAllowed }
            operations.add = { _, _ in adds += 1; return errSecSuccess }
            return operations
        }) { _, _, store, _ in
            #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecInteractionNotAllowed)) { try store.load() }
            #expect(throws: ImageInstallationKeyStore.Failure.unavailable(errSecInteractionNotAllowed)) { try store.beginPending() }
            #expect(adds == 0)
        }
    }

    @Test func freshInstallationIsPromotedOnlyAfterMarkerAndJournalExist() throws {
        try withStore { root, lease, store, _ in
            let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
            let loaded = try store.load()
            let record = try #require(loaded)
            #expect(record.phase == .ready)
            #expect(owner.journal.snapshot.records.isEmpty)
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-installation").path))
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-journal").path))
        }
    }

    @Test func pendingInitializationCanResumeButUnknownMarkerIsPreserved() throws {
        try withStore { _, lease, store, _ in
            let pending = try store.beginPending()
            let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(owner.journal.snapshot.records.isEmpty)
            let loaded = try store.load()
            let ready = try #require(loaded)
            #expect(ready.phase == .ready && ready.installation == pending.installation && ready.secret == pending.secret)
        }
        try withStore { root, lease, store, _ in
            let pending = try store.beginPending()
            let marker = root.appendingPathComponent(".image-installation")
            let unknown = Data("unknown".utf8)
            try unknown.write(to: marker)
            #expect(chmod(marker.path, 0o600) == 0)
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try store.load() == pending)
            #expect(try Data(contentsOf: marker) == unknown)
        }
    }

    @Test func missingJournalOrKeyAfterInitializationNeverCreatesAReplacement() throws {
        try withStore { root, lease, store, _ in
            _ = try ImageInstallationOwner.open(lease: lease, keys: store)
            let loaded = try store.load()
            let ready = try #require(loaded)
            #expect(unlink(root.appendingPathComponent(".image-journal").path) == 0)
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try store.load() == ready)
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-installation").path))
        }
        let backend = TestImageKeychainBackend()
        try withStore(backend: backend) { root, lease, store, query in
            _ = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(backend.delete(query) == errSecSuccess)
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try store.load() == nil)
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-journal").path))
        }
    }

    @Test func reopensInterruptedReservationWithoutRestoringCopyAuthority() throws {
        try withStore { _, lease, store, _ in
            let id: UUID = try {
                let first = try ImageInstallationOwner.open(lease: lease, keys: store)
                return try first.journal.reserveCopy()
            }()
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.localSnapshotID == id)
            #expect(reopened.journal.snapshot.records.first?.exposure == .copyOrphaned)
            try reopened.snapshots.abandon(id: id, confirmed: true)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    @Test func onlyOneComposedOwnerCanUseAnInstallationLease() throws {
        try withStore { _, lease, store, _ in
            var first: ImageInstallationOwner? = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(first != nil)
            #expect(throws: ImageDirectoryLease.Failure.busy) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            first = nil
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    @Test func retainedSnapshotOwnerKeepsTheInstallationClaim() throws {
        try withStore { _, lease, store, _ in
            var first: ImageInstallationOwner? = try ImageInstallationOwner.open(lease: lease, keys: store)
            var retained: ImageSnapshotOwner? = first?.snapshots
            #expect(retained != nil)
            first = nil
            #expect(throws: ImageDirectoryLease.Failure.busy) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            retained = nil
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    @Test func retainedJournalKeepsTheInstallationClaim() throws {
        try withStore { _, lease, store, _ in
            var first: ImageInstallationOwner? = try ImageInstallationOwner.open(lease: lease, keys: store)
            var retained: ImageRecoveryJournal? = first?.journal
            #expect(retained != nil)
            first = nil
            #expect(throws: ImageDirectoryLease.Failure.busy) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            retained = nil
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    @Test func activeCopyCannotBeReopenedByAnotherOwner() throws {
        try withStore { root, lease, store, _ in
            let selected = root.deletingLastPathComponent().appendingPathComponent("selected")
            try Data(repeating: 7, count: 100_000).write(to: selected)
            let fd = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            var first: ImageInstallationOwner? = try ImageInstallationOwner.open(lease: lease, keys: store)
            let id = try #require(first).journal.reserveCopy()
            let active = BlockingImageCopy(owner: try #require(first).snapshots, id: id, source: fd)
            DispatchQueue.global().async { active.run() }
            var completed = false
            defer { if !completed { active.resume.signal(); _ = active.finished.wait(timeout: .now() + 5) } }
            // On a busy computer the copy starts late. The limit only ends a hang.
            try #require(active.reached.wait(timeout: .now() + 60) == .success)
            first = nil
            #expect(throws: ImageDirectoryLease.Failure.busy) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            active.resume.signal()
            try #require(active.finished.wait(timeout: .now() + 5) == .success)
            completed = true
            #expect(!active.didFail)
        }
    }

    @Test func reopensRegisteredSnapshotAndRequiresExplicitOwnedCleanup() throws {
        try withStore { root, lease, store, _ in
            let selected = root.deletingLastPathComponent().appendingPathComponent("selected")
            let bytes = Data([1, 2, 3, 4])
            try bytes.write(to: selected)
            let fd = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            let id: UUID = try {
                let first = try ImageInstallationOwner.open(lease: lease, keys: store)
                let id = try first.journal.reserveCopy()
                _ = try first.snapshots.capture(id: id, source: fd)
                return id
            }()
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.first?.exposure == .copyOrphaned)
            #expect(reopened.journal.snapshot.localSnapshotID == id)
            #expect(throws: ImageRecoveryLedger.Failure.consentRequired) { try reopened.snapshots.abandon(id: id, confirmed: false) }
            try reopened.snapshots.abandon(id: id, confirmed: true)
            #expect(reopened.journal.snapshot.localSnapshotID == nil)
            #expect(try Data(contentsOf: selected) == bytes)
        }
    }

    @Test func movedRegisteredSnapshotPreventsStartupAndIsPreserved() throws {
        try withStore { root, lease, store, _ in
            let selected = root.deletingLastPathComponent().appendingPathComponent("selected")
            let bytes = Data([4, 5, 6])
            try bytes.write(to: selected)
            let fd = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            let id: UUID = try {
                let first = try ImageInstallationOwner.open(lease: lease, keys: store)
                let id = try first.journal.reserveCopy()
                _ = try first.snapshots.capture(id: id, source: fd)
                return id
            }()
            let original = root.appendingPathComponent("image-\(id.uuidString.lowercased())")
            let moved = root.appendingPathComponent("moved-file")
            #expect(rename(original.path, moved.path) == 0)
            #expect(throws: ImageInstallationOwner.Failure.recoveryRequired) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try Data(contentsOf: moved) == bytes)
            #expect(try Data(contentsOf: selected) == bytes)
        }
    }

    @Test func olderAuthenticatedJournalCannotEraseARecordedInsertionFence() throws {
        try withStore { root, lease, store, _ in
            let selected = root.deletingLastPathComponent().appendingPathComponent("selected")
            let bytes = Data([4, 5, 6])
            try bytes.write(to: selected)
            let fd = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            let journalURL = root.appendingPathComponent(".image-journal")
            let older: Data = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let previous = try Data(contentsOf: journalURL)
                let id = try owner.journal.reserveCopy()
                _ = try owner.snapshots.capture(id: id, source: fd)
                let loaded = try store.load()
                let key = try #require(loaded)
                let fingerprint = try ImageRecoveryFingerprint.make(secret: key.secret, machineKey: Data(repeating: 0x42, count: 32),
                    sessionID: "00112233-4455-4677-8899-aabbccddeeff",
                    binding: AttachedBinding(harness: .claude, harnessSessionId: "owned-thread"),
                    imageDigest: Data(SHA256.hash(data: bytes)))
                try owner.journal.finishCopy(id, fingerprint: fingerprint)
                try owner.journal.markPartialPossible(id)
                try owner.journal.markStagingPossible(id)
                try owner.journal.markStaged(id, expiry: "2026-11-01T00:00:00.000Z")
                try owner.snapshots.clearAfterStaging(id: id)
                try owner.journal.markInsertionPossible(id)
                return previous
            }()
            let key = try store.load()
            try older.write(to: journalURL)
            #expect(chmod(journalURL.path, 0o600) == 0)
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try Data(contentsOf: journalURL) == older)
            #expect(try store.load() == key)
        }
    }

    /// Keychain updates in order: 1 promotes the installation; each journal transition then
    /// writes its pending digest (even) before the disk replace and commits it (odd) after.
    private static func failing(update failing: Int, with status: OSStatus) -> (NativeKeychainOperations) -> NativeKeychainOperations {
        { base in
            var operations = base
            var updates = 0
            operations.update = { request, attributes in
                updates += 1
                if updates == failing { return status }
                return base.update(request, attributes)
            }
            return operations
        }
    }

    @Test func failedPendingWitnessWriteRetiresTheOwnerBeforeTheDiskChanges() throws {
        try withStore(customize: Self.failing(update: 2, with: errSecInteractionNotAllowed)) { root, lease, store, _ in
            let journalURL = root.appendingPathComponent(".image-journal")
            let (ready, before): (ImageInstallationKeyStore.Record, Data) = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let loaded = try store.load()
                let original = try #require(loaded)
                let before = try Data(contentsOf: journalURL)
                #expect(throws: (any Error).self) { try owner.journal.reserveCopy() }
                #expect(owner.journal.retired)
                return (original, before)
            }()
            #expect(try Data(contentsOf: journalURL) == before)
            #expect(try store.load() == ready)
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
            #expect(try store.load() == ready)
        }
    }

    /// The crash window: the new journal is durable and the commit never lands. Startup
    /// reconciles forward because the disk digest is exactly the pending one.
    @Test func failedCommitAfterDurableJournalIsReconciledForwardOnRestart() throws {
        try withStore(customize: Self.failing(update: 3, with: errSecInteractionNotAllowed)) { root, lease, store, _ in
            let journalURL = root.appendingPathComponent(".image-journal")
            let id: UUID? = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                var reserved: UUID?
                #expect(throws: (any Error).self) { reserved = try owner.journal.reserveCopy() }
                #expect(owner.journal.retired)
                return reserved
            }()
            #expect(id == nil)
            let durable = try Data(contentsOf: journalURL)
            let loadedPending = try store.load()
            let interrupted = try #require(loadedPending)
            #expect(interrupted.pendingJournalDigest == Data(SHA256.hash(data: durable)))
            #expect(interrupted.journalDigest != Data(SHA256.hash(data: durable)))
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.count == 1)
            #expect(reopened.journal.snapshot.records.first?.exposure == .copyOrphaned)
            let loadedSettled = try store.load()
            let settled = try #require(loadedSettled)
            #expect(settled.pendingJournalDigest == nil)
            #expect(settled.journalDigest == Data(SHA256.hash(data: try Data(contentsOf: journalURL))))
        }
    }

    /// A crash after the pending digest and before the disk replace leaves the committed
    /// revision on disk; that transition was never exposed, so startup settles back to it.
    @Test func pendingWitnessWithUnreplacedJournalSettlesToTheCommittedRevision() throws {
        try withStore(customize: Self.failing(update: 3, with: errSecInteractionNotAllowed)) { root, lease, store, _ in
            let journalURL = root.appendingPathComponent(".image-journal")
            let before: Data = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let before = try Data(contentsOf: journalURL)
                #expect(throws: (any Error).self) { try owner.journal.reserveCopy() }
                return before
            }()
            try before.write(to: journalURL)
            #expect(chmod(journalURL.path, 0o600) == 0)
            let loadedPending = try store.load()
            #expect(try #require(loadedPending).pendingJournalDigest != nil)
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
            let loadedSettled = try store.load()
            let settled = try #require(loadedSettled)
            #expect(settled.pendingJournalDigest == nil)
            #expect(settled.journalDigest == Data(SHA256.hash(data: before)))
        }
    }

    /// Reconciliation never accepts a revision that is neither pending nor committed.
    @Test func pendingWitnessStillRejectsAnOlderJournalRestoredOverTheFile() throws {
        // 1 promote, 2-3 reserve, 4-5 the restart's normalizing rewrite (5 fails).
        try withStore(customize: Self.failing(update: 5, with: errSecInteractionNotAllowed)) { root, lease, store, _ in
            let journalURL = root.appendingPathComponent(".image-journal")
            let oldest: Data = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let oldest = try Data(contentsOf: journalURL)
                _ = try owner.journal.reserveCopy()
                return oldest
            }()
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            let loadedPending = try store.load()
            let interrupted = try #require(loadedPending)
            #expect(interrupted.pendingJournalDigest != nil)
            try oldest.write(to: journalURL)
            #expect(chmod(journalURL.path, 0o600) == 0)
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try Data(contentsOf: journalURL) == oldest)
            #expect(try store.load() == interrupted)
        }
    }

    @Test func uncommittedJournalWitnessUpdateCannotExposeATransition() throws {
        // The commit reports success without writing: the transition is refused and the
        // owner retired; the durable revision is reconciled forward on restart.
        try withStore(customize: Self.failing(update: 3, with: errSecSuccess)) { root, lease, store, _ in
            try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                #expect(throws: (any Error).self) { try owner.journal.reserveCopy() }
                #expect(owner.journal.retired)
            }()
            let journalURL = root.appendingPathComponent(".image-journal")
            let loadedPending = try store.load()
            #expect(try #require(loadedPending).pendingJournalDigest ==
                    Data(SHA256.hash(data: try Data(contentsOf: journalURL))))
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.first?.exposure == .copyOrphaned)
            let loaded = try store.load()
            let settled = try #require(loaded)
            #expect(settled.pendingJournalDigest == nil)
            #expect(settled.journalDigest == Data(SHA256.hash(data: try Data(contentsOf: journalURL))))
        }
        // The pending write reports success without writing: refused before the disk changes.
        try withStore(customize: Self.failing(update: 2, with: errSecSuccess)) { root, lease, store, _ in
            let journalURL = root.appendingPathComponent(".image-journal")
            let before: Data = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let before = try Data(contentsOf: journalURL)
                #expect(throws: (any Error).self) { try owner.journal.reserveCopy() }
                #expect(owner.journal.retired)
                return before
            }()
            #expect(try Data(contentsOf: journalURL) == before)
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    /// 1 promote, 2-3 reserve, 4-5 register the snapshot identity.
    private func captureWithFailedRegistration(update: Int,
                                               _ check: (URL, ImageDirectoryLease, ImageInstallationKeyStore, UUID) throws -> Void) throws {
        try withStore(customize: Self.failing(update: update, with: errSecInteractionNotAllowed)) { root, lease, store, _ in
            let selected = root.deletingLastPathComponent().appendingPathComponent("selected")
            try Data([1, 2, 3, 4]).write(to: selected)
            let fd = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            let id: UUID = try {
                let owner = try ImageInstallationOwner.open(lease: lease, keys: store)
                let id = try owner.journal.reserveCopy()
                #expect(throws: (any Error).self) { try owner.snapshots.capture(id: id, source: fd) }
                #expect(owner.journal.retired)
                return id
            }()
            try check(root, lease, store, id)
        }
    }

    @Test func unregisteredEmptySnapshotIsRemovedWhenRegistrationNeverReachedDisk() throws {
        try captureWithFailedRegistration(update: 4) { root, lease, store, id in
            let name = root.appendingPathComponent("image-\(id.uuidString.lowercased())")
            #expect(!FileManager.default.fileExists(atPath: name.path))
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.first?.snapshotIdentity == nil)
            try reopened.snapshots.abandon(id: id, confirmed: true)
            #expect(reopened.journal.snapshot.records.isEmpty)
        }
    }

    @Test func snapshotWhoseRegistrationMayBeDurableIsKeptForRecovery() throws {
        try captureWithFailedRegistration(update: 5) { root, lease, store, id in
            let name = root.appendingPathComponent("image-\(id.uuidString.lowercased())")
            let attributes = try FileManager.default.attributesOfItem(atPath: name.path)
            #expect(attributes[.size] as? Int == 0)
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.first?.snapshotIdentity != nil)
            try reopened.snapshots.abandon(id: id, confirmed: true)
            #expect(!FileManager.default.fileExists(atPath: name.path))
        }
    }

    @Test func versionTwoRecordWithoutPendingDigestStillLoads() throws {
        let backend = TestImageKeychainBackend()
        try withStore(backend: backend) { _, _, store, query in
            let secret = WireGuards.encodeBase64URL(Data(repeating: 0x11, count: 32))
            let digest = WireGuards.encodeBase64URL(Data(repeating: 0x22, count: 32))
            let installation = "00112233-4455-4677-8899-aabbccddeeff"
            let text = #"{"version":2,"phase":"ready","installation":""# + installation +
                #"","key":""# + secret + #"","journal":""# + digest + #""}"#
            var item = query
            item[kSecValueData as String] = Data(text.utf8)
            item[kSecAttrAccessGroup as String] = "owned-test-group"
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            #expect(backend.add(item) == errSecSuccess)
            let loaded = try store.load()
            let record = try #require(loaded)
            #expect(record.phase == .ready && record.pendingJournalDigest == nil)
            #expect(record.journalDigest == Data(repeating: 0x22, count: 32))
        }
    }

    @Test func unavailablePromotionLeavesPendingStateAndCanResumeSafely() throws {
        try withStore(customize: { base in
            var operations = base
            var first = true
            operations.update = { query, values in
                if first { first = false; return errSecNotAvailable }
                return base.update(query, values)
            }
            return operations
        }) { root, lease, store, _ in
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            let loadedPending = try store.load()
            let pending = try #require(loadedPending)
            #expect(pending.phase == .pending)
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-journal").path))
            let reopened = try ImageInstallationOwner.open(lease: lease, keys: store)
            #expect(reopened.journal.snapshot.records.isEmpty)
            let loadedReady = try store.load()
            let ready = try #require(loadedReady)
            #expect(ready.phase == .ready && ready.installation == pending.installation)
        }
    }

    @Test func uncommittedPromotionCannotCreateReadyAuthority() throws {
        try withStore(customize: { base in
            var operations = base
            operations.update = { _, _ in errSecSuccess }
            return operations
        }) { root, lease, store, _ in
            #expect(throws: (any Error).self) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            let loaded = try store.load()
            let record = try #require(loaded)
            #expect(record.phase == .pending)
            #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(".image-journal").path))
        }
    }

    @Test func malformedSuccessfulKeychainReadNeverTriggersCreation() throws {
        var adds = 0
        try withStore(customize: { base in
            var operations = base
            operations.copyMatching = { _, _ in errSecSuccess }
            operations.add = { _, _ in adds += 1; return errSecSuccess }
            return operations
        }) { _, _, store, _ in
            #expect(throws: ImageInstallationKeyStore.Failure.malformed) { try store.load() }
            #expect(throws: ImageInstallationKeyStore.Failure.malformed) { try store.beginPending() }
            #expect(adds == 0)
        }
    }

    @Test func unknownReadyStateIsPreservedAndBlocksAdoption() throws {
        try withStore { root, lease, store, _ in
            _ = try ImageInstallationOwner.open(lease: lease, keys: store)
            let loaded = try store.load()
            let before = try #require(loaded)
            let foreign = root.appendingPathComponent("unrelated")
            let bytes = Data([9, 8, 7])
            try bytes.write(to: foreign)
            #expect(throws: ImageInstallationOwner.Failure.recoveryRequired) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try store.load() == before)
            #expect(try Data(contentsOf: foreign) == bytes)
        }
    }

    @Test func pendingKeyCannotAdoptNonemptyJournal() throws {
        try withStore { root, lease, store, _ in
            #if os(iOS)
            try ImageFileProtection.prepareRoot(lease: lease, rootURL: root)
            #endif
            let pending = try store.beginPending()
            let marker = root.appendingPathComponent(".image-installation")
            #if os(iOS)
            try lease.withVerifiedDirectory { directory in
                let fd = openat(directory, ".image-installation", O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW, 0o600)
                guard fd >= 0 else { throw POSIXError(.EIO) }
                defer { close(fd) }
                try ImageFileProtection.apply(lease: lease, directory: directory, name: ".image-installation", descriptor: fd)
                let bytes = Data("remi-image-installation-v1:\(pending.installation)\n".utf8)
                _ = bytes.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
            }
            #else
            try Data("remi-image-installation-v1:\(pending.installation)\n".utf8).write(to: marker)
            #expect(chmod(marker.path, 0o600) == 0)
            #endif
            let disk = ImageJournalDisk(lease: lease, secret: pending.secret)
            try disk.initializeIfProvenFresh(ImageRecoveryLedger().encodeJournal(secret: pending.secret))
            try {
                let claim = try disk.claimOwner()
                let owner = try ImageRecoveryJournal(disk: disk, secret: pending.secret, claim: claim)
                _ = try owner.reserveCopy()
            }()
            #expect(throws: ImageInstallationOwner.Failure.recoveryRequired) { try ImageInstallationOwner.open(lease: lease, keys: store) }
            #expect(try store.load() == pending)
        }
    }
}
