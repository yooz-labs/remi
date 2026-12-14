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
        let receiptFile = dir.appendingPathComponent("pre-ready-guard-receipt.json")
        let client = ClientIdentity()
        let fixture = try await OwnedRecoveryFixture.launch(
            script: script,
            arguments: ["allow", client.publicIdentity.publicKey],
            environment: [
                "TMPDIR": dir.path,
                "REMI_DELIVERY_PRE_READY_BARRIER_RECEIPT": receiptFile.path,
            ],
            directory: dir
        )

        do {
            // Wait until delivery-source-fixture has started `/bin/cat` and the WebSocket server
            // and paused at the opt-in barrier immediately before the final readiness guard.
            let barrier = try OwnedFixtureProcess.decodeJSONObject(
                await fixture.readLineData(timeout: .seconds(15))
            )
            #expect(barrier["barrier"] as? String == "pre-ready")
            let ptyChildPid = pid_t(try #require(barrier["ptyChildPid"] as? Int))
            #expect(ptyChildPid > 1)
            #expect(
                Self.isAlive(ptyChildPid),
                "Expected /bin/cat child PID \(ptyChildPid) alive at pre-ready barrier"
            )

            // Close stdin to release the barrier right into the final readiness guard.
            fixture.closeInput()

            do {
                let unexpectedLine = try await fixture.readLineData(timeout: .seconds(10))
                let decoded = String(decoding: unexpectedLine, as: UTF8.self)
                Issue.record("delivery-source-fixture emitted output despite pre-ready stdin close: \(decoded)")
            } catch OwnedFixtureProcessError.unexpectedEOF {
                // Expected: fixture aborted at final readiness guard without emitting ready.
            }

            let (directRunning, survivors, _) = await Self.waitUntilTreeDead(
                directChild: fixture,
                descendantPids: [ptyChildPid],
                timeout: .seconds(6)
            )
            #expect(!directRunning, "Delivery fixture survived pre-ready stdin close")
            #expect(survivors.isEmpty, "/bin/cat PID \(ptyChildPid) survived pre-ready stdin close: \(survivors)")
            #expect(!Self.isAlive(ptyChildPid), "/bin/cat PID \(ptyChildPid) still alive before stop()")

            #expect(
                FileManager.default.fileExists(atPath: receiptFile.path),
                "Expected final readiness guard rejection receipt at \(receiptFile.path)"
            )
            let receiptData = try Data(contentsOf: receiptFile)
            let receipt = try #require(JSONSerialization.jsonObject(with: receiptData) as? [String: Any])
            #expect(receipt["guard"] as? String == "pre-ready")
            #expect(receipt["rejected"] as? Bool == true)
            #expect(receipt["ptyChildPid"] as? Int == Int(ptyChildPid))

            _ = await fixture.stop()
            #expect(!FileManager.default.fileExists(atPath: dir.path))
        } catch {
            _ = await fixture.stop()
            throw error
        }
    }

    @Test func spawnAdmissionClosureAndRegistrationAreAtomicAcrossRegistryLock() async throws {
        final class EventRecorder: @unchecked Sendable {
            private let lock = NSLock()
            private var events: [String] = []
            func append(_ event: String) {
                lock.withLock { events.append(event) }
            }
            func snapshot() -> [String] {
                lock.withLock { events }
            }
        }

        let events = EventRecorder()
        let registry = FixtureGroupRegistry(armHandlers: {
            events.append("armed")
        })
        let enteredSpawnLock = DispatchSemaphore(value: 0)
        let cleanupQueued = DispatchSemaphore(value: 0)
        registry.setBeforeSpawnHookForTesting {
            events.append("beforeSpawn")
            enteredSpawnLock.signal()
            // Hold registry.lock briefly while concurrent cleanup contends on the same lock,
            // proving cleanup cannot take its snapshot until posix_spawn + registration complete.
            _ = cleanupQueued.wait(timeout: .now() + .seconds(2))
            usleep(40_000)
        }

        let dir = try OwnedRecoveryFixture.prepareDirectory()
        let spawnTask = Task {
            try await OwnedFixtureProcess(
                executablePath: "/bin/sleep",
                arguments: ["30"],
                currentDirectoryURL: dir,
                environment: ["PATH": "/usr/bin:/bin"],
                ownedDirectory: dir,
                removeDirectoryOnStop: true,
                registry: registry
            )
        }

        let entered = await OwnedBlockingWork.runIONoThrow {
            enteredSpawnLock.wait(timeout: .now() + .seconds(5)) == .success
        }
        #expect(entered, "Expected spawnAndRegister to enter registry lock")

        let cleanupTask = Task {
            await OwnedBlockingWork.runIONoThrow {
                cleanupQueued.signal()
                registry.terminateAllOnProcessExit()
            }
        }

        let fixture = try await spawnTask.value
        await cleanupTask.value

        #expect(events.snapshot() == ["armed", "beforeSpawn"])
        #expect(registry.isArmed)
        #expect(registry.isAdmissionClosed)
        #expect(registry.activeCount == 0)

        // Because registry.lock serialized spawn+registration before terminateAllOnProcessExit()
        // snapshotted activeOwners, the newly spawned process group must already be terminated
        // before stop() is called.
        let (directRunning, _, _) = await Self.waitUntilTreeDead(
            directChild: fixture,
            descendantPids: [],
            timeout: .seconds(4)
        )
        #expect(!directRunning, "Process spawned concurrently with exit cleanup escaped snapshot")
        _ = await fixture.stop()
        #expect(!FileManager.default.fileExists(atPath: dir.path))

        // After admission closure, any subsequent spawn must fail with spawnAdmissionClosed
        // without invoking posix_spawn and must clean up its owned directory.
        let closedDir = try OwnedRecoveryFixture.prepareDirectory()
        let markerFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-closed-admission-marker-\(UUID()).txt")
        defer { try? FileManager.default.removeItem(at: markerFile) }
        registry.setBeforeSpawnHookForTesting(nil)

        do {
            let unexpected = try await OwnedFixtureProcess(
                executablePath: "/bin/sh",
                arguments: ["-c", "touch \(markerFile.path)"],
                currentDirectoryURL: closedDir,
                environment: ["PATH": "/usr/bin:/bin"],
                ownedDirectory: closedDir,
                removeDirectoryOnStop: true,
                registry: registry
            )
            _ = await unexpected.stop()
            Issue.record("Expected spawn to fail with spawnAdmissionClosed after exit cleanup")
        } catch OwnedFixtureProcessError.spawnAdmissionClosed {
            // Expected.
        }
        #expect(!FileManager.default.fileExists(atPath: markerFile.path), "Closed admission still executed posix_spawn")
        #expect(!FileManager.default.fileExists(atPath: closedDir.path), "Owned directory leaked after closed-admission refusal")
    }

    @Test func spawnTrackedRefusesLateSpawnAfterShutdownAndStdinEOF() async throws {
        let lifecycleModule = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/owned-fixture-lifecycle.ts")

        // Case 1: Late spawn refused synchronously while cleanup() is in flight, while a
        // subprocess spawned before shutdown is reaped via TERM -> KILL escalation.
        let dir1 = try OwnedRecoveryFixture.prepareDirectory()
        let marker1 = dir1.appendingPathComponent("late-cleanup-marker.txt")
        let receipt1 = dir1.appendingPathComponent("cleanup-receipt.json")
        let script1 = dir1.appendingPathComponent("late-spawn-cleanup.ts")
        let source1 = """
        import * as fs from 'node:fs';
        import { FixtureStoppedError, createFixtureLifecycle } from \(try Self.jsonLiteral(lifecycleModule.path));

        const lifecycle = createFixtureLifecycle();
        const stubborn = lifecycle.spawnTracked(() =>
          Bun.spawn([
            process.execPath,
            '-e',
            'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
          ], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }),
        );
        const stubbornPid = stubborn.pid;
        lifecycle.addCleanup(async () => {
          await Bun.sleep(50);
          await lifecycle.stopTrackedSubprocesses(150, 500);
        });

        const cleanupPromise = lifecycle.cleanup();
        let refusedWithFixtureStoppedError = false;
        let spawnFactoryInvoked = false;
        try {
          lifecycle.spawnTracked(() => {
            spawnFactoryInvoked = true;
            return Bun.spawn(['/bin/sh', '-c', 'touch ' + \(try Self.jsonLiteral(marker1.path))], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
            });
          });
        } catch (err) {
          refusedWithFixtureStoppedError = err instanceof FixtureStoppedError;
        }

        await cleanupPromise;
        lifecycle.markNormalExit();
        fs.writeFileSync(\(try Self.jsonLiteral(receipt1.path)), JSON.stringify({
          stubbornPid,
          refusedWithFixtureStoppedError,
          spawnFactoryInvoked,
        }));
        process.stdout.write('done\\n');
        """
        try Data(source1.utf8).write(to: script1)

        let fixture1 = try await OwnedRecoveryFixture.launch(script: script1, directory: dir1)
        do {
            let line = try await fixture1.readLineData(timeout: .seconds(10))
            #expect(String(decoding: line, as: UTF8.self) == "done")
            let data = try Data(contentsOf: receipt1)
            let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let stubbornPid = pid_t(try #require(obj["stubbornPid"] as? Int))
            #expect(obj["refusedWithFixtureStoppedError"] as? Bool == true)
            #expect(obj["spawnFactoryInvoked"] as? Bool == false)
            #expect(!FileManager.default.fileExists(atPath: marker1.path))
            #expect(!Self.isAlive(stubbornPid), "Tracked SIGTERM-ignoring child \(stubbornPid) survived cleanup")
            _ = await fixture1.stop()
            #expect(!FileManager.default.fileExists(atPath: dir1.path))
        } catch {
            _ = await fixture1.stop()
            throw error
        }

        // Case 2: Late spawn refused synchronously after stdin EOF is observed.
        let dir2 = try OwnedRecoveryFixture.prepareDirectory()
        let marker2 = dir2.appendingPathComponent("late-eof-marker.txt")
        let receipt2 = dir2.appendingPathComponent("eof-receipt.json")
        let script2 = dir2.appendingPathComponent("late-spawn-eof.ts")
        let source2 = """
        import * as fs from 'node:fs';
        import { FixtureStoppedError, createFixtureLifecycle } from \(try Self.jsonLiteral(lifecycleModule.path));

        const lifecycle = createFixtureLifecycle({ allowPostLoopFinally: true });
        lifecycle.markInCommandLoop();
        process.stdout.write('ready\\n');
        while (!lifecycle.isStdinClosed()) {
          await Bun.sleep(10);
        }
        let refusedWithFixtureStoppedError = false;
        let spawnFactoryInvoked = false;
        try {
          lifecycle.spawnTracked(() => {
            spawnFactoryInvoked = true;
            return Bun.spawn(['/bin/sh', '-c', 'touch ' + \(try Self.jsonLiteral(marker2.path))], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
            });
          });
        } catch (err) {
          refusedWithFixtureStoppedError = err instanceof FixtureStoppedError;
        }
        fs.writeFileSync(\(try Self.jsonLiteral(receipt2.path)), JSON.stringify({
          refusedWithFixtureStoppedError,
          spawnFactoryInvoked,
        }));
        await lifecycle.cleanup();
        lifecycle.markNormalExit();
        process.exit(0);
        """
        try Data(source2.utf8).write(to: script2)

        let fixture2 = try await OwnedRecoveryFixture.launch(script: script2, directory: dir2)
        do {
            let ready = try await fixture2.readLineData(timeout: .seconds(10))
            #expect(String(decoding: ready, as: UTF8.self) == "ready")
            fixture2.closeInput()
            let (directRunning, _, _) = await Self.waitUntilTreeDead(
                directChild: fixture2,
                descendantPids: [],
                timeout: .seconds(6)
            )
            #expect(!directRunning, "EOF late-spawn test fixture did not exit after stdin close")
            let data = try Data(contentsOf: receipt2)
            let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(obj["refusedWithFixtureStoppedError"] as? Bool == true)
            #expect(obj["spawnFactoryInvoked"] as? Bool == false)
            #expect(!FileManager.default.fileExists(atPath: marker2.path))
            _ = await fixture2.stop()
            #expect(!FileManager.default.fileExists(atPath: dir2.path))
        } catch {
            _ = await fixture2.stop()
            throw error
        }
    }
}
#endif
