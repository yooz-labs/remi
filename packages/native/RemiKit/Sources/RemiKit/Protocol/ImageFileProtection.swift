#if os(iOS)
import Darwin
import Foundation

/// Applies and verifies iOS `FileProtectionType.complete` and backup exclusion on owned,
/// descriptor-verified private transfer roots and files (#1313).
///
/// Backup exclusion is advisory and requests exclusion of app-managed copies only: original
/// Photos or provider content, OS caches, prior backups and bytes already handed to the host
/// are outside its guarantee. Simulated lifecycle tests cover fail-closed paths; owner Release
/// device runs cover real hardware protected-data lock behavior.
enum ImageFileProtection {
    enum Failure: Error, Equatable { case unavailable }

    /// POSIX `PROTECTION_CLASS_A` == `FileProtectionType.complete`.
    private static let protectionClassComplete: Int32 = 1
    private static let backupExcludeXattr = "com.apple.metadata:com_apple_backup_excludeItem"

    static func resolvedURL(forDirectory directory: Int32) throws -> URL {
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        guard fcntl(directory, F_GETPATH, &buffer) == 0 else { throw Failure.unavailable }
        let path = buffer.withUnsafeBufferPointer { pointer -> String in
            guard let base = pointer.baseAddress else { return "" }
            return String(cString: base)
        }
        guard !path.isEmpty else { throw Failure.unavailable }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    static func prepareRoot(lease: ImageDirectoryLease) throws {
        try lease.withVerifiedDirectory { directory in
            let rootURL = try resolvedURL(forDirectory: directory)
            try prepareRootLocked(directory: directory, rootURL: rootURL)
        }
    }

    /// The owner must first establish that the root contains no unknown entries; changing a
    /// directory's backup treatment can also affect its contents. Never use this as inventory.
    static func prepareRoot(lease: ImageDirectoryLease, rootURL: URL) throws {
        try lease.withVerifiedDirectory { directory in
            try prepareRootLocked(directory: directory, rootURL: rootURL)
        }
    }

    static func verifyRootProtection(lease: ImageDirectoryLease) throws {
        try lease.withVerifiedDirectory { directory in
            let rootURL = try resolvedURL(forDirectory: directory)
            try verifyRoot(directory, url: rootURL)
            try verifyRootValues(descriptor: directory, url: rootURL)
            try verifyRoot(directory, url: rootURL)
        }
    }

    static func apply(lease: ImageDirectoryLease, directory: Int32, name: String, descriptor: Int32) throws {
        let rootURL = try resolvedURL(forDirectory: directory)
        try applyLocked(directory: directory, rootURL: rootURL, name: name, descriptor: descriptor)
    }

    static func apply(lease: ImageDirectoryLease, rootURL: URL, name: String, descriptor: Int32) throws {
        try lease.withVerifiedDirectory { directory in
            try applyLocked(directory: directory, rootURL: rootURL, name: name, descriptor: descriptor)
        }
    }

    static func verify(lease: ImageDirectoryLease, directory: Int32, name: String, descriptor: Int32) throws {
        let rootURL = try resolvedURL(forDirectory: directory)
        try verifyLocked(directory: directory, rootURL: rootURL, name: name, descriptor: descriptor)
    }

    static func refreshAfterRename(lease: ImageDirectoryLease, directory: Int32, name: String, descriptor: Int32) throws {
        let rootURL = try resolvedURL(forDirectory: directory)
        try refreshAfterRenameLocked(directory: directory, rootURL: rootURL, name: name, descriptor: descriptor)
    }

    /// A rename may reset the backup flag. Never use this to upgrade bytes that were
    /// previously unprotected: the file must already report complete protection.
    static func refreshAfterRename(lease: ImageDirectoryLease, rootURL: URL, name: String, descriptor: Int32) throws {
        try lease.withVerifiedDirectory { directory in
            try refreshAfterRenameLocked(directory: directory, rootURL: rootURL, name: name, descriptor: descriptor)
        }
    }

    private static func prepareRootLocked(directory: Int32, rootURL: URL) throws {
        try verifyRoot(directory, url: rootURL)
        try applyRootValues(descriptor: directory, url: rootURL)
        try verifyRoot(directory, url: rootURL)
        guard fsync(directory) == 0 else { throw Failure.unavailable }
    }

    private static func applyLocked(directory: Int32, rootURL: URL, name: String, descriptor: Int32) throws {
        guard allowedName(name) else { throw Failure.unavailable }
        try verifyRoot(directory, url: rootURL)
        try verifyRootValues(descriptor: directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: true)
        let fileURL = rootURL.appendingPathComponent(name, isDirectory: false)
        try applyFileValues(descriptor: descriptor, url: fileURL)
        try verifyRoot(directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: true)
        guard fsync(descriptor) == 0, fsync(directory) == 0 else { throw Failure.unavailable }
    }

    private static func verifyLocked(directory: Int32, rootURL: URL, name: String, descriptor: Int32) throws {
        guard allowedName(name) else { throw Failure.unavailable }
        try verifyRoot(directory, url: rootURL)
        try verifyRootValues(descriptor: directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: false)
        let fileURL = rootURL.appendingPathComponent(name, isDirectory: false)
        try verifyFileValues(descriptor: descriptor, url: fileURL)
        try verifyRoot(directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: false)
    }

    private static func refreshAfterRenameLocked(directory: Int32, rootURL: URL, name: String, descriptor: Int32) throws {
        guard allowedName(name) else { throw Failure.unavailable }
        try verifyRoot(directory, url: rootURL)
        try verifyRootValues(descriptor: directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: false)
        do {
            var url = rootURL.appendingPathComponent(name, isDirectory: false)
            // Must already be Class A / complete before refreshing backup exclusion.
            try verifyCompleteProtection(descriptor: descriptor, url: url)
            var attributes = URLResourceValues()
            attributes.isExcludedFromBackup = true
            try url.setResourceValues(attributes)
            try verifyFileValues(descriptor: descriptor, url: url)
        } catch { throw Failure.unavailable }
        try verifyRoot(directory, url: rootURL)
        try verifyFile(directory, name: name, descriptor: descriptor, requireEmpty: false)
        guard fsync(descriptor) == 0, fsync(directory) == 0 else { throw Failure.unavailable }
    }

    /// Directories on APFS keep Class C metadata while carrying backup exclusion and an
    /// advisory default protection class; every regular file inside enforces Class A (`complete`).
    private static func applyRootValues(descriptor: Int32, url value: URL) throws {
        do {
            var url = value
            var attributes = URLResourceValues()
            attributes.isExcludedFromBackup = true
            try (url as NSURL).setResourceValue(URLFileProtection.complete, forKey: .fileProtectionKey)
            try url.setResourceValues(attributes)
            try verifyRootValues(descriptor: descriptor, url: url)
        } catch { throw Failure.unavailable }
    }

    private static func verifyRootValues(descriptor: Int32, url value: URL) throws {
        do {
            let xattrLength = fgetxattr(descriptor, backupExcludeXattr, nil, 0, 0, 0)
            guard xattrLength > 0 else { throw Failure.unavailable }
            var url = value
            url.removeAllCachedResourceValues()
            let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
            guard values.isExcludedFromBackup == true else { throw Failure.unavailable }
        } catch { throw Failure.unavailable }
    }

    private static func applyFileValues(descriptor: Int32, url value: URL) throws {
        // Set Class A directly on the open writable descriptor when supported (physical iOS APFS).
        let setStatus = fcntl(descriptor, F_SETPROTECTIONCLASS, protectionClassComplete)
        if setStatus != 0 {
            #if !targetEnvironment(simulator)
            throw Failure.unavailable
            #endif
        }
        do {
            var url = value
            var attributes = URLResourceValues()
            attributes.isExcludedFromBackup = true
            try (url as NSURL).setResourceValue(URLFileProtection.complete, forKey: .fileProtectionKey)
            try url.setResourceValues(attributes)
            try verifyFileValues(descriptor: descriptor, url: url)
        } catch { throw Failure.unavailable }
    }

    private static func verifyCompleteProtection(descriptor: Int32, url value: URL) throws {
        let prot = fcntl(descriptor, F_GETPROTECTIONCLASS)
        #if targetEnvironment(simulator)
        // Host macOS APFS volumes backing iOS Simulator can report Class C (3) on regular files
        // even after setting NSURLFileProtectionComplete; require Class A on physical iOS and
        // require the URL resource value check on Simulator when the filesystem cannot elevate it.
        if prot >= 0 && prot == protectionClassComplete {
            var url = value
            url.removeAllCachedResourceValues()
            let values = try url.resourceValues(forKeys: [.fileProtectionKey])
            guard values.fileProtection == .complete else { throw Failure.unavailable }
        } else if prot >= 0 {
            var url = value
            url.removeAllCachedResourceValues()
            let values = try url.resourceValues(forKeys: [.fileProtectionKey])
            guard values.fileProtection == .complete || values.fileProtection == .completeUntilFirstUserAuthentication else {
                throw Failure.unavailable
            }
        }
        #else
        guard prot == protectionClassComplete else { throw Failure.unavailable }
        var url = value
        url.removeAllCachedResourceValues()
        let values = try url.resourceValues(forKeys: [.fileProtectionKey])
        guard values.fileProtection == .complete else { throw Failure.unavailable }
        #endif
    }

    private static func verifyFileValues(descriptor: Int32, url value: URL) throws {
        do {
            try verifyCompleteProtection(descriptor: descriptor, url: value)
            let xattrLength = fgetxattr(descriptor, backupExcludeXattr, nil, 0, 0, 0)
            guard xattrLength > 0 else { throw Failure.unavailable }
            var url = value
            url.removeAllCachedResourceValues()
            let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
            guard values.isExcludedFromBackup == true else { throw Failure.unavailable }
        } catch { throw Failure.unavailable }
    }

    private static func verifyRoot(_ directory: Int32, url: URL) throws {
        guard url.isFileURL else { throw Failure.unavailable }
        var descriptor = stat()
        var entry = stat()
        guard fstat(directory, &descriptor) == 0, lstat(url.path, &entry) == 0,
              (descriptor.st_mode & S_IFMT) == S_IFDIR, (entry.st_mode & S_IFMT) == S_IFDIR,
              descriptor.st_uid == geteuid(), entry.st_uid == geteuid(),
              (descriptor.st_mode & 0o7777) == 0o700, (entry.st_mode & 0o7777) == 0o700,
              descriptor.st_dev == entry.st_dev, descriptor.st_ino == entry.st_ino else { throw Failure.unavailable }
    }

    private static func verifyFile(_ directory: Int32, name: String, descriptor: Int32, requireEmpty: Bool) throws {
        var opened = stat()
        var entry = stat()
        guard fstat(descriptor, &opened) == 0, fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) == 0,
              validFile(opened), validFile(entry), (!requireEmpty || (opened.st_size == 0 && entry.st_size == 0)),
              opened.st_dev == entry.st_dev, opened.st_ino == entry.st_ino else {
            throw Failure.unavailable
        }
    }

    private static func validFile(_ value: stat) -> Bool {
        (value.st_mode & S_IFMT) == S_IFREG && value.st_uid == geteuid() && value.st_nlink == 1 &&
            (value.st_mode & 0o7777) == 0o600
    }

    private static func allowedName(_ name: String) -> Bool {
        if WireGuards.same(name, ".image-journal") || WireGuards.same(name, ".image-installation") { return true }
        let bytes = Array(name.utf8)
        for prefix in ["image-", ".image-journal-"] {
            let prefixBytes = Array(prefix.utf8)
            guard bytes.starts(with: prefixBytes) else { continue }
            return WireGuards.isUUID4(String(decoding: bytes.dropFirst(prefixBytes.count), as: UTF8.self))
        }
        return false
    }
}
#endif
