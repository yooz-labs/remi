import Foundation
import Observation
import Synchronization

public enum StructuredChatComposerState: Sendable, Equatable {
    case connecting, waitingForThread, ready, submitting, unavailable, needsReconnect
}

/// The connection claims one possible send after its queue wait. When the store loses the
/// attachment or times out, it can retire a still-queued intent without crossing actor boundaries.
final class StructuredChatSendPermit: Sendable {
    private let available = Mutex(true)

    func claim() -> Bool {
        available.withLock { current in
            defer { current = false }
            return current
        }
    }

    func retire() { available.withLock { $0 = false } }
}

/// One authenticated socket or verified encrypted relay channel. Binding changes do not
/// replace it; each session keeps its consumed watermark until the transport closes.
@MainActor @Observable
final class StructuredChatController {
    struct Context: Equatable, Sendable {
        let generation: UUID
        let sessionID: String
        let threadID: String
    }

    struct Submission: Sendable {
        let request: StructuredChatRequest
        let frame: String
        let permit: StructuredChatSendPermit
    }

    private struct Pending {
        let context: Context
        let requestID: String
        let sequence: UInt32
        let permit: StructuredChatSendPermit
        let settled: @MainActor (StructuredChatOutcome) -> Void
    }

    let generation: UUID
    private var watermarks: [String: UInt32] = [:]
    private var pending: Pending?
    private var timeoutTask: Task<Void, Never>?
    private(set) var blocked = false
    var isSubmitting: Bool { pending != nil }
    var pendingSessionID: String? { pending?.context.sessionID }
    var hasConsumedSequence: Bool { !watermarks.isEmpty }

    init(generation: UUID) { self.generation = generation }

    func sequenceRefusal(for sessionID: String) -> StructuredChatRefusal? {
        let watermark = watermarks[sessionID]
        if watermark == UInt32.max { return .sequence }
        if watermark == nil, watermarks.count >= 64 { return .unavailable }
        return nil
    }

    /// `context` is built from the store's current qualified attachment. `track` reserves the
    /// visible row before handoff; all failures up to that point leave the sequence untouched.
    func submit(
        _ content: String, in context: Context?, timeout: Duration = .seconds(15),
        track: (StructuredChatRequest) -> Bool,
        send: @escaping @Sendable (Submission) async -> RemiConnection.ChatSendResult,
        settled: @escaping @MainActor (StructuredChatOutcome) -> Void
    ) -> StructuredChatRefusal? {
        guard StructuredChatFrame.validText(content) else { return .malformed }
        guard let context, context.generation == generation, !blocked,
              WireGuards.isUUID(context.sessionID), WireGuards.isUUID(context.threadID) else { return .unavailable }
        guard pending == nil else { return .busy }
        if let refusal = sequenceRefusal(for: context.sessionID) { return refusal }
        let watermark = watermarks[context.sessionID] ?? 0
        let header = WireHeader(id: UUID().uuidString.lowercased(),
                                timestamp: Date().ISO8601Format(.init(includingFractionalSeconds: true)),
                                sessionId: context.sessionID)
        let request = StructuredChatRequest(header: header, sequence: watermark + 1,
                                            threadID: context.threadID, content: content)
        guard let frame = try? StructuredChatFrame.request(request).encode() else { return .malformed }
        guard track(request) else { return .unavailable }
        watermarks[context.sessionID] = request.sequence
        let permit = StructuredChatSendPermit()
        pending = Pending(context: context, requestID: header.id, sequence: request.sequence, permit: permit, settled: settled)
        timeoutTask = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.deliveryLost(requestID: header.id)
        }
        let submission = Submission(request: request, frame: frame, permit: permit)
        Task { [weak self] in
            guard self?.pending?.requestID == header.id else { return }
            switch await send(submission) {
            case .handedOff: break
            case .deviceKeyUnproven: self?.neverSent(requestID: header.id)
            case .notInvoked, .uncertain: self?.deliveryLost(requestID: header.id)
            }
        }
        return nil
    }

    func receive(_ result: StructuredChatResult, generation: UUID, current: Context?) {
        guard generation == self.generation, let pending, result.requestID == pending.requestID else { return }
        guard result.header.sessionId == pending.context.sessionID, result.sequence == pending.sequence,
              pending.context == current else {
            deliveryLost(requestID: pending.requestID)
            return
        }
        settle(result.outcome)
    }

    func updateContext(_ context: Context?, sessionID: String) {
        guard let pending, pending.context.sessionID == sessionID, pending.context != context else { return }
        deliveryLost(requestID: pending.requestID)
    }

    func transportLost(blockIfUsed: Bool) {
        if let pending { deliveryLost(requestID: pending.requestID) }
        if blockIfUsed, hasConsumedSequence { blocked = true }
    }

    /// Nothing was written, so the sequence is free again and the socket stays usable.
    private func neverSent(requestID: String) {
        guard let pending, pending.requestID == requestID else { return }
        watermarks[pending.context.sessionID] = pending.sequence > 1 ? pending.sequence - 1 : nil
        settle(.refused(.unavailable))
    }

    private func deliveryLost(requestID: String) {
        guard pending?.requestID == requestID else { return }
        settle(.uncertain(.deliveryUnknown))
    }

    private func settle(_ outcome: StructuredChatOutcome) {
        pending?.permit.retire()
        let settled = pending?.settled
        timeoutTask?.cancel()
        timeoutTask = nil
        pending = nil
        if case .uncertain = outcome { blocked = true }
        settled?(outcome)
    }
}
