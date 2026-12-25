import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
@MainActor
struct ProfileUsageSourceTests {
    @Test func refreshOutcomesFromAnOwnedHub() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-profile-usage-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/profile-usage-fixture.ts")
        let environment = ProcessInfo.processInfo.environment
        let process = try await OwnedFixtureProcess(executablePath: "/usr/bin/env",
            arguments: ["bun", fixture.path], currentDirectoryURL: directory,
            environment: ["HOME": directory.path, "TMPDIR": environment["TMPDIR"] ?? directory.deletingLastPathComponent().path,
                          "PATH": environment["PATH"] ?? "/usr/bin:/bin"],
            ownedDirectory: directory, removeDirectoryOnStop: false)

        func command(_ name: String) async throws -> Int {
            try await process.writeLine(name)
            let reply = try await process.readJSONObject(timeout: .seconds(30))
            return try #require(reply["reads"] as? Int)
        }

        func stop() async -> Int32? {
            await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(20), termTimeout: .seconds(5))
        }

        var stores: [MachineStore] = []
        do {
            let ready = try await process.readJSONObject(timeout: .seconds(90))
            let port = try #require(ready["port"] as? Int)
            try #require(port >= 18_790)
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port)

            func connect(_ label: String) async throws -> MachineStore {
                let identity = ClientIdentity()
                let store = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "test", clientId: label)
                stores.append(store)
                store.start()
                try await wait { store.machines[0].status == .waitingForApproval(fingerprint: identity.fingerprint) }
                _ = try await command("approve \(identity.fingerprint)")
                store.retryApproval(for: store.machines[0].endpoint)
                let id = store.machines[0].id
                try await wait { store.profileUsageRoute(machineID: id) != nil }
                store.requestProfileUsage(machineID: id)
                try await wait { store.profileUsageIsCurrent(machineID: id) }
                return store
            }

            let first = try await connect("owned-usage-first")
            let second = try await connect("owned-usage-second")

            func rows(_ store: MachineStore) -> [ProfileUsageRow] {
                store.lastKnownProfileUsage(machineID: store.machines[0].id)
            }

            func row(_ store: MachineStore, _ profile: String) -> ProfileUsageRow? {
                rows(store).first { $0.id == profile }
            }

            func result(_ store: MachineStore, _ profile: String) -> ProfileUsageOutcome? {
                let state = store.profileUsageRefreshState(machineID: store.machines[0].id, profileID: profile)
                if case .reported(let result) = state.result { return result.known }
                return nil
            }

            func refresh(_ store: MachineStore, _ profile: String) {
                store.refreshProfileUsage(machineID: store.machines[0].id, profileID: profile)
            }

            let original = try #require(row(first, "default")?.windows.first)
            #expect(original.usedPercent == 20)
            let baseline = try await command("new-reading")
            // Both requests are sent before either device learns about the other's refresh.
            refresh(first, "default")
            refresh(second, "default")
            try await wait { result(first, "default") != nil && result(second, "default") != nil }
            let finished = try [first, second].map { try #require(result($0, "default")) }
            #expect(Set(finished.map(\.rawValue)) == ["refreshed", "too_soon"])
            #expect(try await command("reads") == baseline + 1)
            try await wait { [first, second].allSatisfy { row($0, "default")?.windows.first?.usedPercent == 42 } }
            let newReading = try #require(row(first, "default")?.windows.first)
            #expect(newReading.observationDate > original.observationDate)
            let firstID = first.machines[0].id
            #expect(!first.canRefreshProfileUsage(machineID: firstID, profileID: "default", now: .now))

            let absent = try #require(row(first, "absent")?.windows)
            refresh(first, "absent")
            try await wait { result(first, "absent") == .noLiveSession }
            #expect(row(first, "absent")?.windows == absent)
            let claude = try #require(row(first, "work")?.windows)
            refresh(first, "work")
            try await wait { result(first, "work") == .reread }
            #expect(row(first, "work")?.windows == claude)
            let reread = ProfileUsagePresentation(try #require(row(first, "work")), profiles: rows(first),
                refresh: first.profileUsageRefreshState(machineID: firstID, profileID: "work"), now: first.profileUsageHubTime(machineID: firstID, deviceNow: Date()))
            #expect(reread.refreshOutcome == "Showing Claude Code's latest report")
            #expect(try await command("reads") == baseline + 1)

            _ = try await command("hold")
            first.profileUsageUptime = { .now.advanced(by: .seconds(31)) }
            refresh(first, "default")
            #expect(row(first, "default")?.windows.first == newReading)
            try await wait { result(first, "default") == .timeout }
            #expect(try await command("reads") == baseline + 2)
            #expect(row(first, "default")?.windows.first == newReading)
        } catch {
            stores.forEach { $0.stop() }
            _ = await stop()
            throw error
        }
        stores.forEach { $0.stop() }
        #expect(await stop() == 0)
    }

    private func wait(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(35))
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(25)) }
        try #require(condition(), "The owned usage hub did not answer in time")
    }
}
#endif
