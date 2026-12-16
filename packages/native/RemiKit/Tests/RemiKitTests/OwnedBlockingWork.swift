import Foundation

/// Runs synchronous Keychain, process-exit, and blocking-pipe work off Swift's
/// cooperative thread pool and off `@MainActor` so startup and timing-sensitive
/// suites are not starved by `Security.framework` mutex contention or OS waits.
enum OwnedBlockingWork {
    struct UncheckedTransfer<Value>: @unchecked Sendable {
        let value: Value
        init(_ value: Value) { self.value = value }
    }

    static let keychainQueueLabel = "live.yooz.remi.tests.keychain.serial"

    private static let keychainQueue = DispatchQueue(
        label: keychainQueueLabel,
        qos: .userInitiated
    )
    private static let concurrentKeychainQueue = DispatchQueue(
        label: "live.yooz.remi.tests.keychain.concurrent",
        qos: .userInitiated,
        attributes: .concurrent
    )
    private static let ioQueue = DispatchQueue(
        label: "live.yooz.remi.tests.io",
        qos: .userInitiated,
        attributes: .concurrent
    )

    static func runKeychain<T: Sendable>(
        _ operation: @Sendable @escaping () throws -> T
    ) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            keychainQueue.async {
                continuation.resume(with: Result { try operation() })
            }
        }
    }

    static func runKeychainNoThrow<T: Sendable>(
        _ operation: @Sendable @escaping () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            keychainQueue.async {
                continuation.resume(returning: operation())
            }
        }
    }

    static func runConcurrentKeychain(
        workers: Int,
        _ operation: @Sendable @escaping (Int) -> Void
    ) async {
        guard workers > 0 else { return }
        await withCheckedContinuation { continuation in
            let group = DispatchGroup()
            for worker in 0..<workers {
                group.enter()
                concurrentKeychainQueue.async {
                    operation(worker)
                    group.leave()
                }
            }
            group.notify(queue: concurrentKeychainQueue) {
                continuation.resume()
            }
        }
    }

    static func runIO<T: Sendable>(
        _ operation: @Sendable @escaping () throws -> T
    ) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            ioQueue.async {
                continuation.resume(with: Result { try operation() })
            }
        }
    }

    static func runIONoThrow<T: Sendable>(
        _ operation: @Sendable @escaping () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            ioQueue.async {
                continuation.resume(returning: operation())
            }
        }
    }

    static func dispatchDetachedIO(
        _ operation: @Sendable @escaping () -> Void
    ) {
        ioQueue.async(execute: operation)
    }

    #if os(macOS)
    static func waitUntilExit(_ process: Process) async {
        let box = UncheckedTransfer(process)
        await runIONoThrow {
            box.value.waitUntilExit()
        }
    }
    #endif
}
