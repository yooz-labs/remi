import CryptoKit
import Darwin
import Dispatch
import Foundation
import Security
import Testing
@testable import RemiKit
@testable import RemiPush

/// A malformed inbound image-family frame surfaces from `handle` as a `WireFrameError`
/// (the `.invalid` case is rethrown as-is). It must reject the direct socket, never count as
/// transport loss that retries or falls back.
struct ImageFrameViolationTests {
    @Test func malformedImageFrameErrorsAreLocalProtocolViolations() {
        for error in [WireFrameError.invalid("shape") as any Error, WireFrameError.malformedJSON, WireFrameError.oversize] {
            #expect(RemiConnection.isLocalProtocolViolation(error))
            #expect(!RemiConnection.shouldRetryDirectFailure(error: error, deadlineUnreachable: false, wasAdmitted: true))
            #expect(!RemiConnection.shouldRetryDirectFailure(error: error, deadlineUnreachable: false, wasAdmitted: false))
        }
    }
}

#if os(macOS) && DEBUG
private final class OwnedAdvertisedCapabilities: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [String] = []
    func set(_ value: [String]) { lock.lock(); stored = value; lock.unlock() }
    var value: [String] { lock.lock(); defer { lock.unlock() }; return stored }
}
private actor OwnedImageSendGate {
    var entered = false
    var released = false
    func hold() async throws {
        entered = true
        while !released { try await Task.sleep(for: .milliseconds(5)) }
    }
    func release() { released = true }
}

private struct ImageSourceUncheckedBox<Value>: @unchecked Sendable {
    let value: Value
}

private struct PreparedImageInstallation: @unchecked Sendable {
    let parent: URL
    let service: String
    let account: String
    let installation: ImageInstallationOwner
    let id: UUID
}

@Suite(.serialized) struct ImageBeginSourceTLSTests {
    private enum Failure: Error { case deadline }

    private static func configureProcess(_ process: Process, script: URL, arguments: [String],
                                         bunExecutable: String?) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-recovery-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let bin = directory.appendingPathComponent("bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        for name in ["claude", "codex"] {
            try Data("#!/bin/sh\nexit 88\n".utf8).write(to: bin.appendingPathComponent(name))
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bin.appendingPathComponent(name).path)
        }
        let inherited = (ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin")
            .split(separator: ":").filter { $0.hasPrefix("/") }.joined(separator: ":")
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = [bunExecutable ?? "bun", script.path] + arguments
        process.currentDirectoryURL = directory
        process.environment = ["HOME": directory.path, "REMI_HOME": directory.appendingPathComponent("state").path,
            "PATH": bin.path + ":" + inherited, "TMPDIR": FileManager.default.temporaryDirectory.path]
        return directory
    }

    @Test(arguments: [("fixture.png", "insert"), ("fixture.jpg", "insert"), ("fixture.png", "cancel"),
                      ("fixture.png", "stale"), ("fixture.png", "disconnect"), ("fixture.png", "timeout"),
                      ("fixture.png", "lost")])
    func ownedSourceStagesAndExplicitlyInsertsImageWithoutEnter(_ scenario: (String, String)) async throws {
        let (filename, mode) = scenario
        let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let script = tests.appendingPathComponent("Integration/image-staging-source-fixture.ts")
        let repository = tests.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let bytes = try Data(contentsOf: repository.appendingPathComponent("packages/shared/tests/fixtures/image-staging/\(filename)"))
        let identity = ClientIdentity()
        let process = Process()
        let own = try Self.configureProcess(process, script: script,
            arguments: [identity.publicIdentity.publicKey], bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let input = Pipe(), output = Pipe()
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-staging-source.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        process.standardInput = input; process.standardOutput = output; process.standardError = errors
        try process.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(60))
            if !Task.isCancelled, process.isRunning { process.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        var testSession: URLSession?
        func stop() async {
            await connection?.stop()
            testSession?.invalidateAndCancel()
            if process.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            while process.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            let end = ContinuousClock.now.advanced(by: .seconds(3))
            while process.isRunning, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(!process.isRunning)
            try? errors.close()
        }
        let writer = ImageSourceUncheckedBox(value: input.fileHandleForWriting)
        let reader = ImageSourceUncheckedBox(value: output.fileHandleForReading)
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let sessionID = try #require(ready["sessionId"] as? String)
            let bindingID = try #require(ready["bindingId"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let session = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            testSession = session
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "wss://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey), identity: identity,
                stateHandler: { _ in }, eventHandler: { _ in })
            connection = client
            try await client.useOwnedTestSession(session)
            try await client.enableOwnedImageFixture()
            await client.start()
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: sessionID)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: bindingID)
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: filename.hasSuffix(".png") ? .png : .jpeg,
                byteLength: bytes.count, digest: WireGuards.encodeBase64URL(Data(SHA256.hash(data: bytes))))
            try await until { await client.imageBeginAuthority(for: begin, machineKey: machineKey) != nil }
            try await withPreparedInstallation(payload: bytes, begin: begin, machineKey: machineKey) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                if mode == "lost" {
                    // The begin entered the socket and its send then failed: the operation it
                    // created is disconnected, so no later reply can advance it.
                    try await client.ownedSetImageAfterSend { throw Failure.deadline }
                    await transfer.begin()
                    #expect(transfer.state == .uncertain)
                    let captured = await client.imageBeginAuthority(for: begin, machineKey: machineKey)
                    let authority = try #require(captured)
                    #expect(await client.imageBeginProgress(authority: authority) == .uncertain)
                    try await Task.sleep(for: .milliseconds(200))
                    #expect(await client.imageBeginProgress(authority: authority) == .uncertain)
                    try await client.ownedSetImageAfterSend(nil)
                    let lost = try await stats(writer: writer, reader: reader)
                    #expect(lost["begins"] as? Int == 1)
                    #expect(lost["chunks"] as? Int == 0)
                    #expect(installation.journal.snapshot.records.first?.exposure == .partialPossible)
                    return
                }
                await transfer.begin()
                let deadline = ContinuousClock.now.advanced(by: .seconds(20))
                while ContinuousClock.now < deadline {
                    await transfer.refresh()
                    switch transfer.state {
                    case .awaitingChunk: await transfer.sendNextChunk()
                    case .readyForComplete: await transfer.complete()
                    case .staged: break
                    case .refused, .uncertain, .notInvokedCleanupPending: throw Failure.deadline
                    default: break
                    }
                    if case .staged = transfer.state { break }
                    try await Task.sleep(for: .milliseconds(10))
                }
                guard case .staged(let stagedExpiry) = transfer.state else { throw Failure.deadline }
                let observed = try await stats(writer: writer, reader: reader)
                #expect(observed["begins"] as? Int == 1)
                #expect(observed["chunks"] as? Int == (bytes.count + ImageStagingLimits.chunkBytes - 1) / ImageStagingLimits.chunkBytes)
                #expect(observed["completes"] as? Int == 1)
                #expect(observed["staged"] as? Int == 1)
                #expect(installation.journal.snapshot.localSnapshotID == nil)
                if mode == "cancel" {
                    let cancelGate = OwnedImageSendGate()
                    try await client.ownedSetImageBeforeSend { try await cancelGate.hold() }
                    let inserting = Task { await transfer.addToDraft() }
                    do { try await until { await cancelGate.entered } }
                    catch { await cancelGate.release(); await inserting.value; throw error }
                    transfer.cancel()
                    #expect(transfer.state == .insertionUncertain(expiry: stagedExpiry))
                    await cancelGate.release()
                    await inserting.value
                    try await client.ownedSetImageBeforeSend(nil)
                    await transfer.addToDraft()
                    let cancelled = try await stats(writer: writer, reader: reader)
                    #expect(cancelled["insertions"] as? Int == 0)
                    #expect(cancelled["outputBytes"] as? Int == 0)
                    #expect(installation.journal.snapshot.records.first?.exposure == .insertionUncertain(expiry: stagedExpiry))
                    return
                }
                if mode == "stale" {
                    let rotated = try await Self.sendControl("rotate-binding\n", writer: writer, reader: reader)
                    #expect(rotated["rotated"] as? Bool == true)
                    await transfer.addToDraft()
                    try await until {
                        await transfer.refresh()
                        if case .insertionRefused = transfer.state { return true }
                        return false
                    }
                    #expect(transfer.state == .insertionRefused(.bindingChanged, expiry: stagedExpiry))
                    await transfer.addToDraft()
                    let refused = try await stats(writer: writer, reader: reader)
                    #expect(refused["insertions"] as? Int == 1)
                    #expect(refused["outputBytes"] as? Int == 0)
                    #expect(installation.journal.snapshot.records.first?.exposure == .insertionRefusedAwaitingOrigin(expiry: stagedExpiry))
                    return
                }
                if mode == "disconnect" {
                    await client.stop()
                    await transfer.addToDraft()
                    #expect(transfer.state == .insertionUncertain(expiry: stagedExpiry))
                    await transfer.addToDraft()
                    let disconnected = try await stats(writer: writer, reader: reader)
                    #expect(disconnected["insertions"] as? Int == 0)
                    #expect(disconnected["outputBytes"] as? Int == 0)
                    #expect(installation.journal.snapshot.records.first?.exposure == .insertionUncertain(expiry: stagedExpiry))
                    return
                }
                if mode == "timeout" {
                    let armed = try await Self.sendControl("drop-insertion-result\n", writer: writer, reader: reader)
                    #expect(armed["dropArmed"] as? Bool == true)
                    await transfer.addToDraft()
                    let timeout = ContinuousClock.now.advanced(by: .seconds(20))
                    while ContinuousClock.now < timeout {
                        await transfer.refresh()
                        if case .insertionUncertain = transfer.state { break }
                        try await Task.sleep(for: .milliseconds(50))
                    }
                    #expect(transfer.state == .insertionUncertain(expiry: stagedExpiry))
                    await transfer.addToDraft()
                    let lost = try await stats(writer: writer, reader: reader)
                    #expect(lost["insertions"] as? Int == 1)
                    #expect(lost["referenceOnly"] as? Bool == true)
                    #expect(lost["containsNewline"] as? Bool == false)
                    #expect(lost["droppedInsertionResults"] as? Int == 1)
                    #expect(installation.journal.snapshot.records.first?.exposure == .insertionUncertain(expiry: stagedExpiry))
                    #expect(installation.journal.snapshot.localSnapshotID == nil)
                    return
                }
                let insertionReturn = OwnedImageSendGate()
                try await client.ownedSetImageAfterSend { try await insertionReturn.hold() }
                let inserting = Task { await transfer.addToDraft() }
                do {
                    try await until { await insertionReturn.entered }
                    let captured = await client.imageBeginAuthority(for: begin, machineKey: machineKey)
                    let authority = try #require(captured)
                    try await until {
                        await client.imageInsertionProgress(authority: authority) ==
                            .inserted(expiry: stagedExpiry, artifactExpired: false)
                    }
                } catch {
                    await insertionReturn.release()
                    await inserting.value
                    throw error
                }
                await insertionReturn.release()
                await inserting.value
                try await client.ownedSetImageAfterSend(nil)
                let insertionDeadline = ContinuousClock.now.advanced(by: .seconds(15))
                while ContinuousClock.now < insertionDeadline {
                    await transfer.refresh()
                    if case .inserted = transfer.state { break }
                    if case .insertionUncertain = transfer.state { throw Failure.deadline }
                    try await Task.sleep(for: .milliseconds(10))
                }
                guard case .inserted(let expiry) = transfer.state else { throw Failure.deadline }
                try await until { try await stats(writer: writer, reader: reader)["referenceOnly"] as? Bool == true }
                let inserted = try await stats(writer: writer, reader: reader)
                #expect(inserted["insertions"] as? Int == 1)
                #expect(inserted["referenceOnly"] as? Bool == true)
                #expect(inserted["containsNewline"] as? Bool == false)
                let outputBytes = try #require(inserted["outputBytes"] as? Int)
                await transfer.addToDraft() // An explicit second tap must not replay the effect.
                let repeated = try await stats(writer: writer, reader: reader)
                #expect(repeated["insertions"] as? Int == 1)
                #expect(repeated["outputBytes"] as? Int == outputBytes)
                #expect(installation.journal.snapshot.records.first?.exposure == .insertionConfirmed(expiry: expiry))
            }
            await stop()
        } catch {
            print("Owned staging fixture failed; inspect \(log.path)")
            await stop()
            throw error
        }
    }

    @Test func ownedWSSBeginHonorsCancellationAndSocketReplacement() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/image-staging-source-fixture.ts")
        let identity = ClientIdentity()
        let process = Process()
        let own = try Self.configureProcess(process, script: script,
            arguments: [identity.publicIdentity.publicKey],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let input = Pipe(), output = Pipe()
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-tls-source.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        process.standardInput = input; process.standardOutput = output; process.standardError = errors
        try process.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(45))
            if !Task.isCancelled, process.isRunning { process.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        var testSession: URLSession?
        func stop() async {
            await connection?.stop()
            testSession?.invalidateAndCancel()
            if process.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while process.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            let end = ContinuousClock.now.advanced(by: .seconds(3))
            while process.isRunning, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(!process.isRunning)
            try? errors.close()
        }
        let writer = ImageSourceUncheckedBox(value: input.fileHandleForWriting)
        let reader = ImageSourceUncheckedBox(value: output.fileHandleForReading)
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let sessionID = try #require(ready["sessionId"] as? String)
            let bindingID = try #require(ready["bindingId"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let session = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            testSession = session
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "wss://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey, secureTransport: true),
                identity: identity, stateHandler: { _ in }, eventHandler: { _ in })
            connection = client
            try await client.useOwnedTestSession(session)
            try await client.enableOwnedImageFixture()
            await client.start()
            let armed = try await Self.sendControl("refuse-begin\n", writer: writer, reader: reader)
            #expect(armed["refuseBegin"] as? Bool == true)
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: sessionID)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: bindingID)
            let payload = Data([1, 2, 3])
            let digest = Data(SHA256.hash(data: payload))
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png, byteLength: payload.count,
                                         digest: WireGuards.encodeBase64URL(digest))
            try await until { await client.imageBeginAuthority(for: begin, machineKey: machineKey) != nil }
            let initial = await client.imageBeginAuthority(for: begin, machineKey: machineKey)
            let authority = try #require(initial)
            let wrongBinding = AttachedBinding(harness: .claude, harnessSessionId: "different-owned-binding")
            let wrong = ImageUploadBegin(header: header, binding: wrongBinding, mediaType: .png, byteLength: payload.count,
                                         digest: WireGuards.encodeBase64URL(digest))
            #expect(await client.imageBeginAuthority(for: wrong, machineKey: machineKey) == nil)
            #expect(await client.imageBeginAuthority(for: begin, machineKey: Data(repeating: 7, count: 32)) == nil)

            let cancelGate = OwnedImageSendGate()
            try await client.ownedSetImageBeforeSend { try await cancelGate.hold() }
            let cancelledTicket = ImageEffectTicket()
            let cancelled = Task { await client.sendImageBegin(begin, authority: authority, ticket: cancelledTicket) }
            try await until { await cancelGate.entered }
            #expect(cancelledTicket.retire() == .noEffect)
            await cancelGate.release()
            #expect(await cancelled.value == .notInvoked)
            #expect(try await stats(writer: writer, reader: reader)["begins"] as? Int == 0)

            let replaceGate = OwnedImageSendGate()
            try await client.ownedSetImageBeforeSend { try await replaceGate.hold() }
            let staleTicket = ImageEffectTicket()
            let stale = Task { await client.sendImageBegin(begin, authority: authority, ticket: staleTicket) }
            try await until { await replaceGate.entered }
            await client.stop()
            await client.start()
            try await until {
                guard let current = await client.imageBeginAuthority(for: begin, machineKey: machineKey) else { return false }
                return current != authority
            }
            await replaceGate.release()
            #expect(await stale.value == .notInvoked)
            #expect(try await stats(writer: writer, reader: reader)["begins"] as? Int == 0)
            try await client.ownedSetImageBeforeSend(nil)

            // Cancellation after the durable partial boundary and before socket entry: nothing
            // is sent, and the state names the local cleanup the record still needs.
            try await withPreparedInstallation(payload: payload, begin: begin, machineKey: machineKey, abandonAfter: true) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                let entryGate = OwnedImageSendGate()
                try await client.ownedSetImageBeforeSend { try await entryGate.hold() }
                let sending = Task { await transfer.begin() }
                do { try await until { await entryGate.entered } }
                catch { await entryGate.release(); await sending.value; throw error }
                #expect(installation.journal.snapshot.records.first?.exposure == .partialPossible)
                transfer.cancel()
                #expect(transfer.state == .notInvokedCleanupPending)
                await entryGate.release()
                await sending.value
                #expect(transfer.state == .notInvokedCleanupPending)
                try await client.ownedSetImageBeforeSend(nil)
                #expect(try await stats(writer: writer, reader: reader)["begins"] as? Int == 0)
            }

            // Real source server, real WSS and the composed storage owner; only a begin frame
            // is exercised. No image bytes or Claude insertion are asserted by this fixture.
            try await withPreparedInstallation(payload: payload, begin: begin, machineKey: machineKey, abandonAfter: true) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                let returnGate = OwnedImageSendGate()
                try await client.ownedSetImageAfterSend { try await returnGate.hold() }
                let sending = Task { await transfer.begin() }
                try await until { await returnGate.entered }
                let current = await client.imageBeginAuthority(for: begin, machineKey: machineKey)
                let currentAuthority = try #require(current)
                try await until {
                    await client.imageBeginProgress(authority: currentAuthority) == .refused(.unavailable, remoteCleanupUnconfirmed: true)
                }
                await returnGate.release()
                await sending.value
                #expect(transfer.state == .refused(.unavailable, remoteCleanupUnconfirmed: true))
                await transfer.begin() // Refusal is never automatically replayed.
                try await until { try await stats(writer: writer, reader: reader)["begins"] as? Int == 1 }
                #expect(try await stats(writer: writer, reader: reader)["begins"] as? Int == 1)
                #expect(installation.journal.snapshot.records.first?.exposure == .partialPossible)
            }
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    /// The production boundary: a signed wss:// daemon that advertises only `image_staging` and
    /// `image_insertion` without echoing `native_image_ingress` yields no image authority, so a
    /// native transfer is unavailable and no image frame reaches the daemon (#1313).
    @Test func signedSecureDaemonWithImageCapabilitiesGetsNoAuthorityWithoutTheFixture() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-source-fixture.ts")
        let identity = ClientIdentity()
        let process = Process()
        let own = try Self.configureProcess(process, script: script,
            arguments: ["image-tls", identity.publicIdentity.publicKey],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let input = Pipe(), output = Pipe()
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-production-gate.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        process.standardInput = input; process.standardOutput = output; process.standardError = errors
        try process.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(45))
            if !Task.isCancelled, process.isRunning { process.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        var testSession: URLSession?
        func stop() async {
            await connection?.stop()
            testSession?.invalidateAndCancel()
            if process.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while process.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            let end = ContinuousClock.now.advanced(by: .seconds(3))
            while process.isRunning, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(!process.isRunning)
            try? errors.close()
        }
        let writer = ImageSourceUncheckedBox(value: input.fileHandleForWriting)
        let reader = ImageSourceUncheckedBox(value: output.fileHandleForReading)
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let sessionID = try #require(ready["sessionId"] as? String)
            let bindingID = try #require(ready["imageBinding"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let session = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            testSession = session
            let advertised = OwnedAdvertisedCapabilities()
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "wss://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey, secureTransport: true),
                identity: identity, stateHandler: { _ in }, eventHandler: { event in
                    if case .hello(let hello, let authority) = event, authority != nil {
                        advertised.set(hello.capabilities ?? [])
                    }
                })
            connection = client
            try await client.useOwnedTestSession(session)
            // Deliberately no enableOwnedImageFixture().
            await client.start()
            try await until {
                if case .connected = await client.ownedCurrentState { return true }
                return false
            }
            #expect(await client.ownedConfiguration.secureTransport)
            #expect(Set(advertised.value).isSuperset(of: ["image_staging", "image_insertion"]))
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: sessionID)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: bindingID)
            let payload = Data([1, 2, 3])
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png, byteLength: payload.count,
                                         digest: WireGuards.encodeBase64URL(Data(SHA256.hash(data: payload))))
            #expect(await client.imageBeginAuthority(for: begin, machineKey: machineKey) == nil)
            try await withPreparedInstallation(payload: payload, begin: begin, machineKey: machineKey, abandonAfter: true) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                await transfer.begin()
                #expect(transfer.state == .unavailable)
                #expect(installation.journal.snapshot.records.first?.exposure == .prepared)
            }
            #expect(try await stats(writer: writer, reader: reader)["images"] as? Int == 0)
            await stop()
        } catch {
            print("Owned production-gate fixture failed; inspect \(log.path)")
            await stop()
            throw error
        }
    }

    @Test func lifecycleRetirementWhileCancelWaitingRetiresTicketWithoutSocketEntry() async throws {
        let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let script = tests.appendingPathComponent("Integration/image-staging-source-fixture.ts")
        let repository = tests.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let bytes = try Data(contentsOf: repository.appendingPathComponent("packages/shared/tests/fixtures/image-staging/fixture.png"))
        let identity = ClientIdentity()
        let process = Process()
        let own = try Self.configureProcess(process, script: script,
            arguments: [identity.publicIdentity.publicKey], bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let input = Pipe(), output = Pipe()
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-cancel-lifecycle.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        process.standardInput = input; process.standardOutput = output; process.standardError = errors
        try process.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(60))
            if !Task.isCancelled, process.isRunning { process.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        var testSession: URLSession?
        func stop() async {
            await connection?.stop()
            testSession?.invalidateAndCancel()
            if process.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            while process.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            try? errors.close()
        }
        let writer = ImageSourceUncheckedBox(value: input.fileHandleForWriting)
        let reader = ImageSourceUncheckedBox(value: output.fileHandleForReading)
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let sessionID = try #require(ready["sessionId"] as? String)
            let bindingID = try #require(ready["bindingId"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let session = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            testSession = session
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "wss://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey), identity: identity,
                stateHandler: { _ in }, eventHandler: { _ in })
            connection = client
            try await client.useOwnedTestSession(session)
            try await client.enableOwnedImageFixture()
            await client.start()
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: sessionID)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: bindingID)
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png,
                byteLength: bytes.count, digest: WireGuards.encodeBase64URL(Data(SHA256.hash(data: bytes))))
            try await until { await client.imageBeginAuthority(for: begin, machineKey: machineKey) != nil }
            try await withPreparedInstallation(payload: bytes, begin: begin, machineKey: machineKey, abandonAfter: true) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                await transfer.begin()
                try await until {
                    await transfer.refresh()
                    if case .awaitingChunk = transfer.state { return true }
                    return false
                }
                // Pause cancel right before socket entry, then simulate background/protected-data lock.
                let gate = OwnedImageSendGate()
                try await client.ownedSetImageBeforeSend { try await gate.hold() }
                let cancelTask = Task { await transfer.cancelUpload() }
                do { try await until { await gate.entered } }
                catch { await gate.release(); await cancelTask.value; throw error }
                #expect(transfer.state == .cancelling)

                // Synchronous lifecycle retirement MUST retire the cancel ticket before socket entry
                // and leave state `.uncertain` (never sending the queued cancel after lock/background).
                transfer.retireForLifecycle()
                #expect(transfer.state == .uncertain)

                await gate.release()
                await cancelTask.value
                try await client.ownedSetImageBeforeSend(nil)
                let after = try await stats(writer: writer, reader: reader)
                #expect(after["begins"] as? Int == 1)
                #expect(after["cancels"] as? Int == 0)
                #expect(transfer.state == .uncertain)
            }
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    @Test func lifecycleRetirementAfterCancelWritesToSocketStaysUncertainWithUnconfirmedRecord() async throws {
        let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let script = tests.appendingPathComponent("Integration/image-staging-source-fixture.ts")
        let repository = tests.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let bytes = try Data(contentsOf: repository.appendingPathComponent("packages/shared/tests/fixtures/image-staging/fixture.png"))
        let identity = ClientIdentity()
        let process = Process()
        let own = try Self.configureProcess(process, script: script,
            arguments: [identity.publicIdentity.publicKey], bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let input = Pipe(), output = Pipe()
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-cancel-after-send-lifecycle.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        process.standardInput = input; process.standardOutput = output; process.standardError = errors
        try process.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(60))
            if !Task.isCancelled, process.isRunning { process.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        var testSession: URLSession?
        func stop() async {
            await connection?.stop()
            testSession?.invalidateAndCancel()
            if process.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            while process.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            try? errors.close()
        }
        let writer = ImageSourceUncheckedBox(value: input.fileHandleForWriting)
        let reader = ImageSourceUncheckedBox(value: output.fileHandleForReading)
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let sessionID = try #require(ready["sessionId"] as? String)
            let bindingID = try #require(ready["bindingId"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let session = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            testSession = session
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "wss://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey), identity: identity,
                stateHandler: { _ in }, eventHandler: { _ in })
            connection = client
            try await client.useOwnedTestSession(session)
            try await client.enableOwnedImageFixture()
            await client.start()
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: sessionID)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: bindingID)
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png,
                byteLength: bytes.count, digest: WireGuards.encodeBase64URL(Data(SHA256.hash(data: bytes))))
            try await until { await client.imageBeginAuthority(for: begin, machineKey: machineKey) != nil }
            try await withPreparedInstallation(payload: bytes, begin: begin, machineKey: machineKey, abandonAfter: true) { installation, record in
                let transfer = try ImageTransferOwner(installation: installation, connection: client, recordID: record,
                                                       begin: begin, machineKey: machineKey, now: 0)
                await transfer.begin()
                try await until {
                    await transfer.refresh()
                    if case .awaitingChunk = transfer.state { return true }
                    return false
                }
                // Pause immediately after `sendImageCancel` writes to the socket, observe one cancel
                // at the fixture, then retire for lifecycle before the send returns.
                let gate = OwnedImageSendGate()
                try await client.ownedSetImageAfterSend { try await gate.hold() }
                let cancelTask = Task { await transfer.cancelUpload() }
                do {
                    try await until { await gate.entered }
                    try await until { try await stats(writer: writer, reader: reader)["cancels"] as? Int == 1 }
                } catch {
                    await gate.release()
                    await cancelTask.value
                    try? await client.ownedSetImageAfterSend(nil)
                    throw error
                }
                #expect(transfer.state == .cancelling)

                transfer.retireForLifecycle()
                #expect(transfer.state == .uncertain)

                await gate.release()
                await cancelTask.value
                try await client.ownedSetImageAfterSend(nil)

                await transfer.refresh()
                await transfer.cancelUpload()

                let after = try await stats(writer: writer, reader: reader)
                #expect(after["begins"] as? Int == 1)
                #expect(after["cancels"] as? Int == 1)
                #expect(transfer.state == .uncertain)
                let rec = try #require(installation.journal.snapshot.records.first)
                #expect(rec.id == record)
                #expect(rec.exposure == .partialPossible)
                #expect(!rec.remoteCancellationConfirmed)
            }
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    private func stats(writer: ImageSourceUncheckedBox<FileHandle>,
                       reader: ImageSourceUncheckedBox<FileHandle>) async throws -> [String: Any] {
        try await Self.sendControl("stats\n", writer: writer, reader: reader)
    }

    private static func sendControl(_ command: String, writer: ImageSourceUncheckedBox<FileHandle>,
                                    reader: ImageSourceUncheckedBox<FileHandle>) async throws -> [String: Any] {
        try writer.value.write(contentsOf: Data(command.utf8))
        return try #require(JSONSerialization.jsonObject(with: await Self.readLine(reader.value)) as? [String: Any])
    }

    private static func readLine(_ handle: FileHandle) async throws -> Data {
        let box = ImageSourceUncheckedBox(value: handle)
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                do {
                    var data = Data()
                    while data.count < 4096, let part = try box.value.read(upToCount: 1), let byte = part.first {
                        if byte == 10 {
                            continuation.resume(returning: data)
                            return
                        }
                        data.append(byte)
                    }
                    continuation.resume(throwing: Failure.deadline)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private func until(isolation: isolated (any Actor)? = #isolation,
                       _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while ContinuousClock.now < deadline {
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw Failure.deadline
    }

    private static func keychainQuery(service: String, account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    private func withPreparedInstallation(payload: Data, begin: ImageUploadBegin, machineKey: Data,
                                          abandonAfter: Bool = false,
                                          _ body: @MainActor (ImageInstallationOwner, UUID) async throws -> Void) async throws {
        let prepared: PreparedImageInstallation = try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let parent = FileManager.default.temporaryDirectory.appendingPathComponent("remi-image-tls-\(UUID().uuidString)")
                let root = parent.appendingPathComponent("images")
                let service = "live.yooz.remi.tests.image-tls.\(UUID().uuidString)"
                let account = UUID().uuidString
                let query = Self.keychainQuery(service: service, account: account)
                do {
                    try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
                    let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
                    guard parentFD >= 0, rootFD >= 0 else {
                        if parentFD >= 0 { close(parentFD) }
                        if rootFD >= 0 { close(rootFD) }
                        throw POSIXError(.EIO)
                    }
                    defer { close(parentFD); close(rootFD) }
                    let backend = TestImageKeychainBackend()
                    let operations = backend.operations
                    let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
                    let keys = ImageInstallationKeyStore(lease: lease, accessGroup: "owned", service: service,
                                                         account: account, operations: operations)
                    let installation = try ImageInstallationOwner.open(lease: lease, keys: keys)
                    let selected = parent.appendingPathComponent("synthetic")
                    try payload.write(to: selected)
                    let source = open(selected.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
                    guard source >= 0 else { throw POSIXError(.EIO) }
                    defer { close(source) }
                    let id = try installation.journal.reserveCopy()
                    let copy = try installation.snapshots.capture(id: id, source: source)
                    guard let key = try keys.load() else { throw Failure.deadline }
                    let fingerprint = try ImageRecoveryFingerprint.make(secret: key.secret, machineKey: machineKey,
                        sessionID: begin.header.sessionId, binding: begin.binding, imageDigest: copy.digest)
                    try installation.journal.finishCopy(id, fingerprint: fingerprint)
                    continuation.resume(returning: PreparedImageInstallation(
                        parent: parent, service: service, account: account, installation: installation, id: id))
                } catch {
                    _ = SecItemDelete(query as CFDictionary)
                    try? FileManager.default.removeItem(at: parent)
                    continuation.resume(throwing: error)
                }
            }
        }

        var bodyError: (any Error)?
        do {
            try await { @MainActor in
                try await body(prepared.installation, prepared.id)
            }()
        } catch {
            bodyError = error
        }

        let shouldAbandon = abandonAfter && bodyError == nil
        let cleanup: (status: OSStatus, error: (any Error)?) = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                var abandonError: (any Error)?
                if shouldAbandon {
                    do { try prepared.installation.snapshots.abandon(id: prepared.id, confirmed: true) }
                    catch { abandonError = error }
                }
                let query = Self.keychainQuery(service: prepared.service, account: prepared.account)
                let status = SecItemDelete(query as CFDictionary)
                try? FileManager.default.removeItem(at: prepared.parent)
                continuation.resume(returning: (status, abandonError))
            }
        }
        #expect(cleanup.status == errSecSuccess || cleanup.status == errSecItemNotFound)
        if let bodyError { throw bodyError }
        if let abandonError = cleanup.error { throw abandonError }
    }
}
#endif
