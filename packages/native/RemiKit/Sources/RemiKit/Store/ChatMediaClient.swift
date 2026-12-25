import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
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

    /// Verifies raw bytes against accepted length, SHA-256 digest and ImageIO decode limits,
    /// then produces a bounded small preview image. Always executes off the main actor.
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
        else {
            throw Failure.lengthMismatch
        }
        let actualDigest = sha256Base64URL(bytes)
        guard WireGuards.same(actualDigest, expectedDigest) else {
            throw Failure.digestMismatch
        }
        return try decodeAndPreview(
            bytes: bytes,
            mediaType: mediaType,
            maxPreviewPixelSize: maxPreviewPixelSize
        )
    }

    /// Validates magic bytes, ImageIO container/limits and full pixel decodability, then builds a
    /// bounded small preview `CGImage`. Must be called off the main actor.
    public static func decodeAndPreview(
        bytes: Data,
        mediaType: ChatMediaType,
        maxPreviewPixelSize: Int = defaultPreviewMaxPixelSize
    ) throws -> (preview: CGImage, decodedWidth: Int, decodedHeight: Int) {
        precondition(!Thread.isMainThread, "ChatMediaVerifier must never run on the main actor")
        guard (1...ChatMediaLimits.imageBytes).contains(bytes.count),
              hasValidMagicBytes(bytes, for: mediaType)
        else {
            throw Failure.unsupported
        }
        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(bytes as CFData, sourceOptions as CFDictionary),
              let detectedTypeID = CGImageSourceGetType(source) as String?,
              let detectedType = UTType(detectedTypeID)
        else {
            throw Failure.unsupported
        }
        switch mediaType {
        case .png:
            guard detectedType.conforms(to: .png) else { throw Failure.unsupported }
        case .jpeg:
            guard detectedType.conforms(to: .jpeg) else { throw Failure.unsupported }
        }
        // Single-frame images only, matching RemiImageNormalizer.
        guard CGImageSourceGetCount(source) == 1 else {
            throw Failure.unsupported
        }
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions as CFDictionary)
                as? [CFString: Any],
              let rawWidth = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let rawHeight = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              rawWidth > 0, rawHeight > 0,
              rawWidth <= RemiImageNormalizer.maxOutputSidePixels,
              rawHeight <= RemiImageNormalizer.maxOutputSidePixels
        else {
            throw Failure.unsupported
        }
        let (totalPixels, overflow) = rawWidth.multipliedReportingOverflow(by: rawHeight)
        guard !overflow, totalPixels <= RemiImageNormalizer.maxOutputTotalPixels else {
            throw Failure.unsupported
        }

        // Verify full image pixels are decodable before accepting the file.
        let decodeOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldCacheImmediately: false,
        ]
        guard let decoded = CGImageSourceCreateImageAtIndex(source, 0, decodeOptions as CFDictionary),
              decoded.width > 0, decoded.height > 0
        else {
            throw Failure.unsupported
        }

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
            let signature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
            return data.count >= signature.count && data.prefix(signature.count).elementsEqual(signature)
        case .jpeg:
            return data.count >= 3
                && data[data.startIndex] == 0xFF
                && data[data.index(after: data.startIndex)] == 0xD8
                && data[data.index(data.startIndex, offsetBy: 2)] == 0xFF
        }
    }
}

public struct ChatMediaBatchUpdate: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case load
        case list
        case live
    }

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
    public let priorityCap: Duration
    public let maxExpiredRestarts: Int
    public let maxPreviewPixelSize: Int

    public init(
        replyTimeout: Duration = .seconds(15),
        totalTimeout: Duration = .seconds(300),
        busyBase: Duration = .milliseconds(50),
        busyMax: Duration = .seconds(1),
        maxBusyRetries: Int = 20,
        priorityCap: Duration = .seconds(5),
        maxExpiredRestarts: Int = 1,
        maxPreviewPixelSize: Int = ChatMediaVerifier.defaultPreviewMaxPixelSize
    ) {
        self.replyTimeout = replyTimeout
        self.totalTimeout = totalTimeout
        self.busyBase = busyBase
        self.busyMax = busyMax
        self.maxBusyRetries = maxBusyRetries
        self.priorityCap = priorityCap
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

    public init(
        onItems: ((String, ChatMediaBatchUpdate) -> Void)? = nil,
        onLoadRefused: ((String, String, ChatMediaRefusalCode) -> Void)? = nil,
        onListState: ((String, ChatMediaListProgress) -> Void)? = nil,
        onFetchStatus: ((String, String, ChatMediaPhase) -> Void)? = nil,
        onFetched: ((String, ChatMediaVerifiedImage) -> Void)? = nil,
        onSessionReset: ((String, ChatMediaSessionResetReason) -> Void)? = nil,
        onDisconnected: (() -> Void)? = nil,
        onSessionReady: ((String) -> Void)? = nil
    ) {
        self.onItems = onItems
        self.onLoadRefused = onLoadRefused
        self.onListState = onListState
        self.onFetchStatus = onFetchStatus
        self.onFetched = onFetched
        self.onSessionReset = onSessionReset
        self.onDisconnected = onDisconnected
        self.onSessionReady = onSessionReady
    }
}

/// Protocol client for ADR 0054 (`chat_media_*`) on one connection (direct or relay).
///
/// Enforces capability gating (both hub and session over the relay), transfer concurrency
/// (1 over relay across all sessions, 2 over direct), priority ordering (open image, then
/// visible newest first), priority yielding so answers and messages go before the next read,
/// off-main-actor length/SHA-256/ImageIO verification, and cleanup on every lifecycle boundary.
@MainActor
public final class ChatMediaClient {
    public enum Mode: Sendable, Equatable {
        case direct
        case relay
    }

    private struct TransferKey: Hashable {
        let sessionId: Data
        let ref: Data

        init(sessionId: String, ref: String) {
            self.sessionId = Data(sessionId.utf8)
            self.ref = Data(ref.utf8)
        }
    }

    private struct PendingLoad {
        let id: String
        let generation: UUID
    }

    private final class PendingList {
        var id: String
        let before: String
        let generation: UUID
        var busyAttempts = 0
        var timer: Task<Void, Never>?
        var retryTimer: Task<Void, Never>?
        var waitingForPriority = false

        init(id: String, before: String, generation: UUID) {
            self.id = id
            self.before = before
            self.generation = generation
        }
    }

    private final class SessionRoute {
        var ack: HubSupportAck
        var binding: ChatMediaBinding?
        var attachState: String?
        var left = false
        var openLoad: PendingLoad?
        var activeList: PendingList?
        var finalRefusals: [Data: ChatMediaPhase] = [:]

        init(ack: HubSupportAck, binding: ChatMediaBinding?, attachState: String?) {
            self.ack = ack
            self.binding = binding
            self.attachState = attachState
        }
    }

    private struct QueuedFetch {
        let key: TransferKey
        let sessionId: String
        let ref: String
        var priority: Bool
        var order: Int
    }

    private enum TransferState {
        case beginning
        case reading
        case verifying
        case busyWait
    }

    private enum PausedStep {
        case begin
        case read
    }

    private struct VerifiedPreviewBox: @unchecked Sendable {
        let preview: CGImage
        let decodedWidth: Int
        let decodedHeight: Int
    }

    private final class ActiveTransfer {
        let token = UUID()
        let key: TransferKey
        let sessionId: String
        let ref: String
        let generation: UUID
        let binding: ChatMediaBinding
        let priority: Bool
        let order: Int
        var state: TransferState = .beginning
        var beginId: String
        var transferId: String?
        var pendingReadId: String?
        var mediaType: ChatMediaType?
        var byteLength = 0
        var width = 0
        var height = 0
        var digest: String?
        var bytes: Data?
        var received = 0
        var nextSeq = 0
        var busyAttempts = 0
        var expiredRestarts = 0
        var waitingForPriority: PausedStep?
        var replyTimer: Task<Void, Never>?
        var totalTimer: Task<Void, Never>?
        var retryTimer: Task<Void, Never>?
        var verifyTask: Task<Void, Never>?

        init(
            key: TransferKey,
            sessionId: String,
            ref: String,
            generation: UUID,
            binding: ChatMediaBinding,
            priority: Bool,
            order: Int,
            beginId: String
        ) {
            self.key = key
            self.sessionId = sessionId
            self.ref = ref
            self.generation = generation
            self.binding = binding
            self.priority = priority
            self.order = order
            self.beginId = beginId
        }
    }

    public let mode: Mode
    private let maxTransfers: Int
    private let options: ChatMediaClientOptions
    private let sendFrame: @MainActor (ChatMediaMessage) -> Bool
    private let logSink: ChatMediaLogSink?
    private var events: ChatMediaClientEvents

    private var generation: UUID?
    private var hubAck: HubSupportAck?
    private var sessions: [String: SessionRoute] = [:]
    private var active: [TransferKey: ActiveTransfer] = [:]
    private var queue: [QueuedFetch] = []
    private var priorityTokens: [UUID: Task<Void, Never>] = [:]
    private var priorityYieldUntil: ContinuousClock.Instant?
    private var priorityYieldTimer: Task<Void, Never>?
    private var disposed = false

    public init(
        mode: Mode,
        send: @escaping @MainActor (ChatMediaMessage) -> Bool,
        events: ChatMediaClientEvents = ChatMediaClientEvents(),
        options: ChatMediaClientOptions = ChatMediaClientOptions(),
        log: ChatMediaLogSink? = nil
    ) {
        self.mode = mode
        self.maxTransfers = mode == .relay ? 1 : 2
        self.sendFrame = send
        self.events = events
        self.options = options
        self.logSink = log
    }

    public var activeCount: Int { active.count }
    public var queuedCount: Int { queue.count }

    /// Whether this connection may send `chat_media_*` requests for `sessionId` right now.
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

    public func binding(for sessionId: String) -> ChatMediaBinding? {
        sessions[sessionId]?.binding
    }

    /// Record a `hello_ack` from the hub (relay, `sessionId == nil`) or a session.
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
            let wasCapable = hubAck.map { HubSupport.check($0, needs: [.chatMedia]).isSupported } == true
            hubAck = ack
            let nowCapable = HubSupport.check(ack, needs: [.chatMedia]).isSupported
            if !wasCapable && nowCapable {
                for sid in Array(sessions.keys) where canRequest(sessionId: sid) {
                    events.onSessionReady?(sid)
                }
                pump()
            }
            return
        }

        let prev = sessions[sessionId]
        let wasCapable = canRequest(sessionId: sessionId)
        if let prev, let oldBinding = prev.binding, let binding, oldBinding != binding {
            resetConversation(sessionId: sessionId, route: prev)
        }
        let route = prev ?? SessionRoute(ack: ack, binding: binding, attachState: attachState)
        route.ack = ack
        route.binding = binding
        route.attachState = attachState
        route.left = false
        sessions[sessionId] = route

        if route.attachState == "queued" {
            cancelSession(sessionId, markLeft: false)
            return
        }
        if !wasCapable && canRequest(sessionId: sessionId) {
            events.onSessionReady?(sessionId)
        }
        pump()
    }

    public func enterSession(_ sessionId: String) {
        guard !disposed, let route = sessions[sessionId], route.left else { return }
        route.left = false
        if canRequest(sessionId: sessionId) {
            events.onSessionReady?(sessionId)
            pump()
        }
    }

    /// Updates a session's binding (from `session_list_response`). A binding change rotates the conversation.
    public func bind(sessionId: String, binding: ChatMediaBinding?) {
        guard !disposed, let route = sessions[sessionId] else { return }
        guard route.binding != binding else { return }
        let hadBinding = route.binding != nil
        route.binding = binding
        if hadBinding {
            resetConversation(sessionId: sessionId, route: route)
        }
        if canRequest(sessionId: sessionId) {
            events.onSessionReady?(sessionId)
            pump()
        }
    }

    /// Records the `id` of an outbound `transcript_load_request`; closes any earlier load for this session.
    public func noteTranscriptLoad(sessionId: String, requestId: String) {
        guard !disposed, let generation else { return }
        let route = sessions[sessionId] ?? SessionRoute(ack: HubSupportAck(), binding: nil, attachState: nil)
        sessions[sessionId] = route
        route.left = false
        route.openLoad = PendingLoad(id: requestId, generation: generation)
    }

    /// Holds off sending the next `chat_media_*` request while a higher-priority user action
    /// (message, answer, "No") is in flight. Returns a release closure.
    public func beginPriority() -> @MainActor () -> Void {
        let token = UUID()
        let cap = options.priorityCap
        priorityTokens[token] = Task { [weak self] in
            do { try await Task.sleep(for: cap) } catch { return }
            guard let self, self.priorityTokens.removeValue(forKey: token) != nil else { return }
            self.pump()
        }
        return { [weak self] in
            guard let self, let timer = self.priorityTokens.removeValue(forKey: token) else { return }
            timer.cancel()
            self.pump()
        }
    }

    /// Yields briefly after a user action so it reaches the wire ahead of the next read.
    public func yieldPriority(for duration: Duration = .milliseconds(25)) {
        guard !disposed else { return }
        let until = ContinuousClock.now.advanced(by: duration)
        if let existing = priorityYieldUntil, existing >= until { return }
        priorityYieldUntil = until
        priorityYieldTimer?.cancel()
        priorityYieldTimer = Task { [weak self] in
            do { try await Task.sleep(until: until, clock: .continuous) } catch { return }
            guard let self else { return }
            self.priorityYieldTimer = nil
            self.priorityYieldUntil = nil
            self.pump()
        }
    }

    private var isPriorityPaused: Bool {
        if !priorityTokens.isEmpty { return true }
        if let until = priorityYieldUntil, ContinuousClock.now < until { return true }
        return false
    }

    /// Asks for one page of older images before `before`. Returns false when not possible or busy.
    @discardableResult
    public func requestList(sessionId: String, before: String) -> Bool {
        guard canRequest(sessionId: sessionId), let generation,
              let route = sessions[sessionId], route.activeList == nil
        else { return false }
        let list = PendingList(id: Self.newID(), before: before, generation: generation)
        route.activeList = list
        events.onListState?(sessionId, ChatMediaListProgress(loading: true))
        dispatchList(sessionId: sessionId, route: route, list: list)
        return true
    }

    /// Queues or starts fetching `ref` for `sessionId`.
    @discardableResult
    public func requestFetch(
        sessionId: String,
        ref: String,
        priority: Bool = false,
        order: Int = 0
    ) -> Bool {
        guard !disposed else { return false }
        let refKey = Data(ref.utf8)
        if let final = sessions[sessionId]?.finalRefusals[refKey] {
            events.onFetchStatus?(sessionId, ref, final)
            return false
        }
        let key = TransferKey(sessionId: sessionId, ref: ref)
        if active[key] != nil { return true }
        if let index = queue.firstIndex(where: { $0.key == key }) {
            if priority { queue[index].priority = true }
            queue[index].order = order
            pump()
            return true
        }
        queue.append(QueuedFetch(key: key, sessionId: sessionId, ref: ref, priority: priority, order: order))
        pump()
        return true
    }

    /// Removes `ref` from the unstarted queue without aborting an active transfer.
    public func unrequestFetch(sessionId: String, ref: String) {
        let key = TransferKey(sessionId: sessionId, ref: ref)
        queue.removeAll { $0.key == key }
    }

    /// Cancels active transfers for `sessionId` (sending cancel if connected), closes open requests and drops queued work.
    public func cancelSession(_ sessionId: String, markLeft: Bool = true) {
        queue.removeAll { WireGuards.same($0.sessionId, sessionId) }
        for transfer in Array(active.values) where WireGuards.same(transfer.sessionId, sessionId) {
            abortTransfer(transfer, sendCancel: true, nextStatus: .idle)
        }
        if let route = sessions[sessionId] {
            if markLeft { route.left = true }
            route.openLoad = nil
            if route.activeList != nil {
                clearList(route)
                events.onListState?(sessionId, ChatMediaListProgress(loading: false))
            }
        }
        pump()
    }

    /// Ends transfers and forgets all protocol state for a session that ended or was removed.
    public func forgetSession(_ sessionId: String) {
        cancelSession(sessionId, markLeft: true)
        if sessions.removeValue(forKey: sessionId) != nil {
            events.onSessionReset?(sessionId, .ended)
        }
    }

    /// Handles an inbound strictly decoded `ChatMediaMessage` response.
    public func receive(_ message: ChatMediaMessage) {
        guard !disposed, generation != nil else { return }
        switch message {
        case .items(let items): handleItems(items)
        case .fetchAccepted(let accepted): handleAccepted(accepted)
        case .fetchChunk(let chunk): handleChunk(chunk)
        case .refused(let refused): handleRefused(refused)
        case .listRequest, .fetchBegin, .fetchRead, .fetchCancel:
            break
        }
    }

    /// Transport dropped or reconnecting. Ends active transfers without sending cancel.
    public func disconnect() {
        let hadAnything = generation != nil || !active.isEmpty || !queue.isEmpty || hubAck != nil
        generation = nil
        hubAck = nil
        queue.removeAll()
        for transfer in Array(active.values) {
            abortTransfer(transfer, sendCancel: false, nextStatus: .idle)
        }
        for (sessionId, route) in sessions {
            route.openLoad = nil
            if route.activeList != nil {
                clearList(route)
                events.onListState?(sessionId, ChatMediaListProgress(loading: false))
            }
            route.ack = HubSupportAck()
            route.attachState = nil
        }
        clearPriority()
        if hadAnything {
            log("chat_media disconnected")
            events.onDisconnected?()
        }
    }

    public func dispose() {
        guard !disposed else { return }
        disposed = true
        generation = nil
        hubAck = nil
        queue.removeAll()
        for transfer in active.values {
            clearTransferTasks(transfer)
            transfer.bytes = nil
        }
        active.removeAll()
        for route in sessions.values {
            route.openLoad = nil
            clearList(route)
        }
        sessions.removeAll()
        clearPriority()
    }

    // MARK: - Scheduling

    private func resetConversation(sessionId: String, route: SessionRoute) {
        queue.removeAll { WireGuards.same($0.sessionId, sessionId) }
        for transfer in Array(active.values) where WireGuards.same(transfer.sessionId, sessionId) {
            abortTransfer(transfer, sendCancel: true, nextStatus: .idle)
        }
        route.openLoad = nil
        if route.activeList != nil {
            clearList(route)
            events.onListState?(sessionId, ChatMediaListProgress(loading: false))
        }
        route.finalRefusals.removeAll()
        log("chat_media conversation_rotated")
        events.onSessionReset?(sessionId, .rotated)
    }

    private func pump() {
        guard !disposed, generation != nil, !isPriorityPaused else { return }

        // 1. Resume paused list requests.
        for (sessionId, route) in sessions {
            if let list = route.activeList, list.waitingForPriority, list.generation == generation {
                list.waitingForPriority = false
                dispatchList(sessionId: sessionId, route: route, list: list)
            }
        }

        // 2. Resume paused reads/begins on active transfers before starting new ones.
        for transfer in Array(active.values) {
            switch transfer.waitingForPriority {
            case .read:
                transfer.waitingForPriority = nil
                sendRead(transfer)
            case .begin:
                transfer.waitingForPriority = nil
                sendBegin(transfer)
            case nil:
                break
            }
        }

        // 3. Start queued fetches up to concurrency limit (open image first, then newest first).
        while active.count < maxTransfers, !queue.isEmpty {
            guard let index = pickNextQueued() else { break }
            let item = queue.remove(at: index)
            guard let route = sessions[item.sessionId] else { continue }
            if let final = route.finalRefusals[Data(item.ref.utf8)] {
                events.onFetchStatus?(item.sessionId, item.ref, final)
                continue
            }
            guard let binding = route.binding, canRequest(sessionId: item.sessionId) else { continue }
            startTransfer(
                sessionId: item.sessionId,
                ref: item.ref,
                binding: binding,
                priority: item.priority,
                order: item.order
            )
        }
    }

    private func pickNextQueued() -> Int? {
        var bestIndex: Int?
        var best: QueuedFetch?
        for (index, candidate) in queue.enumerated() {
            guard canRequest(sessionId: candidate.sessionId) else { continue }
            if let current = best {
                let beatsPriority = candidate.priority && !current.priority
                let beatsOrder = candidate.priority == current.priority && candidate.order > current.order
                if beatsPriority || beatsOrder {
                    best = candidate
                    bestIndex = index
                }
            } else {
                best = candidate
                bestIndex = index
            }
        }
        return bestIndex
    }

    private func dispatchList(sessionId: String, route: SessionRoute, list: PendingList) {
        guard !disposed, route.activeList === list, list.generation == generation else { return }
        guard canRequest(sessionId: sessionId) else {
            clearList(route)
            events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
            return
        }
        if isPriorityPaused {
            list.waitingForPriority = true
            return
        }
        list.id = Self.newID()
        let request = ChatMediaMessage.listRequest(
            ChatMediaListRequest(
                header: WireHeader(id: list.id, timestamp: Self.timestamp(), sessionId: sessionId),
                before: list.before
            )
        )
        armListTimer(sessionId: sessionId, route: route, list: list)
        if !sendFrame(request) {
            clearList(route)
            events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
        }
    }

    private func armListTimer(sessionId: String, route: SessionRoute, list: PendingList) {
        list.timer?.cancel()
        let timeout = options.replyTimeout
        list.timer = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, route.activeList === list else { return }
            self.clearList(route)
            self.log("chat_media list_timeout")
            self.events.onListState?(sessionId, ChatMediaListProgress(loading: false, error: true))
        }
    }

    private func clearList(_ route: SessionRoute) {
        guard let list = route.activeList else { return }
        list.timer?.cancel()
        list.retryTimer?.cancel()
        route.activeList = nil
    }

    private func startTransfer(
        sessionId: String,
        ref: String,
        binding: ChatMediaBinding,
        priority: Bool,
        order: Int
    ) {
        guard let generation else { return }
        let key = TransferKey(sessionId: sessionId, ref: ref)
        let transfer = ActiveTransfer(
            key: key,
            sessionId: sessionId,
            ref: ref,
            generation: generation,
            binding: binding,
            priority: priority,
            order: order,
            beginId: Self.newID()
        )
        active[key] = transfer
        let totalTimeout = options.totalTimeout
        transfer.totalTimer = Task { [weak self] in
            do { try await Task.sleep(for: totalTimeout) } catch { return }
            guard let self, self.active[key] === transfer else { return }
            self.log("chat_media transfer_timeout bytes=\(transfer.received)")
            self.abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            self.pump()
        }
        events.onFetchStatus?(sessionId, ref, .loading)
        sendBegin(transfer)
    }

    private func sendBegin(_ transfer: ActiveTransfer) {
        guard active[transfer.key] === transfer else { return }
        guard canRequest(sessionId: transfer.sessionId), transfer.generation == generation else {
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            return
        }
        if isPriorityPaused {
            transfer.waitingForPriority = .begin
            return
        }
        transfer.state = .beginning
        transfer.beginId = Self.newID()
        transfer.transferId = nil
        transfer.pendingReadId = nil
        armReplyTimer(transfer)
        let sent = sendFrame(
            .fetchBegin(
                ChatMediaFetchBegin(
                    header: WireHeader(id: transfer.beginId, timestamp: Self.timestamp(), sessionId: transfer.sessionId),
                    binding: transfer.binding,
                    ref: transfer.ref
                )
            )
        )
        if !sent, active[transfer.key] === transfer {
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            pump()
        }
    }

    private func sendRead(_ transfer: ActiveTransfer) {
        guard active[transfer.key] === transfer, let transferId = transfer.transferId else { return }
        guard canRequest(sessionId: transfer.sessionId), transfer.generation == generation else {
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            return
        }
        if isPriorityPaused {
            transfer.waitingForPriority = .read
            return
        }
        transfer.state = .reading
        let readId = Self.newID()
        transfer.pendingReadId = readId
        armReplyTimer(transfer)
        let sent = sendFrame(
            .fetchRead(
                ChatMediaFetchRead(
                    header: WireHeader(id: readId, timestamp: Self.timestamp(), sessionId: transfer.sessionId),
                    transferId: transferId,
                    seq: transfer.nextSeq,
                    receivedBytes: transfer.received
                )
            )
        )
        if !sent, active[transfer.key] === transfer {
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            pump()
        }
    }

    private func armReplyTimer(_ transfer: ActiveTransfer) {
        transfer.replyTimer?.cancel()
        let timeout = options.replyTimeout
        let key = transfer.key
        transfer.replyTimer = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, self.active[key] === transfer else { return }
            self.log("chat_media reply_timeout bytes=\(transfer.received)")
            self.abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            self.pump()
        }
    }

    private func busyDelay(attempt: Int) -> Duration {
        let baseSeconds = durationSeconds(options.busyBase)
        let maxSeconds = durationSeconds(options.busyMax)
        let scaled = min(maxSeconds, baseSeconds * pow(2.0, Double(min(attempt, 20))))
        return .nanoseconds(Int64((scaled * 1_000_000_000).rounded()))
    }

    private func scheduleBusyRetry(_ transfer: ActiveTransfer, which: PausedStep) {
        if transfer.busyAttempts >= options.maxBusyRetries {
            log("chat_media busy_exhausted bytes=\(transfer.received)")
            abortTransfer(transfer, sendCancel: which == .read, nextStatus: .failed)
            pump()
            return
        }
        let delay = busyDelay(attempt: transfer.busyAttempts)
        transfer.busyAttempts += 1
        transfer.state = .busyWait
        transfer.replyTimer?.cancel()
        transfer.replyTimer = nil
        let key = transfer.key
        transfer.retryTimer?.cancel()
        transfer.retryTimer = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, self.active[key] === transfer else { return }
            transfer.retryTimer = nil
            switch which {
            case .begin: self.sendBegin(transfer)
            case .read: self.sendRead(transfer)
            }
        }
    }

    // MARK: - Inbound handlers

    private func handleItems(_ message: ChatMediaItems) {
        let sessionId = message.header.sessionId
        guard canRequest(sessionId: sessionId), let route = sessions[sessionId] else { return }
        guard let requestId = message.requestId else {
            log("chat_media items_live count=\(message.items.count)")
            events.onItems?(
                sessionId,
                ChatMediaBatchUpdate(
                    kind: .live,
                    items: message.items,
                    final: message.final,
                    more: message.more,
                    requestId: nil
                )
            )
            return
        }
        if let list = route.activeList, WireGuards.same(list.id, requestId), list.generation == generation {
            if message.final {
                clearList(route)
            } else {
                armListTimer(sessionId: sessionId, route: route, list: list)
            }
            log("chat_media items_list count=\(message.items.count)")
            events.onItems?(
                sessionId,
                ChatMediaBatchUpdate(
                    kind: .list,
                    items: message.items,
                    final: message.final,
                    more: message.more,
                    requestId: requestId
                )
            )
            if message.final {
                events.onListState?(sessionId, ChatMediaListProgress(loading: false))
            }
            return
        }
        if let load = route.openLoad, WireGuards.same(load.id, requestId), load.generation == generation {
            if message.final { route.openLoad = nil }
            log("chat_media items_load count=\(message.items.count)")
            events.onItems?(
                sessionId,
                ChatMediaBatchUpdate(
                    kind: .load,
                    items: message.items,
                    final: message.final,
                    more: message.more,
                    requestId: requestId
                )
            )
        }
    }

    private func handleAccepted(_ message: ChatMediaFetchAccepted) {
        guard let transfer = active.values.first(where: {
            $0.state == .beginning
                && WireGuards.same($0.beginId, message.requestId)
                && WireGuards.same($0.sessionId, message.header.sessionId)
                && $0.generation == generation
        }) else { return }
        transfer.replyTimer?.cancel()
        transfer.replyTimer = nil
        let (pixels, overflow) = message.width.multipliedReportingOverflow(by: message.height)
        guard (1...ChatMediaLimits.imageBytes).contains(message.byteLength),
              (1...ChatMediaLimits.imageSide).contains(message.width),
              (1...ChatMediaLimits.imageSide).contains(message.height),
              !overflow,
              pixels <= ChatMediaLimits.imagePixels
        else {
            log("chat_media accepted_out_of_bounds bytes=\(message.byteLength)")
            abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            pump()
            return
        }
        transfer.transferId = message.transferId
        transfer.mediaType = message.mediaType
        transfer.byteLength = message.byteLength
        transfer.width = message.width
        transfer.height = message.height
        transfer.digest = message.digest
        var buffer = Data()
        buffer.reserveCapacity(message.byteLength)
        transfer.bytes = buffer
        transfer.received = 0
        transfer.nextSeq = 0
        transfer.busyAttempts = 0
        sendRead(transfer)
    }

    private func handleChunk(_ message: ChatMediaFetchChunk) {
        guard let transfer = active.values.first(where: {
            $0.state == .reading
                && $0.pendingReadId.map({ WireGuards.same($0, message.requestId) }) == true
                && WireGuards.same($0.sessionId, message.header.sessionId)
        }), let transferId = transfer.transferId else { return }
        transfer.replyTimer?.cancel()
        transfer.replyTimer = nil
        transfer.pendingReadId = nil
        guard WireGuards.same(message.transferId, transferId), message.seq == transfer.nextSeq else {
            log("chat_media chunk_order_error bytes=\(transfer.received)")
            abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            pump()
            return
        }
        let expected = min(ChatMediaLimits.chunkBytes, transfer.byteLength - transfer.received)
        guard expected >= 1, let part = message.bytes, part.count == expected else {
            log("chat_media chunk_length_error bytes=\(transfer.received)")
            abortTransfer(transfer, sendCancel: true, nextStatus: .failed)
            pump()
            return
        }
        transfer.bytes?.append(part)
        transfer.received += part.count
        transfer.nextSeq += 1
        transfer.busyAttempts = 0
        if transfer.received < transfer.byteLength {
            sendRead(transfer)
            return
        }
        transfer.state = .verifying
        verifyAndDeliver(transfer)
    }

    private func verifyAndDeliver(_ transfer: ActiveTransfer) {
        guard let bytes = transfer.bytes,
              let expectedDigest = transfer.digest,
              let mediaType = transfer.mediaType,
              transfer.received == transfer.byteLength
        else {
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            pump()
            return
        }
        let expectedByteLength = transfer.byteLength
        let maxPreview = options.maxPreviewPixelSize
        let key = transfer.key
        let transferToken = transfer.token
        transfer.verifyTask = Task.detached(priority: .userInitiated) { [weak self] in
            let outcome: Result<VerifiedPreviewBox, ChatMediaVerifier.Failure>
            do {
                let verified = try ChatMediaVerifier.verifyAndPreview(
                    bytes: bytes,
                    expectedByteLength: expectedByteLength,
                    expectedDigest: expectedDigest,
                    mediaType: mediaType,
                    maxPreviewPixelSize: maxPreview
                )
                outcome = .success(
                    VerifiedPreviewBox(
                        preview: verified.preview,
                        decodedWidth: verified.decodedWidth,
                        decodedHeight: verified.decodedHeight
                    )
                )
            } catch let failure as ChatMediaVerifier.Failure {
                outcome = .failure(failure)
            } catch {
                outcome = .failure(.unsupported)
            }
            await MainActor.run {
                guard let self,
                      !self.disposed,
                      let current = self.active[key],
                      current.token == transferToken,
                      self.generation == current.generation
                else { return }
                guard let route = self.sessions[current.sessionId],
                      route.binding == current.binding
                else {
                    self.abortTransfer(current, sendCancel: false, nextStatus: .idle)
                    self.pump()
                    return
                }
                switch outcome {
                case .failure(.lengthMismatch):
                    self.log("chat_media verify_failed=length bytes=\(bytes.count)")
                    self.abortTransfer(current, sendCancel: false, nextStatus: .failed)
                    self.pump()
                case .failure(.digestMismatch):
                    self.log("chat_media verify_failed=digest bytes=\(bytes.count)")
                    self.abortTransfer(current, sendCancel: false, nextStatus: .failed)
                    self.pump()
                case .failure(.unsupported):
                    self.log("chat_media verify_failed=unsupported bytes=\(bytes.count)")
                    route.finalRefusals[Data(current.ref.utf8)] = .unsupported
                    self.abortTransfer(current, sendCancel: false, nextStatus: .unsupported)
                    self.pump()
                case .success(let verified):
                    self.clearTransferTasks(current)
                    self.active.removeValue(forKey: key)
                    current.bytes = nil
                    self.log("chat_media fetched bytes=\(expectedByteLength)")
                    self.events.onFetched?(
                        current.sessionId,
                        ChatMediaVerifiedImage(
                            ref: current.ref,
                            binding: current.binding,
                            bytes: bytes,
                            mediaType: mediaType,
                            width: current.width,
                            height: current.height,
                            byteLength: expectedByteLength,
                            digest: expectedDigest,
                            preview: verified.preview
                        )
                    )
                    self.pump()
                }
            }
        }
    }

    private func handleRefused(_ message: ChatMediaRefused) {
        let sessionId = message.header.sessionId
        guard canRequest(sessionId: sessionId), let route = sessions[sessionId] else { return }

        // 1. Active list request.
        if message.operation == .listRequest,
           let list = route.activeList,
           WireGuards.same(list.id, message.requestId),
           list.generation == generation {
            list.timer?.cancel()
            list.timer = nil
            if message.code == .busy, list.busyAttempts < options.maxBusyRetries {
                let delay = busyDelay(attempt: list.busyAttempts)
                list.busyAttempts += 1
                list.retryTimer?.cancel()
                list.retryTimer = Task { [weak self] in
                    do { try await Task.sleep(for: delay) } catch { return }
                    guard let self, route.activeList === list else { return }
                    list.retryTimer = nil
                    self.dispatchList(sessionId: sessionId, route: route, list: list)
                }
                return
            }
            clearList(route)
            log("chat_media list_refused=\(message.code.rawValue)")
            events.onListState?(
                sessionId,
                ChatMediaListProgress(loading: false, error: message.code != .gone, gone: message.code == .gone)
            )
            return
        }

        // 1b. Active transcript load refusal.
        if message.operation == .listRequest,
           let load = route.openLoad,
           WireGuards.same(load.id, message.requestId),
           load.generation == generation {
            route.openLoad = nil
            log("chat_media load_refused=\(message.code.rawValue)")
            events.onLoadRefused?(sessionId, message.requestId, message.code)
            return
        }

        // 2. Active fetch begin or read.
        guard let transfer = active.values.first(where: { each in
            guard WireGuards.same(each.sessionId, sessionId) else { return false }
            if message.operation == .fetchBegin, each.state == .beginning,
               WireGuards.same(each.beginId, message.requestId) {
                return true
            }
            if message.operation == .fetchRead, each.state == .reading,
               each.pendingReadId.map({ WireGuards.same($0, message.requestId) }) == true {
                return true
            }
            return false
        }) else { return }

        if message.operation == .fetchBegin {
            if message.code == .busy {
                scheduleBusyRetry(transfer, which: .begin)
                return
            }
            if let finalPhase = phaseForFinalRefusal(message.code) {
                route.finalRefusals[Data(transfer.ref.utf8)] = finalPhase
                log("chat_media begin_refused=\(message.code.rawValue)")
                abortTransfer(transfer, sendCancel: false, nextStatus: finalPhase)
                pump()
                return
            }
            if message.code == .expired, transfer.expiredRestarts < options.maxExpiredRestarts {
                transfer.expiredRestarts += 1
                sendBegin(transfer)
                return
            }
            log("chat_media begin_refused=\(message.code.rawValue)")
            abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
            pump()
            return
        }

        // operation == .fetchRead
        if message.code == .busy {
            // The open transfer stays open; retry the same chunk.
            scheduleBusyRetry(transfer, which: .read)
            return
        }
        if let finalPhase = phaseForFinalRefusal(message.code) {
            route.finalRefusals[Data(transfer.ref.utf8)] = finalPhase
            log("chat_media read_refused=\(message.code.rawValue)")
            abortTransfer(transfer, sendCancel: false, nextStatus: finalPhase)
            pump()
            return
        }
        if message.code == .expired, transfer.expiredRestarts < options.maxExpiredRestarts {
            transfer.expiredRestarts += 1
            transfer.bytes = nil
            transfer.transferId = nil
            transfer.pendingReadId = nil
            transfer.received = 0
            transfer.nextSeq = 0
            transfer.busyAttempts = 0
            sendBegin(transfer)
            return
        }
        log("chat_media read_refused=\(message.code.rawValue)")
        abortTransfer(transfer, sendCancel: false, nextStatus: .failed)
        pump()
    }

    private func phaseForFinalRefusal(_ code: ChatMediaRefusalCode) -> ChatMediaPhase? {
        switch code {
        case .gone: .gone
        case .unsupported: .unsupported
        case .tooLarge: .tooLarge
        default: nil
        }
    }

    private func abortTransfer(_ transfer: ActiveTransfer, sendCancel: Bool, nextStatus: ChatMediaPhase) {
        guard active[transfer.key] === transfer else { return }
        clearTransferTasks(transfer)
        active.removeValue(forKey: transfer.key)
        transfer.bytes = nil
        if sendCancel, generation == transfer.generation, canRequest(sessionId: transfer.sessionId) {
            _ = sendFrame(
                .fetchCancel(
                    ChatMediaFetchCancel(
                        header: WireHeader(id: Self.newID(), timestamp: Self.timestamp(), sessionId: transfer.sessionId),
                        beginId: transfer.beginId
                    )
                )
            )
        }
        events.onFetchStatus?(transfer.sessionId, transfer.ref, nextStatus)
    }

    private func clearTransferTasks(_ transfer: ActiveTransfer) {
        transfer.replyTimer?.cancel()
        transfer.totalTimer?.cancel()
        transfer.retryTimer?.cancel()
        transfer.verifyTask?.cancel()
        transfer.replyTimer = nil
        transfer.totalTimer = nil
        transfer.retryTimer = nil
        transfer.verifyTask = nil
    }

    private func clearPriority() {
        for timer in priorityTokens.values { timer.cancel() }
        priorityTokens.removeAll()
        priorityYieldTimer?.cancel()
        priorityYieldTimer = nil
        priorityYieldUntil = nil
    }

    private func log(_ line: String) {
        logSink?(line)
    }

    private static func newID() -> String { UUID().uuidString.lowercased() }
    private static func timestamp() -> String { WireTimestamp.string() }

    private func durationSeconds(_ duration: Duration) -> Double {
        let components = duration.components
        return Double(components.seconds) + Double(components.attoseconds) / 1e18
    }
}
