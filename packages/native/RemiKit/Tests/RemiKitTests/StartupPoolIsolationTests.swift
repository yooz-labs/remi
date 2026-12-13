import Dispatch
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
        private var queueLabels: [String] = []

        func recordExecution(isMain: Bool, queueLabel: String) {
            lock.lock()
            if isMain { sawMainThread = true }
            queueLabels.append(queueLabel)
            lock.unlock()
        }

        var ranOnMainThread: Bool {
            lock.lock()
            defer { lock.unlock() }
            return sawMainThread
        }

        var recordedLabels: [String] {
            lock.lock()
            defer { lock.unlock() }
            return queueLabels
        }
    }

    private final class SerialKeychainOrderState: @unchecked Sendable {
        let firstEntered = DispatchSemaphore(value: 0)
        let firstRelease = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var events: [String] = []
        private var sawMainOrCooperative = false

        func record(_ event: String, isMain: Bool, queueLabel: String) {
            lock.lock()
            events.append(event)
            if isMain || queueLabel.contains(".cooperative") || queueLabel == "com.apple.main-thread" {
                sawMainOrCooperative = true
            }
            lock.unlock()
        }

        var snapshot: (events: [String], ranOnMainOrCooperative: Bool) {
            lock.lock()
            defer { lock.unlock() }
            return (events, sawMainOrCooperative)
        }
    }

    private static func currentQueueLabel() -> String {
        String(cString: __dispatch_queue_get_label(nil))
    }

    @Test(arguments: ["runIO", "runIONoThrow", "runConcurrentKeychain"])
    func concurrentOffloadDoesNotStarveCooperativePoolOrMainActor(entryPoint: String) async throws {
        let workers = max(8, ProcessInfo.processInfo.activeProcessorCount * 2)
        let state = BarrierState()
        for _ in 0..<workers { state.entered.enter() }

        let blockedWorkers = Task {
            switch entryPoint {
            case "runIO":
                try await withThrowingTaskGroup(of: Void.self) { group in
                    for _ in 0..<workers {
                        group.addTask {
                            try await OwnedBlockingWork.runIO {
                                state.recordExecution(isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                                state.entered.leave()
                                _ = state.release.wait(timeout: .now() + 10)
                            }
                        }
                    }
                    try await group.waitForAll()
                }
            case "runIONoThrow":
                await withTaskGroup(of: Void.self) { group in
                    for _ in 0..<workers {
                        group.addTask {
                            await OwnedBlockingWork.runIONoThrow {
                                state.recordExecution(isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                                state.entered.leave()
                                _ = state.release.wait(timeout: .now() + 10)
                            }
                        }
                    }
                }
            default:
                await OwnedBlockingWork.runConcurrentKeychain(workers: workers) { _ in
                    state.recordExecution(isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                    state.entered.leave()
                    _ = state.release.wait(timeout: .now() + 10)
                }
            }
        }

        // Wait on an owned GCD queue until every worker is simultaneously blocked
        // inside the offload helper, proving zero cooperative threads are consumed.
        let allEntered = await withCheckedContinuation { continuation in
            let observer = DispatchQueue(label: "live.yooz.remi.tests.startup-observer")
            observer.async {
                let arrived = state.entered.wait(timeout: .now() + 5) == .success
                continuation.resume(returning: arrived)
            }
        }
        #expect(allEntered, "\(entryPoint) must run all blocking workers concurrently off the cooperative pool")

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
        #expect(state.recordedLabels.allSatisfy { !$0.contains(".cooperative") && $0 != "com.apple.main-thread" })

        for _ in 0..<workers { state.release.signal() }
        try await blockedWorkers.value
    }

    @Test func runConcurrentKeychainHandlesNonPositiveWorkers() async {
        for count in [0, -1] {
            let state = BarrierState()
            await OwnedBlockingWork.runConcurrentKeychain(workers: count) { _ in
                state.recordExecution(isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
            }
            #expect(state.recordedLabels.isEmpty)
        }
    }

    @Test func keychainQueueRunsRealKeychainStateOffMainActorAndCooperativePool() async throws {
        let order = SerialKeychainOrderState()

        let first = Task {
            try await OwnedBlockingWork.runKeychain {
                order.record("first-start", isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                #expect(Self.currentQueueLabel() == OwnedBlockingWork.keychainQueueLabel)
                let context = try OwnedIdentityContext()
                do {
                    _ = try context.store.loadOrCreate()
                    order.firstEntered.signal()
                    _ = order.firstRelease.wait(timeout: .now() + 10)
                    order.record("first-end", isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                    try? context.cleanup()
                } catch {
                    order.firstEntered.signal()
                    try? context.cleanup()
                    throw error
                }
            }
        }

        let firstArrived = await withCheckedContinuation { continuation in
            let observer = DispatchQueue(label: "live.yooz.remi.tests.keychain-observer")
            observer.async {
                let arrived = order.firstEntered.wait(timeout: .now() + 30) == .success
                continuation.resume(returning: arrived)
            }
        }
        #expect(firstArrived)

        // Queue a second Keychain operation (via runKeychainNoThrow) while the first
        // still holds keychainQueue; verify @MainActor and cooperative work run before releasing it.
        let second = Task {
            await OwnedBlockingWork.runKeychainNoThrow {
                order.record("second", isMain: Thread.isMainThread, queueLabel: Self.currentQueueLabel())
                #expect(Self.currentQueueLabel() == OwnedBlockingWork.keychainQueueLabel)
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
        #expect(order.snapshot.events == ["first-start"], "runKeychain and runKeychainNoThrow must share one serial queue")

        order.firstRelease.signal()
        try await first.value
        await second.value

        let observed = order.snapshot
        #expect(observed.events == ["first-start", "first-end", "second"])
        #expect(!observed.ranOnMainOrCooperative)
    }
}
