import Foundation
import Observation

/// The path rule (ADR 0053) for one socket or relay channel. The first ack of the hub and of each
/// session decides, and the decision stays until the socket closes: a later ack that lost the
/// capability, a refusal or a missing `composer` never selects another way in.
struct ComposerPaths: Sendable, Equatable {
    private let route: ComposerPath.Route
    /// The hub's own ack on the relay channel. Nil on a direct connection, which has none.
    let hub: HubSupportAck?
    private var sessions: [String: HubSupportAck] = [:]

    init(route: ComposerPath.Route, hub: HubSupportAck?) {
        self.route = route
        self.hub = hub
    }

    mutating func note(_ ack: HubSupportAck, for sessionID: String) {
        if sessions[sessionID] == nil { sessions[sessionID] = ack }
    }

    func path(for sessionID: String) -> ComposerPath {
        .choose(route: route, hub: hub, session: sessions[sessionID])
    }

    func modelSelection(for sessionID: String, attachment: ComposerAttachment) -> ComposerModelSelectionMode? {
        guard let mode = attachment.ack.composerModelSelection, mode != .relay else { return nil }
        switch mode {
        case .thread:
            guard attachment.isAttached, attachment.binding?.harnessSessionID?.isEmpty == false,
                  HubSupport.check(attachment.ack, needs: [.sessionControlsUpdate]).isSupported else { return nil }
            if route == .relay {
                guard let hub, hub.composerModelSelection == .relay,
                      HubSupport.check(hub, needs: [.sessionActionsRelay, .sessionControlsUpdate, .sessionControls]).isSupported else { return nil }
            }
            return .thread
        case .message:
            guard path(for: sessionID) == .unified, attachment.sendBinding?.harnessSessionID != nil,
                  HubSupport.check(attachment.ack, needs: [.unifiedComposer]).isSupported else { return nil }
            if route == .relay {
                guard let hub, hub.composerModelSelection == .relay,
                      HubSupport.check(hub, needs: [.sessionControls, .unifiedComposer]).isSupported else { return nil }
            }
            return .message
        case .relay:
            return nil
        }
    }

    func supportsClear(for sessionID: String, attachment: ComposerAttachment?) -> Bool {
        guard path(for: sessionID) == .unified, let attachment, attachment.sendBinding != nil else { return false }
        return ComposerClearFrame.isSupported(route: route, hub: hub, session: attachment.ack)
    }
}

/// One session as its own daemon's latest `hello_ack` on this socket describes it. The list that the
/// same socket sends later refreshes only the conversation, and whether the session is still there.
public struct ComposerAttachment: Sendable, Equatable {
    /// Identifies this `hello_ack` attachment on this socket; a new ack starts a new attachment.
    let id = UUID()
    let ack: HubSupportAck
    let support: ComposerSupport?
    let terminalUnavailable: TerminalUnavailable?
    private(set) var binding: ComposerBinding?
    private let attached: Bool
    private var listed = true

    init(_ acknowledgment: HelloAckMessage) {
        ack = HubSupportAck(acknowledgment)
        support = acknowledgment.composer
        terminalUnavailable = acknowledgment.terminalUnavailable
        attached = acknowledgment.attachState == "attached"
        binding = acknowledgment.harness.flatMap {
            Self.binding(harness: $0, harnessSessionID: acknowledgment.harnessSessionId)
        }
    }

    /// The conversation a message goes to, or nil while the session takes none on this connection.
    var sendBinding: ComposerBinding? { attached && listed && support?.input == true ? binding : nil }
    var isAttached: Bool { attached && listed }
    var takesImages: Bool { attached && listed && support?.attachments == true }

    mutating func update(from row: DiscoverableSession?) {
        listed = row.map { $0.source == "daemon" && $0.canAttach != false } ?? false
        guard listed, let id = row?.harnessSessionId, let harness = binding?.harness,
              let current = Self.binding(harness: harness, harnessSessionID: id) else { return }
        binding = current
    }

    private static func binding(harness: String, harnessSessionID: String?) -> ComposerBinding? {
        guard WireGuards.isHarnessName(harness), harnessSessionID.map(WireGuards.isHarnessSessionId) != false
        else { return nil }
        return ComposerBinding(harness: harness, harnessSessionID: harnessSessionID)
    }
}

/// Sends the messages of one authenticated socket or encrypted relay channel, for every harness.
///
/// One request is in flight at a time, each session counts its own sequence, and nothing is ever sent
/// again: an outcome that is not known blocks this socket until the person reconnects.
@MainActor @Observable
final class UnifiedComposerController {
    struct Submission: Sendable {
        let request: ComposerRequest
        let frame: String
        let permit: StructuredChatSendPermit
    }

    struct ClearSubmission: Sendable {
        let request: ComposerClearRequest
        let frame: String
        let attachmentID: UUID
        let permit: StructuredChatSendPermit
    }

    /// What a request came to. `queued` arrives first and is followed by exactly one other.
    enum Settlement: Sendable, Equatable {
        case result(ComposerOutcome)
        case lostWhileQueued
        /// Nothing was written, because the stored device key is not the proven one any more.
        case deviceKeyUnproven

        /// Why nothing of the message was written. Nil when it was taken, or when nobody can say.
        var refusal: ComposerNotice? {
            switch self {
            case .result(.refused(let code)): .refused(code)
            case .deviceKeyUnproven: .deviceKeyUnproven
            case .result, .lostWhileQueued: nil
            }
        }

        var isQueued: Bool {
            if case .result(.accepted(.queued, _)) = self { return true }
            return false
        }
    }

    private struct Request {
        let id: String
        let sessionID: String
        let sequence: UInt32
        let permit: StructuredChatSendPermit
        let selection: ComposerModelSelection?
        let observed: @MainActor (ComposerModelSelection) -> Void
        let settled: @MainActor (Settlement) -> Void

        func isAnswered(by result: ComposerResult) -> Bool {
            result.header.sessionId == sessionID && result.sequence == sequence
        }
    }

    private struct ClearRequest {
        let id: String
        let sessionID: String
        let sequence: UInt32
        let permit: StructuredChatSendPermit
        let settled: @MainActor (ComposerClearOutcome, Bool) -> Void

        func isAnswered(by result: ComposerClearResult) -> Bool {
            WireGuards.same(result.requestID, id)
                && WireGuards.same(result.header.sessionId, sessionID)
                && result.sequence == sequence
        }
    }

    /// The most sessions one connection may count for, as the daemon's own limit.
    private static let maxSessions = 64

    let socket: UUID
    private var watermarks: [String: UInt32] = [:]
    private var clearWatermarks: [String: UInt32] = [:]
    private var pending: Request?
    private var clearPending: [String: ClearRequest] = [:]
    private var queued: [String: Request] = [:]
    private var timeoutTask: Task<Void, Never>?
    private var clearTimeoutTasks: [String: Task<Void, Never>] = [:]
    /// Set by an unknown outcome and by a lost sequence. Only another socket clears it.
    private(set) var block: ComposerBlock?
    var pendingSessionID: String? { pending?.sessionID }
    func isClearing(sessionID: String) -> Bool { clearPending[sessionID] != nil }

    init(socket: UUID) { self.socket = socket }

    /// Starts one send, or says why nothing was started. `track` keeps the visible row before the
    /// handoff; a failure up to there leaves the sequence as it was.
    func submit(
        _ content: String, attachments: [String]? = nil, sessionID: String, binding: ComposerBinding,
        timeout: Duration = .seconds(15), modelSelection: ComposerModelSelection? = nil,
        observed: @escaping @MainActor (ComposerModelSelection) -> Void = { _ in },
        track: (ComposerRequest) -> Bool,
        send: @escaping @Sendable (Submission) async -> RemiConnection.ChatSendResult,
        settled: @escaping @MainActor (Settlement) -> Void
    ) -> ComposerNotice? {
        guard block == nil else { return .refused(.unavailable) }
        guard pending == nil else { return .stillSending }
        guard clearPending[sessionID] == nil else { return .refused(.busy) }
        guard content.utf8.count <= ComposerFrame.textBytes else { return .tooLong }
        let last = watermarks[sessionID] ?? 0
        guard last < .max, last > 0 || watermarks.count < Self.maxSessions else {
            block = .sequence
            return .refused(.sequence)
        }
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                                sessionId: sessionID)
        let request = ComposerRequest(header: header, sequence: last + 1, binding: binding, content: content,
                                      attachments: attachments, modelSelection: modelSelection)
        guard let frame = try? ComposerFrame.request(request).encode() else { return .refused(.malformed) }
        guard track(request) else { return .historyFull }
        watermarks[sessionID] = request.sequence
        let permit = StructuredChatSendPermit()
        pending = Request(id: header.id, sessionID: sessionID, sequence: request.sequence, permit: permit,
                          selection: modelSelection, observed: observed, settled: settled)
        timeoutTask = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.settle(header.id, .result(.uncertain(.deliveryUnknown)))
        }
        let submission = Submission(request: request, frame: frame, permit: permit)
        Task { [weak self] in
            guard self?.pending?.id == header.id else { return }
            switch await send(submission) {
            case .handedOff: break
            case .uncertain: self?.settle(header.id, .result(.uncertain(.deliveryUnknown)))
            case .notInvoked: self?.neverSent(header.id, .result(.refused(.unavailable)))
            case .deviceKeyUnproven: self?.neverSent(header.id, .deviceKeyUnproven)
            }
        }
        return nil
    }

    func receive(_ result: ComposerResult, socket: UUID) {
        guard socket == self.socket else { return }
        if let pending, pending.id == result.requestID {
            if pending.isAnswered(by: result), let observed = result.observedModelSelection,
               pending.selection == observed {
                pending.observed(observed)
            }
            settle(pending.id, pending.isAnswered(by: result) ? .result(result.outcome) : .result(.uncertain(.deliveryUnknown)))
        } else if let waiting = queued.removeValue(forKey: result.requestID) {
            // One result settles a queued message. Another `queued`, or a result that names another
            // session or sequence, settles it as unknown.
            let final = Settlement.result(result.outcome)
            finish(waiting, waiting.isAnswered(by: result) && !final.isQueued
                ? final : .result(.uncertain(.deliveryUnknown)))
        }
    }

    /// Sends one explicit clear request with its own per-session sequence (#2008). Returns an immediate
    /// refusal without sending when a message or clear of this session is open or the request cannot be formed.
    func clear(
        sessionID: String, attachmentID: UUID, binding: ComposerBinding, timeout: Duration = .seconds(15),
        send: @escaping @Sendable (ClearSubmission) async -> RemiConnection.ChatSendResult,
        settled: @escaping @MainActor (ComposerClearOutcome, Bool) -> Void
    ) -> ComposerClearOutcome? {
        guard pending?.sessionID != sessionID, clearPending[sessionID] == nil else { return .refused(.busy) }
        let last = clearWatermarks[sessionID] ?? 0
        guard last < .max, last > 0 || clearWatermarks.count < Self.maxSessions else { return .refused(.unavailable) }
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                                sessionId: sessionID)
        let request = ComposerClearRequest(header: header, sequence: last + 1, binding: binding)
        guard let frame = try? ComposerClearFrame.request(request).encode() else { return .refused(.unavailable) }
        clearWatermarks[sessionID] = request.sequence
        let permit = StructuredChatSendPermit()
        clearPending[sessionID] = ClearRequest(id: header.id, sessionID: sessionID, sequence: request.sequence,
                                               permit: permit, settled: settled)
        clearTimeoutTasks[sessionID] = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.abandonClear(sessionID: sessionID, id: header.id, disconnected: false)
        }
        let submission = ClearSubmission(request: request, frame: frame, attachmentID: attachmentID, permit: permit)
        Task { [weak self] in
            let result = await send(submission)
            guard let self, self.clearPending[sessionID]?.id == header.id else { return }
            switch result {
            case .handedOff: break
            case .uncertain: self.settleClear(sessionID: sessionID, id: header.id, .uncertain, disconnected: false)
            case .notInvoked, .deviceKeyUnproven:
                self.rollbackClearSequence(sessionID: sessionID, sequence: request.sequence)
                self.settleClear(sessionID: sessionID, id: header.id, .refused(.unavailable), disconnected: false)
            }
        }
        return nil
    }

    func receiveClear(_ result: ComposerClearResult, socket: UUID) {
        guard socket == self.socket,
              let clear = clearPending.values.first(where: { $0.isAnswered(by: result) }) else { return }
        settleClear(sessionID: clear.sessionID, id: clear.id, result.outcome, disconnected: false)
    }

    func disconnectClear(sessionID: String) {
        for clear in clearPending.values where WireGuards.same(clear.sessionID, sessionID) {
            abandonClear(sessionID: clear.sessionID, id: clear.id, disconnected: true)
        }
    }

    /// The socket is gone, and no result can come any more.
    func transportLost() {
        for clear in Array(clearPending.values) {
            abandonClear(sessionID: clear.sessionID, id: clear.id, disconnected: true)
        }
        if let pending { settle(pending.id, .result(.uncertain(.deliveryUnknown))) }
        let waiting = queued.values
        queued.removeAll()
        for request in waiting { finish(request, .lostWhileQueued) }
    }

    /// Claims the single-use send permit: if claimed here, nothing can go out any more and the
    /// sequence is free again; if already taken by the transport, the frame was handed over.
    private func abandonClear(sessionID: String, id: String, disconnected: Bool) {
        guard let clear = clearPending[sessionID], clear.id == id else { return }
        if clear.permit.claim() {
            rollbackClearSequence(sessionID: sessionID, sequence: clear.sequence)
            settleClear(sessionID: sessionID, id: id, .refused(.unavailable), disconnected: false)
        } else {
            settleClear(sessionID: sessionID, id: id, .uncertain, disconnected: disconnected)
        }
    }

    private func rollbackClearSequence(sessionID: String, sequence: UInt32) {
        if clearWatermarks[sessionID] == sequence {
            clearWatermarks[sessionID] = sequence > 1 ? sequence - 1 : nil
        }
    }

    private func settleClear(sessionID: String, id: String, _ outcome: ComposerClearOutcome, disconnected: Bool) {
        guard let clear = clearPending[sessionID], clear.id == id else { return }
        clearTimeoutTasks.removeValue(forKey: sessionID)?.cancel()
        clearPending[sessionID] = nil
        clear.permit.retire()
        clear.settled(outcome, disconnected)
    }

    /// The connection proved that no byte of the request was written, so its sequence is free again.
    private func neverSent(_ id: String, _ settlement: Settlement) {
        guard let pending, pending.id == id else { return }
        if watermarks[pending.sessionID] == pending.sequence {
            watermarks[pending.sessionID] = pending.sequence > 1 ? pending.sequence - 1 : nil
        }
        settle(id, settlement)
    }

    private func settle(_ id: String, _ settlement: Settlement) {
        guard let request = pending, request.id == id else { return }
        timeoutTask?.cancel()
        timeoutTask = nil
        pending = nil
        if settlement.isQueued { queued[id] = request }
        finish(request, settlement)
    }

    private func finish(_ request: Request, _ settlement: Settlement) {
        request.permit.retire()
        if let reason = ComposerBlock(settlement) { block = reason }
        request.settled(settlement)
    }
}

/// Why sending stops until the person reconnects.
enum ComposerBlock: Sendable, Equatable {
    case unknown(ComposerUncertainty)
    case lostWhileQueued
    /// The daemon and this app count differently, so it would refuse every later message too.
    case sequence

    init?(_ settlement: UnifiedComposerController.Settlement) {
        switch settlement {
        case .result(.uncertain(let code)): self = .unknown(code)
        case .result(.refused(.sequence)): self = .sequence
        case .lostWhileQueued: self = .lostWhileQueued
        case .result, .deviceKeyUnproven: return nil
        }
    }
}
