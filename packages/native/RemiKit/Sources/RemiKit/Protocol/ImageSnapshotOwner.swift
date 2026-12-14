import Darwin
import Foundation

/// A narrow snapshot-creation step. The caller must hold the one installation lease, open
/// the selected file without following links while provider access is valid, and later verify
/// media and perform descriptor-confined cleanup. This does not authorize a network effect.
/// On iOS, complete file protection and backup exclusion are applied and verified before any
/// snapshot bytes are written; exclusion is advisory for app-managed copies only.
final class ImageSnapshotOwner {
    enum Failure: Error, Equatable { case unavailable, unsupportedProtection, invalidReservation, sourceChanged }

    private let lease: ImageDirectoryLease
    private let journal: ImageRecoveryJournal

    init(lease: ImageDirectoryLease, journal: ImageRecoveryJournal) {
        self.lease = lease
        self.journal = journal
    }

    /// Consume a person-selected file while its security scope is active. The source descriptor
    /// is opened once without following a final symlink; no provider URL is reopened for upload.
    /// A false scope result may also mean the URL needed no scope, so actual access is determined
    /// by opening the file. This is not media validation; the caller must validate the owned copy
    /// before any send. The size/mtime check detects ordinary source changes but does not prove
    /// immutability against a same-authority writer that restores metadata. Invoke it off the UI
    /// executor after route admission.
    func captureSelectedFile(id: UUID, url: URL, cancelled: () -> Bool = { false }) throws -> ImageSnapshotCopy.Result {
        let host = url.host ?? ""
        let path = url.path
        guard url.isFileURL, (host.isEmpty || WireGuards.same(host, "localhost")),
              !path.isEmpty, path.utf8.count <= 4096, !path.utf8.contains(0) else { throw Failure.unavailable }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let source = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard source >= 0 else { throw Failure.unavailable }
        defer { close(source) }
        var info = stat()
        guard fstat(source, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_size > 0, info.st_size <= ImageStagingLimits.imageBytes else { throw Failure.unavailable }
        return try captureVerified(id: id, write: { destination in
            try ImageSnapshotCopy.capture(source: source, destination: destination, cancelled: cancelled)
        }) {
            var after = stat()
            guard fstat(source, &after) == 0, (after.st_mode & S_IFMT) == S_IFREG,
                  after.st_dev == info.st_dev, after.st_ino == info.st_ino, after.st_size == info.st_size,
                  after.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec,
                  after.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec else { throw Failure.sourceChanged }
        }
    }

    func capture(id: UUID, source: Int32, cancelled: () -> Bool = { false }) throws -> ImageSnapshotCopy.Result {
        try captureVerified(id: id, write: { destination in
            try ImageSnapshotCopy.capture(source: source, destination: destination, cancelled: cancelled)
        }, verifyAfterCopy: {})
    }

    func capture(id: UUID, data: Data, cancelled: () -> Bool = { false }) throws -> ImageSnapshotCopy.Result {
        try captureVerified(id: id, write: { destination in
            try ImageSnapshotCopy.capture(data: data, destination: destination, cancelled: cancelled)
        }, verifyAfterCopy: {})
    }

    private func captureVerified(id: UUID, write: (Int32) throws -> ImageSnapshotCopy.Result,
                                 verifyAfterCopy: () throws -> Void) throws -> ImageSnapshotCopy.Result {
        let name = "image-\(id.uuidString.lowercased())"
        return try lease.withVerifiedDirectory { directory in
            guard journal.holds(lease), !journal.retired, journal.snapshot.localSnapshotID == id,
                  let record = journal.snapshot.records.first(where: { $0.id == id }),
                  record.exposure == .copyReserved, record.snapshotIdentity == nil, !record.cleanupRequested else {
                throw Failure.invalidReservation
            }
            return try journal.withActiveCopy {
                let fd = openat(directory, name, O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
                guard fd >= 0 else { throw Failure.unavailable }
                defer { close(fd) }
                var info = stat()
                var registering = false
                do {
                    guard fstat(fd, &info) == 0, Self.validFile(info), info.st_size == 0,
                          Self.sameEntry(directory: directory, name: name, descriptor: info), fsync(directory) == 0 else {
                        throw Failure.unavailable
                    }
                    #if os(iOS)
                    do { try ImageFileProtection.apply(lease: lease, directory: directory, name: name, descriptor: fd) }
                    catch { throw Failure.unsupportedProtection }
                    #endif
                    let device = UInt64(UInt32(bitPattern: info.st_dev))
                    let inode = UInt64(info.st_ino)
                    guard device > 0, inode > 0 else { throw Failure.unavailable }
                    // Persist the new file identity before the first selected byte is written.
                    registering = true
                    try journal.registerSnapshot(id, device: device, inode: inode)
                } catch {
                    // Before the registration can be on disk, the empty file this call created
                    // is unknown to the journal and would block the next startup; remove it.
                    // Once the journal file may hold the identity, keep it for recovery.
                    if !registering || !journal.lastTransitionReachedDisk {
                        Self.removeUnregisteredEmpty(directory: directory, name: name, descriptor: fd)
                    }
                    throw error
                }
                guard Self.sameEntry(directory: directory, name: name, descriptor: info) else { throw Failure.unavailable }
                let result = try write(fd)
                var after = stat()
                guard fstat(fd, &after) == 0, Self.validFile(after), after.st_size == result.byteCount,
                      after.st_dev == info.st_dev, after.st_ino == info.st_ino,
                      Self.sameEntry(directory: directory, name: name, descriptor: after) else { throw Failure.unavailable }
                #if os(iOS)
                do { try ImageFileProtection.verify(lease: lease, directory: directory, name: name, descriptor: fd) }
                catch { throw Failure.unsupportedProtection }
                #endif
                try verifyAfterCopy()
                return result
            }
        }
    }

    /// Open only the registered private copy. Cleanup stays blocked until the reader closes;
    /// the SHA-256 of returned chunks must match before a complete effect can be sent.
    func openUploadReader(id: UUID, byteCount: Int, digest: Data) throws -> ImageSnapshotReader {
        guard (1...ImageStagingLimits.imageBytes).contains(byteCount), digest.count == 32,
              journal.holds(lease) else { throw Failure.invalidReservation }
        let readClaim = try journal.claimSnapshotRead(id)
        var acquired: Int32 = -1
        do {
            guard let record = journal.snapshot.records.first(where: { $0.id == id }),
                  let identity = record.snapshotIdentity else { throw Failure.invalidReservation }
            let name = "image-\(id.uuidString.lowercased())"
            return try lease.withVerifiedDirectory { directory in
                let fd = openat(directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
                guard fd >= 0 else { throw Failure.unavailable }
                acquired = fd
                let verify: () throws -> Void = { [lease] in
                    try lease.withVerifiedDirectory { current in
                        var info = stat()
                        guard fstat(fd, &info) == 0, Self.validFile(info), info.st_size == byteCount,
                              UInt64(UInt32(bitPattern: info.st_dev)) == identity.device,
                              UInt64(info.st_ino) == identity.inode,
                              Self.sameEntry(directory: current, name: name, descriptor: info) else {
                            throw Failure.unavailable
                        }
                        #if os(iOS)
                        do { try ImageFileProtection.verify(lease: lease, directory: current, name: name, descriptor: fd) }
                        catch { throw Failure.unsupportedProtection }
                        #endif
                    }
                }
                try verify()
                let reader = ImageSnapshotReader(descriptor: fd, byteCount: byteCount, digest: digest,
                                                 claim: readClaim, verifyEntry: verify)
                acquired = -1
                return reader
            }
        } catch {
            if acquired >= 0 { close(acquired) }
            readClaim.release()
            throw error
        }
    }

    /// Explicit local abandonment only. This never asserts remote deletion, and leaves an
    /// unknown or substituted entry untouched. The caller must serialize all use of this owner.
    func abandon(id: UUID, confirmed: Bool) throws {
        try lease.withVerifiedDirectory { directory in
            guard journal.holds(lease) else { throw Failure.invalidReservation }
            try journal.requestLocalAbandonment(id, confirmed: confirmed)
            try removeOwnedSnapshot(id: id, directory: directory)
        }
    }

    /// The caller must first validate the staging result on its original authorized socket.
    /// This removes only the local copy; it makes no claim about host retention or deletion.
    func clearAfterStaging(id: UUID) throws {
        try lease.withVerifiedDirectory { directory in
            guard journal.holds(lease) else { throw Failure.invalidReservation }
            try journal.requestStagedLocalCleanup(id)
            try removeOwnedSnapshot(id: id, directory: directory)
        }
    }

    private func removeOwnedSnapshot(id: UUID, directory: Int32) throws {
        let name = "image-\(id.uuidString.lowercased())"
        guard let record = journal.snapshot.records.first(where: { $0.id == id }),
              record.cleanupRequested, record.localSnapshotPresent else { throw Failure.invalidReservation }
        var entry = stat()
        if fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) == 0 {
            guard let identity = record.snapshotIdentity, Self.validFile(entry),
                  UInt64(UInt32(bitPattern: entry.st_dev)) == identity.device,
                  UInt64(entry.st_ino) == identity.inode else { throw Failure.unavailable }
            let fd = openat(directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { throw Failure.unavailable }
            defer { close(fd) }
            var descriptor = stat()
            guard fstat(fd, &descriptor) == 0, Self.validFile(descriptor),
                  descriptor.st_dev == entry.st_dev, descriptor.st_ino == entry.st_ino,
                  Self.sameEntry(directory: directory, name: name, descriptor: descriptor),
                  unlinkat(directory, name, 0) == 0, fsync(directory) == 0 else { throw Failure.unavailable }
            var removed = stat()
            guard fstat(fd, &removed) == 0, removed.st_nlink == 0 else { throw Failure.unavailable }
        } else {
            guard errno == ENOENT, fsync(directory) == 0 else { throw Failure.unavailable }
            if let identity = record.snapshotIdentity {
                guard try !Self.containsOwnedInode(directory: directory, identity: identity) else {
                    throw Failure.unavailable
                }
            }
        }
        var remaining = stat()
        guard fstatat(directory, name, &remaining, AT_SYMLINK_NOFOLLOW) != 0, errno == ENOENT else {
            throw Failure.unavailable
        }
        try lease.verifyIdentity()
        try journal.confirmOwnedSnapshotDeleted(id)
    }

    private static func validFile(_ value: stat) -> Bool {
        (value.st_mode & S_IFMT) == S_IFREG && value.st_uid == geteuid() && value.st_nlink == 1 &&
            (value.st_mode & 0o7777) == 0o600
    }

    /// An absent expected name is not a deletion receipt while the recorded inode still
    /// exists elsewhere in the owned root. Leave it for a separate explicit repair flow.
    private static func containsOwnedInode(directory: Int32, identity: ImageRecoveryLedger.SnapshotIdentity) throws -> Bool {
        let scanFD = openat(directory, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard scanFD >= 0 else { throw Failure.unavailable }
        guard let stream = fdopendir(scanFD) else { close(scanFD); throw Failure.unavailable }
        defer { closedir(stream) }
        var scanned = 0
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                if errno != 0 { throw Failure.unavailable }
                return false
            }
            scanned += 1
            guard scanned <= 256 else { throw Failure.unavailable }
            let count = Int(entry.pointee.d_namlen)
            guard count <= 1023 else { throw Failure.unavailable }
            let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in
                pointer.withMemoryRebound(to: CChar.self, capacity: count + 1) { String(cString: $0) }
            }
            if name == "." || name == ".." { continue }
            var metadata = stat()
            guard fstatat(directory, name, &metadata, AT_SYMLINK_NOFOLLOW) == 0 else { throw Failure.unavailable }
            if UInt64(UInt32(bitPattern: metadata.st_dev)) == identity.device && UInt64(metadata.st_ino) == identity.inode {
                return true
            }
        }
    }

    /// Unlink only the entry this call created: still the descriptor's inode, still empty.
    /// Anything else is left in place for explicit recovery.
    private static func removeUnregisteredEmpty(directory: Int32, name: String, descriptor fd: Int32) {
        var current = stat()
        guard fstat(fd, &current) == 0, validFile(current), current.st_size == 0,
              sameEntry(directory: directory, name: name, descriptor: current),
              unlinkat(directory, name, 0) == 0 else { return }
        _ = fsync(directory)
    }

    private static func sameEntry(directory: Int32, name: String, descriptor: stat) -> Bool {
        var entry = stat()
        guard fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) == 0, validFile(entry) else { return false }
        return descriptor.st_dev == entry.st_dev && descriptor.st_ino == entry.st_ino
    }
}
