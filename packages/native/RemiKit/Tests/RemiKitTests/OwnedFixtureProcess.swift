import Darwin
import Foundation
import Synchronization

#if os(macOS)
enum OwnedFixtureProcessError: Error {
    case spawnFailed(Int32)
    case readTimeout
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

/// Async-signal-safe registry of active fixture process groups (`pgid == pid`).
/// Ensures `atexit`, `SIGINT`, and `SIGTERM` terminate every owned process group
/// if the test runner exits or is interrupted unexpectedly.
private enum ActiveFixtureGroups {
    private final class AtomicSlotTable: @unchecked Sendable {
        let capacity: Int
        let base: UnsafeMutablePointer<Atomic<Int32>>
        init(capacity: Int) {
            self.capacity = capacity
            self.base = UnsafeMutablePointer<Atomic<Int32>>.allocate(capacity: capacity)
            for index in 0..<capacity {
                (self.base + index).initialize(to: Atomic<Int32>(0))
            }
        }
    }

    private static let capacity = 128
    private static let slots = AtomicSlotTable(capacity: capacity)

    nonisolated(unsafe) private static var previousSIGINT: sig_t?
    nonisolated(unsafe) private static var previousSIGTERM: sig_t?

    private static func isIgnoredSignalHandler(_ handler: sig_t?) -> Bool {
        unsafeBitCast(handler, to: UnsafeRawPointer?.self) == unsafeBitCast(SIG_IGN, to: UnsafeRawPointer?.self)
    }

    private static let installOnce: Void = {
        atexit {
            ActiveFixtureGroups.terminateAllSynchronously()
        }
        let handler: @convention(c) (Int32) -> Void = { signalNumber in
            for index in 0..<ActiveFixtureGroups.capacity {
                let pgid = ActiveFixtureGroups.slots.base[index].load(ordering: .relaxed)
                if pgid > 1 {
                    _ = Darwin.kill(-pgid, SIGTERM)
                }
            }
            let prior = signalNumber == SIGINT ? ActiveFixtureGroups.previousSIGINT : ActiveFixtureGroups.previousSIGTERM
            if let prior {
                _ = Darwin.signal(signalNumber, prior)
            } else {
                _ = Darwin.signal(signalNumber, SIG_DFL)
            }
            _ = Darwin.raise(signalNumber)
        }
        let priorINT = Darwin.signal(SIGINT, handler)
        if isIgnoredSignalHandler(priorINT) {
            _ = Darwin.signal(SIGINT, SIG_IGN)
        } else {
            previousSIGINT = priorINT
        }
        let priorTERM = Darwin.signal(SIGTERM, handler)
        if isIgnoredSignalHandler(priorTERM) {
            _ = Darwin.signal(SIGTERM, SIG_IGN)
        } else {
            previousSIGTERM = priorTERM
        }
    }()

    static func register(_ pgid: pid_t) {
        _ = installOnce
        guard pgid > 1 else { return }
        for index in 0..<capacity {
            let (exchanged, _) = slots.base[index].compareExchange(
                expected: 0,
                desired: pgid,
                ordering: .acquiringAndReleasing
            )
            if exchanged { return }
        }
    }

    static func unregister(_ pgid: pid_t) {
        guard pgid > 1 else { return }
        for index in 0..<capacity {
            let (exchanged, _) = slots.base[index].compareExchange(
                expected: pgid,
                desired: 0,
                ordering: .acquiringAndReleasing
            )
            if exchanged { return }
        }
    }

    private static func terminateAllSynchronously() {
        var active: [pid_t] = []
        for index in 0..<capacity {
            let pgid = slots.base[index].exchange(0, ordering: .acquiringAndReleasing)
            if pgid > 1 {
                active.append(pgid)
                _ = Darwin.kill(-pgid, SIGTERM)
            }
        }
        guard !active.isEmpty else { return }
        let deadline = Date().addingTimeInterval(0.5)
        while Date() < deadline && active.contains(where: { Darwin.kill(-$0, 0) == 0 }) {
            usleep(10_000)
        }
        for pgid in active {
            if Darwin.kill(-pgid, 0) == 0 {
                _ = Darwin.kill(-pgid, SIGKILL)
            }
            var status: Int32 = 0
            _ = Darwin.waitpid(pgid, &status, WNOHANG)
        }
    }
}

private actor PipeCommandChannel {
    private let outputFD: Int32
    private let inputHandle: FileHandle
    private var buffer = Data()
    private var tail: Task<Void, Never>?

    init(inputHandle: FileHandle, outputFD: Int32) {
        self.inputHandle = inputHandle
        self.outputFD = outputFD
    }

    func sendAndReadLine(
        writeData: Data?,
        timeout: Duration,
        maxBytes: Int
    ) async throws -> Data {
        let prior = tail
        let job = Task<Data, Error> {
            await prior?.value
            if let writeData {
                try inputHandle.write(contentsOf: writeData)
            }
            return try await readLine(timeout: timeout, maxBytes: maxBytes)
        }
        tail = Task { _ = try? await job.value }
        return try await job.value
    }

    private func readLine(timeout: Duration, maxBytes: Int) async throws -> Data {
        if let newline = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<newline])
            buffer.removeSubrange(...newline)
            return line
        }
        let fd = outputFD
        let existing = buffer
        buffer.removeAll(keepingCapacity: true)
        let cancelFlag = CancellationFlag()
        let timeoutMs = max(
            1,
            Int64(timeout.components.seconds) * 1000 + Int64(timeout.components.attoseconds / 1_000_000_000_000_000)
        )
        let (line, remainder) = try await withTaskCancellationHandler {
            try await OwnedBlockingWork.runIO { () throws -> (Data, Data) in
                var current = existing
                var chunkBuffer = [UInt8](repeating: 0, count: 4096)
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
                    let elapsedMs = Int64((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
                    let remainingMs = timeoutMs - elapsedMs
                    if remainingMs <= 0 {
                        throw OwnedFixtureProcessError.readTimeout
                    }
                    var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                    let sliceMs = Int32(min(remainingMs, 200))
                    let ready = Darwin.poll(&pfd, 1, sliceMs)
                    if ready < 0 {
                        if errno == EINTR { continue }
                        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                    }
                    if ready == 0 { continue }
                    let count = Darwin.read(fd, &chunkBuffer, chunkBuffer.count)
                    if count > 0 {
                        current.append(contentsOf: chunkBuffer[..<count])
                    } else if count == 0 {
                        if !current.isEmpty {
                            return (current, Data())
                        }
                        throw OwnedFixtureProcessError.unexpectedEOF
                    } else if errno == EINTR || errno == EAGAIN {
                        continue
                    } else {
                        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                    }
                }
            }
        } onCancel: {
            cancelFlag.cancel()
        }
        buffer = remainder
        return line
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

    private let inputWriteHandle: FileHandle
    private let outputReadHandle: FileHandle
    private let channel: PipeCommandChannel
    private let lock = NSLock()
    private var state: State = .running
    private var inputClosed = false
    private var stopWaiters: [CheckedContinuation<Int32, Never>] = []

    init(
        executablePath: String = "/usr/bin/env",
        arguments: [String],
        currentDirectoryURL: URL,
        environment: [String: String],
        standardError: FileHandle? = nil,
        ownedDirectory: URL? = nil,
        removeDirectoryOnStop: Bool = true
    ) throws {
        guard !executablePath.isEmpty else {
            throw OwnedFixtureProcessError.invalidArguments
        }
        self.ownedDirectory = ownedDirectory
        self.removeDirectoryOnStop = removeDirectoryOnStop

        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let inputReadFD = inputPipe.fileHandleForReading.fileDescriptor
        let inputWriteFD = inputPipe.fileHandleForWriting.fileDescriptor
        let outputReadFD = outputPipe.fileHandleForReading.fileDescriptor
        let outputWriteFD = outputPipe.fileHandleForWriting.fileDescriptor
        let stderrFD = standardError?.fileDescriptor ?? STDERR_FILENO

        _ = fcntl(inputWriteFD, F_SETNOSIGPIPE, 1)

        var attr: posix_spawnattr_t?
        guard posix_spawnattr_init(&attr) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EINVAL)
        }
        defer { posix_spawnattr_destroy(&attr) }
        let flags = Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT)
        guard posix_spawnattr_setflags(&attr, flags) == 0,
              posix_spawnattr_setpgroup(&attr, 0) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EINVAL)
        }

        var actions: posix_spawn_file_actions_t?
        guard posix_spawn_file_actions_init(&actions) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EINVAL)
        }
        defer { posix_spawn_file_actions_destroy(&actions) }

        let addFD: (Int32, Int32) -> Int32 = { source, target in
            source == target
                ? posix_spawn_file_actions_addinherit_np(&actions, target)
                : posix_spawn_file_actions_adddup2(&actions, source, target)
        }
        guard addFD(inputReadFD, STDIN_FILENO) == 0,
              addFD(outputWriteFD, STDOUT_FILENO) == 0,
              addFD(stderrFD, STDERR_FILENO) == 0,
              posix_spawn_file_actions_addchdir(&actions, currentDirectoryURL.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EINVAL)
        }

        let fullArgv = [executablePath] + arguments
        let cArgv: [UnsafeMutablePointer<CChar>?] = fullArgv.map { strdup($0) } + [nil]
        defer { for ptr in cArgv { if let ptr { free(ptr) } } }

        let envStrings = environment.map { "\($0.key)=\($0.value)" }
        let cEnvp: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) } + [nil]
        defer { for ptr in cEnvp { if let ptr { free(ptr) } } }

        var spawnedPid: pid_t = 0
        let spawnResult = executablePath.withCString { path in
            posix_spawn(&spawnedPid, path, &actions, &attr, cArgv, cEnvp)
        }

        try? inputPipe.fileHandleForReading.close()
        try? outputPipe.fileHandleForWriting.close()

        guard spawnResult == 0, spawnedPid > 0 else {
            try? inputPipe.fileHandleForWriting.close()
            try? outputPipe.fileHandleForReading.close()
            if removeDirectoryOnStop, let ownedDirectory {
                try? FileManager.default.removeItem(at: ownedDirectory)
            }
            throw OwnedFixtureProcessError.spawnFailed(spawnResult)
        }

        self.pid = spawnedPid
        self.inputWriteHandle = inputPipe.fileHandleForWriting
        self.outputReadHandle = outputPipe.fileHandleForReading
        self.channel = PipeCommandChannel(
            inputHandle: inputPipe.fileHandleForWriting,
            outputFD: outputReadFD
        )
        ActiveFixtureGroups.register(spawnedPid)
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
            let status = Self.terminateAndReapSync(
                pid: pid,
                closeInput: { self.closeInput() },
                outputReadHandle: outputReadHandle,
                graceTimeout: .milliseconds(250),
                termTimeout: .milliseconds(500),
                ownedDirectory: removeDirectoryOnStop ? ownedDirectory : nil
            )
            lock.withLock { state = .stopped(status) }
        }
    }

    var isRunning: Bool {
        let current = lock.withLock { state }
        if case .stopped = current { return false }
        var info = siginfo_t()
        let rc = waitid(P_PID, id_t(pid), &info, WEXITED | WNOHANG | WNOWAIT)
        if rc == 0 {
            return info.si_pid == 0
        }
        return false
    }

    var terminationStatus: Int32 {
        let current = lock.withLock { state }
        if case .stopped(let code) = current { return code }
        return -1
    }

    func write(_ data: Data) throws {
        let closed = lock.withLock {
            if case .running = state { return inputClosed }
            return true
        }
        guard !closed else { throw OwnedFixtureProcessError.inputClosed }
        try inputWriteHandle.write(contentsOf: data)
    }

    func writeLine(_ text: String) throws {
        try write(Data((text + "\n").utf8))
    }

    func writeJSONLine(_ payload: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: payload) + Data([10])
        try write(data)
    }

    func closeInput() {
        lock.withLock {
            guard !inputClosed else { return }
            inputClosed = true
            try? inputWriteHandle.close()
        }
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

    func readLineData(timeout: Duration = .seconds(35), maxBytes: Int = 65_536) async throws -> Data {
        try await channel.sendAndReadLine(writeData: nil, timeout: timeout, maxBytes: maxBytes)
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
        try await channel.sendAndReadLine(writeData: data, timeout: timeout, maxBytes: maxBytes)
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

    /// Immediately sends `SIGTERM` to the entire fixture process group.
    func terminateGroup() {
        let isStopped = lock.withLock {
            if case .stopped = state { return true }
            return false
        }
        guard !isStopped else { return }
        _ = Darwin.kill(-pid, SIGTERM)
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

        let box = OwnedBlockingWork.UncheckedTransfer(self)
        let exitCode = await OwnedBlockingWork.runIONoThrow {
            let instance = box.value
            if let gracefulData {
                instance.writeBestEffort(gracefulData)
            }
            return Self.terminateAndReapSync(
                pid: instance.pid,
                closeInput: { instance.closeInput() },
                outputReadHandle: instance.outputReadHandle,
                graceTimeout: graceTimeout,
                termTimeout: termTimeout,
                ownedDirectory: instance.removeDirectoryOnStop ? instance.ownedDirectory : nil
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

    private func writeBestEffort(_ data: Data) {
        let handleToWrite: FileHandle? = lock.withLock {
            inputClosed ? nil : inputWriteHandle
        }
        _ = try? handleToWrite?.write(contentsOf: data)
    }

    private static func durationSeconds(_ duration: Duration) -> TimeInterval {
        TimeInterval(duration.components.seconds) + TimeInterval(duration.components.attoseconds) / 1e18
    }

    private static func hasExitedUnreaped(_ pid: pid_t) -> Bool {
        var info = siginfo_t()
        let rc = waitid(P_PID, id_t(pid), &info, WEXITED | WNOHANG | WNOWAIT)
        if rc == 0 {
            return info.si_pid == pid
        }
        return true
    }

    private static func groupHasLivingMembers(_ pgid: pid_t) -> Bool {
        Darwin.kill(-pgid, 0) == 0
    }

    private static func terminateAndReapSync(
        pid: pid_t,
        closeInput: () -> Void,
        outputReadHandle: FileHandle,
        graceTimeout: Duration,
        termTimeout: Duration,
        ownedDirectory: URL?
    ) -> Int32 {
        closeInput()

        let graceDeadline = Date().addingTimeInterval(max(0, durationSeconds(graceTimeout)))
        while Date() < graceDeadline {
            if hasExitedUnreaped(pid) && !groupHasLivingMembers(pid) {
                break
            }
            usleep(15_000)
        }

        if !hasExitedUnreaped(pid) || groupHasLivingMembers(pid) {
            _ = Darwin.kill(-pid, SIGTERM)
            let termDeadline = Date().addingTimeInterval(max(0, durationSeconds(termTimeout)))
            while Date() < termDeadline {
                if hasExitedUnreaped(pid) && !groupHasLivingMembers(pid) {
                    break
                }
                usleep(15_000)
            }
        }

        if !hasExitedUnreaped(pid) || groupHasLivingMembers(pid) {
            _ = Darwin.kill(-pid, SIGKILL)
            let killDeadline = Date().addingTimeInterval(1.0)
            while Date() < killDeadline {
                if hasExitedUnreaped(pid) && !groupHasLivingMembers(pid) {
                    break
                }
                usleep(10_000)
            }
        }

        var status: Int32 = 0
        while Darwin.waitpid(pid, &status, 0) < 0 && errno == EINTR {}
        ActiveFixtureGroups.unregister(pid)
        try? outputReadHandle.close()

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
