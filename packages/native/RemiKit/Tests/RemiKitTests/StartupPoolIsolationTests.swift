import Foundation
import Testing
@testable import RemiKit

/// Guards #1888: blocking Keychain, process-exit, and synchronous pipe-read
/// operations in RemiKitTests must stay off Swift's cooperative pool and
/// `@MainActor` so startup never starves timing-sensitive suites.
struct StartupPoolIsolationTests {
    private final class BarrierState: @unchecked Sendable {
        let entered = DispatchGroup()
        let release = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var sawMainThread = false

        func recordMainThread(_ isMain: Bool) {
            lock.lock()
            if isMain { sawMainThread = true }
            lock.unlock()
        }

        var ranOnMainThread: Bool {
            lock.lock()
            defer { lock.unlock() }
            return sawMainThread
        }
    }

    @Test func blockingWorkNeverConsumesCooperativeThreadsOrMainActor() async {
        let workers = max(8, ProcessInfo.processInfo.activeProcessorCount * 2)
        let state = BarrierState()
        for _ in 0..<workers { state.entered.enter() }

        async let blockedWorkers: Void = withTaskGroup(of: Void.self) { group in
            for _ in 0..<workers {
                group.addTask {
                    await OwnedBlockingWork.runIONoThrow {
                        state.recordMainThread(Thread.isMainThread)
                        state.entered.leave()
                        _ = state.release.wait(timeout: .now() + 10)
                    }
                }
            }
        }

        // Wait on an owned GCD queue until every worker is simultaneously blocked
        // inside runIONoThrow, proving zero cooperative threads are consumed.
        let allEntered = await withCheckedContinuation { continuation in
            let observer = DispatchQueue(label: "live.yooz.remi.tests.startup-observer")
            observer.async {
                let arrived = state.entered.wait(timeout: .now() + 5) == .success
                continuation.resume(returning: arrived)
            }
        }
        #expect(allEntered, "All blocking workers must run concurrently off the cooperative pool")

        // Cooperative pool and @MainActor must both make immediate forward progress
        // while 2 * activeProcessorCount workers remain blocked.
        let mainRan = await withCheckedContinuation { continuation in
            NotificationResponseCompletion.perform({
                await Task.yield()
            }, completion: {
                continuation.resume(returning: Thread.isMainThread)
            })
        }
        #expect(mainRan)
        #expect(!state.ranOnMainThread)

        for _ in 0..<workers { state.release.signal() }
        await blockedWorkers
    }

    @Test func keychainQueueRunsRealKeychainStateOffMainActor() async throws {
        let context = try await OwnedBlockingWork.runKeychain {
            #expect(!Thread.isMainThread)
            let context = try OwnedIdentityContext()
            do {
                _ = try context.store.loadOrCreate()
                return context
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        let mainRan = await withCheckedContinuation { continuation in
            NotificationResponseCompletion.perform({
                await Task.yield()
            }, completion: {
                continuation.resume(returning: Thread.isMainThread)
            })
        }
        #expect(mainRan)
        await OwnedBlockingWork.runKeychainNoThrow {
            #expect(!Thread.isMainThread)
            try? context.cleanup()
        }
    }

    @Test func offendingSuitesOffloadBlockingKeychainAndProcessWork() throws {
        let testsDirectory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        func code(_ file: String) throws -> String {
            let text = try String(contentsOf: testsDirectory.appendingPathComponent(file), encoding: .utf8)
            return text.split(separator: "\n", omittingEmptySubsequences: false)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
        }

        for file in [
            "MacKeychainMigrationTests.swift",
            "NativeIdentityMigrationTests.swift",
            "NativePushCoreTests.swift",
            "NativePushActionTests.swift",
            "NativeAnswerProofTests.swift",
            "NativeAnswerIdentityPinTests.swift",
            "DeliveredNotificationSafetyTests.swift",
            "PairedNotificationTests.swift",
            "BackgroundSuspensionTests.swift",
        ] {
            let source = try code(file)
            #expect(source.contains("OwnedBlockingWork.runKeychain"), "\(file) must offload Keychain work")
        }

        let completionSource = try code("NotificationResponseCompletionTests.swift")
        #expect(!completionSource.contains("Task.detached"),
                "NotificationResponseCompletionTests must not block a cooperative thread with Task.detached")

        for file in [
            "DeliverySourceTests.swift",
            "DeliveryRelaySourceTests.swift",
            "RelaySourceIntegrationTests.swift",
            "DirectTerminalPaneSourceTests.swift",
        ] {
            let source = try code(file)
            #expect(!source.contains("Task.detached"),
                    "\(file) must not run blocking pipe reads on Swift's cooperative pool")
        }

        for file in [
            "LocalDiscoverySourceTests.swift",
            "LocalQuestionSourceTests.swift",
            "RealHubIntegrationTests.swift",
            "MachineRecoveryIntegrationTests.swift",
        ] {
            let source = try code(file)
            #expect(source.contains("OwnedBlockingWork."),
                    "\(file) must offload Process.waitUntilExit() via OwnedBlockingWork")
        }

        let admissionSource = try code("DirectAdmissionTests.swift")
        #expect(admissionSource.contains("@Suite(.serialized)"),
                "DirectAdmissionTests must serialize its bun peer launches")
    }
}
