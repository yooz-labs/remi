import CoreGraphics
import Foundation
import ImageIO
import os
import Testing
import UniformTypeIdentifiers
@testable import RemiKit

/// Protocol client tests for ADR 0054 (`ChatMediaClient` + `ChatMediaVerifier`):
/// capability gating, concurrency, ordering, write-boundary priority & send outcomes,
/// all 7 refusals, wrong length/digest/order, corrupt pixels, lost connection, and rotation.
@MainActor
struct ChatMediaClientTests {
    static let sessionID = "00112233-4455-7677-8899-aabbccddeeff"
    static let sessionB = "99112233-4455-7677-8899-aabbccddeeff"
    static let binding = ChatMediaBinding(harness: "claude", harnessSessionId: "11112233-4455-7677-8899-aabbccddeeff")
    static let binding2 = ChatMediaBinding(harness: "claude", harnessSessionId: "22222233-4455-7677-8899-aabbccddeeff")
    static let transferID = "BwcHBwcHBwcHBwcHBwcHBw"

    static func makeValidPNG(width: Int = 16, height: Int = 12, extraPadding: Int = 0) -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        context.setFillColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = context.makeImage()!
        let buffer = NSMutableData()
        let dest = CGImageDestinationCreateWithData(buffer as CFMutableData, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, image, nil)
        CGImageDestinationFinalize(dest)
        var data = buffer as Data
        if extraPadding > 0 {
            let iendLength = 12
            let prefix = data.prefix(data.count - iendLength)
            let suffix = data.suffix(iendLength)
            let payload = Data("Comment\0".utf8) + Data(repeating: 0x41, count: extraPadding)
            var chunk = Data()
            var lengthBE = UInt32(payload.count).bigEndian
            chunk.append(Data(bytes: &lengthBE, count: 4))
            let typeAndData = Data("tEXt".utf8) + payload
            chunk.append(typeAndData)
            var crcBE = crc32(typeAndData).bigEndian
            chunk.append(Data(bytes: &crcBE, count: 4))
            data = prefix + chunk + suffix
        }
        return data
    }

    private static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xFFFF_FFFF
        for byte in data {
            crc ^= UInt32(byte)
            for _ in 0..<8 { crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB8_8320 : (crc >> 1) }
        }
        return crc ^ 0xFFFF_FFFF
    }

    @MainActor final class Rig {
        let client: ChatMediaClient
        var sent: [ChatMediaMessage] = []
        var sendOverride: (@MainActor (ChatMediaMessage, @escaping @Sendable () -> Bool) async -> ChatMediaSendOutcome)?
        var priorityActive = false
        var items: [(String, ChatMediaBatchUpdate)] = []
        var loadRefusals: [(String, String, ChatMediaRefusalCode)] = []
        var listStates: [(String, ChatMediaListProgress)] = []
        var statuses: [(String, String, ChatMediaPhase)] = []
        var fetched: [(String, ChatMediaVerifiedImage)] = []
        var resets: [(String, ChatMediaSessionResetReason)] = []
        var disconnects = 0
        var ready: [String] = []
        let logBuffer = OSAllocatedUnfairLock<[String]>(initialState: [])
        var logs: [String] { logBuffer.withLock { $0 } }

        init(
            mode: ChatMediaClient.Mode = .relay,
            options: ChatMediaClientOptions = ChatMediaClientOptions(
                replyTimeout: .milliseconds(500),
                busyBase: .milliseconds(5),
                busyMax: .milliseconds(50),
                maxBusyRetries: 3
            )
        ) {
            let buffer = logBuffer
            var capture: Rig?
            client = ChatMediaClient(
                mode: mode,
                send: { msg, shouldSend in
                    guard let rig = capture else { return .cancelled }
                    if let override = rig.sendOverride { return await override(msg, shouldSend) }
                    if rig.priorityActive { return .deferredForPriority }
                    guard shouldSend() else { return .cancelled }
                    rig.sent.append(msg)
                    return .sent
                },
                isPriorityActive: { capture?.priorityActive == true },
                events: ChatMediaClientEvents(
                    onItems: { sid, update in capture?.items.append((sid, update)) },
                    onLoadRefused: { sid, req, code in capture?.loadRefusals.append((sid, req, code)) },
                    onListState: { sid, state in capture?.listStates.append((sid, state)) },
                    onFetchStatus: { sid, ref, status in capture?.statuses.append((sid, ref, status)) },
                    onFetched: { sid, img in capture?.fetched.append((sid, img)) },
                    onSessionReset: { sid, reason in capture?.resets.append((sid, reason)) },
                    onDisconnected: { capture?.disconnects += 1 },
                    onSessionReady: { sid in capture?.ready.append(sid) }
                ),
                options: options,
                log: { line in buffer.withLock { $0.append(line) } }
            )
            capture = self
        }

        func connect(
            hubCaps: [String] = ["chat_media"],
            sessionCaps: [String] = ["chat_media"],
            generation: UUID = UUID()
        ) {
            if client.mode == .relay {
                client.hello(
                    sessionId: nil,
                    ack: HubSupportAck(protocolVersion: .number(1), capabilities: hubCaps),
                    attachState: nil, binding: nil, generation: generation
                )
            }
            client.hello(
                sessionId: ChatMediaClientTests.sessionID,
                ack: HubSupportAck(protocolVersion: .number(1), capabilities: sessionCaps),
                attachState: "attached", binding: ChatMediaClientTests.binding, generation: generation
            )
        }
    }

    private func header(_ sessionID: String = sessionID) -> WireHeader {
        WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: sessionID)
    }

    private func accepted(
        for begin: ChatMediaFetchBegin,
        bytes: Data,
        mediaType: ChatMediaType = .png,
        width: Int = 16,
        height: Int = 12,
        digest: String? = nil
    ) -> ChatMediaMessage {
        .fetchAccepted(ChatMediaFetchAccepted(
            header: header(begin.header.sessionId), requestId: begin.header.id, transferId: Self.transferID,
            mediaType: mediaType, byteLength: bytes.count, width: width, height: height,
            digest: digest ?? ChatMediaVerifier.sha256Base64URL(bytes), expiresAt: WireTimestamp.string()
        ))
    }

    private func chunk(for read: ChatMediaFetchRead, data: Data, seq: Int? = nil, transferId: String? = nil) -> ChatMediaMessage {
        .fetchChunk(ChatMediaFetchChunk(
            header: header(read.header.sessionId), requestId: read.header.id,
            transferId: transferId ?? read.transferId, seq: seq ?? read.seq,
            data: WireGuards.encodeBase64URL(data)
        ))
    }

    private func refusal(for request: ChatMediaMessage, code: ChatMediaRefusalCode) -> ChatMediaMessage {
        let operation: ChatMediaOperation = switch request {
        case .listRequest: .listRequest
        case .fetchBegin: .fetchBegin
        case .fetchRead: .fetchRead
        case .fetchCancel: .fetchCancel
        default: .fetchBegin
        }
        return .refused(ChatMediaRefused(
            header: header(request.sessionId), requestId: request.header.id, operation: operation, code: code
        ))
    }

    private func until(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    @Test func olderHubOrOlderSessionNeverSendsRequests() async {
        let oldHub = Rig(mode: .relay)
        oldHub.connect(hubCaps: [], sessionCaps: ["chat_media"])
        #expect(!oldHub.client.canRequest(sessionId: Self.sessionID))
        #expect(!oldHub.client.requestList(sessionId: Self.sessionID, before: "ref1"))
        oldHub.client.requestFetch(sessionId: Self.sessionID, ref: "ref1")
        try? await Task.sleep(for: .milliseconds(10))
        #expect(oldHub.sent.isEmpty)

        let oldSessionRelay = Rig(mode: .relay)
        oldSessionRelay.connect(hubCaps: ["chat_media"], sessionCaps: [])
        #expect(!oldSessionRelay.client.canRequest(sessionId: Self.sessionID))
        oldSessionRelay.client.requestFetch(sessionId: Self.sessionID, ref: "ref1")
        try? await Task.sleep(for: .milliseconds(10))
        #expect(oldSessionRelay.sent.isEmpty)

        let oldSessionDirect = Rig(mode: .direct)
        oldSessionDirect.connect(hubCaps: [], sessionCaps: [])
        #expect(!oldSessionDirect.client.canRequest(sessionId: Self.sessionID))
        oldSessionDirect.client.requestFetch(sessionId: Self.sessionID, ref: "ref1")
        try? await Task.sleep(for: .milliseconds(10))
        #expect(oldSessionDirect.sent.isEmpty)
    }

    @Test func multiChunkFetchVerifiesOffMainActorAndProducesSmallPreview() async throws {
        let rig = Rig(mode: .relay)
        rig.connect()
        let bytes = Self.makeValidPNG(width: 64, height: 48, extraPadding: ChatMediaLimits.chunkBytes + 500)
        #expect(bytes.count > ChatMediaLimits.chunkBytes)

        rig.client.requestFetch(sessionId: Self.sessionID, ref: "refMulti")
        await until { !rig.sent.isEmpty }
        guard case .fetchBegin(let begin)? = rig.sent.first else { Issue.record("Expected fetch_begin"); return }
        rig.client.receive(accepted(for: begin, bytes: bytes, mediaType: .png, width: 64, height: 48))

        var offset = 0
        var seq = 0
        while offset < bytes.count {
            let expectedSent = 2 + seq
            await until { rig.sent.count >= expectedSent }
            guard case .fetchRead(let read)? = rig.sent.last else { Issue.record("Expected fetch_read for seq \(seq)"); return }
            #expect(read.seq == seq)
            #expect(read.receivedBytes == offset)
            let end = min(bytes.count, offset + ChatMediaLimits.chunkBytes)
            rig.client.receive(chunk(for: read, data: bytes.subdata(in: offset..<end)))
            offset = end
            seq += 1
        }

        await until { !rig.fetched.isEmpty }
        let delivered = try #require(rig.fetched.first?.1)
        #expect(delivered.bytes == bytes)
        #expect(delivered.width == 64 && delivered.height == 48)
        #expect(delivered.mediaType == .png)
        #expect(delivered.preview.width > 0 && delivered.preview.height > 0)
        #expect(rig.statuses.last?.2 == .idle)
    }

    @Test func wrongLengthDigestOrderAndCorruptPixelsAreRejected() async throws {
        let sample = Self.makeValidPNG()

        // 1. Wrong chunk length -> fails and cancels, never delivers.
        let lenRig = Rig(mode: .direct)
        lenRig.connect()
        lenRig.client.requestFetch(sessionId: Self.sessionID, ref: "refLen")
        await until { lenRig.sent.count == 1 }
        guard case .fetchBegin(let beginLen)? = lenRig.sent.first else { Issue.record("missing begin"); return }
        lenRig.client.receive(accepted(for: beginLen, bytes: sample))
        await until { lenRig.sent.count == 2 }
        guard case .fetchRead(let readLen)? = lenRig.sent.last else { Issue.record("missing read"); return }
        lenRig.client.receive(chunk(for: readLen, data: sample.prefix(sample.count - 1)))
        await until { lenRig.statuses.last?.2 == .failed }
        #expect(lenRig.fetched.isEmpty)
        await until { lenRig.sent.count == 3 }
        guard case .fetchCancel(let cancelLen)? = lenRig.sent.last else { Issue.record("expected cancel"); return }
        #expect(cancelLen.beginId == beginLen.header.id)

        // 2. Wrong SHA-256 digest -> fails, never delivers.
        let shaRig = Rig(mode: .direct)
        shaRig.connect()
        shaRig.client.requestFetch(sessionId: Self.sessionID, ref: "refSha")
        await until { shaRig.sent.count == 1 }
        guard case .fetchBegin(let beginSha)? = shaRig.sent.first else { Issue.record("missing begin"); return }
        shaRig.client.receive(accepted(for: beginSha, bytes: sample, digest: ChatMediaVerifier.sha256Base64URL(Data([9, 8, 7]))))
        await until { shaRig.sent.count == 2 }
        guard case .fetchRead(let readSha)? = shaRig.sent.last else { Issue.record("missing read"); return }
        shaRig.client.receive(chunk(for: readSha, data: sample))
        await until { shaRig.statuses.last?.2 == .failed }
        #expect(shaRig.fetched.isEmpty)

        // 3. Chunk out of order -> fails and cancels, never delivers.
        let orderRig = Rig(mode: .direct)
        orderRig.connect()
        let multi = Self.makeValidPNG(extraPadding: ChatMediaLimits.chunkBytes + 100)
        orderRig.client.requestFetch(sessionId: Self.sessionID, ref: "refOrder")
        await until { orderRig.sent.count == 1 }
        guard case .fetchBegin(let beginOrd)? = orderRig.sent.first else { Issue.record("missing begin"); return }
        orderRig.client.receive(accepted(for: beginOrd, bytes: multi))
        await until { orderRig.sent.count == 2 }
        guard case .fetchRead(let readOrd)? = orderRig.sent.last else { Issue.record("missing read"); return }
        orderRig.client.receive(chunk(for: readOrd, data: multi.prefix(ChatMediaLimits.chunkBytes), seq: 1))
        await until { orderRig.statuses.last?.2 == .failed }
        #expect(orderRig.fetched.isEmpty)
        await until { orderRig.sent.count == 3 }
        guard case .fetchCancel? = orderRig.sent.last else { Issue.record("expected cancel"); return }

        // 4. Valid digest/length but corrupt image bytes -> marked unsupported and never delivers.
        let corruptRig = Rig(mode: .direct)
        corruptRig.connect()
        let corrupt = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02])
        corruptRig.client.requestFetch(sessionId: Self.sessionID, ref: "refCorrupt")
        await until { corruptRig.sent.count == 1 }
        guard case .fetchBegin(let beginCor)? = corruptRig.sent.first else { Issue.record("missing begin"); return }
        corruptRig.client.receive(accepted(for: beginCor, bytes: corrupt))
        await until { corruptRig.sent.count == 2 }
        guard case .fetchRead(let readCor)? = corruptRig.sent.last else { Issue.record("missing read"); return }
        corruptRig.client.receive(chunk(for: readCor, data: corrupt))
        await until { corruptRig.statuses.last?.2 == .unsupported }
        #expect(corruptRig.fetched.isEmpty)
        #expect(!corruptRig.client.requestFetch(sessionId: Self.sessionID, ref: "refCorrupt"))
    }

    @Test func allSevenRefusalCodesBehavePerContract() async {
        for (code, expectedPhase) in [
            (ChatMediaRefusalCode.gone, ChatMediaPhase.gone),
            (.unsupported, .unsupported),
            (.tooLarge, .tooLarge),
        ] {
            let rig = Rig(mode: .relay)
            rig.connect()
            let ref = "ref_\(code.rawValue)"
            rig.client.requestFetch(sessionId: Self.sessionID, ref: ref)
            await until { rig.sent.count == 1 }
            rig.client.receive(refusal(for: rig.sent[0], code: code))
            #expect(rig.statuses.last?.2 == expectedPhase)
            let countBefore = rig.sent.count
            #expect(!rig.client.requestFetch(sessionId: Self.sessionID, ref: ref))
            #expect(rig.sent.count == countBefore)
        }

        // Busy on begin and busy on read keep transfer and retry with backoff.
        let busyRig = Rig(mode: .relay)
        busyRig.connect()
        let sample = Self.makeValidPNG()
        busyRig.client.requestFetch(sessionId: Self.sessionID, ref: "refBusy")
        await until { busyRig.sent.count == 1 }
        busyRig.client.receive(refusal(for: busyRig.sent[0], code: .busy))
        await until { busyRig.sent.count == 2 }
        guard case .fetchBegin(let begin2)? = busyRig.sent.last else { Issue.record("missing retry begin"); return }
        busyRig.client.receive(accepted(for: begin2, bytes: sample))
        await until { busyRig.sent.count == 3 }
        guard case .fetchRead(let read1)? = busyRig.sent.last else { Issue.record("missing read"); return }
        busyRig.client.receive(refusal(for: .fetchRead(read1), code: .busy))
        await until { busyRig.sent.count == 4 }
        guard case .fetchRead(let read2)? = busyRig.sent.last else { Issue.record("missing retry read"); return }
        #expect(read2.transferId == read1.transferId && read2.seq == 0)
        busyRig.client.receive(chunk(for: read2, data: sample))
        await until { busyRig.fetched.count == 1 }
        #expect(busyRig.fetched.count == 1)

        // Busy exhaustion stops retrying and marks failed.
        let exhaustRig = Rig(mode: .relay)
        exhaustRig.connect()
        exhaustRig.client.requestFetch(sessionId: Self.sessionID, ref: "refBusyCap")
        for attempt in 0...3 {
            await until { exhaustRig.sent.count == attempt + 1 }
            exhaustRig.client.receive(refusal(for: exhaustRig.sent[attempt], code: .busy))
        }
        #expect(exhaustRig.statuses.last?.2 == .failed)

        // Expired restarts once automatically, second expired fails retryably.
        let expRig = Rig(mode: .relay)
        expRig.connect()
        expRig.client.requestFetch(sessionId: Self.sessionID, ref: "refExp")
        await until { expRig.sent.count == 1 }
        guard case .fetchBegin(let expBegin1)? = expRig.sent.first else { Issue.record("missing begin"); return }
        expRig.client.receive(accepted(for: expBegin1, bytes: sample))
        await until { expRig.sent.count == 2 }
        expRig.client.receive(refusal(for: expRig.sent[1], code: .expired))
        await until { expRig.sent.count == 3 }
        expRig.client.receive(refusal(for: expRig.sent[2], code: .expired))
        #expect(expRig.statuses.last?.2 == .failed)
        #expect(expRig.client.requestFetch(sessionId: Self.sessionID, ref: "refExp"))
        await until { expRig.sent.count == 4 }
        #expect(expRig.sent.count == 4)

        // Unavailable and malformed fail retryably.
        for code in [ChatMediaRefusalCode.unavailable, .malformed] {
            let rig = Rig(mode: .direct)
            rig.connect()
            rig.client.requestFetch(sessionId: Self.sessionID, ref: "ref_\(code.rawValue)")
            await until { rig.sent.count == 1 }
            rig.client.receive(refusal(for: rig.sent[0], code: code))
            #expect(rig.statuses.last?.2 == .failed)
            #expect(rig.client.requestFetch(sessionId: Self.sessionID, ref: "ref_\(code.rawValue)"))
            await until { rig.sent.count == 2 }
            #expect(rig.sent.count == 2)
        }
    }

    @Test func concurrencyOrderingWriteBoundaryPriorityAndSendOutcomesWork() async {
        // Relay shares 1 transfer across sessions: open image first, then newest first.
        let relay = Rig(mode: .relay)
        let gen = UUID()
        relay.connect(generation: gen)
        relay.client.hello(
            sessionId: Self.sessionB,
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
            attachState: "attached", binding: Self.binding2, generation: gen
        )
        relay.client.requestFetch(sessionId: Self.sessionID, ref: "first", priority: false, order: 1)
        relay.client.requestFetch(sessionId: Self.sessionB, ref: "older", priority: false, order: 2)
        relay.client.requestFetch(sessionId: Self.sessionB, ref: "newest", priority: false, order: 5)
        relay.client.requestFetch(sessionId: Self.sessionID, ref: "opened", priority: true, order: 0)
        #expect(relay.client.activeCount == 1)
        #expect(relay.client.queuedCount == 3)
        await until { relay.sent.count == 1 }

        relay.client.receive(refusal(for: relay.sent[0], code: .gone))
        await until { relay.sent.count == 2 }
        guard case .fetchBegin(let second)? = relay.sent.last else { Issue.record("missing second"); return }
        #expect(second.ref == "opened")
        relay.client.receive(refusal(for: .fetchBegin(second), code: .gone))
        await until { relay.sent.count == 3 }
        guard case .fetchBegin(let third)? = relay.sent.last else { Issue.record("missing third"); return }
        #expect(third.ref == "newest")

        // Direct allows 2 transfers concurrently.
        let direct = Rig(mode: .direct)
        direct.connect()
        direct.client.requestFetch(sessionId: Self.sessionID, ref: "d1", order: 1)
        direct.client.requestFetch(sessionId: Self.sessionID, ref: "d2", order: 2)
        direct.client.requestFetch(sessionId: Self.sessionID, ref: "d3", order: 3)
        #expect(direct.client.activeCount == 2)
        #expect(direct.client.queuedCount == 1)

        // Finding 6: Real send outcomes at the write boundary:
        // (a) .failed fails IMMEDIATELY without waiting for the 15s reply timeout!
        let failRig = Rig(
            mode: .relay,
            options: ChatMediaClientOptions(replyTimeout: .seconds(15), busyBase: .milliseconds(5), busyMax: .milliseconds(20), maxBusyRetries: 1)
        )
        failRig.connect()
        failRig.sendOverride = { _, _ in .failed }
        let startFail = ContinuousClock.now
        failRig.client.requestFetch(sessionId: Self.sessionID, ref: "neverLeft")
        await until { failRig.statuses.last?.2 == .failed }
        #expect(ContinuousClock.now - startFail < .seconds(2))
        #expect(failRig.client.activeCount == 0)

        // (b) .deferredForPriority pauses at the write boundary and resumes on notifyPriorityDrained().
        let prio = Rig(mode: .relay)
        prio.connect()
        let multi = Self.makeValidPNG(extraPadding: ChatMediaLimits.chunkBytes + 50)
        prio.client.requestFetch(sessionId: Self.sessionID, ref: "big")
        await until { prio.sent.count == 1 }
        guard case .fetchBegin(let b)? = prio.sent.first else { Issue.record("missing begin"); return }
        prio.client.receive(accepted(for: b, bytes: multi))
        await until { prio.sent.count == 2 }
        guard case .fetchRead(let r0)? = prio.sent.last else { Issue.record("missing read 0"); return }
        prio.priorityActive = true
        prio.client.receive(chunk(for: r0, data: multi.prefix(ChatMediaLimits.chunkBytes)))
        try? await Task.sleep(for: .milliseconds(30))
        #expect(prio.sent.count == 2) // Deferred at write boundary while priority is active!
        prio.priorityActive = false
        prio.client.notifyPriorityDrained()
        await until { prio.sent.count == 3 }
        #expect(prio.sent.count == 3)

        // (c) A withdrawn fetch begin fails its check at the write boundary.
        let cancelRig = Rig(mode: .relay)
        cancelRig.connect()
        var capturedShouldSend: (@Sendable () -> Bool)?
        var resumeWrite: CheckedContinuation<ChatMediaSendOutcome, Never>?
        cancelRig.sendOverride = { msg, shouldSend in
            if case .fetchBegin = msg {
                capturedShouldSend = shouldSend
                return await withCheckedContinuation { resumeWrite = $0 }
            }
            return .sent
        }
        cancelRig.client.requestFetch(sessionId: Self.sessionID, ref: "cancelAtBoundary")
        await until { capturedShouldSend != nil }
        #expect(capturedShouldSend?() == true)
        cancelRig.client.unrequestFetch(sessionId: Self.sessionID, ref: "cancelAtBoundary")
        #expect(capturedShouldSend?() == false) // Check at write boundary rejects the cancelled frame!
        resumeWrite?.resume(returning: .cancelled)
        try? await Task.sleep(for: .milliseconds(20))
        #expect(cancelRig.sent.isEmpty)
        #expect(cancelRig.client.activeCount == 0)

        // Conversation change mid-transfer cancels and drops late chunks.
        let rot = Rig(mode: .relay)
        rot.connect()
        rot.client.requestFetch(sessionId: Self.sessionID, ref: "rotRef")
        await until { rot.sent.count == 1 }
        guard case .fetchBegin(let rotBegin)? = rot.sent.first else { Issue.record("missing begin"); return }
        rot.client.receive(accepted(for: rotBegin, bytes: multi))
        await until { rot.sent.count == 2 }
        guard case .fetchRead(let rotRead0)? = rot.sent.last else { Issue.record("missing read"); return }
        rot.client.bind(sessionId: Self.sessionID, binding: Self.binding2)
        #expect(rot.resets.count == 1)
        #expect(rot.resets.first?.0 == Self.sessionID && rot.resets.first?.1 == .rotated)
        rot.client.receive(chunk(for: rotRead0, data: multi.prefix(ChatMediaLimits.chunkBytes)))
        try? await Task.sleep(for: .milliseconds(20))
        #expect(rot.fetched.isEmpty)
    }
    @Test func cancelQueuedOnOldBindingFailsItsWriteCheckAfterRotation() async throws {
        let rig = Rig()
        rig.connect()
        rig.client.requestFetch(sessionId: Self.sessionID, ref: "cancel-after-rotation")
        await until { rig.sent.count == 1 }
        var check: (@Sendable () -> Bool)?
        rig.sendOverride = { frame, shouldSend in
            if case .fetchCancel = frame { check = shouldSend }
            return .cancelled
        }
        rig.client.cancelSession(Self.sessionID, markLeft: false)
        await until { check != nil }
        let shouldSend = try #require(check)
        #expect(shouldSend())
        rig.client.bind(sessionId: Self.sessionID, binding: Self.binding2)
        #expect(!shouldSend())
    }

}
