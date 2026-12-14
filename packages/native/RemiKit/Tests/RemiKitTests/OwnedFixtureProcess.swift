import Darwin
import Foundation
import Synchronization

#if os(macOS)
enum OwnedFixtureProcessError: Error {
    case spawnFailed(Int32)
    case spawnAdmissionClosed
    case readTimeout
    case writeTimeout
    case lineTooLarge
    case unexpectedEOF
    case inputClosed
    case invalidArguments
}

private final class CancellationFlag: @unchecked Sendable {
    private let flag = Atomic<Bool>(false)
    var isCancelled: Bool { flag.load(ordering: .acquiring) }
    func cancel() { flag.store(true, ordering: .releasing) }
}

/// Exclusive coordinator for a single spawned fixture process group (`pgid == pid`).
///
/// Every signal (`SIGTERM`, `SIGKILL`, `kill(-pgid, 0)`) and non-reaping liveness check
/// (`waitid(..., WNOHANG | WNOWAIT)`) executes under `lock` while `phase != .retired`.
/// Before `waitpid(pid, ...)` releases the leader PID back to the kernel, the single
/// reaper unregisters this owner from its `FixtureGroupRegistry` and transitions
/// `phase = .retired` under `lock`, making it impossible for any signal path to target
/// a recycled PGID.
final class ProcessGroupOwner: @unchecked Sendable {
    private enum Phase {
        case active
        case retired
    }

    let pid: pid_t
    private let registry: FixtureGroupRegistry
    private let lock = NSLock()
    private var phase: Phase = .active

    init(pid: pid_t, registry: FixtureGroupRegistry) {
        self.pid = pid
        self.registry = registry
    }

    func signalGroup(_ signalNumber: Int32) {
        lock.withLock {
            guard phase != .retired else { return }
            _ = Darwin.kill(-pid, signalNumber)
        }
    }

    func hasLivingGroupMembers() -> Bool {
        lock.withLock {
            guard phase != .retired else { return false }
            return Darwin.kill(-pid, 0) == 0
        }
    }

    func hasExitedUnreaped() -> Bool {
        lock.withLock {
            guard phase != .retired else { return true }
            var info = siginfo_t()
            let rc = waitid(P_PID, id_t(pid), &info, WEXITED | WNOHANG | WNOWAIT)
            if rc == 0 {
                return info.si_pid == pid
            }
            return true
        }
    }

    func isRunning() -> Bool {
        lock.withLock {
            guard phase != .retired else { return false }
            var info = siginfo_t()
            let rc = waitid(P_PID, id_t(pid), &info, WEXITED | WNOHANG | WNOWAIT)
            if rc == 0 {
                return info.si_pid == 0
            }
            return false
        }
    }

    /// Unregisters from process-wide signal/atexit cleanup and permanently disables all
    /// signaling on `-pid`. Returns `true` to the single caller authorized to invoke `waitpid`.
    func retireForReap() -> Bool {
        registry.unregister(self)
        return lock.withLock {
            guard phase != .retired else { return false }
            phase = .retired
            return true
        }
    }
}

/// Synchronized registry of active fixture process groups.
///
/// Holds `lock` across arming signal/`atexit` handlers, checking spawn admission,
/// executing `posix_spawn`, and inserting the new `ProcessGroupOwner`, while signal
/// and `atexit` cleanup close spawn admission and drain the active snapshot under
/// the same `lock`. This eliminates any race between spawning and process-wide teardown.
final class FixtureGroupRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var activeOwners: [ObjectIdentifier: ProcessGroupOwner] = [:]
    private var armed = false
    private var admissionClosed = false
    private let armHandlersLockedImpl: () -> Void
    private var onBeforeSpawnLocked: (() -> Void)?

    init(armHandlers: @escaping () -> Void = {}) {
        self.armHandlersLockedImpl = armHandlers
    }

    var isArmed: Bool {
        lock.withLock { armed }
    }

    var isAdmissionClosed: Bool {
        lock.withLock { admissionClosed }
    }

    var activeCount: Int {
        lock.withLock { activeOwners.count }
    }

    func setBeforeSpawnHookForTesting(_ hook: (() -> Void)?) {
        lock.withLock {
            onBeforeSpawnLocked = hook
        }
    }

    /// Arms handlers if needed, verifies spawn admission is still open, invokes `spawn`,
    /// and registers the resulting `ProcessGroupOwner` atomically under `lock`.
    func spawnAndRegister(_ spawn: () throws -> pid_t) throws -> ProcessGroupOwner {
        try lock.withLock {
            guard !admissionClosed else {
                throw OwnedFixtureProcessError.spawnAdmissionClosed
            }
            if !armed {
                armed = true
                armHandlersLockedImpl()
            }
            onBeforeSpawnLocked?()
            let pid = try spawn()
            let owner = ProcessGroupOwner(pid: pid, registry: self)
            if pid > 1 {
                activeOwners[ObjectIdentifier(owner)] = owner
            }
            return owner
        }
    }

    func unregister(_ owner: ProcessGroupOwner) {
        lock.withLock {
            _ = activeOwners.removeValue(forKey: ObjectIdentifier(owner))
        }
    }

    /// Closes spawn admission and drains the active owners snapshot under `lock`.
    func closeAdmissionAndTakeSnapshot() -> [ProcessGroupOwner] {
        lock.withLock {
            admissionClosed = true
            let list = Array(activeOwners.values)
            activeOwners.removeAll()
            return list
        }
    }

    /// Runs `prepare` under `lock`; if `prepare` elects to handle the signal, closes
    /// spawn admission and drains active owners atomically before releasing `lock`.
    func beginSignalCleanup<State>(
        _ prepare: () -> (shouldHandle: Bool, state: State)
    ) -> (shouldHandle: Bool, state: State, owners: [ProcessGroupOwner]) {
        lock.withLock {
            let result = prepare()
            guard result.shouldHandle else {
                return (false, result.state, [])
            }
            admissionClosed = true
            let list = Array(activeOwners.values)
            activeOwners.removeAll()
            return (true, result.state, list)
        }
    }

    func terminateAllOnProcessExit() {
        let owners = closeAdmissionAndTakeSnapshot()
        Self.terminateSnapshot(owners)
    }

    static func terminateSnapshot(_ owners: [ProcessGroupOwner]) {
        guard !owners.isEmpty else { return }

        for owner in owners {
            owner.signalGroup(SIGTERM)
        }
        let termDeadline = Date().addingTimeInterval(0.5)
        while Date() < termDeadline && owners.contains(where: { $0.hasLivingGroupMembers() }) {
            usleep(10_000)
        }

        var killedAny = false
        for owner in owners where owner.hasLivingGroupMembers() {
            owner.signalGroup(SIGKILL)
            killedAny = true
        }
        if killedAny {
            let killDeadline = Date().addingTimeInterval(0.25)
            while Date() < killDeadline && owners.contains(where: { $0.hasLivingGroupMembers() }) {
                usleep(10_000)
            }
        }
    }
}

/// Process-wide registry of active fixture process groups.
/// Uses `DispatchSource.makeSignalSource` (off-signal-stack, safe for Swift storage and
/// bounded SIGTERM -> SIGKILL cleanup) and `atexit` so runner interruption or exit cannot
/// leave fixture trees alive.
private enum ActiveFixtureGroups {
    private static let signalQueue = DispatchQueue(
        label: "live.yooz.remi.tests.fixture-signals",
        qos: .userInitiated
    )
    nonisolated(unsafe) private static var handlingSignal = false
    nonisolated(unsafe) private static var signalSources: [DispatchSourceSignal] = []
    nonisolated(unsafe) private static var priorHandlers: [Int32: sig_t?] = [:]

    static let shared = FixtureGroupRegistry(armHandlers: {
        ActiveFixtureGroups.installHandlersLocked()
    })

    private static func isIgnoredSignalHandler(_ handler: sig_t?) -> Bool {
        unsafeBitCast(handler, to: UnsafeRawPointer?.self) == unsafeBitCast(SIG_IGN, to: UnsafeRawPointer?.self)
    }

    private static func installHandlersLocked() {
        atexit {
            ActiveFixtureGroups.shared.terminateAllOnProcessExit()
        }

        for sig in [SIGINT, SIGTERM] {
            let prior = Darwin.signal(sig, SIG_IGN)
            if isIgnoredSignalHandler(prior) { continue }
            priorHandlers[sig] = prior

            let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
            source.setEventHandler {
                ActiveFixtureGroups.handleSignal(sig)
            }
            signalSources.append(source)
            source.resume()
        }
    }

    private static func handleSignal(_ sig: Int32) {
        let (shouldHandle, signalState, owners): (Bool, ([DispatchSourceSignal], sig_t?), [ProcessGroupOwner]) =
            shared.beginSignalCleanup {
                guard !handlingSignal else { return (false, ([], nil)) }
                handlingSignal = true
                let currentSources = signalSources
                signalSources.removeAll()
                return (true, (currentSources, priorHandlers[sig] ?? nil))
            }
        guard shouldHandle else { return }

        let (sources, prior) = signalState
        for source in sources {
            source.cancel()
        }

        FixtureGroupRegistry.terminateSnapshot(owners)

        if let prior {
            _ = Darwin.signal(sig, prior)
        } else {
            _ = Darwin.signal(sig, SIG_DFL)
        }
        _ = Darwin.raise(sig)
    }
}

/// Exclusive owner of a fixture's non-blocking parent pipe file descriptors plus a self-pipe
/// used to wake blocked `poll()` calls immediately on cancellation or teardown.
///
/// Guarantees that no file descriptor is closed while any read or write worker holds a borrow
/// (`inFlightReads > 0` or `inFlightWrites > 0`), preventing recycled-FD reads or writes.
private final class PipeIOState: @unchecked Sendable {
    private let condition = NSCondition()
    private var inputFD: Int32
    private var outputFD: Int32
    private var wakeReadFD: Int32
    private var wakeWriteFD: Int32
    private var inputClosed = false
    private var closing = false
    private var inFlightReads = 0
    private var inFlightWrites = 0

    init(inputFD: Int32, outputFD: Int32, wakeReadFD: Int32, wakeWriteFD: Int32) {
        self.inputFD = inputFD
        self.outputFD = outputFD
        self.wakeReadFD = wakeReadFD
        self.wakeWriteFD = wakeWriteFD
    }

    deinit {
        if inputFD >= 0 { _ = Darwin.close(inputFD) }
        if outputFD >= 0 { _ = Darwin.close(outputFD) }
        if wakeReadFD >= 0 { _ = Darwin.close(wakeReadFD) }
        if wakeWriteFD >= 0 { _ = Darwin.close(wakeWriteFD) }
    }

    private func writeWakeByteLocked() {
        guard wakeWriteFD >= 0 else { return }
        var byte: UInt8 = 1
        _ = Darwin.write(wakeWriteFD, &byte, 1)
    }

    private func drainWakePipeIfStillOpen() {
        condition.lock()
        let fd = (!closing && !inputClosed) ? wakeReadFD : -1
        condition.unlock()
        guard fd >= 0 else { return }
        var scratch = [UInt8](repeating: 0, count: 64)
        while Darwin.read(fd, &scratch, scratch.count) > 0 {}
    }

    func wake() {
        condition.lock()
        writeWakeByteLocked()
        condition.unlock()
    }

    private var isClosing: Bool {
        condition.lock()
        defer { condition.unlock() }
        return closing
    }

    private var isInputClosedOrClosing: Bool {
        condition.lock()
        defer { condition.unlock() }
        return closing || inputClosed
    }

    private func beginRead() -> (outputFD: Int32, wakeReadFD: Int32)? {
        condition.lock()
        defer { condition.unlock() }
        guard !closing, outputFD >= 0, wakeReadFD >= 0 else { return nil }
        inFlightReads += 1
        return (outputFD, wakeReadFD)
    }

    private func endRead() {
        condition.lock()
        inFlightReads -= 1
        condition.broadcast()
        condition.unlock()
    }

    private func beginWrite() -> (inputFD: Int32, wakeReadFD: Int32)? {
        condition.lock()
        defer { condition.unlock() }
        guard !closing, !inputClosed, inputFD >= 0, wakeReadFD >= 0 else { return nil }
        inFlightWrites += 1
        return (inputFD, wakeReadFD)
    }

    private func endWrite() {
        condition.lock()
        inFlightWrites -= 1
        if inputClosed && inFlightWrites == 0 && inputFD >= 0 {
            _ = Darwin.close(inputFD)
            inputFD = -1
        }
        condition.broadcast()
        condition.unlock()
    }

    /// Requests stdin EOF without blocking the caller; closes `inputFD` immediately if no
    /// write is in flight, or lets the exiting write worker close it after waking from `poll()`.
    func closeInput() {
        condition.lock()
        if !inputClosed {
            inputClosed = true
            writeWakeByteLocked()
        }
        if inFlightWrites == 0 && inputFD >= 0 {
            _ = Darwin.close(inputFD)
            inputFD = -1
        }
        condition.unlock()
    }

    /// Signals any in-flight write worker to exit, waits until it releases `inputFD`,
    /// and ensures `inputFD` is closed before returning. Must run off cooperative threads.
    func closeInputAndDrainWrites() {
        condition.lock()
        inputClosed = true
        writeWakeByteLocked()
        while inFlightWrites > 0 {
            condition.wait()
        }
        if inputFD >= 0 {
            _ = Darwin.close(inputFD)
            inputFD = -1
        }
        condition.unlock()
    }

    /// Signals all in-flight pipe workers to exit, waits until every worker has drained,
    /// and closes all owned FDs exclusively. Must run off cooperative threads.
    func shutdownAndDrainAll() {
        condition.lock()
        closing = true
        inputClosed = true
        writeWakeByteLocked()
        while inFlightReads > 0 || inFlightWrites > 0 {
            condition.wait()
        }
        if inputFD >= 0 {
            _ = Darwin.close(inputFD)
            inputFD = -1
        }
        if outputFD >= 0 {
            _ = Darwin.close(outputFD)
            outputFD = -1
        }
        if wakeReadFD >= 0 {
            _ = Darwin.close(wakeReadFD)
            wakeReadFD = -1
        }
        if wakeWriteFD >= 0 {
            _ = Darwin.close(wakeWriteFD)
            wakeWriteFD = -1
        }
        condition.unlock()
    }

    private static func durationMilliseconds(_ duration: Duration) -> Int64 {
        max(
            1,
            Int64(duration.components.seconds) * 1000 +
                Int64(duration.components.attoseconds / 1_000_000_000_000_000)
        )
    }

    func writeBounded(
        _ data: Data,
        timeout: Duration,
        cancelFlag: CancellationFlag? = nil
    ) throws {
        guard !data.isEmpty else { return }
        guard let fds = beginWrite() else {
            throw OwnedFixtureProcessError.inputClosed
        }
        defer { endWrite() }

        let timeoutMs = Self.durationMilliseconds(timeout)
        let start = DispatchTime.now().uptimeNanoseconds
        try data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return }
            var offset = 0
            while offset < rawBuffer.count {
                if cancelFlag?.isCancelled == true {
                    throw CancellationError()
                }
                if isInputClosedOrClosing {
                    throw OwnedFixtureProcessError.inputClosed
                }

                let written = Darwin.write(fds.inputFD, base.advanced(by: offset), rawBuffer.count - offset)
                if written > 0 {
                    offset += written
                    continue
                }
                if written < 0 {
                    let err = errno
                    if err == EINTR { continue }
                    if err == EPIPE { throw OwnedFixtureProcessError.inputClosed }
                    if err != EAGAIN && err != EWOULDBLOCK {
                        throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
                    }
                }

                let elapsedMs = Int64((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
                let remainingMs = timeoutMs - elapsedMs
                if remainingMs <= 0 {
                    throw OwnedFixtureProcessError.writeTimeout
                }

                var pfds = [
                    pollfd(fd: fds.inputFD, events: Int16(POLLOUT), revents: 0),
                    pollfd(fd: fds.wakeReadFD, events: Int16(POLLIN), revents: 0),
                ]
                let sliceMs = Int32(min(remainingMs, 100))
                let ready = Darwin.poll(&pfds, 2, sliceMs)
                if ready < 0 {
                    if errno == EINTR { continue }
                    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                }
                if (pfds[1].revents & Int16(POLLIN)) != 0 {
                    if cancelFlag?.isCancelled == true {
                        drainWakePipeIfStillOpen()
                        throw CancellationError()
                    }
                    if isInputClosedOrClosing {
                        throw OwnedFixtureProcessError.inputClosed
                    }
                    drainWakePipeIfStillOpen()
                }
                if (pfds[0].revents & Int16(POLLERR | POLLHUP | POLLNVAL)) != 0 {
                    throw OwnedFixtureProcessError.inputClosed
                }
            }
        }
    }

    func writeBestEffort(_ data: Data, timeout: Duration) {
        _ = try? writeBounded(data, timeout: timeout, cancelFlag: nil)
    }

    func readLine(
        existing: Data,
        timeout: Duration,
        maxBytes: Int,
        cancelFlag: CancellationFlag
    ) throws -> (Data, Data) {
        guard let fds = beginRead() else {
            if !existing.isEmpty {
                return (existing, Data())
            }
            throw OwnedFixtureProcessError.unexpectedEOF
        }
        defer { endRead() }

        var current = existing
        var chunkBuffer = [UInt8](repeating: 0, count: 4096)
        let timeoutMs = Self.durationMilliseconds(timeout)
        let start = DispatchTime.now().uptimeNanoseconds

        while true {
            if let newline = current.firstIndex(of: 10) {
                let line = Data(current[..<newline])
                let rest = Data(current[(newline + 1)...])
                return (line, rest)
            }
            if current.count > maxBytes {
                throw OwnedFixtureProcessError.lineTooLarge
            }
            if cancelFlag.isCancelled {
                throw CancellationError()
            }
            if isClosing {
                throw OwnedFixtureProcessError.unexpectedEOF
            }

            let elapsedMs = Int64((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
            let remainingMs = timeoutMs - elapsedMs
            if remainingMs <= 0 {
                throw OwnedFixtureProcessError.readTimeout
            }

            var pfds = [
                pollfd(fd: fds.outputFD, events: Int16(POLLIN), revents: 0),
                pollfd(fd: fds.wakeReadFD, events: Int16(POLLIN), revents: 0),
            ]
            let sliceMs = Int32(min(remainingMs, 100))
            let ready = Darwin.poll(&pfds, 2, sliceMs)
            if ready < 0 {
                if errno == EINTR { continue }
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            if ready == 0 { continue }

            if (pfds[1].revents & Int16(POLLIN)) != 0 {
                if cancelFlag.isCancelled {
                    drainWakePipeIfStillOpen()
                    throw CancellationError()
                }
                if isClosing {
                    throw OwnedFixtureProcessError.unexpectedEOF
                }
                drainWakePipeIfStillOpen()
            }

            if (pfds[0].revents & Int16(POLLIN | POLLHUP | POLLERR)) != 0 {
                let count = Darwin.read(fds.outputFD, &chunkBuffer, chunkBuffer.count)
                if count > 0 {
                    current.append(contentsOf: chunkBuffer[..<count])
                } else if count == 0 {
                    if !current.isEmpty {
                        return (current, Data())
                    }
                    throw OwnedFixtureProcessError.unexpectedEOF
                } else {
                    let err = errno
                    if err == EINTR || err == EAGAIN || err == EWOULDBLOCK {
                        continue
                    }
                    throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
                }
            } else if (pfds[0].revents & Int16(POLLNVAL)) != 0 {
                throw OwnedFixtureProcessError.unexpectedEOF
            }
        }
    }
}

private actor PipeCommandChannel {
    private let ioState: PipeIOState
    private var buffer = Data()
    private var isBusy = false
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Error>)] = []

    init(ioState: PipeIOState) {
        self.ioState = ioState
    }

    private func acquireTurn() async throws {
        try Task.checkCancellation()
        if !isBusy {
            isBusy = true
            return
        }
        let waiterID = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                if !isBusy {
                    isBusy = true
                    continuation.resume()
                    return
                }
                waiters.append((waiterID, continuation))
            }
        } onCancel: {
            Task { await self.cancelWaiter(id: waiterID) }
        }
    }

    private func cancelWaiter(id: UUID) {
        guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
        let entry = waiters.remove(at: index)
        entry.continuation.resume(throwing: CancellationError())
    }

    private func releaseTurn() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.continuation.resume()
        } else {
            isBusy = false
        }
    }

    func sendAndReadLine(
        writeData: Data?,
        timeout: Duration,
        maxBytes: Int
    ) async throws -> Data {
        try await acquireTurn()
        defer { releaseTurn() }

        let cancelFlag = CancellationFlag()
        let io = ioState
        return try await withTaskCancellationHandler {
            if let writeData {
                try await OwnedBlockingWork.runIO {
                    try io.writeBounded(writeData, timeout: timeout, cancelFlag: cancelFlag)
                }
            }
            if let newline = buffer.firstIndex(of: 10) {
                let line = Data(buffer[..<newline])
                buffer.removeSubrange(...newline)
                return line
            }
            let existing = buffer
            buffer.removeAll(keepingCapacity: true)
            let (line, remainder) = try await OwnedBlockingWork.runIO {
                try io.readLine(
                    existing: existing,
                    timeout: timeout,
                    maxBytes: maxBytes,
                    cancelFlag: cancelFlag
                )
            }
            buffer = remainder
            return line
        } onCancel: {
            cancelFlag.cancel()
            io.wake()
        }
    }
}

/// Spawns a test fixture in its own process group (`POSIX_SPAWN_SETPGROUP`) and owns its
/// entire process tree on normal stop, timeout, cancellation, `deinit`, and runner interruption.
final class OwnedFixtureProcess: @unchecked Sendable {
    private enum State {
        case running
        case stopping
        case stopped(Int32)
    }

    let pid: pid_t
    let ownedDirectory: URL?
    let removeDirectoryOnStop: Bool

    private let groupOwner: ProcessGroupOwner
    private let ioState: PipeIOState
    private let channel: PipeCommandChannel
    private let lock = NSLock()
    private var state: State = .running
    private var stopWaiters: [CheckedContinuation<Int32, Never>] = []

    private static func makePipe(nonBlockRead: Bool, nonBlockWrite: Bool) throws -> (read: Int32, write: Int32) {
        var fds: [Int32] = [-1, -1]
        guard Darwin.pipe(&fds) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EMFILE)
        }
        let readFD = fds[0]
        let writeFD = fds[1]
        let closeBoth = {
            _ = Darwin.close(readFD)
            _ = Darwin.close(writeFD)
        }
        guard fcntl(readFD, F_SETFD, FD_CLOEXEC) == 0,
              fcntl(writeFD, F_SETFD, FD_CLOEXEC) == 0 else {
            let err = errno
            closeBoth()
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
        }
        if nonBlockRead {
            let flags = fcntl(readFD, F_GETFL)
            guard flags >= 0, fcntl(readFD, F_SETFL, flags | O_NONBLOCK) == 0 else {
                let err = errno
                closeBoth()
                throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
            }
        }
        if nonBlockWrite {
            let flags = fcntl(writeFD, F_GETFL)
            guard flags >= 0, fcntl(writeFD, F_SETFL, flags | O_NONBLOCK) == 0 else {
                let err = errno
                closeBoth()
                throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
            }
        }
        _ = fcntl(writeFD, F_SETNOSIGPIPE, 1)
        return (readFD, writeFD)
    }

    private struct SpawnedHandles: @unchecked Sendable {
        let pid: pid_t
        let groupOwner: ProcessGroupOwner
        let ioState: PipeIOState
    }

    private static func spawnSync(
        executablePath: String,
        arguments: [String],
        currentDirectoryURL: URL,
        environment: [String: String],
        stderrFD: Int32,
        ownedDirectory: URL?,
        removeDirectoryOnStop: Bool,
        registry: FixtureGroupRegistry
    ) throws -> SpawnedHandles {
        let inputPipe = try makePipe(nonBlockRead: false, nonBlockWrite: true)
        let outputPipe: (read: Int32, write: Int32)
        do {
            outputPipe = try makePipe(nonBlockRead: true, nonBlockWrite: false)
        } catch {
            _ = Darwin.close(inputPipe.read)
            _ = Darwin.close(inputPipe.write)
            throw error
        }
        let wakePipe: (read: Int32, write: Int32)
        do {
            wakePipe = try makePipe(nonBlockRead: true, nonBlockWrite: true)
        } catch {
            _ = Darwin.close(inputPipe.read)
            _ = Darwin.close(inputPipe.write)
            _ = Darwin.close(outputPipe.read)
            _ = Darwin.close(outputPipe.write)
            throw error
        }

        let closeAllPipes = {
            _ = Darwin.close(inputPipe.read)
            _ = Darwin.close(inputPipe.write)
            _ = Darwin.close(outputPipe.read)
            _ = Darwin.close(outputPipe.write)
            _ = Darwin.close(wakePipe.read)
            _ = Darwin.close(wakePipe.write)
        }

        var attr: posix_spawnattr_t?
        guard posix_spawnattr_init(&attr) == 0 else {
            let err = errno
            closeAllPipes()
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EINVAL)
        }
        defer { posix_spawnattr_destroy(&attr) }

        var defaultSignals = sigset_t()
        sigemptyset(&defaultSignals)
        sigaddset(&defaultSignals, SIGINT)
        sigaddset(&defaultSignals, SIGTERM)

        let flags = Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF)
        guard posix_spawnattr_setflags(&attr, flags) == 0,
              posix_spawnattr_setpgroup(&attr, 0) == 0,
              posix_spawnattr_setsigdefault(&attr, &defaultSignals) == 0 else {
            let err = errno
            closeAllPipes()
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EINVAL)
        }

        var actions: posix_spawn_file_actions_t?
        guard posix_spawn_file_actions_init(&actions) == 0 else {
            let err = errno
            closeAllPipes()
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EINVAL)
        }
        defer { posix_spawn_file_actions_destroy(&actions) }

        let addFD: (Int32, Int32) -> Int32 = { source, target in
            source == target
                ? posix_spawn_file_actions_addinherit_np(&actions, target)
                : posix_spawn_file_actions_adddup2(&actions, source, target)
        }
        guard addFD(inputPipe.read, STDIN_FILENO) == 0,
              addFD(outputPipe.write, STDOUT_FILENO) == 0,
              addFD(stderrFD, STDERR_FILENO) == 0,
              posix_spawn_file_actions_addchdir(&actions, currentDirectoryURL.path) == 0 else {
            let err = errno
            closeAllPipes()
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EINVAL)
        }

        let fullArgv = [executablePath] + arguments
        let cArgv: [UnsafeMutablePointer<CChar>?] = fullArgv.map { strdup($0) } + [nil]
        defer { for ptr in cArgv { if let ptr { free(ptr) } } }

        let envStrings = environment.map { "\($0.key)=\($0.value)" }
        let cEnvp: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) } + [nil]
        defer { for ptr in cEnvp { if let ptr { free(ptr) } } }

        let groupOwner: ProcessGroupOwner
        do {
            groupOwner = try registry.spawnAndRegister {
                var spawnedPid: pid_t = 0
                let spawnResult = executablePath.withCString { path in
                    posix_spawn(&spawnedPid, path, &actions, &attr, cArgv, cEnvp)
                }
                guard spawnResult == 0, spawnedPid > 0 else {
                    throw OwnedFixtureProcessError.spawnFailed(spawnResult)
                }
                return spawnedPid
            }
        } catch {
            closeAllPipes()
            if removeDirectoryOnStop, let ownedDirectory {
                try? FileManager.default.removeItem(at: ownedDirectory)
            }
            throw error
        }

        _ = Darwin.close(inputPipe.read)
        _ = Darwin.close(outputPipe.write)

        return SpawnedHandles(
            pid: groupOwner.pid,
            groupOwner: groupOwner,
            ioState: PipeIOState(
                inputFD: inputPipe.write,
                outputFD: outputPipe.read,
                wakeReadFD: wakePipe.read,
                wakeWriteFD: wakePipe.write
            )
        )
    }

    init(
        executablePath: String = "/usr/bin/env",
        arguments: [String],
        currentDirectoryURL: URL,
        environment: [String: String],
        standardError: FileHandle? = nil,
        ownedDirectory: URL? = nil,
        removeDirectoryOnStop: Bool = true,
        registry: FixtureGroupRegistry = ActiveFixtureGroups.shared
    ) async throws {
        guard !executablePath.isEmpty else {
            throw OwnedFixtureProcessError.invalidArguments
        }
        self.ownedDirectory = ownedDirectory
        self.removeDirectoryOnStop = removeDirectoryOnStop

        let stderrFD = standardError?.fileDescriptor ?? STDERR_FILENO
        let retainedStderr = OwnedBlockingWork.UncheckedTransfer(standardError)
        let handles = try await OwnedBlockingWork.runIO {
            defer { _ = retainedStderr.value }
            return try Self.spawnSync(
                executablePath: executablePath,
                arguments: arguments,
                currentDirectoryURL: currentDirectoryURL,
                environment: environment,
                stderrFD: stderrFD,
                ownedDirectory: ownedDirectory,
                removeDirectoryOnStop: removeDirectoryOnStop,
                registry: registry
            )
        }

        self.pid = handles.pid
        self.groupOwner = handles.groupOwner
        self.ioState = handles.ioState
        self.channel = PipeCommandChannel(ioState: handles.ioState)
    }

    deinit {
        let shouldClean: Bool = lock.withLock {
            switch state {
            case .running:
                state = .stopping
                return true
            case .stopping, .stopped:
                return false
            }
        }
        if shouldClean {
            // Never block the releasing Swift cooperative executor with sleeps or waitpid.
            // Dispatch bounded teardown onto the dedicated IO cleanup queue; ActiveFixtureGroups
            // remains armed until terminateAndReapSync unregisters right before waitpid.
            let owner = groupOwner
            let io = ioState
            let directoryToRemove = removeDirectoryOnStop ? ownedDirectory : nil
            OwnedBlockingWork.dispatchDetachedIO {
                _ = Self.terminateAndReapSync(
                    groupOwner: owner,
                    ioState: io,
                    gracefulData: nil,
                    graceTimeout: .milliseconds(250),
                    termTimeout: .milliseconds(500),
                    ownedDirectory: directoryToRemove
                )
            }
        }
    }

    var isRunning: Bool {
        let current = lock.withLock { state }
        if case .stopped = current { return false }
        return groupOwner.isRunning()
    }

    var terminationStatus: Int32 {
        let current = lock.withLock { state }
        if case .stopped(let code) = current { return code }
        return -1
    }

    func write(_ data: Data, timeout: Duration = .seconds(5)) async throws {
        let running: Bool = lock.withLock {
            if case .running = state { return true }
            return false
        }
        guard running else { throw OwnedFixtureProcessError.inputClosed }
        let io = ioState
        let cancelFlag = CancellationFlag()
        try await withTaskCancellationHandler {
            try await OwnedBlockingWork.runIO {
                try io.writeBounded(data, timeout: timeout, cancelFlag: cancelFlag)
            }
        } onCancel: {
            cancelFlag.cancel()
            io.wake()
        }
    }

    func writeLine(_ text: String, timeout: Duration = .seconds(5)) async throws {
        try await write(Data((text + "\n").utf8), timeout: timeout)
    }

    func writeJSONLine(_ payload: [String: Any], timeout: Duration = .seconds(5)) async throws {
        let data = try Self.encodeJSONLine(payload)
        try await write(data, timeout: timeout)
    }

    func closeInput() {
        ioState.closeInput()
    }

    static func decodeJSONObject(_ line: Data) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: line) as? [String: Any] else {
            throw CocoaError(.coderReadCorrupt)
        }
        return object
    }

    static func encodeJSONLine(_ payload: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: payload) + Data([10])
    }

    private func performChannelOperation(
        writeData: Data?,
        timeout: Duration,
        maxBytes: Int
    ) async throws -> Data {
        do {
            return try await channel.sendAndReadLine(writeData: writeData, timeout: timeout, maxBytes: maxBytes)
        } catch is CancellationError {
            _ = await stop(graceTimeout: .milliseconds(250), termTimeout: .milliseconds(500))
            throw CancellationError()
        } catch OwnedFixtureProcessError.readTimeout {
            _ = await stop(graceTimeout: .milliseconds(250), termTimeout: .milliseconds(500))
            throw OwnedFixtureProcessError.readTimeout
        } catch OwnedFixtureProcessError.writeTimeout {
            _ = await stop(graceTimeout: .milliseconds(250), termTimeout: .milliseconds(500))
            throw OwnedFixtureProcessError.writeTimeout
        }
    }

    func readLineData(timeout: Duration = .seconds(35), maxBytes: Int = 65_536) async throws -> Data {
        try await performChannelOperation(writeData: nil, timeout: timeout, maxBytes: maxBytes)
    }

    @MainActor
    func readJSONObject(timeout: Duration = .seconds(35), maxBytes: Int = 65_536) async throws -> [String: Any] {
        let line = try await readLineData(timeout: timeout, maxBytes: maxBytes)
        return try Self.decodeJSONObject(line)
    }

    func sendAndReadLineData(
        _ data: Data,
        timeout: Duration = .seconds(35),
        maxBytes: Int = 65_536
    ) async throws -> Data {
        try await performChannelOperation(writeData: data, timeout: timeout, maxBytes: maxBytes)
    }

    @MainActor
    func commandJSON(
        _ payload: [String: Any],
        timeout: Duration = .seconds(35),
        maxBytes: Int = 65_536
    ) async throws -> [String: Any] {
        let data = try Self.encodeJSONLine(payload)
        let line = try await sendAndReadLineData(data, timeout: timeout, maxBytes: maxBytes)
        return try Self.decodeJSONObject(line)
    }

    /// Immediately sends `SIGTERM` to the entire fixture process group if still active.
    func terminateGroup() {
        groupOwner.signalGroup(SIGTERM)
    }

    @discardableResult
    func stop(
        gracefulData: Data? = nil,
        graceTimeout: Duration = .seconds(5),
        termTimeout: Duration = .seconds(2)
    ) async -> Int32 {
        enum Action {
            case alreadyStopped(Int32)
            case waitExisting
            case runStop
        }
        let action: Action = lock.withLock {
            switch state {
            case .stopped(let code):
                return .alreadyStopped(code)
            case .stopping:
                return .waitExisting
            case .running:
                state = .stopping
                return .runStop
            }
        }
        switch action {
        case .alreadyStopped(let code):
            return code
        case .waitExisting:
            return await withCheckedContinuation { continuation in
                lock.withLock {
                    if case .stopped(let code) = state {
                        continuation.resume(returning: code)
                    } else {
                        stopWaiters.append(continuation)
                    }
                }
            }
        case .runStop:
            break
        }

        let owner = groupOwner
        let io = ioState
        let directoryToRemove = removeDirectoryOnStop ? ownedDirectory : nil
        let exitCode = await OwnedBlockingWork.runIONoThrow {
            Self.terminateAndReapSync(
                groupOwner: owner,
                ioState: io,
                gracefulData: gracefulData,
                graceTimeout: graceTimeout,
                termTimeout: termTimeout,
                ownedDirectory: directoryToRemove
            )
        }

        let waiters: [CheckedContinuation<Int32, Never>] = lock.withLock {
            state = .stopped(exitCode)
            let list = stopWaiters
            stopWaiters.removeAll()
            return list
        }
        for waiter in waiters {
            waiter.resume(returning: exitCode)
        }
        return exitCode
    }

    private static func durationSeconds(_ duration: Duration) -> TimeInterval {
        TimeInterval(duration.components.seconds) + TimeInterval(duration.components.attoseconds) / 1e18
    }

    private static func terminateAndReapSync(
        groupOwner: ProcessGroupOwner,
        ioState: PipeIOState,
        gracefulData: Data?,
        graceTimeout: Duration,
        termTimeout: Duration,
        ownedDirectory: URL?
    ) -> Int32 {
        if let gracefulData {
            // Bound the best-effort graceful write so a full stdin pipe cannot stall stop().
            let writeCapSeconds = min(max(0.05, durationSeconds(graceTimeout)), 0.25)
            ioState.writeBestEffort(gracefulData, timeout: .milliseconds(Int64(writeCapSeconds * 1000)))
        }
        ioState.closeInputAndDrainWrites()

        let graceDeadline = Date().addingTimeInterval(max(0, durationSeconds(graceTimeout)))
        while Date() < graceDeadline {
            if groupOwner.hasExitedUnreaped() && !groupOwner.hasLivingGroupMembers() {
                break
            }
            usleep(15_000)
        }

        if !groupOwner.hasExitedUnreaped() || groupOwner.hasLivingGroupMembers() {
            groupOwner.signalGroup(SIGTERM)
            let termDeadline = Date().addingTimeInterval(max(0, durationSeconds(termTimeout)))
            while Date() < termDeadline {
                if groupOwner.hasExitedUnreaped() && !groupOwner.hasLivingGroupMembers() {
                    break
                }
                usleep(15_000)
            }
        }

        if !groupOwner.hasExitedUnreaped() || groupOwner.hasLivingGroupMembers() {
            groupOwner.signalGroup(SIGKILL)
            let killDeadline = Date().addingTimeInterval(1.0)
            while Date() < killDeadline {
                if groupOwner.hasExitedUnreaped() && !groupOwner.hasLivingGroupMembers() {
                    break
                }
                usleep(10_000)
            }
        }

        // Cancel and drain all in-flight pipe workers BEFORE closing stdout/stdin descriptors.
        ioState.shutdownAndDrainAll()

        // Unregister and permanently retire all signal paths BEFORE waitpid releases the leader PID.
        var status: Int32 = 0
        if groupOwner.retireForReap() {
            while Darwin.waitpid(groupOwner.pid, &status, 0) < 0 && errno == EINTR {}
        }

        if let ownedDirectory {
            try? FileManager.default.removeItem(at: ownedDirectory)
        }

        let signalPart = status & 0x7f
        if signalPart == 0 {
            return (status >> 8) & 0xff
        }
        return 128 + signalPart
    }
}
#endif
