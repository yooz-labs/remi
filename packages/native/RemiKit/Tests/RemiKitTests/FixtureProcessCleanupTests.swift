import Darwin
import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
/// Verifies that every owned Swift fixture process tree (`OwnedFixtureProcess`,
/// `OwnedRecoveryFixture`, `direct-terminal-pane-fixture.ts`, and `delivery-source-fixture.ts`)
/// reaps all child hubs, `--daemon` processes, and fake-agent PTY children on parent death
/// (`stdin` close / `SIGKILL`), `SIGTERM`/`SIGKILL` timeout escalation, task cancellation, and `deinit`.
@Suite(.serialized)
struct FixtureProcessCleanupTests {
    private static func isAlive(_ pid: pid_t) -> Bool {
        guard pid > 1 else { return false }
        if Darwin.kill(pid, 0) == 0 {
            return true
        }
        return errno != ESRCH
    }

    private static func jsonLiteral<T: Encodable>(_ value: T) throws -> String {
        let data = try JSONEncoder().encode(value)
        return String(decoding: data, as: UTF8.self)
    }

    private static func waitUntilTreeDead(
        directChild: OwnedFixtureProcess? = nil,
        descendantPids: [pid_t],
        removedDirectory: URL? = nil,
        timeout: Duration = .seconds(8)
    ) async -> (directStillRunning: Bool, livingDescendants: [pid_t], directoryRemoved: Bool) {
        let timeoutSeconds = TimeInterval(timeout.components.seconds) + TimeInterval(timeout.components.attoseconds) / 1e18
        let childBox = OwnedBlockingWork.UncheckedTransfer(directChild)
        return await OwnedBlockingWork.runIONoThrow {
            let deadline = Date().addingTimeInterval(timeoutSeconds)
            while Date() < deadline {
                let directRunning = childBox.value?.isRunning ?? false
                let living = descendantPids.filter { isAlive($0) }
                let dirRemoved = removedDirectory.map { !FileManager.default.fileExists(atPath: $0.path) } ?? true
                if !directRunning && living.isEmpty && dirRemoved {
                    return (false, [], true)
                }
                usleep(25_000)
            }
            let dirRemoved = removedDirectory.map { !FileManager.default.fileExists(atPath: $0.path) } ?? true
            return (childBox.value?.isRunning ?? false, descendantPids.filter { isAlive($0) }, dirRemoved)
        }
    }

    private static func trackedRemiPids(in home: URL) -> [pid_t] {
        var pids: Set<pid_t> = []
        let daemonPidFile = home.appendingPathComponent("daemon.pid")
        if let raw = try? String(contentsOf: daemonPidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
           let pid = pid_t(raw), pid > 1 {
            pids.insert(pid)
        }
        let liveDir = home.appendingPathComponent("live-sessions")
        if let files = try? FileManager.default.contentsOfDirectory(at: liveDir, includingPropertiesForKeys: nil) {
            for file in files where file.pathExtension == "json" {
                if let data = try? Data(contentsOf: file),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    if let pid = obj["pid"] as? Int, pid > 1 { pids.insert(pid_t(pid)) }
                    if let childPid = obj["claudeChildPid"] as? Int, childPid > 1 { pids.insert(pid_t(childPid)) }
                }
            }
        }
        return Array(pids)
    }

    private static func findPaneScratchHome(under root: URL) -> URL? {
        guard let entries = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else {
            return nil
        }
        for entry in entries where entry.lastPathComponent.hasPrefix("remi-pane-src-") {
            return entry.appendingPathComponent("state")
        }
        return nil
    }

    @Test func closingStdinDuringStartupReapsHubAndAbortsFixture() async throws {
        let script = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/direct-terminal-pane-fixture.ts")
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let client = ClientIdentity()
        let fixture = try await OwnedRecoveryFixture.launch(
            script: script,
            arguments: ["hub-direct", client.publicKeyBase64, #"{"harness":"claude","terminalView":true}"#],
            environment: ["TMPDIR": dir.path],
            directory: dir
        )

        var observedDescendants: Set<pid_t> = []
        do {
            let deadline = ContinuousClock.now.advanced(by: .seconds(12))
            var hubHome: URL?
            var hubPid: pid_t?
            while ContinuousClock.now < deadline {
                if let foundHome = Self.findPaneScratchHome(under: dir) {
                    hubHome = foundHome
                    let pidFile = foundHome.appendingPathComponent("daemon.pid")
                    if let raw = try? String(contentsOf: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
                       let pid = pid_t(raw), pid > 1, Self.isAlive(pid) {
                        hubPid = pid
                        observedDescendants.insert(pid)
                        break
                    }
                }
                try await Task.sleep(for: .milliseconds(15))
            }
            let confirmedHubPid = try #require(hubPid, "Hub did not start during startup probe")
            let confirmedHome = try #require(hubHome)
            for pid in Self.trackedRemiPids(in: confirmedHome) { observedDescendants.insert(pid) }

            // Close stdin mid-startup before `ready` is emitted.
            fixture.closeInput()

            // Collect any child spawned right before abort completes.
            for pid in Self.trackedRemiPids(in: confirmedHome) { observedDescendants.insert(pid) }

            let (directRunning, survivors, _) = await Self.waitUntilTreeDead(
                directChild: fixture,
                descendantPids: Array(observedDescendants),
                timeout: .seconds(8)
            )
            #expect(!directRunning, "Fixture process survived mid-startup stdin close")
            #expect(survivors.isEmpty, "Orphaned PIDs survived mid-startup stdin close (hub=\(confirmedHubPid)): \(survivors)")
            _ = await fixture.stop()
            #expect(!FileManager.default.fileExists(atPath: dir.path))
        } catch {
            _ = await fixture.stop()
            throw error
        }
    }

    @Test func parentSigkillReapsDirectTerminalPaneTreeViaStdinEOF() async throws {
        let script = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/direct-terminal-pane-fixture.ts")
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let receiptFile = dir.appendingPathComponent("pids.json")
        let launcherScript = dir.appendingPathComponent("parent-launcher.ts")
        let client = ClientIdentity()
        let fixtureCmd = [
            script.path,
            "hub-direct",
            client.publicKeyBase64,
            #"{"harness":"claude","terminalView":true}"#,
        ]
        let launcherSource = """
        import * as fs from 'node:fs';
        const child = Bun.spawn([process.execPath, ...\(try Self.jsonLiteral(fixtureCmd))], {
          cwd: \(try Self.jsonLiteral(dir.path)),
          env: { ...process.env, TMPDIR: \(try Self.jsonLiteral(dir.path)) },
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        let text = '';
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          text += decoder.decode(chunk, { stream: true });
          const nl = text.indexOf('\\n');
          if (nl < 0) continue;
          const ready = JSON.parse(text.slice(0, nl));
          const home = ready.home;
          const daemonPid = Number(fs.readFileSync(home + '/daemon.pid', 'utf8').trim());
          const liveFiles = fs.readdirSync(home + '/live-sessions').filter((n) => n.endsWith('.json'));
          const live = JSON.parse(fs.readFileSync(home + '/live-sessions/' + liveFiles[0], 'utf8'));
          fs.writeFileSync(\(try Self.jsonLiteral(receiptFile.path)), JSON.stringify({
            parentPid: process.pid,
            fixturePid: child.pid,
            daemonPid,
            childDaemonPid: live.pid,
            consumerPid: live.claudeChildPid,
            home,
          }));
          process.stdout.write('armed\\n');
          break;
        }
        await Bun.sleep(60000);
        """
        try Data(launcherSource.utf8).write(to: launcherScript)
        let parentProcess = try await OwnedRecoveryFixture.launch(
            script: launcherScript,
            environment: ["TMPDIR": dir.path],
            directory: dir
        )

        do {
            let line = try await parentProcess.readLineData(timeout: .seconds(30))
            #expect(String(decoding: line, as: UTF8.self) == "armed")
            let data = try Data(contentsOf: receiptFile)
            let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let descendantPids: [pid_t] = [
                pid_t(try #require(obj["fixturePid"] as? Int)),
                pid_t(try #require(obj["daemonPid"] as? Int)),
                pid_t(try #require(obj["childDaemonPid"] as? Int)),
                pid_t(try #require(obj["consumerPid"] as? Int)),
            ]
            #expect(parentProcess.isRunning)
            for pid in descendantPids {
                #expect(Self.isAlive(pid), "Expected PID \(pid) alive before SIGKILL of parent")
            }

            // SIGKILL only the parent PID (not its group); the kernel closes stdin on the fixture.
            _ = Darwin.kill(parentProcess.pid, SIGKILL)

            let (directRunning, survivors, _) = await Self.waitUntilTreeDead(
                directChild: parentProcess,
                descendantPids: descendantPids,
                timeout: .seconds(10)
            )
            #expect(!directRunning, "Parent survived SIGKILL")
            #expect(survivors.isEmpty, "Orphaned PIDs survived SIGKILL of parent: \(survivors)")
            _ = await parentProcess.stop(graceTimeout: .milliseconds(200), termTimeout: .milliseconds(200))
            #expect(!FileManager.default.fileExists(atPath: dir.path))
        } catch {
            _ = await parentProcess.stop()
            throw error
        }
    }

    @Test func stopTimeoutEscalatesAndKillsSignalIgnoringProcessGroup() async throws {
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let script = dir.appendingPathComponent("stubborn-fixture.ts")
        let source = """
        process.on('SIGTERM', () => {});
        const child = Bun.spawn([
          process.execPath,
          '-e',
          'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
        ], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
        process.stdout.write(JSON.stringify({ parentPid: process.pid, childPid: child.pid }) + '\\n');
        setInterval(() => {}, 1000);
        """
        try Data(source.utf8).write(to: script)
        let fixture = try await OwnedRecoveryFixture.launch(script: script, directory: dir)
        let info = try OwnedFixtureProcess.decodeJSONObject(await fixture.readLineData(timeout: .seconds(10)))
        let parentPid = pid_t(try #require(info["parentPid"] as? Int))
        let childPid = pid_t(try #require(info["childPid"] as? Int))
        #expect(Self.isAlive(parentPid) && Self.isAlive(childPid))

        _ = await fixture.stop(
            gracefulData: Data("stop\n".utf8),
            graceTimeout: .milliseconds(150),
            termTimeout: .milliseconds(150)
        )
        #expect(!Self.isAlive(parentPid))
        #expect(!Self.isAlive(childPid))
        #expect(!FileManager.default.fileExists(atPath: dir.path))
    }

    @Test func deinitReapsProcessGroupAndOwnedDirectoryWithoutStop() async throws {
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let script = dir.appendingPathComponent("deinit-fixture.ts")
        let source = """
        const child = Bun.spawn([
          process.execPath,
          '-e',
          'setInterval(() => {}, 1000);',
        ], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
        process.stdout.write(JSON.stringify({ parentPid: process.pid, childPid: child.pid }) + '\\n');
        setInterval(() => {}, 1000);
        """
        try Data(source.utf8).write(to: script)

        let pids: (parent: pid_t, child: pid_t) = try await {
            let fixture = try await OwnedRecoveryFixture.launch(script: script, directory: dir)
            let info = try OwnedFixtureProcess.decodeJSONObject(await fixture.readLineData(timeout: .seconds(10)))
            let parent = pid_t(try #require(info["parentPid"] as? Int))
            let child = pid_t(try #require(info["childPid"] as? Int))
            #expect(Self.isAlive(parent) && Self.isAlive(child))
            return (parent, child)
        }()

        let (_, survivors, directoryRemoved) = await Self.waitUntilTreeDead(
            descendantPids: [pids.parent, pids.child],
            removedDirectory: dir,
            timeout: .seconds(5)
        )
        #expect(survivors.isEmpty, "Orphaned PIDs survived OwnedFixtureProcess deinit: \(survivors)")
        #expect(directoryRemoved, "Owned directory survived OwnedFixtureProcess deinit")
    }

    @Test func cancelledReadPropagatesAndReapsOwnedProcessGroup() async throws {
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let script = dir.appendingPathComponent("silent-fixture.ts")
        let source = """
        const child = Bun.spawn([
          process.execPath,
          '-e',
          'setInterval(() => {}, 1000);',
        ], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
        process.stdout.write(JSON.stringify({ parentPid: process.pid, childPid: child.pid }) + '\\n');
        setInterval(() => {}, 1000);
        """
        try Data(source.utf8).write(to: script)

        let fixture = try await OwnedRecoveryFixture.launch(script: script, directory: dir)
        let info = try OwnedFixtureProcess.decodeJSONObject(await fixture.readLineData(timeout: .seconds(10)))
        let parentPid = pid_t(try #require(info["parentPid"] as? Int))
        let childPid = pid_t(try #require(info["childPid"] as? Int))
        #expect(Self.isAlive(parentPid) && Self.isAlive(childPid))

        let readerTask = Task {
            try await fixture.readLineData(timeout: .seconds(30))
        }
        try await Task.sleep(for: .milliseconds(50))
        readerTask.cancel()

        do {
            _ = try await readerTask.value
            Issue.record("Expected cancelled readLineData to throw CancellationError")
        } catch is CancellationError {
            // Expected: cancellation propagated and triggered owned cleanup.
        }

        #expect(!fixture.isRunning)
        #expect(!Self.isAlive(parentPid))
        #expect(!Self.isAlive(childPid))
        #expect(!FileManager.default.fileExists(atPath: dir.path))
    }

    @Test func closingStdinBeforeReadyAbortsDeliverySourceWithoutLeakingCat() async throws {
        let script = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-source-fixture.ts")
        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let client = ClientIdentity()
        let fixture = try await OwnedRecoveryFixture.launch(
            script: script,
            arguments: ["allow", client.publicIdentity.publicKey],
            environment: ["TMPDIR": dir.path],
            directory: dir
        )

        do {
            // Close stdin immediately before `ready` is emitted. Without `createFixtureLifecycle()`,
            // delivery-source-fixture.ts ignores stdin EOF during startup, starts `/bin/cat` and
            // the WebSocket server, and emits a `ready` line on stdout.
            fixture.closeInput()

            do {
                let unexpectedLine = try await fixture.readLineData(timeout: .seconds(10))
                let decoded = String(decoding: unexpectedLine, as: UTF8.self)
                Issue.record("delivery-source-fixture emitted output despite pre-ready stdin close: \(decoded)")
            } catch OwnedFixtureProcessError.unexpectedEOF {
                // Expected: fixture aborted startup on pre-ready stdin EOF.
            }

            let catPids: [pid_t] = await OwnedBlockingWork.runIONoThrow {
                let ps = Process()
                let pipe = Pipe()
                ps.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
                ps.arguments = ["-P", String(fixture.pid), "cat"]
                ps.standardOutput = pipe
                try? ps.run()
                ps.waitUntilExit()
                let out = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                return out.split(separator: "\n").compactMap { pid_t($0.trimmingCharacters(in: .whitespaces)) }
            }

            let (directRunning, survivors, _) = await Self.waitUntilTreeDead(
                directChild: fixture,
                descendantPids: catPids,
                timeout: .seconds(6)
            )
            #expect(!directRunning, "Delivery fixture survived pre-ready stdin close")
            #expect(survivors.isEmpty, "/bin/cat survived pre-ready stdin close: \(survivors)")
            _ = await fixture.stop()
            #expect(!FileManager.default.fileExists(atPath: dir.path))
        } catch {
            _ = await fixture.stop()
            throw error
        }
    }
}
#endif
