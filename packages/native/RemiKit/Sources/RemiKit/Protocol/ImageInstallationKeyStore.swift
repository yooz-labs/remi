import CryptoKit
import Darwin
import Foundation
import Security
import RemiPush

/// Installation witness for the image recovery journal. A pending key alone grants no
/// authority. The composed owner binds a marker and authenticated empty journal before
/// promotion, then binds each persisted journal revision before exposing its transition.
/// A missing item means fresh only when the verified private root is also empty.
final class ImageInstallationKeyStore {
    static let defaultService = "live.yooz.remi.image-recovery"
    static let defaultAccount = "installation-v1"
    enum Failure: Error, Equatable {
        case alreadyExists
        case notFresh
        case malformed
        case unavailable(OSStatus)
    }

    struct Record: Sendable, Equatable {
        enum Phase: Sendable, Equatable { case pending, ready }
        let phase: Phase
        let installation: String
        let secret: Data
        let journalDigest: Data?
        /// The digest of the journal revision being written, recorded before the disk replace
        /// and cleared after it. Only a ready record carries one.
        var pendingJournalDigest: Data? = nil
    }

    private let lease: ImageDirectoryLease
    private let service: String
    private let account: String
    private let accessGroup: String
    private let operations: NativeKeychainOperations

    init(lease: ImageDirectoryLease, accessGroup: String, service: String = defaultService, account: String = defaultAccount,
         operations: NativeKeychainOperations = .system) {
        self.lease = lease
        self.accessGroup = accessGroup
        self.service = service
        self.account = account
        self.operations = operations
    }

    struct KeychainConfiguration: Sendable, Equatable {
        let service: String
        let account: String
        let accessGroup: String
    }

    /// Resolves the app-only signed default Keychain access group (matching `<AppIdentifierPrefix><bundleID>`,
    /// distinct from the shared secure-push extension group and any other shared group) or N2's Mac Debug
    /// fixture image-recovery namespace (#1313).
    static func resolvedConfiguration(
        bundle: Bundle = .main,
        signedAppIdentifier: String? = currentSignedAppIdentifier(),
        entitledAccessGroups: [String]? = currentEntitledAccessGroups()
    ) throws -> KeychainConfiguration {
        #if os(macOS) && DEBUG
        if let fixture = try NativeFixtureKeychainScope.selected() {
            guard !fixture.image.accessGroup.isEmpty,
                  !WireGuards.same(fixture.image.accessGroup, fixture.push.accessGroup),
                  !fixture.image.accessGroup.hasSuffix(".secure-push") else {
                throw Failure.unavailable(errSecMissingEntitlement)
            }
            return KeychainConfiguration(
                service: fixture.image.service,
                account: fixture.image.account,
                accessGroup: fixture.image.accessGroup)
        }
        #endif
        let group: String
        do {
            group = try RemiPushStore.configuredAccessGroup("RemiIdentityAccessGroup", bundle: bundle)
        } catch {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
        if let pushGroup = try? RemiPushStore.configuredAccessGroup("RemiPushAccessGroup", bundle: bundle),
           WireGuards.same(group, pushGroup) {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
        guard !group.hasSuffix(".secure-push") else {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
        // Reject any plist-supplied group that does not match this app's own `<TeamPrefix>.<bundleIdentifier>`.
        guard let bundleID = bundle.bundleIdentifier, !bundleID.isEmpty,
              let dotIndex = group.firstIndex(of: ".") else {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
        let suffix = String(group[group.index(after: dotIndex)...])
        guard WireGuards.same(suffix, bundleID) else {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
        if let signedAppIdentifier {
            guard !signedAppIdentifier.isEmpty, WireGuards.same(group, signedAppIdentifier) else {
                throw Failure.unavailable(errSecMissingEntitlement)
            }
        } else {
            #if os(macOS)
            if bundle.bundleURL.pathExtension == "app" {
                throw Failure.unavailable(errSecMissingEntitlement)
            }
            #endif
        }
        if let entitledAccessGroups {
            guard let defaultGroup = entitledAccessGroups.first,
                  WireGuards.same(group, defaultGroup) else {
                throw Failure.unavailable(errSecMissingEntitlement)
            }
        }
        return KeychainConfiguration(service: defaultService, account: defaultAccount, accessGroup: group)
    }

    static func currentSignedAppIdentifier() -> String? {
        #if os(macOS)
        guard let task = SecTaskCreateFromSelf(nil) else { return nil }
        for key in ["com.apple.application-identifier", "application-identifier"] {
            if let value = SecTaskCopyValueForEntitlement(task, key as CFString, nil) as? String,
               !value.isEmpty {
                return value
            }
        }
        return nil
        #else
        return nil
        #endif
    }

    static func currentEntitledAccessGroups() -> [String]? {
        #if os(macOS)
        guard let task = SecTaskCreateFromSelf(nil) else { return nil }
        return SecTaskCopyValueForEntitlement(task, "keychain-access-groups" as CFString, nil) as? [String]
        #else
        return nil
        #endif
    }

    static func validateAccessGroup(_ accessGroup: String) throws {
        guard !accessGroup.isEmpty, !accessGroup.hasSuffix(".secure-push") else {
            throw Failure.unavailable(errSecMissingEntitlement)
        }
    }

    /// A locked or unavailable Keychain is not an absent key and never triggers creation.
    /// Verifies the returned item's access group and `WhenUnlockedThisDeviceOnly` accessibility
    /// before accepting any existing witness.
    func load() throws -> Record? {
        try Self.validateAccessGroup(accessGroup)
        // One shared non-interactive context for every native Keychain read (#1768).
        var request = NativeKeychainReadContext.readQuery(query)
        request[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = operations.copyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw Failure.unavailable(status) }
        guard let attributes = result as? [String: Any],
              let data = attributes[kSecValueData as String] as? Data,
              let returnedGroup = attributes[kSecAttrAccessGroup as String] as? String,
              let returnedAccessible = attributes[kSecAttrAccessible as String] as? String,
              WireGuards.same(returnedGroup, accessGroup),
              WireGuards.same(returnedAccessible, kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        else { throw Failure.malformed }
        return try Self.decode(data)
    }

    /// The lease and an actual bounded empty-root inventory establish the precondition;
    /// a caller-provided freshness flag cannot authorize key creation.
    func beginPending() throws -> Record {
        try Self.validateAccessGroup(accessGroup)
        return try lease.withVerifiedDirectory { directory in
            try Self.requireEmptyRoot(directory)
            guard try load() == nil else { throw Failure.alreadyExists }
            let key = SymmetricKey(size: .bits256)
            let record = Record(phase: .pending, installation: UUID().uuidString.lowercased(),
                                secret: key.withUnsafeBytes { Data($0) }, journalDigest: nil)
            var item = query
            item[kSecValueData as String] = Self.encode(record)
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let status = operations.add(item as CFDictionary, nil)
            if status == errSecDuplicateItem { throw Failure.alreadyExists }
            guard status == errSecSuccess else { throw Failure.unavailable(status) }
            guard try load() == record else { throw Failure.malformed }
            return record
        }
    }

    private var query: [String: Any] {
        var value: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: account, kSecAttrAccessGroup as String: accessGroup]
        #if os(macOS)
        value[kSecUseDataProtectionKeychain as String] = true
        #endif
        return value
    }

    fileprivate func holds(_ candidate: ImageDirectoryLease) -> Bool { lease === candidate }

    /// Only the composed owner in this file can promote after validating the marker and journal.
    fileprivate func promotePending(_ expected: Record, journal: Data) throws -> Record {
        guard expected.phase == .pending, let current = try load(), current == expected else {
            throw Failure.malformed
        }
        let ready = Record(phase: .ready, installation: expected.installation, secret: expected.secret,
                           journalDigest: Data(SHA256.hash(data: journal)))
        return try replace(expected, with: ready)
    }

    /// First phase of a journal advance: record the next revision's digest beside the
    /// committed one before the disk replace, so a crash between the disk replace and the
    /// second phase can be reconciled forward instead of stopping recovery.
    fileprivate func prepareAdvance(_ expected: Record, next: Data) throws -> Record {
        guard expected.phase == .ready, expected.pendingJournalDigest == nil, next.count == 32 else {
            throw Failure.malformed
        }
        var prepared = expected
        prepared.pendingJournalDigest = next
        return try replace(expected, with: prepared)
    }

    /// Second phase, or startup reconciliation: commit `digest`, which must be either the
    /// pending revision (the disk replace happened) or the committed one (it never did).
    fileprivate func settle(_ expected: Record, digest: Data) throws -> Record {
        guard expected.phase == .ready, let pending = expected.pendingJournalDigest,
              digest == pending || digest == expected.journalDigest else { throw Failure.malformed }
        let next = Record(phase: .ready, installation: expected.installation, secret: expected.secret,
                          journalDigest: digest)
        return try replace(expected, with: next)
    }

    private func replace(_ expected: Record, with next: Record) throws -> Record {
        guard try load() == expected else { throw Failure.malformed }
        // No per-call LAContext (#1768): the item has no access control, and the reads
        // around this update use the shared non-interactive context.
        let status = operations.update(query as CFDictionary, [kSecValueData as String: Self.encode(next)] as CFDictionary)
        guard status == errSecSuccess else { throw Failure.unavailable(status) }
        guard try load() == next else { throw Failure.malformed }
        return next
    }

    private static func encode(_ record: Record) -> Data {
        let fields: [(String, WireJSON)] = [
            ("version", .number(3)), ("phase", .string(record.phase == .pending ? "pending" : "ready")),
            ("installation", .string(record.installation)), ("key", .string(WireGuards.encodeBase64URL(record.secret))),
            ("journal", .string(record.journalDigest.map(WireGuards.encodeBase64URL) ?? "")),
            ("pending", .string(record.pendingJournalDigest.map(WireGuards.encodeBase64URL) ?? "")),
        ]
        let object = WireObject(members: fields.map { .init(key: $0.0, value: $0.1) })
        return Data(WireJSON.object(object).serialized().utf8)
    }

    private static func decode(_ data: Data) throws -> Record {
        do {
            // Version 2 predates the pending journal digest and is read as having none.
            let value = try WireJSON.parse(data, maxBytes: 512, maxNodes: 16)
            let base = ["version", "phase", "installation", "key", "journal"]
            let fields: WireFields
            let pendingText: String
            if let current = try? WireFields(value, keys: base + ["pending"]) {
                fields = current
                _ = try fields.integer("version", in: 3...3)
                pendingText = try fields.string("pending")
            } else {
                fields = try WireFields(value, keys: base)
                _ = try fields.integer("version", in: 2...2)
                pendingText = ""
            }
            let text = try fields.string("phase")
            let phase: Record.Phase
            if WireGuards.same(text, "pending") { phase = .pending }
            else if WireGuards.same(text, "ready") { phase = .ready }
            else { throw Failure.malformed }
            let installation = try fields.uuid4("installation")
            guard let secret = WireGuards.decodeBase64URL(try fields.encoded("key", bytes: 32...32)) else {
                throw Failure.malformed
            }
            let journalText = try fields.string("journal")
            let digest: Data?
            var pending: Data?
            if phase == .pending {
                guard journalText.isEmpty, pendingText.isEmpty else { throw Failure.malformed }
                digest = nil
            } else {
                guard let value = WireGuards.decodeBase64URL(journalText), value.count == 32 else { throw Failure.malformed }
                digest = value
                if !pendingText.isEmpty {
                    guard let next = WireGuards.decodeBase64URL(pendingText), next.count == 32 else {
                        throw Failure.malformed
                    }
                    pending = next
                }
            }
            return Record(phase: phase, installation: installation, secret: secret, journalDigest: digest,
                          pendingJournalDigest: pending)
        } catch { throw Failure.malformed }
    }

    /// The root is a dedicated, verified app-private directory under the held process lease.
    /// Unknown entries are never removed or treated as proof of a fresh installation.
    private static func requireEmptyRoot(_ directory: Int32) throws {
        let fd = openat(directory, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw Failure.notFresh }
        guard let stream = fdopendir(fd) else { close(fd); throw Failure.notFresh }
        defer { closedir(stream) }
        var count = 0
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                if errno != 0 { throw Failure.notFresh }
                return
            }
            count += 1
            guard count <= 256 else { throw Failure.notFresh }
            let length = Int(entry.pointee.d_namlen)
            guard length <= 1023 else { throw Failure.notFresh }
            let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in
                pointer.withMemoryRebound(to: CChar.self, capacity: length + 1) { String(cString: $0) }
            }
            guard WireGuards.same(name, ".") || WireGuards.same(name, "..") ||
                    WireGuards.same(name, ".image-lock") else { throw Failure.notFresh }
        }
    }
}

/// The Keychain copy is outside the journal's app-data directory. A mismatch stops recovery;
/// it never chooses a revision or claims protection across loss of both installation states.
final class ImageJournalRevision {
    private let keys: ImageInstallationKeyStore
    private var record: ImageInstallationKeyStore.Record

    fileprivate init(keys: ImageInstallationKeyStore, record: ImageInstallationKeyStore.Record) {
        self.keys = keys
        self.record = record
    }

    /// Strict check of a settled revision: no advance may be in flight.
    func verify(_ bytes: Data) throws {
        guard record.phase == .ready, record.pendingJournalDigest == nil,
              record.journalDigest == Data(SHA256.hash(data: bytes)),
              try keys.load() == record else { throw ImageInstallationKeyStore.Failure.malformed }
    }

    /// Startup only. A record with a pending digest is an advance interrupted between its
    /// two Keychain phases. The disk revision is accepted only if it is the pending one (the
    /// replace happened; reconcile forward) or the committed one (the replace never happened;
    /// the transition was never exposed). Any other revision, including an older one restored
    /// over the journal, still stops recovery.
    func reconcile(_ bytes: Data) throws {
        guard record.pendingJournalDigest != nil else { return try verify(bytes) }
        guard record.phase == .ready, try keys.load() == record else {
            throw ImageInstallationKeyStore.Failure.malformed
        }
        record = try keys.settle(record, digest: Data(SHA256.hash(data: bytes)))
        try verify(bytes)
    }

    /// First phase, before the disk replace of `next`.
    func prepare(from old: Data, to next: Data) throws {
        try verify(old)
        record = try keys.prepareAdvance(record, next: Data(SHA256.hash(data: next)))
    }

    /// Second phase, after `next` is durable. A failure leaves the pending digest and the
    /// caller retired; no network effect may be exposed by that transition, and the next
    /// startup reconciles it.
    func commit(_ next: Data) throws {
        let digest = Data(SHA256.hash(data: next))
        guard record.pendingJournalDigest == digest else { throw ImageInstallationKeyStore.Failure.malformed }
        record = try keys.settle(record, digest: digest)
    }
}

/// Composes the installation witness, private marker and authenticated journal. This is not
/// a transfer controller: it grants no socket authority and does not choose or validate media.
/// The caller must supply the OS-provided private parent and serialize all access to the lease.
final class ImageInstallationOwner {
    enum Failure: Error, Equatable { case protectionUnavailable, recoveryRequired }

    let journal: ImageRecoveryJournal
    let snapshots: ImageSnapshotOwner
    private let secret: Data

    private init(secret: Data, journal: ImageRecoveryJournal, snapshots: ImageSnapshotOwner) {
        self.secret = secret
        self.journal = journal
        self.snapshots = snapshots
    }

    static func open(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore) throws -> ImageInstallationOwner {
        guard keys.holds(lease) else { throw Failure.recoveryRequired }
        let claim = try lease.claimOwner()
        return try lease.withVerifiedDirectory { directory in
            #if os(iOS)
            do { try ImageFileProtection.prepareRoot(lease: lease) }
            catch { throw Failure.protectionUnavailable }
            #endif
            var key = try keys.load() ?? keys.beginPending()
            if key.phase == .pending {
                try inventory(directory: directory, expected: nil, pending: true)
                if try exists(directory, name: markerName) {
                    try verifyMarker(lease: lease, directory: directory, installation: key.installation)
                } else {
                    try createMarker(lease: lease, directory: directory, installation: key.installation)
                }
            } else {
                try verifyMarker(lease: lease, directory: directory, installation: key.installation)
            }
            let disk = ImageJournalDisk(lease: lease, secret: key.secret)
            if try !exists(directory, name: journalName) {
                guard key.phase == .pending else { throw Failure.recoveryRequired }
                try disk.initializeIfProvenFresh(ImageRecoveryLedger().encodeJournal(secret: key.secret))
            }
            let bytes = try disk.load()
            let restored = try ImageRecoveryLedger.restoreJournal(bytes, secret: key.secret)
            if key.phase == .pending {
                guard restored.ledger.records.isEmpty, restored.ledger.localSnapshotID == nil,
                      !restored.ledger.hasAggregateUnconfirmedCleanup, !restored.needsRewrite else {
                    throw Failure.recoveryRequired
                }
                try inventory(directory: directory, expected: nil, pending: true)
                try verifyMarker(lease: lease, directory: directory, installation: key.installation)
                key = try keys.promotePending(key, journal: bytes)
            } else {
                let expected = restored.ledger.localSnapshotID.flatMap { id in
                    restored.ledger.records.first { $0.id == id }
                }
                try inventory(directory: directory, expected: expected, pending: false)
            }
            guard key.phase == .ready else { throw Failure.recoveryRequired }
            let witness = ImageJournalRevision(keys: keys, record: key)
            let journal = try ImageRecoveryJournal(disk: disk, secret: key.secret, claim: claim, witness: witness)
            return ImageInstallationOwner(secret: key.secret,
                                          journal: journal, snapshots: ImageSnapshotOwner(lease: lease, journal: journal))
        }
    }

    /// Computes a privacy-preserving recovery fingerprint without exposing the installation secret.
    func fingerprint(machineKey: Data, sessionID: String, binding: AttachedBinding, imageDigest: Data) throws -> ImageRecoveryFingerprint {
        try ImageRecoveryFingerprint.make(secret: secret, machineKey: machineKey,
                                          sessionID: sessionID, binding: binding, imageDigest: imageDigest)
    }

    /// Checks whether a stored recovery fingerprint belongs to this session scope without exposing the secret.
    func matchesScope(_ fingerprint: ImageRecoveryFingerprint, machineKey: Data, sessionID: String, binding: AttachedBinding) -> Bool {
        fingerprint.matchesScope(secret: secret, machineKey: machineKey, sessionID: sessionID, binding: binding)
    }

    /// Applies an explicit ledger compaction or remote-cancellation receipt while no owner holds
    /// the lease claim, preserving two-phase Keychain witness authentication and iOS protection.
    static func compactNoInsertion(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore,
                                   recordID: UUID, confirmed: Bool) throws {
        try performMaintenance(lease: lease, keys: keys) { try $0.compactNoInsertion(recordID, confirmed: confirmed) }
    }

    static func confirmRemoteCancellation(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore,
                                          recordID: UUID) throws {
        try performMaintenance(lease: lease, keys: keys) { try $0.confirmRemoteCancellation(recordID) }
    }

    static func compactConfirmedInsertion(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore,
                                          recordID: UUID, confirmed: Bool) throws {
        try performMaintenance(lease: lease, keys: keys) { try $0.compactConfirmedInsertion(recordID, confirmed: confirmed) }
    }

    private static func performMaintenance(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore,
                                           _ mutate: (inout ImageRecoveryLedger) throws -> Void) throws {
        guard keys.holds(lease) else { throw Failure.recoveryRequired }
        let claim = try lease.claimOwner()
        defer { _ = claim }
        try lease.withVerifiedDirectory { directory in
            guard let key = try keys.load(), key.phase == .ready else { throw Failure.recoveryRequired }
            try verifyMarker(lease: lease, directory: directory, installation: key.installation)
            let disk = ImageJournalDisk(lease: lease, secret: key.secret)
            let witness = ImageJournalRevision(keys: keys, record: key)
            let current = try disk.load()
            try witness.reconcile(current)
            var candidate = try ImageRecoveryLedger.restoreJournal(current, secret: key.secret).ledger
            try mutate(&candidate)
            let next = try candidate.encodeJournal(secret: key.secret)
            try witness.prepare(from: current, to: next)
            try disk.replace(expected: current, with: next)
            try witness.commit(next)
        }
    }

    private static let markerName = ".image-installation"
    private static let journalName = ".image-journal"

    private static func marker(_ installation: String) -> Data {
        Data("remi-image-installation-v1:\(installation)\n".utf8)
    }

    private static func exists(_ directory: Int32, name: String) throws -> Bool {
        var entry = stat()
        if fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) == 0 { return true }
        guard errno == ENOENT else { throw Failure.recoveryRequired }
        return false
    }

    private static func createMarker(lease: ImageDirectoryLease, directory: Int32, installation: String) throws {
        let fd = openat(directory, markerName, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw Failure.recoveryRequired }
        defer { close(fd) }
        #if os(iOS)
        do { try ImageFileProtection.apply(lease: lease, directory: directory, name: markerName, descriptor: fd) }
        catch {
            _ = unlinkat(directory, markerName, 0)
            _ = fsync(directory)
            throw Failure.protectionUnavailable
        }
        #endif
        let bytes = marker(installation)
        try bytes.withUnsafeBytes { buffer in
            guard let base = buffer.baseAddress else { throw Failure.recoveryRequired }
            var offset = 0
            while offset < buffer.count {
                let written = Darwin.write(fd, base.advanced(by: offset), buffer.count - offset)
                if written < 0, errno == EINTR { continue }
                guard written > 0 else { throw Failure.recoveryRequired }
                offset += written
            }
        }
        var info = stat()
        guard fsync(fd) == 0, fstat(fd, &info) == 0, validFile(info), info.st_size == bytes.count,
              sameEntry(directory, name: markerName, info: info), fsync(directory) == 0 else {
            throw Failure.recoveryRequired
        }
        #if os(iOS)
        do { try ImageFileProtection.verify(lease: lease, directory: directory, name: markerName, descriptor: fd) }
        catch { throw Failure.protectionUnavailable }
        #endif
    }

    private static func verifyMarker(lease: ImageDirectoryLease, directory: Int32, installation: String) throws {
        let fd = openat(directory, markerName, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw Failure.recoveryRequired }
        defer { close(fd) }
        #if os(iOS)
        do { try ImageFileProtection.verify(lease: lease, directory: directory, name: markerName, descriptor: fd) }
        catch { throw Failure.protectionUnavailable }
        #endif
        let expected = marker(installation)
        var info = stat()
        guard fstat(fd, &info) == 0, validFile(info), info.st_size == expected.count,
              sameEntry(directory, name: markerName, info: info) else { throw Failure.recoveryRequired }
        var result = [UInt8](repeating: 0, count: expected.count)
        var offset = 0
        while offset < result.count {
            let count = result.withUnsafeMutableBytes { buffer in
                guard let base = buffer.baseAddress else { return -1 }
                return Darwin.read(fd, base.advanced(by: offset), buffer.count - offset)
            }
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { throw Failure.recoveryRequired }
            offset += count
        }
        guard Data(result) == expected, sameEntry(directory, name: markerName, info: info) else {
            throw Failure.recoveryRequired
        }
    }

    private static func validFile(_ value: stat) -> Bool {
        (value.st_mode & S_IFMT) == S_IFREG && value.st_uid == geteuid() && value.st_nlink == 1 &&
            (value.st_mode & 0o7777) == 0o600
    }

    private static func sameEntry(_ directory: Int32, name: String, info: stat) -> Bool {
        var entry = stat()
        guard fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) == 0, validFile(entry) else { return false }
        return entry.st_dev == info.st_dev && entry.st_ino == info.st_ino && entry.st_size == info.st_size
    }

    /// Preserve every unknown entry. A registered snapshot is adopted only by exact inode;
    /// an absent expected file is recoverable only if deletion intent was already durable.
    private static func inventory(directory: Int32, expected: ImageRecoveryLedger.Record?, pending: Bool) throws {
        let fd = openat(directory, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw Failure.recoveryRequired }
        guard let stream = fdopendir(fd) else { close(fd); throw Failure.recoveryRequired }
        defer { closedir(stream) }
        let snapshotName = expected.map { "image-\($0.id.uuidString.lowercased())" }
        var seenSnapshot = false
        var scanned = 0
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                if errno != 0 { throw Failure.recoveryRequired }
                break
            }
            scanned += 1
            guard scanned <= 256 else { throw Failure.recoveryRequired }
            let count = Int(entry.pointee.d_namlen)
            guard count <= 1023 else { throw Failure.recoveryRequired }
            let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in
                pointer.withMemoryRebound(to: CChar.self, capacity: count + 1) { String(cString: $0) }
            }
            if [".", "..", ".image-lock", markerName, journalName].contains(where: { WireGuards.same(name, $0) }) { continue }
            guard !pending, let expected, let snapshotName, WireGuards.same(name, snapshotName),
                  let identity = expected.snapshotIdentity else { throw Failure.recoveryRequired }
            var info = stat()
            guard fstatat(directory, name, &info, AT_SYMLINK_NOFOLLOW) == 0, validFile(info),
                  UInt64(UInt32(bitPattern: info.st_dev)) == identity.device, UInt64(info.st_ino) == identity.inode else {
                throw Failure.recoveryRequired
            }
            seenSnapshot = true
        }
        if let expected, expected.snapshotIdentity != nil, !seenSnapshot, !expected.cleanupRequested {
            throw Failure.recoveryRequired
        }
    }
}
