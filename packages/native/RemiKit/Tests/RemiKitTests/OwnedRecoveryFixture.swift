import Foundation

#if os(macOS)
/// Only these owned helpers inherit PATH. Homes, configuration and agent
/// executables are isolated. Entries keep their own runtime guards; delivery controls can
/// explicitly select a local Bun executable to exercise both supported runtime pins.
enum OwnedRecoveryFixture {
    static func prepareDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-recovery-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let bin = directory.appendingPathComponent("bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        for name in ["claude", "codex"] {
            try Data("#!/bin/sh\ntrap 'exit 0' INT TERM HUP\nexit 88\n".utf8).write(to: bin.appendingPathComponent(name))
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bin.appendingPathComponent(name).path)
        }
        return directory
    }

    static func launch(
        script: URL,
        arguments: [String] = [],
        environment: [String: String] = [:],
        bunExecutable: String? = nil,
        directory existingDirectory: URL? = nil,
        standardError: FileHandle? = nil,
        removeDirectoryOnStop: Bool = true
    ) async throws -> OwnedFixtureProcess {
        let directory: URL
        if let existingDirectory {
            directory = existingDirectory
        } else {
            directory = try await OwnedBlockingWork.runIO {
                try prepareDirectory()
            }
        }
        let bin = directory.appendingPathComponent("bin")
        let inherited = (ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin")
            .split(separator: ":").filter { $0.hasPrefix("/") }.joined(separator: ":")
        let env = [
            "HOME": directory.path,
            "REMI_HOME": directory.appendingPathComponent("state").path,
            "PATH": bin.path + ":" + inherited,
            "TMPDIR": FileManager.default.temporaryDirectory.path,
        ].merging(environment) { _, explicit in explicit }
        return try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: [bunExecutable ?? "bun", script.path] + arguments,
            currentDirectoryURL: directory,
            environment: env,
            standardError: standardError,
            ownedDirectory: directory,
            removeDirectoryOnStop: removeDirectoryOnStop
        )
    }
}
#endif
