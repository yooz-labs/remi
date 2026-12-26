import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import os
import UniformTypeIdentifiers

/// Verified image payload plus its off-actor small screen preview.
public struct ChatMediaVerifiedImage: @unchecked Sendable {
    public let ref: String
    public let binding: ChatMediaBinding
    public let bytes: Data
    public let mediaType: ChatMediaType
    public let width: Int
    public let height: Int
    public let byteLength: Int
    public let digest: String
    public let preview: CGImage
}

/// Off-main-actor verifier and preview builder for chat history images (ADR 0054).
/// Hashing, magic-byte checks, ImageIO validation (with `RemiImageNormalizer` limits) and small
/// preview generation never run on the main actor.
public enum ChatMediaVerifier {
    public static let defaultPreviewMaxPixelSize = 512

    public enum Failure: Error, Equatable, Sendable {
        case lengthMismatch
        case digestMismatch
        case unsupported
    }

    public static func verifyAndPreview(
        bytes: Data,
        expectedByteLength: Int,
        expectedDigest: String,
        mediaType: ChatMediaType,
        maxPreviewPixelSize: Int = defaultPreviewMaxPixelSize
    ) throws -> (preview: CGImage, decodedWidth: Int, decodedHeight: Int) {
        precondition(!Thread.isMainThread, "ChatMediaVerifier must never run on the main actor")
        guard bytes.count == expectedByteLength,
              (1...ChatMediaLimits.imageBytes).contains(bytes.count)
        else { throw Failure.lengthMismatch }
        guard WireGuards.same(sha256Base64URL(bytes), expectedDigest) else {
            throw Failure.digestMismatch
        }
        return try decodeAndPreview(bytes: bytes, mediaType: mediaType, maxPreviewPixelSize: maxPreviewPixelSize)
    }

    public static func decodeAndPreview(
        bytes: Data,
        mediaType: ChatMediaType,
        maxPreviewPixelSize: Int = defaultPreviewMaxPixelSize
    ) throws -> (preview: CGImage, decodedWidth: Int, decodedHeight: Int) {
        precondition(!Thread.isMainThread, "ChatMediaVerifier must never run on the main actor")
        guard (1...ChatMediaLimits.imageBytes).contains(bytes.count),
              hasValidMagicBytes(bytes, for: mediaType)
        else { throw Failure.unsupported }

        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(bytes as CFData, sourceOptions as CFDictionary),
              let detectedTypeID = CGImageSourceGetType(source) as String?,
              let detectedType = UTType(detectedTypeID)
        else { throw Failure.unsupported }
        switch mediaType {
        case .png: guard detectedType.conforms(to: .png) else { throw Failure.unsupported }
        case .jpeg: guard detectedType.conforms(to: .jpeg) else { throw Failure.unsupported }
        }
        guard CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions as CFDictionary)
                as? [CFString: Any],
              let rawWidth = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let rawHeight = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              rawWidth > 0, rawHeight > 0,
              rawWidth <= RemiImageNormalizer.maxOutputSidePixels,
              rawHeight <= RemiImageNormalizer.maxOutputSidePixels
        else { throw Failure.unsupported }

        let (totalPixels, overflow) = rawWidth.multipliedReportingOverflow(by: rawHeight)
        guard !overflow, totalPixels <= RemiImageNormalizer.maxOutputTotalPixels else {
            throw Failure.unsupported
        }

        let decodeOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldCacheImmediately: false,
        ]
        guard let decoded = CGImageSourceCreateImageAtIndex(source, 0, decodeOptions as CFDictionary),
              decoded.width > 0, decoded.height > 0
        else { throw Failure.unsupported }

        let boundedMaxSide = max(1, min(maxPreviewPixelSize, max(rawWidth, rawHeight)))
        let previewOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: boundedMaxSide,
        ]
        guard let preview = CGImageSourceCreateThumbnailAtIndex(source, 0, previewOptions as CFDictionary) else {
            throw Failure.unsupported
        }
        return (preview, rawWidth, rawHeight)
    }

    public static func sha256Base64URL(_ bytes: Data) -> String {
        WireGuards.encodeBase64URL(Data(SHA256.hash(data: bytes)))
    }

    private static func hasValidMagicBytes(_ data: Data, for mediaType: ChatMediaType) -> Bool {
        switch mediaType {
        case .png:
            let sig: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
            return data.count >= sig.count && data.prefix(sig.count).elementsEqual(sig)
        case .jpeg:
            return data.count >= 3
                && data[data.startIndex] == 0xFF
                && data[data.index(after: data.startIndex)] == 0xD8
                && data[data.index(data.startIndex, offsetBy: 2)] == 0xFF
        }
    }
}

/// Off-main-actor chunk assembler and verifier.
/// All base64url decoding, byte buffer appending, SHA-256 hashing, and ImageIO work run inside this actor.
private actor ChatMediaTransferAssembler {
    enum Result: Sendable {
        case needMore(nextSeq: Int, receivedBytes: Int)
        case completed(ChatMediaVerifiedImage)
        case failed(ChatMediaPhase, sendCancel: Bool)
    }

    let ref: String
    let binding: ChatMediaBinding
    let mediaType: ChatMediaType
    let expectedByteLength: Int
    let acceptedWidth: Int
    let acceptedHeight: Int
    let expectedDigest: String
    let maxPreviewPixelSize: Int

    private var nextSeq = 0
    private var buffer: Data

    init(
        ref: String,
        binding: ChatMediaBinding,
        accepted: ChatMediaFetchAccepted,
        maxPreviewPixelSize: Int
    ) {
        self.ref = ref
        self.binding = binding
        self.mediaType = accepted.mediaType
        self.expectedByteLength = accepted.byteLength
        self.acceptedWidth = accepted.width
        self.acceptedHeight = accepted.height
        self.expectedDigest = accepted.digest
        self.maxPreviewPixelSize = maxPreviewPixelSize
        self.buffer = Data()
        self.buffer.reserveCapacity(min(accepted.byteLength, 256 * 1024))
    }

    func append(seq: Int, base64URL: String) -> Result {
        precondition(!Thread.isMainThread, "ChatMediaTransferAssembler must never run on the main actor")
        guard seq == nextSeq,
              let chunk = WireGuards.decodeBase64URL(base64URL),
              (1...ChatMediaLimits.chunkBytes).contains(chunk.count)
        else { return .failed(.failed, sendCancel: true) }

        let nextTotal = buffer.count + chunk.count
        guard nextTotal <= expectedByteLength else { return .failed(.failed, sendCancel: true) }
        if nextTotal < expectedByteLength && chunk.count < ChatMediaLimits.chunkBytes {
            return .failed(.failed, sendCancel: true)
        }
        buffer.append(chunk)
        nextSeq += 1

        if nextTotal < expectedByteLength {
            if nextSeq > ChatMediaLimits.maxSequence { return .failed(.failed, sendCancel: true) }
            return .needMore(nextSeq: nextSeq, receivedBytes: nextTotal)
        }

        // Complete: verify length, SHA-256, magic bytes, ImageIO, and build small preview off-main-actor.
        let bytes = buffer
        buffer = Data()
        do {
            let verified = try ChatMediaVerifier.verifyAndPreview(
                bytes: bytes,
                expectedByteLength: expectedByteLength,
                expectedDigest: expectedDigest,
                mediaType: mediaType,
                maxPreviewPixelSize: maxPreviewPixelSize
            )
            return .completed(ChatMediaVerifiedImage(
                ref: ref,
                binding: binding,
                bytes: bytes,
                mediaType: mediaType,
                width: acceptedWidth > 0 ? acceptedWidth : verified.decodedWidth,
                height: acceptedHeight > 0 ? acceptedHeight : verified.decodedHeight,
                byteLength: expectedByteLength,
                digest: expectedDigest,
                preview: verified.preview
            ))
        } catch ChatMediaVerifier.Failure.unsupported {
            return .failed(.unsupported, sendCancel: false)
        } catch {
            return .failed(.failed, sendCancel: false)
        }
    }
}

public struct ChatMediaBatchUpdate: Sendable, Equatable {
    public enum Kind: Sendable, Equatable { case load, list, live }
    public let kind: Kind
    public let items: [ChatMediaItem]
    public let final: Bool
    public let more: Bool
    public let requestId: String?
}

public struct ChatMediaListProgress: Sendable, Equatable {
    public let loading: Bool
    public let error: Bool
    public let gone: Bool

    public init(loading: Bool, error: Bool = false, gone: Bool = false) {
        self.loading = loading
        self.error = error
        self.gone = gone
    }
}

public enum ChatMediaSessionResetReason: Sendable, Equatable {
    case rotated
    case ended
}

public struct ChatMediaClientOptions: Sendable {
    public let replyTimeout: Duration
    public let totalTimeout: Duration
    public let busyBase: Duration
    public let busyMax: Duration
    public let maxBusyRetries: Int
    public let maxExpiredRestarts: Int
    public let maxPreviewPixelSize: Int

    public init(
        replyTimeout: Duration = .seconds(15),
        totalTimeout: Duration = .seconds(300),
        busyBase: Duration = .milliseconds(50),
        busyMax: Duration = .seconds(1),
        maxBusyRetries: Int = 20,
        maxExpiredRestarts: Int = 1,
        maxPreviewPixelSize: Int = ChatMediaVerifier.defaultPreviewMaxPixelSize
    ) {
        self.replyTimeout = replyTimeout
        self.totalTimeout = totalTimeout
        self.busyBase = busyBase
        self.busyMax = busyMax
        self.maxBusyRetries = maxBusyRetries
        self.maxExpiredRestarts = maxExpiredRestarts
        self.maxPreviewPixelSize = maxPreviewPixelSize
    }
}

@MainActor
public struct ChatMediaClientEvents {
    public var onItems: ((String, ChatMediaBatchUpdate) -> Void)?
    public var onLoadRefused: ((String, String, ChatMediaRefusalCode) -> Void)?
    public var onListState: ((String, ChatMediaListProgress) -> Void)?
    public var onFetchStatus: ((String, String, ChatMediaPhase) -> Void)?
    public var onFetched: ((String, ChatMediaVerifiedImage) -> Void)?
    public var onSessionReset: ((String, ChatMediaSessionResetReason) -> Void)?
    public var onDisconnected: (() -> Void)?
    public var onSessionReady: ((String) -> Void)?
    public var onDeferredReentry: ((String) -> Void)?

    public init(
        onItems: ((String, ChatMediaBatchUpdate) -> Void)? = nil,
        onLoadRefused: ((String, String, ChatMediaRefusalCode) -> Void)? = nil,
        onListState: ((String, ChatMediaListProgress) -> Void)? = nil,
        onFetchStatus: ((String, String, ChatMediaPhase) -> Void)? = nil,
        onFetched: ((String, ChatMediaVerifiedImage) -> Void)? = nil,
        onSessionReset: ((String, ChatMediaSessionResetReason) -> Void)? = nil,
        onDisconnected: (() -> Void)? = nil,
        onSessionReady: ((String) -> Void)? = nil,
        onDeferredReentry: ((String) -> Void)? = nil
    ) {
        self.onItems = onItems
        self.onLoadRefused = onLoadRefused
        self.onListState = onListState
        self.onFetchStatus = onFetchStatus
        self.onFetched = onFetched
        self.onSessionReset = onSessionReset
        self.onDisconnected = onDisconnected
        self.onSessionReady = onSessionReady
        self.onDeferredReentry = onDeferredReentry
    }
}

/// Protocol scheduler for ADR 0054 (`chat_media_*`) on one connection (direct or relay).
///
/// Enforces capability gating, transfer concurrency (1 relay / 2 direct), priority ordering
/// (open image, then visible newest first), write-boundary priority/cancellation checks with real
/// send-outcome feedback, and off-main-actor chunk assembly + verification.
@MainActor
public final class ChatMediaClient {
    public enum Mode: Sendable, Equatable { case direct, relay }

    private struct TransferKey: Hashable {
        let sessionId: Data
        let ref: Data
        init(sessionId: String, ref: String) {
            self.sessionId = Data(sessionId.utf8)
            self.ref = Data(ref.utf8)
        }
    }

    private final class SessionRoute {
        var ack: HubSupportAck
        var binding: ChatMediaBinding?
        var attachState: String?
        var left = false
        var needsReentryReload = false
        var openLoadID: String?
        var activeList: PendingList?
        var finalRefusals: [Data: ChatMediaPhase] = [:]
        var cancelFence = OSAllocatedUnfairLock(initialState: true)

        func retireCancels() {
            cancelFence.withLock { $0 = false }
            cancelFence = OSAllocatedUnfairLock(initialState: true)
        }

        init(ack: HubSupportAck, binding: ChatMediaBinding?, attachState: String?) {
            self.ack = ack
            self.binding = binding
            self.attachState = attachState
        }
    }

    private final class PendingList {
        enum Phase {
            case sending(id: String)
            case awaitingReply(id: String)
            case pausedForPriority
            case busyWait(attempt: Int)
        }

        let before: String
        var phase: Phase = .pausedForPriority
        var busyAttempts = 0
        var timer: Task<Void, Never>?
        let wanted = OSAllocatedUnfairLock(initialState: true)

        init(before: String) { self.before = before }

        func cancel() {
            wanted.withLock { $0 = false }
            timer?.cancel()
            timer = nil
        }

        var activeRequestID: String? {
            switch phase {
            case .sending(let id), .awaitingReply(let id): id
            default: nil
            }
        }
    }

    private struct QueuedFetch {
        let key: TransferKey
        let sessionId: String
        let ref: String
        var priority: Bool
        var order: Int
    }

    private final class ActiveTransfer {
        enum ResumeTarget {
            case begin
            case read(transferId: String, seq: Int, receivedBytes: Int)
        }

        enum Step {
            case sendingBegin(id: String)
            case awaitingAccepted(id: String)
            case sendingRead(id: String, transferId: String, seq: Int, receivedBytes: Int)
            case awaitingChunk(id: String, transferId: String, seq: Int, receivedBytes: Int)
            case assembling(transferId: String)
            case pausedForPriority(ResumeTarget)
            case busyWait(ResumeTarget)
        }

        let key: TransferKey
        let sessionId: String
        let ref: String
        let binding: ChatMediaBinding
        let wanted = OSAllocatedUnfairLock(initialState: true)
        var step: Step = .pausedForPriority(.begin)
        var beginId = ""
        var transferId: String?
        var assembler: ChatMediaTransferAssembler?
        var busyAttempts = 0
        var expiredRestarts = 0
        var stepTimer: Task<Void, Never>?
        var totalTimer: Task<Void, Never>?

        init(key: TransferKey, sessionId: String, ref: String, binding: ChatMediaBinding) {
            self.key = key
            self.sessionId = sessionId
            self.ref = ref
            self.binding = binding
        }

        func stopTimers() {
            stepTimer?.cancel(); stepTimer = nil
            totalTimer?.cancel(); totalTimer = nil
        }

        func cancel() {
            wanted.withLock { $0 = false }
            stopTimers()
        }
    }

    public let mode: Mode
    private let maxTransfers: Int
    private let sendFrame: @MainActor (ChatMediaMessage, @escaping @Sendable () -> Bool) async -> ChatMediaSendOutcome
    private let isPriorityActive: @MainActor () -> Bool
    private let events: ChatMediaClientEvents
    private let options: ChatMediaClientOptions
    private let logSink: ChatMediaLogSink?

    private var generation: UUID?
    private var hubAck: HubSupportAck?
    private var sessions: [String: SessionRoute] = [:]
    private var queue: [QueuedFetch] = []
    private var active: [TransferKey: ActiveTransfer] = [:]
    private var disposed = false

    public init(
        mode: Mode,
        send: @escaping @MainActor (ChatMediaMessage, @escaping @Sendable () -> Bool) async -> ChatMediaSendOutcome,
        isPriorityActive: @escaping @MainActor () -> Bool = { false },
        events: ChatMediaClientEvents = ChatMediaClientEvents(),
        options: ChatMediaClientOptions = ChatMediaClientOptions(),
        log: ChatMediaLogSink? = nil
    ) {
        self.mode = mode
        self.maxTransfers = mode == .relay ? 1 : 2
        self.sendFrame = send
        self.isPriorityActive = isPriorityActive
        self.events = events
        self.options = options
        self.logSink = log
    }

    public var activeCount: Int { active.count }
    public var queuedCount: Int { queue.count }

    public func canRequest(sessionId: String) -> Bool {
        guard !disposed, generation != nil else { return false }
        if mode == .relay {
            guard let hubAck, HubSupport.check(hubAck, needs: [.chatMedia]).isSupported else { return false }
        }
        guard let route = sessions[sessionId],
              !route.left,
              route.attachState != "queued",
              let binding = route.binding,
              !binding.harness.isEmpty,
              !binding.harnessSessionId.isEmpty
        else { return false }
        return HubSupport.check(route.ack, needs: [.chatMedia]).isSupported
    }

    func hasAttachment(for sessionId: String) -> Bool {
        sessions[sessionId].map { HubSupport.check($0.ack, needs: [.chatMedia]).isSupported } == true
    }

    public func binding(for sessionId: String) -> ChatMediaBinding? {
        sessions[sessionId]?.binding
    }

    public func hello(
        sessionId: String?,
        ack: HubSupportAck,
        attachState: String?,
        binding: ChatMediaBinding?,
        generation: UUID
    ) {
        guard !disposed else { return }
        if self.generation != generation {
            if self.generation != nil { disconnect() }
            self.generation = generation
        }
        guard let sessionId else {
            guard mode == .relay else { return }
            let was = hubAck.map { HubSupport.check($0, needs: [.chatMedia]).isSupported } == true
            hubAck = ack
            if !was && HubSupport.check(ack, needs: [.chatMedia]).isSupported {
                for sid in Array(sessions.keys) where canRequest(sessionId: sid) {
                    notifySessionReady(sid)
                }
                pump()
            }
            return
        }

        let prev = sessions[sessionId]
        let wasCapable = canRequest(sessionId: sessionId)
        if let prev, let oldBinding = prev.binding, oldBinding != binding {
            resetConversation(sessionId: sessionId, route: prev)
        }
        let route = prev ?? SessionRoute(ack: ack, binding: binding, attachState: attachState)
        route.ack = ack
        route.binding = binding
        route.attachState = attachState
        // A repeated Hello on the same socket does not reopen a departed screen.
        sessions[sessionId] = route

        if route.attachState == "queued" {
            cancelSession(sessionId, markLeft: false)
            return
        }
        if !wasCapable && canRequest(sessionId: sessionId) {
            notifySessionReady(sessionId)
        }
        pump()
    }

    @discardableResult
    public func enterSession(_ sessionId: String) -> Bool {
        guard !disposed, let route = sessions[sessionId], route.left else { return false }
        route.left = false
        if canRequest(sessionId: sessionId) {
            notifySessionReady(sessionId)
            pump()
            return true
        }
        route.needsReentryReload = true
        return false
    }

    private func notifySessionReady(_ sessionId: String) {
        let route = sessions[sessionId]
        let reload = route?.needsReentryReload == true
        route?.needsReentryReload = false
        events.onSessionReady?(sessionId)
        if reload { events.onDeferredReentry?(sessionId) }
    }

    public func bind(sessionId: String, binding: ChatMediaBinding?) {
        guard !disposed, let route = sessions[sessionId], route.binding != binding else { return }
        let had = route.binding != nil
        route.binding = binding
        if had { resetConversation(sessionId: sessionId, route: route) }
        if canRequest(sessionId: sessionId) {
            notifySessionReady(sessionId)
            pump()
        }
    }

    public func noteTranscriptLoad(sessionId: String, requestId: String) {
        guard !disposed, generation != nil else { return }
        let route = sessions[sessionId] ?? SessionRoute(ack: HubSupportAck(), binding: nil, attachState: nil)
        sessions[sessionId] = route
        route.left = false
        route.openLoadID = requestId
    }

    /// Called when the transport's priority gate drains to 0, resuming any paused transfers/lists.
    public func notifyPriorityDrained() {
        guard !disposed else { return }
        pump()
    }

    @discardableResult
    public func requestList(sessionId: String, before: String) -> Bool {
        guard canRequest(sessionId: sessionId), let route = sessions[sessionId], route.activeList == nil else {
            return false
        }
        let list = PendingList(before: before)
        route.activeList = list
        events.onListState?(sessionId, ChatMediaListProgress(loading: true))
        dispatchList(sessionId: sessionId, route: route, list: list)
        return true
    }

    @discardableResult
    public func requestFetch(sessionId: String, ref: String, priority: Bool = false, order: Int = 0) -> Bool {
        guard !disposed else { return false }
        let refKey = Data(ref.utf8)
        if let final = sessions[sessionId]?.finalRefusals[refKey] {
            events.onFetchStatus?(sessionId, ref, final)
            return false
        }
        let key = TransferKey(sessionId: sessionId, ref: ref)
        if active[key] != nil { return true }
        if let idx = queue.firstIndex(where: { $0.key == key }) {
            if priority { queue[idx].priority = true }
            queue[idx].order = order
            pump()
            return true
        }
        queue.append(QueuedFetch(key: key, sessionId: sessionId, ref: ref, priority: priority, order: order))
        pump()
        return true
    }

    public func unrequestFetch(sessionId: String, ref: String) {
        let key = TransferKey(sessionId: sessionId, ref: ref)
        queue.removeAll { $0.key == key }
        if let transfer = active[key] {
            switch transfer.step {
            case .sendingBegin, .pausedForPriority(.begin):
                abortTransfer(transfer, sendCancel: false, nextStatus: .idle)
                pump()
            default:
                break
            }
        }
    }

    public func cancelSession(_ sessionId: String, markLeft: Bool = true) {
        queue.removeAll { WireGuards.same($0.sessionId, sessionId) }
        for transfer in Array(active.values) where WireGuards.same(transfer.sessionId, sessionId) {
            abortTransfer(transfer, sendCancel: true, nextStatus: .idle)
        }
        if let route = sessions[sessionId] {
            if markLeft {
                route.left = true
                route.needsReentryReload = false
            }
            route.openLoadID = nil
            if let list = route.activeList {
                list.cancel()
                route.activeList = nil
                events.onListState?(sessionId, ChatMediaListProgress(loading: false))
            }
        }
        pump()
    }

    func releaseSessionOwnership(_ sessionId: String) {
        cancelSession(sessionId)
        sessions[sessionId]?.retireCancels()
    }

    public func forgetSession(_ sessionId: String) {
        cancelSession(sessionId, markLeft: true)
        if let route = sessions.removeValue(forKey: sessionId) {
            route.retireCancels()
            events.onSessionReset?(sessionId, .ended)
        }
    }

    public func disconnect() {
        let had = generation != nil || !active.isEmpty || !queue.isEmpty || hubAck != nil
        generation = nil
        hubAck = nil
        queue.removeAll()
        for transfer in Array(active.values) {
            abortTransfer(transfer, sendCancel: false, nextStatus: .idle)
        }
        for (sid, route) in sessions {
            route.retireCancels()
            route.openLoadID = nil
            if let list = route.activeList {
                list.cancel()
                route.activeList = nil
                events.onListState?(sid, ChatMediaListProgress(loading: false))
            }
            route.ack = HubSupportAck()
            route.attachState = nil
        }
        if had {
            log("chat_media disconnected")
            events.onDisconnected?()
        }
    }

    public func dispose() {
        guard !disposed else { return }
        disconnect()
        disposed = true
        sessions.removeAll()
    }

    public func receive(_ message: ChatMediaMessage) {
        guard !disposed, generation != nil else { return }
        switch message {
        case .items(let items): handleItems(items)
        case .fetchAccepted(let accepted): handleAccepted(accepted)
        case .fetchChunk(let chunk): handleChunk(chunk)
        case .refused(let refused): handleRefused(refused)
        case .listRequest, .fetchBegin, .fetchRead, .fetchCancel: break
        }
    }

    // MARK: - Inbound Handling

    private func handleItems(_ message: ChatMediaItems) {
        let sid = message.header.sessionId
        guard let route = sessions[sid], !route.left else { return }

        if let requestId = message.requestId {
            if let loadID = route.openLoadID, WireGuards.same(loadID, requestId) {
                if message.final { route.openLoadID = nil }
                events.onItems?(sid, ChatMediaBatchUpdate(
                    kind: .load, items: message.items, final: message.final, more: message.more, requestId: requestId
                ))
                return
            }
            if let list = route.activeList, let listID = list.activeRequestID, WireGuards.same(listID, requestId) {
                list.timer?.cancel(); list.timer = nil
                if message.final {
                    list.cancel()
                    route.activeList = nil
                } else {
                    armListReplyTimeout(sessionId: sid, route: route, list: list, requestId: listID)
                }
                events.onItems?(sid, ChatMediaBatchUpdate(
                    kind: .list, items: message.items, final: message.final, more: message.more, requestId: requestId
                ))
                return
            }
            return
        }
        events.onItems?(sid, ChatMediaBatchUpdate(
            kind: .live, items: message.items, final: message.final, more: message.more, requestId: nil
        ))
    }

    private func handleAccepted(_ message: ChatMediaFetchAccepted) {
        guard let transfer = active.values.first(where: { t in
            guard WireGuards.same(t.sessionId, message.header.sessionId) else { return false }
            switch t.step {
            case .sendingBegin(let id), .awaitingAccepted(let id): return WireGuards.same(id, message.requestId)
            default: return false
            }
        }) else { return }

        transfer.stepTimer?.cancel(); transfer.stepTimer = nil
        transfer.transferId = message.transferId
        transfer.busyAttempts = 0
        transfer.assembler = ChatMediaTransferAssembler(
            ref: transfer.ref,
            binding: transfer.binding,
            accepted: message,
            maxPreviewPixelSize: options.maxPreviewPixelSize
        )
        sendRead(transfer, transferId: message.transferId, seq: 0, receivedBytes: 0)
    }

    private func handleChunk(_ message: ChatMediaFetchChunk) {
        guard let transfer = active.values.first(where: { t in
            guard WireGuards.same(t.sessionId, message.header.sessionId),
                  let tid = t.transferId, WireGuards.same(tid, message.transferId)
            else { return false }
            switch t.step {
            case .sendingRead(let id, _, _, _), .awaitingChunk(let id, _, _, _):
                return WireGuards.same(id, message.requestId)
            default: return false
            }
        }), let assembler = transfer.assembler, let transferId = transfer.transferId else { return }

        transfer.stepTimer?.cancel(); transfer.stepTimer = nil
        transfer.busyAttempts = 0
        transfer.step = .assembling(transferId: transferId)

        let seq = message.seq
        let base64 = message.data
        let key = transfer.key
        Task(priority: .userInitiated) { [weak self] in
            let result = await assembler.append(seq: seq, base64URL: base64)
            guard let self, self.active[key] === transfer, !self.disposed else { return }
            switch result {
            case .needMore(let nextSeq, let receivedBytes):
                self.sendRead(transfer, transferId: transferId, seq: nextSeq, receivedBytes: receivedBytes)
            case .completed(let verified):
                self.active.removeValue(forKey: key)
                transfer.cancel()
                self.log("chat_media verified bytes=\(verified.byteLength)")
                self.events.onFetched?(transfer.sessionId, verified)
                self.events.onFetchStatus?(transfer.sessionId, transfer.ref, .idle)
                self.pump()
            case .failed(let phase, let sendCancel):
                self.log("chat_media verify_failed outcome=\(phase.rawValue)")
                self.abortTransfer(transfer, sendCancel: sendCancel, nextStatus: phase)
                self.pump()
            }
        }
    }

    private func handleRefused(_ message: ChatMediaRefused) {
        let sid = message.header.sessionId
        log("chat_media refused op=\(message.operation.rawValue) code=\(message.code.rawValue)")

        if let route = sessions[sid], let loadID = route.openLoadID, WireGuards.same(loadID, message.requestId) {
            route.openLoadID = nil
            events.onLoadRefused?(sid, loadID, message.code)
            return
        }

        if message.operation == .listRequest, let route = sessions[sid],
           let list = route.activeList, let listID = list.activeRequestID, WireGuards.same(listID, message.requestId) {
            list.timer?.cancel(); list.timer = nil
            if message.code == .busy, list.busyAttempts < options.maxBusyRetries {
                list.busyAttempts += 1
                list.phase = .busyWait(attempt: list.busyAttempts)
                let delay = backoffDelay(attempt: list.busyAttempts)
                list.timer = Task { [weak self] in
                    do { try await Task.sleep(for: delay) } catch { return }
                    guard let self, !self.disposed, self.sessions[sid]?.activeList === list else { return }
                    self.dispatchList(sessionId: sid, route: route, list: list)
                }
                return
            }
            list.cancel()
            route.activeList = nil
            events.onListState?(sid, ChatMediaListProgress(
                loading: false, error: message.code != .gone, gone: message.code == .gone
            ))
            return
        }

        guard let transfer = active.values.first(where: { t in
            guard WireGuards.same(t.sessionId, sid) else { return false }
            switch t.step {
            case .sendingBegin(let id), .awaitingAccepted(let id),
                 .sendingRead(let id, _, _, _), .awaitingChunk(let id, _, _, _):
                return WireGuards.same(id, message.requestId)
            default: return false
            }
        }) else { return }

        transfer.stepTimer?.cancel(); transfer.stepTimer = nil
        switch message.code {
        case .busy:
            guard transfer.busyAttempts < options.maxBusyRetries else {
                abortTransfer(transfer, sendCancel: true, nextStatus: .failed); pump(); return
            }
            transfer.busyAttempts += 1
            let target: ActiveTransfer.ResumeTarget
            switch transfer.step {
            case .sendingRead(_, let tid, let seq, let rec), .awaitingChunk(_, let tid, let seq, let rec):
                target = .read(transferId: tid, seq: seq, receivedBytes: rec)
            default:
                target = .begin
            }
            transfer.step = .busyWait(target)
            let delay = backoffDelay(attempt: transfer.busyAttempts)
            let key = transfer.key
            transfer.stepTimer = Task { [weak self] in
                do { try await Task.sleep(for: delay) } catch { return }
                guard let self, !self.disposed, self.active[key] === transfer else { return }
                self.resumeTransfer(transfer, target: target)
            }
        case .expired:
            guard transfer.expiredRestarts < options.maxExpiredRestarts else {
                abortTransfer(transfer, sendCancel: false, nextStatus: .failed); pump(); return
            }
            transfer.expiredRestarts += 1
            transfer.transferId = nil
            transfer.assembler = nil
            sendBegin(transfer)
        case .gone, .unsupported, .tooLarge:
            let phase: ChatMediaPhase = switch message.code {
            case .gone: .gone
            case .unsupported: .unsupported
            case .tooLarge: .tooLarge
            default: .failed
            }
            sessions[sid]?.finalRefusals[Data(transfer.ref.utf8)] = phase
            abortTransfer(transfer, sendCancel: false, nextStatus: phase)
            pump()
        case .unavailable, .malformed:
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            pump()
        }
    }

    // MARK: - Scheduling & Real Send Outcome

    private func pump() {
        guard !disposed, generation != nil else { return }
        if isPriorityActive() { return }

        // 1. Resume any paused list requests.
        for (sid, route) in sessions {
            if let list = route.activeList, case .pausedForPriority = list.phase {
                dispatchList(sessionId: sid, route: route, list: list)
            }
        }
        // 2. Resume any paused active transfers.
        for transfer in Array(active.values) {
            if case .pausedForPriority(let target) = transfer.step {
                resumeTransfer(transfer, target: target)
            }
        }
        // 3. Fill free transfer slots: open image (priority) first, then newest visible (highest order).
        while active.count < maxTransfers && !isPriorityActive() {
            var bestIndex: Int?
            for idx in queue.indices {
                let candidate = queue[idx]
                guard canRequest(sessionId: candidate.sessionId) else { continue }
                if let current = bestIndex {
                    let prev = queue[current]
                    if candidate.priority != prev.priority {
                        if candidate.priority { bestIndex = idx }
                    } else if candidate.order > prev.order {
                        bestIndex = idx
                    }
                } else {
                    bestIndex = idx
                }
            }
            guard let chosen = bestIndex else { break }
            let next = queue.remove(at: chosen)
            guard let binding = sessions[next.sessionId]?.binding else { continue }
            let transfer = ActiveTransfer(key: next.key, sessionId: next.sessionId, ref: next.ref, binding: binding)
            active[next.key] = transfer
            events.onFetchStatus?(next.sessionId, next.ref, .loading)
            armTotalTimeout(transfer)
            sendBegin(transfer)
        }
    }

    private func dispatchList(sessionId: String, route: SessionRoute, list: PendingList) {
        guard canRequest(sessionId: sessionId) else {
            list.cancel(); route.activeList = nil
            events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
            return
        }
        if isPriorityActive() {
            list.phase = .pausedForPriority
            return
        }
        let reqID = Self.newID()
        list.phase = .sending(id: reqID)
        let msg = ChatMediaMessage.listRequest(ChatMediaListRequest(
            header: WireHeader(id: reqID, timestamp: WireTimestamp.string(), sessionId: sessionId),
            before: list.before
        ))
        let wanted = list.wanted
        let shouldSend: @Sendable () -> Bool = { wanted.withLock { $0 } }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let outcome = await self.sendFrame(msg, shouldSend)
            guard !self.disposed, self.sessions[sessionId]?.activeList === list,
                  case .sending(let currentID) = list.phase, currentID == reqID
            else { return }
            switch outcome {
            case .sent:
                list.phase = .awaitingReply(id: reqID)
                self.armListReplyTimeout(sessionId: sessionId, route: route, list: list, requestId: reqID)
            case .deferredForPriority:
                list.phase = .pausedForPriority
                if !self.isPriorityActive() { self.pump() }
            case .cancelled:
                break
            case .failed:
                list.cancel(); route.activeList = nil
                self.events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
            }
        }
    }

    private func resumeTransfer(_ transfer: ActiveTransfer, target: ActiveTransfer.ResumeTarget) {
        switch target {
        case .begin: sendBegin(transfer)
        case .read(let tid, let seq, let rec): sendRead(transfer, transferId: tid, seq: seq, receivedBytes: rec)
        }
    }

    private func sendBegin(_ transfer: ActiveTransfer) {
        guard canRequest(sessionId: transfer.sessionId) else {
            abortTransfer(transfer, sendCancel: false, nextStatus: .idle); return
        }
        if isPriorityActive() {
            transfer.step = .pausedForPriority(.begin)
            return
        }
        let reqID = Self.newID()
        transfer.beginId = reqID
        transfer.step = .sendingBegin(id: reqID)
        let msg = ChatMediaMessage.fetchBegin(ChatMediaFetchBegin(
            header: WireHeader(id: reqID, timestamp: WireTimestamp.string(), sessionId: transfer.sessionId),
            binding: transfer.binding,
            ref: transfer.ref
        ))
        let wanted = transfer.wanted
        let shouldSend: @Sendable () -> Bool = { wanted.withLock { $0 } }
        let key = transfer.key
        Task { @MainActor [weak self] in
            guard let self else { return }
            let outcome = await self.sendFrame(msg, shouldSend)
            guard !self.disposed, self.active[key] === transfer,
                  case .sendingBegin(let currentID) = transfer.step, currentID == reqID
            else { return }
            switch outcome {
            case .sent:
                transfer.step = .awaitingAccepted(id: reqID)
                self.armStepReplyTimeout(transfer)
            case .deferredForPriority:
                transfer.step = .pausedForPriority(.begin)
                if !self.isPriorityActive() { self.pump() }
            case .cancelled:
                break
            case .failed:
                self.abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
                self.pump()
            }
        }
    }

    private func sendRead(_ transfer: ActiveTransfer, transferId: String, seq: Int, receivedBytes: Int) {
        guard canRequest(sessionId: transfer.sessionId) else {
            abortTransfer(transfer, sendCancel: false, nextStatus: .idle); return
        }
        if isPriorityActive() {
            transfer.step = .pausedForPriority(.read(transferId: transferId, seq: seq, receivedBytes: receivedBytes))
            return
        }
        let reqID = Self.newID()
        transfer.step = .sendingRead(id: reqID, transferId: transferId, seq: seq, receivedBytes: receivedBytes)
        let msg = ChatMediaMessage.fetchRead(ChatMediaFetchRead(
            header: WireHeader(id: reqID, timestamp: WireTimestamp.string(), sessionId: transfer.sessionId),
            transferId: transferId,
            seq: seq,
            receivedBytes: receivedBytes
        ))
        let wanted = transfer.wanted
        let shouldSend: @Sendable () -> Bool = { wanted.withLock { $0 } }
        let key = transfer.key
        Task { @MainActor [weak self] in
            guard let self else { return }
            let outcome = await self.sendFrame(msg, shouldSend)
            guard !self.disposed, self.active[key] === transfer,
                  case .sendingRead(let currentID, _, _, _) = transfer.step, currentID == reqID
            else { return }
            switch outcome {
            case .sent:
                transfer.step = .awaitingChunk(id: reqID, transferId: transferId, seq: seq, receivedBytes: receivedBytes)
                self.armStepReplyTimeout(transfer)
            case .deferredForPriority:
                transfer.step = .pausedForPriority(.read(transferId: transferId, seq: seq, receivedBytes: receivedBytes))
                if !self.isPriorityActive() { self.pump() }
            case .cancelled:
                break
            case .failed:
                self.abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
                self.pump()
            }
        }
    }

    private func abortTransfer(_ transfer: ActiveTransfer, sendCancel: Bool, nextStatus: ChatMediaPhase) {
        active.removeValue(forKey: transfer.key)
        transfer.cancel()
        if nextStatus.isFinalRefusal {
            sessions[transfer.sessionId]?.finalRefusals[Data(transfer.ref.utf8)] = nextStatus
        }
        if sendCancel, !transfer.beginId.isEmpty, canRequest(sessionId: transfer.sessionId),
           let route = sessions[transfer.sessionId], route.binding == transfer.binding {
            let fence = route.cancelFence
            let cancelMsg = ChatMediaMessage.fetchCancel(ChatMediaFetchCancel(
                header: WireHeader(id: Self.newID(), timestamp: WireTimestamp.string(), sessionId: transfer.sessionId),
                beginId: transfer.beginId
            ))
            Task { @MainActor [weak self] in
                _ = await self?.sendFrame(cancelMsg, { fence.withLock { $0 } })
            }
        }
        events.onFetchStatus?(transfer.sessionId, transfer.ref, nextStatus)
    }

    private func resetConversation(sessionId: String, route: SessionRoute) {
        route.retireCancels()
        queue.removeAll { WireGuards.same($0.sessionId, sessionId) }
        for transfer in Array(active.values) where WireGuards.same(transfer.sessionId, sessionId) {
            abortTransfer(transfer, sendCancel: false, nextStatus: .idle)
        }
        route.openLoadID = nil
        route.finalRefusals.removeAll()
        if let list = route.activeList {
            list.cancel(); route.activeList = nil
            events.onListState?(sessionId, ChatMediaListProgress(loading: false))
        }
        events.onSessionReset?(sessionId, .rotated)
    }

    // MARK: - Timers & Backoff

    private func armListReplyTimeout(sessionId: String, route: SessionRoute, list: PendingList, requestId: String) {
        list.timer?.cancel()
        let timeout = options.replyTimeout
        list.timer = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, !self.disposed, self.sessions[sessionId]?.activeList === list,
                  list.activeRequestID == requestId else { return }
            list.cancel()
            route.activeList = nil
            self.events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
        }
    }

    private func armStepReplyTimeout(_ transfer: ActiveTransfer) {
        transfer.stepTimer?.cancel()
        let timeout = options.replyTimeout
        let key = transfer.key
        transfer.stepTimer = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, !self.disposed, self.active[key] === transfer else { return }
            self.abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            self.pump()
        }
    }

    private func armTotalTimeout(_ transfer: ActiveTransfer) {
        transfer.totalTimer?.cancel()
        let timeout = options.totalTimeout
        let key = transfer.key
        transfer.totalTimer = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, !self.disposed, self.active[key] === transfer else { return }
            self.abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            self.pump()
        }
    }

    private func backoffDelay(attempt: Int) -> Duration {
        let factor = min(1 << min(attempt - 1, 10), 1024)
        let candidate = options.busyBase * factor
        return candidate < options.busyMax ? candidate : options.busyMax
    }

    private func log(_ line: String) { logSink?(line) }
    private static func newID() -> String { UUID().uuidString.lowercased() }
}
