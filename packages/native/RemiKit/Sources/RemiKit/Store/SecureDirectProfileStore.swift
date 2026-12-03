import CryptoKit
import Darwin
import Foundation

/// The identity of one separately saved secure profile (#1641, J1). `id` is stable for the
/// profile's life; Forget followed by a new entry for the same address is a new `id` and a
/// new `incarnation`, so nothing admitted under the earlier profile can match the new one.
public struct SecureDirectProfileIdentity: Sendable, Hashable, Codable {
    public let id: UUID
    public let incarnation: UInt64

    public init(id: UUID, incarnation: UInt64) {
        self.id = id
        self.incarnation = incarnation
    }
}

/// One saved secure direct profile. It holds no private key, token or pairing secret: the
/// machine key is the public key authenticated by a signed Hello, and the device key stays in
/// the Keychain.
public struct SecureDirectProfileRecord: Sendable, Equatable, Codable {
    public let identity: SecureDirectProfileIdentity
    public let host: String
    public let port: Int
    public var displayName: String?
    public var connectionPreference: MachineConnectionPreference
    /// Base64 of the 32-byte machine key, present only after an authenticated Hello.
    public var machinePublicKey: String?

    public init(identity: SecureDirectProfileIdentity, host: String, port: Int, displayName: String? = nil,
                connectionPreference: MachineConnectionPreference = .automatic, machinePublicKey: String? = nil) {
        self.identity = identity
        self.host = host
        self.port = port
        self.displayName = displayName
        self.connectionPreference = connectionPreference
        self.machinePublicKey = machinePublicKey
    }

    /// The route this record dials, carrying its saved full key when one exists.
    public var endpoint: MachineEndpoint {
        MachineEndpoint.secureDirect(host: host, port: port, expectedPublicKey: machinePublicKey)
    }
}

/// The committed content of the secure profile file.
public struct SecureDirectProfileSnapshot: Sendable, Equatable {
    /// Increases by one on every committed save; a save based on an older revision is refused.
    public let revision: UInt64
    /// The highest incarnation ever issued in this file. A new profile always gets a larger one.
    public let incarnationFloor: UInt64
    public let profiles: [SecureDirectProfileRecord]
    /// True when a load removed the leftovers of a save that never committed.
    public let recoveredInterruptedWrite: Bool

    public init(revision: UInt64, incarnationFloor: UInt64, profiles: [SecureDirectProfileRecord],
                recoveredInterruptedWrite: Bool = false) {
        self.revision = revision
        self.incarnationFloor = incarnationFloor
        self.profiles = profiles
        self.recoveredInterruptedWrite = recoveredInterruptedWrite
    }

    public static let empty = SecureDirectProfileSnapshot(revision: 0, incarnationFloor: 0, profiles: [])
}

/// Host text a secure profile may dial. Only an IPv4 or IPv6 literal (no zone) or a DNS name
/// is accepted, so the URL and the certificate hostname check see exactly what was entered.
public enum SecureDirectHost {
    /// The host as it appears in a `wss://` URL, or nil when it is not acceptable.
    public static func urlHost(_ host: String) -> String? {
        // An unspecified address (0.0.0.0, 0/8, ::) reaches this device, not a machine.
        guard !isUnspecified(host) else { return nil }
        var ipv4 = in_addr(), ipv6 = in6_addr()
        if inet_pton(AF_INET, host, &ipv4) == 1 { return host }
        if !host.contains("%"), inet_pton(AF_INET6, host, &ipv6) == 1 { return "[\(host)]" }
        return isDNSName(host) ? host : nil
    }

    /// 0.0.0.0/8, its IPv4-mapped form, and the IPv6 unspecified address `::`.
    public static func isUnspecified(_ host: String) -> Bool {
        var ipv4 = in_addr(), ipv6 = in6_addr()
        if inet_pton(AF_INET, host, &ipv4) == 1 { return withUnsafeBytes(of: ipv4) { $0[0] == 0 } }
        guard inet_pton(AF_INET6, host, &ipv6) == 1 else { return false }
        let bytes = withUnsafeBytes(of: ipv6) { Data($0) }
        if bytes == Data(repeating: 0, count: 16) { return true }
        return bytes.prefix(12) == Data(repeating: 0, count: 10) + Data([255, 255]) && bytes[12] == 0
    }

    public static func isAcceptable(_ host: String) -> Bool { urlHost(host) != nil }

    /// A loopback address reaches a same-host listener, such as the daemon's private plaintext
    /// control companion or a local tunnel. It never qualifies as a secure direct route.
    public static func isLoopback(_ host: String) -> Bool {
        if isUnspecified(host) { return true }
        let name = host.lowercased()
        if name == "localhost" || name.hasSuffix(".localhost") { return true }
        var ipv4 = in_addr(), ipv6 = in6_addr()
        if inet_pton(AF_INET, name, &ipv4) == 1 {
            return withUnsafeBytes(of: ipv4) { $0[0] == 127 }
        }
        if inet_pton(AF_INET6, name, &ipv6) == 1 {
            let bytes = withUnsafeBytes(of: ipv6) { Data($0) }
            if bytes == Data(repeating: 0, count: 15) + Data([1]) { return true }
            return bytes.prefix(12) == Data(repeating: 0, count: 10) + Data([255, 255]) && bytes[12] == 127
        }
        return false
    }

    private static func isDNSName(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= 253 else { return false }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        // A purely numeric name is a malformed address, not a DNS name.
        guard labels.contains(where: { $0.contains(where: \.isLetter) }) else { return false }
        return labels.allSatisfy { label in
            guard (1...63).contains(label.utf8.count), label.first != "-", label.last != "-" else { return false }
            return label.unicodeScalars.allSatisfy {
                ("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0) || $0 == "-"
            }
        }
    }
}

/// The authoritative store for secure direct profiles (#1641, J1): a versioned file in the
/// app container that the legacy `UserDefaults` writer never opens. Saves are atomic (write a
/// private temporary file, flush it, rename it over the old file, flush the directory) and
/// compare-and-swap on `revision`, so a stale writer cannot replace a newer state. A load that
/// finds a torn, foreign, duplicate or conflicting record fails closed: nothing is dialed and
/// nothing is rewritten until the person resolves it.
public struct SecureDirectProfileStore: Sendable {
    public enum Failure: Error, Sendable, Equatable {
        case unavailable
        case insecurePermissions
        case corrupt
        case unsupportedVersion
        case conflictingIdentity
        case staleRevision
    }

    static let format = "remi.secure-direct-profiles"
    static let version = 1
    static let fileName = "secure-direct-profiles.json"
    static let notReconciledMessage = "Saved secure connections have not been read. Secure machines cannot be added until they are."
    static let duplicateMessage = "This machine is already saved as another secure connection. Remove one of them."
    static let unsignedMessage = "The secure machine answered without signed authentication. Remi did not use this connection."
    /// A saved secure entry whose address is this device (#1641): never dialed and never retried.
    static let loopbackMessage = "A secure connection needs the name on the machine's certificate, such as its Tailscale name. This address is this device, so Remi does not connect to it. Remove this entry and add the machine by that name."
    static let unreachableMessage = "Remi could not reach this machine's secure address and keeps retrying it. Check that the machine is running with TLS. Remi does not fall back to an unencrypted route."

    static func collisionMessage(_ name: String) -> String {
        "Another Remi process saved a secure connection for the same address or machine as \u{201C}\(name)\u{201D}. Neither is connected. Remove \u{201C}\(name)\u{201D} to use the saved one."
    }

    static func keyConflictMessage(_ name: String) -> String {
        "Another Remi process saved a different machine key for \u{201C}\(name)\u{201D}. It is not connected and nothing is saved until you Remove it and add the machine again."
    }

    static func duplicateAddressMessage(_ name: String) -> String {
        "This address is already saved as the secure connection \u{201C}\(name)\u{201D}. Use Retry connection on it, or Remove it before adding it again."
    }

    /// Plain words for a failed save. Entries already read keep connecting; only the change
    /// is not on disk yet. Never includes file content.
    public static func saveMessage(for error: any Error) -> String {
        if case .staleRevision? = error as? Failure {
            return "Secure connections were changed by another Remi process. Remi reads them again when the app becomes active, then saves your changes."
        }
        return "A change to secure connections could not be saved yet. Remi retries when the app becomes active; until it succeeds, a removed entry could come back after a restart."
    }

    static let recoveryHint = "Choose Remove saved secure connections to move the file aside, unchanged, and add those machines again."

    /// Plain words for a failed load. Nothing from the file is connected. Never includes file content.
    public static func message(for error: any Error) -> String {
        switch error as? Failure {
        case .insecurePermissions: "Saved secure connections have unsafe file permissions, so none of them are connected. " + recoveryHint
        case .corrupt, .unsupportedVersion: "Saved secure connections could not be read, so none of them are connected and the file is not overwritten. " + recoveryHint
        case .conflictingIdentity: "Saved secure connections contain a duplicate machine or address, so none of them are connected. " + recoveryHint
        case .staleRevision: "Saved secure connections were changed elsewhere. Reopen Remi before changing them."
        case .unavailable, nil: "Saved secure connections are unavailable right now. Try again after unlocking the device."
        }
    }

    public let directory: URL
    #if DEBUG
    /// Owned tests stop a save after the private temporary file is flushed and before the rename.
    var ownedInterruptBeforeRename = false
    struct OwnedInterruption: Error {}
    #endif

    public init(directory: URL) {
        self.directory = directory
    }

    /// The app container's store. Not shared with any extension or app group.
    public static var shared: SecureDirectProfileStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return SecureDirectProfileStore(directory: base.appendingPathComponent("RemiSecureDirect", isDirectory: true))
    }

    var fileURL: URL { directory.appendingPathComponent(Self.fileName) }

    /// Reads and validates the committed file. A missing file is the empty store.
    public func load() throws -> SecureDirectProfileSnapshot {
        try withDirectoryLock { try loadLocked() }
    }

    /// Whether a load failure is about the file itself, which only the person can resolve.
    /// `unavailable` (for example before first unlock) is retried instead.
    public static func needsPersonToResolve(_ error: any Error) -> Bool {
        switch error as? Failure {
        case .corrupt, .unsupportedVersion, .conflictingIdentity, .insecurePermissions: true
        default: false
        }
    }

    /// The explicit recovery for an unreadable store (#1641): moves the file, or a directory with
    /// unsafe ownership or permissions, aside under a dated name and returns where it went. The
    /// content is kept unchanged for inspection and nothing is rewritten. A store that loads
    /// cleanly is refused, so this never discards readable profiles.
    @discardableResult
    public func setAsideUnreadable(now: Date = Date()) throws -> URL {
        let stamp = Self.stamp(now)
        var status = stat()
        if lstat(directory.path, &status) == 0,
           (status.st_mode & S_IFMT) != S_IFDIR || status.st_uid != getuid() || status.st_mode & 0o077 != 0 {
            let aside = directory.deletingLastPathComponent()
                .appendingPathComponent("\(directory.lastPathComponent).unreadable-\(stamp)")
            guard rename(directory.path, aside.path) == 0 else { throw Failure.unavailable }
            return aside
        }
        return try withDirectoryLock {
            do {
                _ = try loadLocked()
                throw Failure.unavailable
            } catch let failure as Failure where Self.needsPersonToResolve(failure) {
                let aside = directory.appendingPathComponent("\(Self.fileName).unreadable-\(stamp)")
                guard rename(fileURL.path, aside.path) == 0 else { throw Failure.unavailable }
                let directoryDescriptor = open(directory.path, O_RDONLY | O_CLOEXEC)
                if directoryDescriptor >= 0 { fsync(directoryDescriptor); close(directoryDescriptor) }
                return aside
            }
        }
    }

    private static func stamp(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        return "\(formatter.string(from: date))-\(UUID().uuidString.prefix(8).lowercased())"
    }

    /// Commits `profiles` when the file is still at `expectedRevision`, returning the new state.
    @discardableResult
    public func save(_ profiles: [SecureDirectProfileRecord], incarnationFloor: UInt64,
                     expectedRevision: UInt64) throws -> SecureDirectProfileSnapshot {
        try withDirectoryLock {
            let current = try loadLocked()
            guard current.revision == expectedRevision else { throw Failure.staleRevision }
            let floor = max(incarnationFloor, current.incarnationFloor)
            let next = SecureDirectProfileSnapshot(revision: current.revision + 1, incarnationFloor: floor, profiles: profiles)
            try Self.validate(next)
            try write(Self.encode(next))
            return next
        }
    }

    // MARK: - File format

    private static let topKeys: Set<String> = ["format", "version", "revision", "incarnationFloor", "profiles", "digest"]
    private static let recordKeys: Set<String> = ["id", "incarnation", "host", "port", "displayName", "connectionPreference", "machinePublicKey"]

    static func body(_ snapshot: SecureDirectProfileSnapshot) -> [String: Any] {
        let records: [[String: Any]] = snapshot.profiles.map { record in
            var value: [String: Any] = [
                "id": record.identity.id.uuidString.lowercased(),
                "incarnation": record.identity.incarnation,
                "host": record.host,
                "port": record.port,
                "connectionPreference": record.connectionPreference.rawValue,
            ]
            if let name = record.displayName { value["displayName"] = name }
            if let key = record.machinePublicKey { value["machinePublicKey"] = key }
            return value
        }
        return ["format": format, "version": version, "revision": snapshot.revision,
                "incarnationFloor": snapshot.incarnationFloor, "profiles": records]
    }

    static func digest(of body: [String: Any]) throws -> String {
        let canonical = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes])
        return SHA256.hash(data: canonical).map { String(format: "%02x", $0) }.joined()
    }

    static func encode(_ snapshot: SecureDirectProfileSnapshot) throws -> Data {
        var value = body(snapshot)
        value["digest"] = try digest(of: value)
        return try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
    }

    static func decode(_ data: Data) throws -> SecureDirectProfileSnapshot {
        guard let object = try? JSONSerialization.jsonObject(with: data), let top = object as? [String: Any],
              Set(top.keys) == topKeys, top["format"] as? String == format else { throw Failure.corrupt }
        guard let version = top["version"] as? Int, version == Self.version else { throw Failure.unsupportedVersion }
        guard let stored = top["digest"] as? String else { throw Failure.corrupt }
        var unsigned = top
        unsigned["digest"] = nil
        guard try digest(of: unsigned) == stored,
              let revision = unsignedInteger(top["revision"]), let floor = unsignedInteger(top["incarnationFloor"]),
              let records = top["profiles"] as? [[String: Any]] else { throw Failure.corrupt }
        let profiles = try records.map { record -> SecureDirectProfileRecord in
            guard Set(record.keys).isSubset(of: recordKeys),
                  let idText = record["id"] as? String, let id = UUID(uuidString: idText), idText == id.uuidString.lowercased(),
                  let incarnation = unsignedInteger(record["incarnation"]), incarnation > 0,
                  let host = record["host"] as? String, let port = record["port"] as? Int,
                  let preferenceText = record["connectionPreference"] as? String,
                  let preference = MachineConnectionPreference(rawValue: preferenceText) else { throw Failure.corrupt }
            let name = record["displayName"]
            let key = record["machinePublicKey"]
            guard name == nil || name is String, key == nil || key is String else { throw Failure.corrupt }
            return SecureDirectProfileRecord(identity: .init(id: id, incarnation: incarnation), host: host, port: port,
                displayName: name as? String, connectionPreference: preference, machinePublicKey: key as? String)
        }
        let snapshot = SecureDirectProfileSnapshot(revision: revision, incarnationFloor: floor, profiles: profiles)
        try validate(snapshot)
        return snapshot
    }

    private static func unsignedInteger(_ value: Any?) -> UInt64? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let exact = UInt64(exactly: number.doubleValue), exact <= UInt64(1) << 53 else { return nil }
        return exact
    }

    /// Every record must be dialable as a secure route and distinct in id, address and machine key.
    static func validate(_ snapshot: SecureDirectProfileSnapshot) throws {
        var ids = Set<UUID>(), addresses = Set<String>(), keys = Set<Data>()
        for record in snapshot.profiles {
            guard SecureDirectHost.isAcceptable(record.host), (1...65535).contains(record.port),
                  record.identity.incarnation > 0, record.identity.incarnation <= snapshot.incarnationFloor
            else { throw Failure.corrupt }
            if let name = record.displayName, name.isEmpty || name.utf8.count > 256 { throw Failure.corrupt }
            guard ids.insert(record.identity.id).inserted,
                  addresses.insert(record.endpoint.pairingAddressIdentity).inserted else { throw Failure.conflictingIdentity }
            if let encoded = record.machinePublicKey {
                guard let key = Data(base64Encoded: encoded), key.count == 32, key.base64EncodedString() == encoded,
                      !ClientIdentity.isSmallOrderPublicKey(key) else { throw Failure.corrupt }
                guard keys.insert(key).inserted else { throw Failure.conflictingIdentity }
            }
        }
    }

    // MARK: - Files

    private func prepareDirectory() throws {
        var status = stat()
        if lstat(directory.path, &status) != 0 {
            guard errno == ENOENT else { throw Failure.unavailable }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700])
            guard lstat(directory.path, &status) == 0 else { throw Failure.unavailable }
        }
        guard (status.st_mode & S_IFMT) == S_IFDIR else { throw Failure.insecurePermissions }
        guard status.st_uid == getuid(), status.st_mode & 0o077 == 0 else { throw Failure.insecurePermissions }
    }

    private func withDirectoryLock<T>(_ body: () throws -> T) throws -> T {
        try prepareDirectory()
        let lockPath = directory.appendingPathComponent(".lock").path
        let descriptor = open(lockPath, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw Failure.unavailable }
        defer { close(descriptor) }
        guard flock(descriptor, LOCK_EX) == 0 else { throw Failure.unavailable }
        defer { flock(descriptor, LOCK_UN) }
        return try body()
    }

    private func loadLocked() throws -> SecureDirectProfileSnapshot {
        let recovered = try removeUncommittedWrites()
        let path = fileURL.path
        let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard descriptor >= 0 else {
            if errno == ENOENT { return SecureDirectProfileSnapshot(revision: 0, incarnationFloor: 0, profiles: [],
                recoveredInterruptedWrite: recovered) }
            throw errno == ELOOP ? Failure.insecurePermissions : Failure.unavailable
        }
        defer { close(descriptor) }
        var status = stat()
        guard fstat(descriptor, &status) == 0 else { throw Failure.unavailable }
        guard (status.st_mode & S_IFMT) == S_IFREG, status.st_uid == getuid(), status.st_mode & 0o077 == 0 else {
            throw Failure.insecurePermissions
        }
        guard status.st_size <= 1_048_576 else { throw Failure.corrupt }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false)
        let data = (try? handle.readToEnd()) ?? Data()
        let snapshot = try Self.decode(data)
        return SecureDirectProfileSnapshot(revision: snapshot.revision, incarnationFloor: snapshot.incarnationFloor,
            profiles: snapshot.profiles, recoveredInterruptedWrite: recovered)
    }

    /// A temporary file is never authoritative: the rename that would publish it never ran.
    private func removeUncommittedWrites() throws -> Bool {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        var removed = false
        for name in names where name.hasPrefix(Self.fileName + ".") && name.hasSuffix(".tmp") {
            guard unlink(directory.appendingPathComponent(name).path) == 0 || errno == ENOENT else { throw Failure.unavailable }
            removed = true
        }
        return removed
    }

    private func write(_ data: Data) throws {
        let temporary = directory.appendingPathComponent("\(Self.fileName).\(UUID().uuidString.lowercased()).tmp")
        let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw Failure.unavailable }
        var committed = false
        defer { if !committed { unlink(temporary.path) } }
        let written = data.withUnsafeBytes { buffer -> Bool in
            var offset = 0
            while offset < buffer.count {
                let count = Darwin.write(descriptor, buffer.baseAddress! + offset, buffer.count - offset)
                if count < 0 { if errno == EINTR { continue }; return false }
                offset += count
            }
            return true
        }
        let flushed = written && fsync(descriptor) == 0
        close(descriptor)
        guard flushed else { throw Failure.unavailable }
        #if os(iOS)
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: temporary.path)
        #endif
        #if DEBUG
        if ownedInterruptBeforeRename { committed = true; throw OwnedInterruption() }
        #endif
        guard rename(temporary.path, fileURL.path) == 0 else { throw Failure.unavailable }
        committed = true
        let directoryDescriptor = open(directory.path, O_RDONLY | O_CLOEXEC)
        if directoryDescriptor >= 0 { fsync(directoryDescriptor); close(directoryDescriptor) }
    }
}
