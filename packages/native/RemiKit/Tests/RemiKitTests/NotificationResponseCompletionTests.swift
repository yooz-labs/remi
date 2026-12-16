import Foundation
import Testing
@testable import RemiKit

private final class ResponseEvents: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [(String, Bool)] = []

    func record(_ name: String) {
        lock.lock(); defer { lock.unlock() }
        events.append((name, Thread.isMainThread))
    }

    func snapshot() -> [(String, Bool)] {
        lock.lock(); defer { lock.unlock() }
        return events
    }
}

@Suite struct NotificationResponseCompletionTests {
    @Test func completionRunsOnMainAfterSuspendedHandling() async {
        let events = ResponseEvents()
        let started = DispatchSemaphore(value: 0)
        let completed = DispatchSemaphore(value: 0)
        let gate = ResponseGate()
        NotificationResponseCompletion.perform({
            events.record("start")
            started.signal()
            await gate.wait()
            events.record("end")
        }, completion: {
            events.record("completion")
            completed.signal()
        })
        let didStart = await OwnedBlockingWork.runIONoThrow { started.wait(timeout: .now() + 30) == .success }
        #expect(didStart)
        #expect(events.snapshot().map { $0.0 } == ["start"])
        await gate.release()
        let finished = await OwnedBlockingWork.runIONoThrow { completed.wait(timeout: .now() + 30) == .success }
        #expect(finished)
        let result = events.snapshot()
        #expect(result.map { $0.0 } == ["start", "end", "completion"])
        #expect(result.allSatisfy { $0.1 })
    }
}

private actor ResponseGate {
    private var released = false
    private var pending: CheckedContinuation<Void, Never>?
    func wait() async {
        guard !released else { return }
        await withCheckedContinuation { pending = $0 }
    }
    func release() { released = true; pending?.resume(); pending = nil }
}
