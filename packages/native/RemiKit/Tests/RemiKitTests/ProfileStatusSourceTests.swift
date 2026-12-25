import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

#if os(macOS)
/// The app's own requests against a hub from source with a fake `claude` (#1789, ADR 0014): what the
/// daemon accepts and sends is what this app sends and reads.
struct ProfileStatusSourceTests {
    @Test @MainActor func aRealHubAnswersTheAppAndKeepsItsSecrets() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-profile-status-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = ProfileStatusCache(directory: directory.appendingPathComponent("app", isDirectory: true))
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/profile-status-fixture.ts")
        let process = try await OwnedFixtureProcess(executablePath: "/usr/bin/env",
            arguments: ["bun", fixture.path], currentDirectoryURL: directory,
            environment: ["HOME": directory.path, "TMPDIR": directory.path,
                          "PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin"],
            ownedDirectory: directory, removeDirectoryOnStop: false)
        func stop() async -> Int32? {
            await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(20), termTimeout: .seconds(5))
        }
        func text(_ name: String) throws -> String {
            String(decoding: try Data(contentsOf: directory.appendingPathComponent(name)), as: UTF8.self)
        }
        func probes() throws -> Int { try text("probes").split(separator: "\n").count }

        let identity = ClientIdentity()
        var store: MachineStore?
        do {
            let port = try #require(try await process.readJSONObject(timeout: .seconds(90))["port"] as? Int)
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port)
            let running = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "test", clientId: "owned-s1a")
            store = running
            running.restoreProfileStatus(from: cache)
            running.start()
            try await wait { running.machines[0].status == .waitingForApproval(fingerprint: identity.fingerprint) }
            try await process.writeLine("approve \(identity.fingerprint)")
            try #require(try await process.readJSONObject(timeout: .seconds(30))["approved"] as? Bool == true)
            running.retryApproval(for: running.machines[0].endpoint)
            let machineID = running.machines[0].id
            try await wait { running.profileStatusSupport(machineID: machineID).route != nil }
            #expect(try probes() == 0, "Connecting checks nothing")

            // One check, one probe.
            var checks: [ProfileCheckOutcome] = []
            guard case .sent = running.checkProfile(machineID: machineID, profileID: "work", onResult: { checks.append($0) }) else {
                throw CocoaError(.featureUnsupported)
            }
            #expect(running.checkProfile(machineID: machineID, profileID: "work", onResult: { checks.append($0) }) == .alreadyRunning)
            try await wait { !checks.isEmpty }
            guard case .answered(let first) = checks[0] else { throw CocoaError(.coderReadCorrupt) }
            #expect(first.entry.harnesses.map(\.signIn) == [.signedIn])
            #expect(first.entry.harnesses[0].checkedDate != nil)
            #expect(try probes() == 1)

            // The list and a check that comes too soon use the same result.
            var lists: [ProfileStatusOutcome] = []
            _ = running.requestProfileStatus(machineID: machineID) { lists.append($0) }
            try await wait { !lists.isEmpty }
            guard case .answered(let known) = lists[0] else { throw CocoaError(.coderReadCorrupt) }
            #expect(known.profiles.map(\.id) == ["default", "work"])
            #expect(known.profiles.map(\.isDefault) == [false, true])
            _ = running.checkProfile(machineID: machineID, profileID: "work") { checks.append($0) }
            try await wait { checks.count == 2 }
            #expect(checks[1] == .answered(.init(entry: first.entry, isEarlierResult: true)))
            #expect(try probes() == 1)
            _ = running.checkProfile(machineID: machineID, profileID: "nobody") { checks.append($0) }
            try await wait { checks.count == 3 }
            #expect(checks[2] == .refused(.init(.unknownProfile)))

            // The settings: counts, and `<path>` for a path.
            var settings: [ProfileSettingsOutcome] = []
            _ = running.requestProfileSettings(machineID: machineID, profileID: "work") { settings.append($0) }
            try await wait { !settings.isEmpty }
            guard case .answered(let shown) = settings[0] else { throw CocoaError(.coderReadCorrupt) }
            #expect(shown.settings.args == ["--add-dir=<path>"])
            #expect((shown.settings.envCount, shown.settings.folderCount) == (1, 1))
            #expect(shown.settings.rules?.claude == ProfileClaudeRules(
                allow: ["Read(<path>)"], ask: [], deny: ["Bash(rm *)"], hookCounts: ["Stop": 1]))

            // The guides, as this app asks for them.
            func guide(_ request: ProfileGuide) async throws -> ProfileGuideOutcome {
                var outcome: ProfileGuideOutcome?
                _ = running.requestProfileGuide(machineID: machineID, guide: request) { outcome = $0 }
                try await wait { outcome != nil }
                return try #require(outcome)
            }
            func add(_ id: String, _ label: String) -> ProfileGuide {
                .add(id: id, label: label, harnesses: ["claude"], expects: .apiKey)
            }
            guard case .answered(let steps) = try await guide(add("lab", "Lab")) else { throw CocoaError(.coderReadCorrupt) }
            #expect(steps.first?.copyText == "remi profile add 'lab' --label 'Lab' --claude --expects 'api_key'"
                || steps.first?.copyText == "remi profile add lab --label Lab --claude --expects api_key")
            #expect(steps.allSatisfy { $0.copyText != nil })
            #expect(try await guide(add("lab", "someone@example.invalid")) == .refused(.init(.labelEmail)))
            #expect(try await guide(add("work", "Work")) == .refused(.init(.idTaken)))
            #expect(try await guide(.remove(id: "work")) == .refused(.init(.machineDefault)))
            for request in [ProfileGuide.login(id: "work"), .rename(id: "work", label: "Office"), .list] {
                guard case .answered(let steps) = try await guide(request) else { throw CocoaError(.coderReadCorrupt) }
                #expect(steps.count == 1 && steps[0].copyText?.hasPrefix("remi profile ") == true, "\(request)")
            }

            // End-to-end Add guide: request commands through RemiProfileGuideModel, run them in the
            // fixture's own temporary REMI_HOME, press Check now, and verify the new profile is signed in.
            let addGuide = RemiProfileGuideModel(store: running, machineID: machineID, kind: .add)
            addGuide.label = "Lab"
            addGuide.expects = .subscription
            addGuide.submit()
            try await wait {
                if case .steps = addGuide.phase { return true }
                return false
            }
            guard case .steps(let addSteps) = addGuide.phase else { throw CocoaError(.coderReadCorrupt) }
            let commands = addSteps.compactMap(\.copyText)
            #expect(commands.count == addSteps.count && !commands.isEmpty)
            for command in commands {
                try await process.writeLine("run-guide \(command)")
                let reply = try await process.readJSONObject(timeout: .seconds(60))
                #expect(reply["exitCode"] as? Int == 0, "\(command): \(reply["stderr"] ?? "")")
            }
            addGuide.checkNow()
            try await wait {
                if case .ready = addGuide.found { return true }
                return false
            }
            let added = try #require(running.lastKnownProfileStatus(machineID: machineID)?.profiles.first { $0.id == "lab" })
            #expect(added.selectable)
            #expect(added.harnesses.map(\.signIn) == [.signedIn])

            running.stop()
            #expect(running.lastKnownProfileStatus(machineID: machineID)?.profiles.contains { $0.id == "lab" } == true)
        } catch {
            store?.stop()
            _ = await stop()
            throw error
        }
        #expect(await stop() == 0)

        // Every byte the hub sent, and every file the app wrote.
        let received = try text("received")
        for type in ["profile_status_response", "profile_settings_response", "profile_guide_response"] {
            #expect(received.contains(type), "The recording must hold the answers")
        }
        #expect(cache.load().first?.profiles.map(\.id) == ["default", "work", "lab"])
        let saved = String(decoding: try Data(contentsOf: cache.fileURL), as: UTF8.self)
        #expect(try FileManager.default.contentsOfDirectory(atPath: cache.directory.path) == [cache.fileURL.lastPathComponent])
        for (name, contents) in [("received", received), ("saved", saved)] {
            #expect(!contents.uppercased().contains("S1A-MARKER"), "\(name)")
            #expect(!contents.contains(directory.lastPathComponent), "\(name)")
        }
        // The markers were there to be sent.
        #expect(try text("state/config.toml").contains("S1A-MARKER-ENV"))
        #expect(try text("S1A-MARKER-DIR/claude/settings.json").contains("S1A-MARKER-SETTING"))
    }

    @MainActor
    private func wait(_ condition: () throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(60))
        while try !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(25)) }
        try #require(try condition(), "The owned hub did not answer in time")
    }
}
#endif
