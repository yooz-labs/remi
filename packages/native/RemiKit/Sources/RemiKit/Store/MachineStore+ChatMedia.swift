import CoreGraphics
import Foundation

/// Chat history images in `MachineStore` (ADR 0054).
/// - Off means absent: when `chatMediaEnabled` is false, no client, session object, disk object,
///   priority hook, or listener is created.
/// - One `ChatMediaSession` per `{machineKey, endpoint, socket, session, binding}`; any change
///   closes it and creates a new one, and every post-`await` continuation checks identity (`===`).
/// - Nothing is "ready": state is `idle`, `loading`, or a refusal. Previews resolve via
///   `NSCache` -> disk -> fetch; full bytes resolve via disk -> fetch.
extension MachineStore {
    struct ChatMediaRoute {
        let lifetime: UUID
        let connection: UUID
        let socket: UUID
        let isRelay: Bool
        let hubSupported: Bool
        let authorityKey: Data?
        let client: ChatMediaClient
        let gate: ChatMediaWriteGate?
        var requestedRelayChildren: Set<String> = []
    }

    struct PendingChatMediaLoad {
        let socket: UUID
        var load: ChatMediaSession.LoadProgress
        var batches: [ChatMediaBatchUpdate] = []
        var refusal: ChatMediaRefusalCode?
    }

    @MainActor
    final class ChatMediaSession {
        struct Entry {
            var item: ChatMediaItem
            var phase: ChatMediaPhase = .idle
            var width: Int
            var height: Int
            var mediaType: ChatMediaType
            var loadingSince: Double?
            var anchorSettled = false

            init(item: ChatMediaItem) {
                self.item = item
                self.width = item.width ?? 0
                self.height = item.height ?? 0
                self.mediaType = item.mediaType
            }

            func view() -> ChatMediaItemState {
                ChatMediaItemState(ref: item.ref, item: item, phase: phase, width: width, height: height,
                                   mediaType: mediaType, loadingSince: loadingSince, anchorSettled: anchorSettled)
            }
        }

        enum ListWork {
            case idle
            case paging(before: String, isGap: Bool, added: Int, oldestAdded: String?)
            case retryingLoad(requestID: String, timer: Task<Void, Never>)
            case error
            var isLoading: Bool { switch self { case .paging, .retryingLoad: true; case .idle, .error: false } }
            var isError: Bool { if case .error = self { true } else { false } }
        }

        struct LoadProgress {
            var requestId: String?
            var transcriptDone = false
            var transcriptEntryIDs: Set<String> = []
            var mediaFinal = false
            var settled = false
        }

        let presentationID = UUID()
        let key: MachineSessionKey
        let machineKey: Data?
        let endpoint: MachineEndpoint
        let socket: UUID
        let binding: ChatMediaBinding
        let writeTicket: ChatMediaDiskCache.WriteTicket?

        var order: [String] = []
        var entries: [String: Entry] = [:]
        var hasMore = false
        var olderBefore: String?
        var listWork: ListWork = .idle
        var liveBatch: (baseLength: Int, refs: [String])?
        var load = LoadProgress()
        var visible: Set<String> = []
        var openRef: String?
        var leaveTimers: [String: Task<Void, Never>] = [:]
        var diskLookups: Set<String> = []
        var bytesWaiters: [String: [(whileOpen: Bool, continuation: CheckedContinuation<Data?, Never>)]] = [:]

        init(key: MachineSessionKey, machineKey: Data?, endpoint: MachineEndpoint, socket: UUID,
             binding: ChatMediaBinding, writeTicket: ChatMediaDiskCache.WriteTicket?) {
            self.key = key; self.machineKey = machineKey; self.endpoint = endpoint
            self.socket = socket; self.binding = binding; self.writeTicket = writeTicket
        }

        func matches(machineKey: Data?, endpoint: MachineEndpoint, socket: UUID, binding: ChatMediaBinding) -> Bool {
            self.machineKey == machineKey && self.endpoint == endpoint
                && self.socket == socket && self.binding == binding
        }

        func close() {
            leaveTimers.values.forEach { $0.cancel() }
            if case .retryingLoad(_, let timer) = listWork { timer.cancel() }
            diskLookups.removeAll()
            let waiters = bytesWaiters
            bytesWaiters.removeAll()
            for group in waiters.values { group.forEach { $0.continuation.resume(returning: nil) } }
        }
    }

    // MARK: - Gate & Config

    var chatMediaEnabled: Bool {
        #if DEBUG
        if let override = ownedChatMediaEnabled { return override }
        #endif
        return ChatMediaFeature.enabled
    }

    func configureChatMediaCache(_ cache: ChatMediaDiskCache, log: ChatMediaLogSink? = nil) {
        precondition(chatMediaRoutes.isEmpty && chatMediaDiskWork == nil)
        chatMediaCache = cache
        chatMediaLog = log
    }

    public func setChatMediaEager(_ eager: Bool) {
        guard chatMediaEnabled, chatMediaEager != eager else { return }
        chatMediaEager = eager
        for (key, session) in chatMediaSessions {
            if eager {
                scheduleVisibleChatMedia(for: session)
            } else if let client = chatMediaRoutes[session.endpoint]?.client {
                for (ref, entry) in session.entries where entry.phase == .idle && session.openRef != ref {
                    client.unrequestFetch(sessionId: key.sessionID, ref: ref)
                }
            }
        }
    }

    // MARK: - Public Read API

    public func chatMedia(machineID: String, sessionID: String) -> SessionChatMediaSnapshot? {
        guard chatMediaEnabled else { return nil }
        return chatMediaSnapshots[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    public func chatMediaItem(machineID: String, sessionID: String, ref: String) -> ChatMediaItemState? {
        guard chatMediaEnabled else { return nil }
        return chatMediaSessions[sessionKey(machineID: machineID, sessionID: sessionID)]?.entries[ref]?.view()
    }

    public func chatMediaPreview(machineID: String, sessionID: String, ref: String) -> CGImage? {
        guard chatMediaEnabled else { return nil }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        _ = chatMediaPreviewRevisions[key]
        return chatMediaPreviewCache?.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
    }

    public func placeChatMedia(machineID: String, sessionID: String, rows: [ChatMediaPlacementRow]) -> PlacedChatMedia {
        guard chatMediaEnabled else { return .empty }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        return ChatMediaPlacement.place(rows: rows, sessionMedia: chatMediaSnapshots[key],
                                       currentConversationID: chatMediaSessions[key]?.binding.harnessSessionId
                                           ?? machine(withIdentifier: key.machineID)?.sessions.first(where: {
                                               WireGuards.same($0.sessionId, key.sessionID)
                                           })?.harnessSessionId)
    }

    /// Only text received in this owner's matching replay can anchor an image by time.
    public func chatMediaConversationID(machineID: String, sessionID: String, entryUUID: String) -> String? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key],
              session.load.transcriptEntryIDs.contains(entryUUID) else { return nil }
        return session.binding.harnessSessionId
    }

    /// Reads verified full bytes off the main actor, then fetches on a disk miss.
    public func loadChatMediaBytes(
        machineID: String, sessionID: String, ref: String, whileOpen: Bool = false
    ) async -> Data? {
        guard chatMediaEnabled else { return nil }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], let item = currentEntry(session, ref)?.item,
              let client = chatMediaRoutes[session.endpoint]?.client, client.canRequest(sessionId: key.sessionID)
        else { return nil }

        guard !whileOpen || session.openRef == ref else { return nil }
        let result: Data? = await withCheckedContinuation { continuation in
            session.bytesWaiters[ref, default: []].append((whileOpen, continuation))
            guard session.bytesWaiters[ref]?.count == 1 else { return }
            let cache = chatMediaCache
            Task {
                let bytes: Data?
                if let cache, let machineKey = session.machineKey {
                    bytes = await cache.loadBytes(machineKey: machineKey, sessionId: key.sessionID,
                                                  binding: session.binding, ref: ref)
                } else { bytes = nil }
                guard chatMediaSessions[key] === session, session.bytesWaiters[ref] != nil else { return }
                guard currentEntry(session, ref)?.item == item else {
                    finishBytes(session, ref, nil)
                    return
                }
                if let bytes {
                    finishBytes(session, ref, bytes)
                } else if !client.requestFetch(sessionId: key.sessionID, ref: ref, priority: true,
                                               order: session.order.firstIndex(of: ref) ?? 0) {
                    finishBytes(session, ref, nil)
                }
            }
        }
        guard currentEntry(session, ref)?.item == item, !whileOpen || session.openRef == ref else { return nil }
        return result
    }

    private func finishBytes(_ session: ChatMediaSession, _ ref: String, _ bytes: Data?) {
        session.bytesWaiters.removeValue(forKey: ref)?.forEach { $0.continuation.resume(returning: bytes) }
    }

    private func currentEntry(_ session: ChatMediaSession, _ ref: String) -> ChatMediaSession.Entry? {
        guard chatMediaSessions[session.key] === session,
              let entry = session.entries[ref], !entry.phase.isFinalRefusal, entry.phase != .failed else { return nil }
        return entry
    }

    // MARK: - Public User Actions

    public func prepareChatMedia(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let listed = machine.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) }),
              listed.source == "daemon", listed.canAttach != false,
              let endpoint = routeBySession[key], endpoint.relayPin != nil,
              let route = chatMediaRoutes[endpoint], route.hubSupported,
              route.lifetime == machine.pairingLifetime, route.connection == connectionGenerations[endpoint],
              route.client.binding(for: key.sessionID) == nil, !route.requestedRelayChildren.contains(key.sessionID),
              let connection = connections[endpoint] else { return }
        chatMediaRoutes[endpoint]?.requestedRelayChildren.insert(key.sessionID)
        let socket = route.socket
        Task { [weak self] in
            let sent = await connection.attachRelayChatMedia(sessionID: key.sessionID, socket: socket)
            guard !sent, let self, self.chatMediaRoutes[endpoint]?.socket == socket else { return }
            self.chatMediaRoutes[endpoint]?.requestedRelayChildren.remove(key.sessionID)
        }
    }

    public func setChatMediaVisible(machineID: String, sessionID: String, ref: String, visible: Bool) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key] else { return }
        let timer = session.leaveTimers.removeValue(forKey: ref)
        if visible {
            timer?.cancel()
            session.visible.insert(ref)
            if chatMediaEager {
                ensurePreviewOrFetch(session: session, ref: ref, priority: false)
            } else if chatMediaPreviewCache?.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref) != nil {
                touchOnDisk(session: session, ref: ref)
            }
        } else {
            if let timer { session.leaveTimers[ref] = timer; return }
            guard session.visible.contains(ref) else { return }
            let delay = chatMediaLeaveGrace
            session.leaveTimers[ref] = Task { [weak self] in
                do { try await Task.sleep(for: delay) } catch { return }
                guard let self, !Task.isCancelled, self.chatMediaSessions[key] === session else { return }
                session.leaveTimers[ref] = nil
                session.visible.remove(ref)
                if session.openRef != ref {
                    self.chatMediaRoutes[session.endpoint]?.client.unrequestFetch(sessionId: key.sessionID, ref: ref)
                }
            }
        }
    }

    public func setChatMediaDialogOpen(machineID: String, sessionID: String, ref: String?) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], session.openRef != ref else { return }
        let previous = session.openRef
        session.openRef = ref
        // A full-byte read from outside the viewer still needs the transfer.
        if let previous, !session.visible.contains(previous),
           session.bytesWaiters[previous]?.contains(where: { !$0.whileOpen }) != true {
            finishBytes(session, previous, nil)
            chatMediaRoutes[session.endpoint]?.client.unrequestFetch(sessionId: key.sessionID, ref: previous)
        }
        if let ref { ensurePreviewOrFetch(session: session, ref: ref, priority: true, requiresOpen: true) }
    }

    public func loadChatMediaNow(machineID: String, sessionID: String, ref: String, retry: Bool = false) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], let entry = session.entries[ref],
              !entry.phase.isFinalRefusal, entry.phase != .failed || retry else { return }
        let retryingFailure = entry.phase == .failed
        if retryingFailure {
            session.entries[ref]?.phase = .idle
            publishSnapshot(for: key)
        }
        ensurePreviewOrFetch(session: session, ref: ref, priority: true, retryingFailure: retryingFailure)
    }

    @discardableResult
    public func loadOlderChatMedia(machineID: String, sessionID: String) -> Bool {
        guard chatMediaEnabled else { return false }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], !session.listWork.isLoading,
              session.hasMore || session.olderBefore != nil else { return false }

        guard let before = session.olderBefore ?? session.order.first else {
            guard let requestID = loadTranscript(machineID: key.machineID, sessionId: key.sessionID) else {
                session.listWork = .error; publishSnapshot(for: key); return false
            }
            let timeout = chatMediaRetryTimeout
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                guard let self, self.chatMediaSessions[key] === session,
                      case .retryingLoad(let id, _) = session.listWork, id == requestID else { return }
                session.listWork = .error
                self.publishSnapshot(for: key)
            }
            session.listWork = .retryingLoad(requestID: requestID, timer: timer)
            publishSnapshot(for: key)
            return true
        }

        guard let client = chatMediaRoutes[session.endpoint]?.client else { return false }
        session.listWork = .paging(before: before, isGap: session.olderBefore != nil, added: 0, oldestAdded: nil)
        if !client.requestList(sessionId: key.sessionID, before: before) { session.listWork = .idle; return false }
        return true
    }

    public func clearShownChatMedia(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let endpoint = routeBySession[key], let binding = chatMediaRoutes[endpoint]?.client.binding(for: key.sessionID) {
            chatMediaClearedBindings[key] = binding
        }
        closeChatMediaView(key, leaving: false)
    }

    public func leaveChatMediaSession(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        closeChatMediaView(sessionKey(machineID: machineID, sessionID: sessionID), leaving: true)
    }

    private func closeChatMediaView(_ key: MachineSessionKey, leaving: Bool) {
        let endpoint = routeBySession[key] ?? chatMediaSessions[key]?.endpoint
        dropSession(key)
        guard let endpoint else { return }
        chatMediaRoutes[endpoint]?.client.cancelSession(key.sessionID, markLeft: leaving)
    }

    public func enterChatMediaSession(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let endpoint = chatMediaSessions[key]?.endpoint ?? routeBySession[key] else { return }
        if chatMediaRoutes[endpoint]?.client.enterSession(key.sessionID) == true {
            // A warm copy of the text does not contain the discarded image metadata.
            _ = loadTranscript(machineID: key.machineID, sessionId: key.sessionID)
        }
    }

    func waitForChatMediaDiskIdle() async {
        await chatMediaDiskWork?.value
    }

    // MARK: - Priority Gate

    func beginChatMediaPriority(on connection: RemiConnection) -> ChatMediaWriteGate? {
        let gate = connection.chatMediaGate
        gate?.beginPriority()
        return gate
    }

    // MARK: - Lifecycle Hooks

    func admitChatMedia(on endpoint: MachineEndpoint, socket: UUID, isRelay: Bool,
                        hub: HubSupportAck?, authorityKey: Data?, machine: MachineState) {
        guard chatMediaEnabled, let connection = connectionGenerations[endpoint] else { return }
        loseChatMediaTransport(endpoint)
        let hubSupported = !isRelay || hub.map { HubSupport.check($0, needs: [.chatMedia]).isSupported } == true
        let machineID = machine.id
        let events = ChatMediaClientEvents(
            onItems: { [weak self] sid, u in self?.handleItems(machineID, endpoint, socket, sid, u) },
            onLoadRefused: { [weak self] sid, req, code in self?.handleLoadRefused(machineID, endpoint, socket, sid, req, code) },
            onListState: { [weak self] sid, p in self?.handleListProgress(machineID, endpoint, socket, sid, p) },
            onFetchStatus: { [weak self] sid, ref, ph in self?.handleFetchStatus(machineID, endpoint, socket, sid, ref, ph) },
            onFetched: { [weak self] sid, img in self?.handleFetched(machineID, endpoint, socket, sid, img) },
            onSessionReady: { [weak self] sid in
                let key = MachineSessionKey(machineID: machineID, sessionID: sid)
                guard let session = self?.chatMediaSessions[key], session.endpoint == endpoint, session.socket == socket else { return }
                self?.scheduleVisibleChatMedia(for: session)
            },
            onDeferredReentry: { [weak self] sid in
                let key = MachineSessionKey(machineID: machineID, sessionID: sid)
                guard let self, self.routeBySession[key] == endpoint,
                      self.chatMediaRoutes[endpoint]?.socket == socket else { return }
                _ = self.loadTranscript(machineID: machineID, sessionId: sid)
            }
        )
        let gate = connections[endpoint]?.chatMediaGate
        let client = ChatMediaClient(
            mode: isRelay ? .relay : .direct,
            send: { [weak self] message, shouldSend in
                guard let self else { return .cancelled }
                #if DEBUG
                if let hook = self.ownedChatMediaSend { return await hook(endpoint, message, shouldSend) }
                #endif
                guard let conn = self.connections[endpoint], self.chatMediaRoutes[endpoint]?.socket == socket else { return .failed }
                return await conn.sendChatMedia(message, socket: socket, shouldSend: shouldSend)
            },
            isPriorityActive: { gate?.isPriorityActive == true },
            events: events, log: chatMediaLog
        )
        gate?.setOnDrained { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.chatMediaRoutes[endpoint]?.socket == socket else { return }
                self.chatMediaRoutes[endpoint]?.client.notifyPriorityDrained()
            }
        }
        if isRelay {
            client.hello(sessionId: nil, ack: hub ?? HubSupportAck(), attachState: nil, binding: nil, generation: socket)
        }
        chatMediaRoutes[endpoint] = ChatMediaRoute(
            lifetime: machine.pairingLifetime, connection: connection, socket: socket,
            isRelay: isRelay, hubSupported: hubSupported, authorityKey: authorityKey, client: client, gate: gate
        )
    }

    func updateChatMediaSession(_ sessionID: String, ack: HubSupportAck?, binding: ChatMediaBinding?,
                                attachState: String?, on endpoint: MachineEndpoint, socket: UUID, machineID: String) {
        guard chatMediaEnabled, let route = chatMediaRoutes[endpoint], route.socket == socket else { return }
        chatMediaRoutes[endpoint]?.requestedRelayChildren.remove(sessionID)
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        if let ack, route.hubSupported, HubSupport.check(ack, needs: [.chatMedia]).isSupported {
            route.client.hello(sessionId: sessionID, ack: ack, attachState: attachState, binding: binding, generation: socket)
        } else {
            route.client.forgetSession(sessionID)
        }
        guard routeBySession[key] == endpoint else { return }
        guard let binding, route.client.hasAttachment(for: sessionID) else {
            dropSession(key)
            return
        }
        if let pending = chatMediaPendingLoads[key], pending.socket == socket {
            chatMediaPendingLoads[key] = nil
            let session = replaceSession(key, route: route, endpoint: endpoint, binding: binding, old: chatMediaSessions[key])
            session.load = pending.load
            for batch in pending.batches { handleItems(machineID, endpoint, socket, sessionID, batch) }
            if let refusal = pending.refusal, let id = pending.load.requestId {
                handleLoadRefused(machineID, endpoint, socket, sessionID, id, refusal)
            }
        } else if let old = chatMediaSessions[key] {
            _ = replaceSession(key, route: route, endpoint: endpoint, binding: binding, old: old)
        }
    }

    func chatMediaRouteChanged(_ key: MachineSessionKey, previous: MachineEndpoint, current: MachineEndpoint) {
        guard chatMediaEnabled else { return }
        dropSession(key)
        chatMediaRoutes[previous]?.client.releaseSessionOwnership(key.sessionID)
        chatMediaRoutes[current]?.client.enterSession(key.sessionID)
    }

    func handleChatMediaSessionRotated(_ message: SessionRotatedMessage, on endpoint: MachineEndpoint, machineID: String) {
        guard chatMediaEnabled else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: message.sessionId)
        guard routeBySession[key] == endpoint, let route = chatMediaRoutes[endpoint],
              let previous = route.client.binding(for: key.sessionID) else { return }
        if let old = message.oldClaudeSessionId, !WireGuards.same(previous.harnessSessionId, old) { return }
        let binding = message.newClaudeSessionId.isEmpty ? nil
            : ChatMediaBinding(harness: previous.harness, harnessSessionId: message.newClaudeSessionId)
        updateBinding(key, endpoint: endpoint, route: route, binding: binding)
    }

    private func updateBinding(_ key: MachineSessionKey, endpoint: MachineEndpoint, route: ChatMediaRoute,
                               binding: ChatMediaBinding?) {
        route.client.bind(sessionId: key.sessionID, binding: binding)
        guard let binding else { dropSession(key); return }
        _ = replaceSession(key, route: route, endpoint: endpoint, binding: binding, old: chatMediaSessions[key])
    }

    func receiveChatMedia(_ message: ChatMediaMessage, on endpoint: MachineEndpoint, socket: UUID, machineID: String) {
        guard chatMediaEnabled, let route = chatMediaRoutes[endpoint], route.socket == socket,
              routeBySession[MachineSessionKey(machineID: machineID, sessionID: message.sessionId)] == endpoint
        else { return }
        route.client.receive(message)
    }

    func noteChatMediaError(_ error: ErrorMessage, on endpoint: MachineEndpoint) {
        guard chatMediaEnabled else { return }
        if case .string(let sessionID)? = error.details?["sessionId"] {
            chatMediaRoutes[endpoint]?.requestedRelayChildren.remove(sessionID)
        }
    }

    func loseChatMediaTransport(_ endpoint: MachineEndpoint) {
        guard chatMediaEnabled else { return }
        guard let route = chatMediaRoutes.removeValue(forKey: endpoint) else { return }
        route.gate?.setOnDrained(nil)
        for (key, session) in chatMediaSessions where session.endpoint == endpoint { dropSession(key) }
        chatMediaPendingLoads = chatMediaPendingLoads.filter { $0.value.socket != route.socket }
        route.client.disconnect()
    }

    func noteChatMediaTranscriptLoadStarted(key: MachineSessionKey, requestID: String) {
        guard chatMediaEnabled else { return }
        prepareChatMedia(machineID: key.machineID, sessionID: key.sessionID)
        guard let endpoint = routeBySession[key], let route = chatMediaRoutes[endpoint] else { return }
        route.client.noteTranscriptLoad(sessionId: key.sessionID, requestId: requestID)
        if let session = ensureSession(key: key, endpoint: endpoint, socket: route.socket) {
            session.load = .init(requestId: requestID, settled: session.load.settled)
        } else if route.isRelay && route.hubSupported {
            chatMediaPendingLoads[key] = PendingChatMediaLoad(socket: route.socket, load: .init(requestId: requestID))
        }
    }

    func noteChatMediaTranscriptLoadFinished(
        key: MachineSessionKey, requestID: String, completed: Bool, replay: RemiOrderedTranscript? = nil
    ) {
        guard chatMediaEnabled else { return }
        if chatMediaPendingLoads[key]?.load.requestId == requestID {
            if completed {
                chatMediaPendingLoads[key]?.load.transcriptDone = true
                chatMediaPendingLoads[key]?.load.transcriptEntryIDs = Set(replay?.entries.map(\.entryUuid) ?? [])
            } else { chatMediaPendingLoads[key] = nil }
            return
        }
        guard let session = chatMediaSessions[key], session.load.requestId == requestID else { return }
        if completed {
            session.load.transcriptDone = true
            session.load.transcriptEntryIDs = Set(replay?.entries.map(\.entryUuid) ?? [])
            if session.load.mediaFinal { finishLoad(session) }
        } else {
            session.load.requestId = nil
            if case .retryingLoad(let pendingID, let timer) = session.listWork, pendingID == requestID {
                timer.cancel()
                session.listWork = .error
            }
        }
        publishSnapshot(for: key)
    }

    func noteChatMediaSessionList(_ sessions: [DiscoverableSession], endpoint: MachineEndpoint, machineID: String) {
        guard chatMediaEnabled else { return }
        for row in sessions where row.source == "daemon" {
            let key = MachineSessionKey(machineID: machineID, sessionID: row.sessionId)
            guard let owner = routeBySession[key], let route = chatMediaRoutes[owner],
                  owner == endpoint || parentByConnection[owner] == endpoint,
                  route.client.hasAttachment(for: row.sessionId) else { continue }
            let binding = row.harness.flatMap { harness -> ChatMediaBinding? in
                guard let id = row.harnessSessionId, !id.isEmpty else { return nil }
                return ChatMediaBinding(harness: harness, harnessSessionId: id)
            }
            updateBinding(key, endpoint: owner, route: route, binding: binding)
        }
    }

    func removeReplacedChatMediaKeys(previous: MachineState, current: MachineState) {
        guard chatMediaEnabled else { return }
        let retired = chatMediaKeys(of: previous).subtracting(chatMediaKeys(of: current))
        if !retired.isEmpty {
            forgetChatMediaForMachine(machineIDs: [current.id], endpoints: [], machineKeys: retired)
        }
    }

    func forgetChatMediaForMachine(machineIDs: Set<String>, endpoints: [MachineEndpoint], machineKeys: Set<Data>) {
        guard chatMediaEnabled else { return }
        let keys = machineKeys.subtracting(knownChatMediaMachineKeys())
        if let cache = chatMediaCache {
            for key in keys { cache.invalidateMachine(machineKey: key) }
            if !keys.isEmpty {
                scheduleDiskOp { cache in
                    for key in keys { await cache.removeMachine(machineKey: key) }
                }
            }
        }
        for key in Set(chatMediaSessions.keys).union(chatMediaClearedBindings.keys)
        where machineIDs.contains(key.machineID) { forgetChatMediaForSession(key) }
        for endpoint in endpoints { loseChatMediaTransport(endpoint) }
    }

    func forgetChatMediaForSession(_ key: MachineSessionKey) {
        guard chatMediaEnabled else { return }
        let endpoint = chatMediaSessions[key]?.endpoint ?? routeBySession[key]
        chatMediaClearedBindings[key] = nil
        dropSession(key)
        if let endpoint { chatMediaRoutes[endpoint]?.client.forgetSession(key.sessionID) }
    }

    // MARK: - Protocol Callbacks

    private func handleItems(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                             _ sessionId: String, _ update: ChatMediaBatchUpdate) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard let session = ensureSession(key: key, endpoint: endpoint, socket: socket) else {
            if update.kind == .load, let pending = chatMediaPendingLoads[key], pending.socket == socket,
               pending.load.requestId == update.requestId,
               pending.batches.count < 64, pending.batches.reduce(update.items.count, { $0 + $1.items.count }) <= 64 {
                chatMediaPendingLoads[key]?.batches.append(update)
            }
            return
        }
        guard update.kind != .load || session.load.requestId == update.requestId else { return }
        let frameRefs = update.items.map { item -> String in
            if session.entries[item.ref] != nil { session.entries[item.ref]?.item = item }
            else { session.entries[item.ref] = ChatMediaSession.Entry(item: item) }
            return item.ref
        }
        switch update.kind {
        case .live:
            var batch = session.liveBatch ?? (baseLength: session.order.count, refs: [])
            let prefix = Array(session.order.prefix(batch.baseLength))
            var seen = Set(prefix).union(batch.refs)
            batch.refs = frameRefs.filter { seen.insert($0).inserted } + batch.refs
            session.order = prefix + batch.refs
            if update.final {
                if update.more {
                    if batch.baseLength > 0, let oldest = batch.refs.first { session.olderBefore = oldest }
                    else { session.hasMore = true }
                }
                session.liveBatch = nil
            } else { session.liveBatch = batch }
        case .list:
            if case .paging(let before, let isGap, var added, var oldestAdded) = session.listWork {
                let fresh = insertUnique(session, refs: frameRefs, at: session.order.firstIndex(of: before) ?? 0)
                if let first = fresh.first { added += fresh.count; oldestAdded = first }
                if update.final {
                    session.listWork = .idle
                    let goesOn = update.more && added != 0
                    if isGap { session.olderBefore = goesOn ? oldestAdded : nil } else { session.hasMore = goesOn }
                    if session.load.settled { settleAllEntries(session) }
                } else {
                    session.listWork = .paging(before: oldestAdded ?? before, isGap: isGap, added: added, oldestAdded: oldestAdded)
                }
            } else {
                let fresh = insertUnique(session, refs: frameRefs, at: 0)
                if update.final {
                    session.listWork = .idle; session.hasMore = update.more && !fresh.isEmpty
                    if session.load.settled { settleAllEntries(session) }
                }
            }
        case .load:
            _ = insertUnique(session, refs: frameRefs, at: 0)
            if update.final {
                session.hasMore = update.more
                session.load.mediaFinal = true
                if session.load.transcriptDone { finishLoad(session) }
            }
        }
        publishSnapshot(for: key)
        scheduleVisibleChatMedia(for: session)
    }

    private func handleLoadRefused(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                   _ sessionId: String, _ requestId: String, _ code: ChatMediaRefusalCode) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        if let pending = chatMediaPendingLoads[key], pending.socket == socket, pending.load.requestId == requestId {
            chatMediaPendingLoads[key]?.refusal = code
            return
        }
        guard let session = chatMediaSessions[key], session.endpoint == endpoint,
              session.load.requestId == requestId else { return }
        session.load.requestId = nil
        if case .retryingLoad(_, let timer) = session.listWork { timer.cancel() }
        session.hasMore = code != .gone
        session.listWork = code == .gone ? .idle : .error
        publishSnapshot(for: key)
    }

    private func handleListProgress(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                    _ sessionId: String, _ progress: ChatMediaListProgress) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard let session = chatMediaSessions[key], session.endpoint == endpoint else { return }
        if progress.gone { if session.olderBefore == nil { session.hasMore = false }; session.olderBefore = nil }
        if !progress.loading {
            if case .retryingLoad(_, let timer) = session.listWork { timer.cancel() }
            session.listWork = progress.error ? .error : .idle
        }
        publishSnapshot(for: key)
    }

    private func handleFetchStatus(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                   _ sessionId: String, _ ref: String, _ phase: ChatMediaPhase) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard let session = chatMediaSessions[key], session.endpoint == endpoint,
              var entry = session.entries[ref] else { return }
        switch phase {
        case .loading:
            entry.phase = .loading
            entry.loadingSince = entry.loadingSince ?? ProcessInfo.processInfo.systemUptime
        case .idle:
            entry.phase = .idle; entry.loadingSince = nil
        case .gone, .unsupported, .tooLarge, .failed:
            chatMediaPreviewCache?.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            entry.phase = phase; entry.loadingSince = nil
            finishBytes(session, ref, nil)
            if phase == .gone, let machineKey = session.machineKey {
                let binding = session.binding
                scheduleDiskOp { await $0.remove(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref) }
            }
        }
        session.entries[ref] = entry
        publishSnapshot(for: key)
    }

    private func handleFetched(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                               _ sessionId: String, _ fetched: ChatMediaVerifiedImage) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard let session = chatMediaSessions[key], session.endpoint == endpoint,
              session.binding == fetched.binding, var entry = currentEntry(session, fetched.ref) else { return }
        entry.width = fetched.width; entry.height = fetched.height; entry.mediaType = fetched.mediaType
        entry.phase = .idle; entry.loadingSince = nil
        session.entries[fetched.ref] = entry
        storePreview(fetched.preview, key: key, ref: fetched.ref)
        publishSnapshot(for: key)
        finishBytes(session, fetched.ref, fetched.bytes)
        guard let machineKey = session.machineKey, let ticket = session.writeTicket else { return }
        let binding = session.binding
        scheduleDiskOp { [weak self] cache in
            guard let self, let protected = await self.protectedDiskItems(ifCurrent: session, ref: fetched.ref)
            else { return }
            _ = await cache.store(
                machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: fetched.ref,
                bytes: fetched.bytes, mediaType: fetched.mediaType, digest: fetched.digest,
                ticket: ticket, protectedItems: protected
            )
        }
    }

    // MARK: - Helpers

    private func ensureSession(key: MachineSessionKey, endpoint: MachineEndpoint, socket: UUID) -> ChatMediaSession? {
        guard routeBySession[key] == endpoint, let route = chatMediaRoutes[endpoint], route.socket == socket,
              let binding = route.client.binding(for: key.sessionID) else { return nil }
        return replaceSession(key, route: route, endpoint: endpoint, binding: binding, old: chatMediaSessions[key])
    }

    private func replaceSession(_ key: MachineSessionKey, route: ChatMediaRoute, endpoint: MachineEndpoint,
                                binding: ChatMediaBinding, old: ChatMediaSession?) -> ChatMediaSession {
        let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: endpoint)
        if let old, old.matches(machineKey: machineKey, endpoint: endpoint, socket: route.socket, binding: binding) {
            return old
        }
        dropSession(key)
        if chatMediaClearedBindings[key] != binding { chatMediaClearedBindings[key] = nil }
        let ticket = machineKey.flatMap { chatMediaCache?.issueTicket(machineKey: $0) }
        let fresh = ChatMediaSession(key: key, machineKey: machineKey, endpoint: endpoint,
                                     socket: route.socket, binding: binding, writeTicket: ticket)
        chatMediaSessions[key] = fresh
        return fresh
    }

    private func dropSession(_ key: MachineSessionKey) {
        chatMediaPendingLoads[key] = nil
        if let session = chatMediaSessions.removeValue(forKey: key) {
            session.close()
            for ref in session.entries.keys {
                chatMediaPreviewCache?.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            }
        }
        chatMediaSnapshots[key] = nil
        chatMediaPreviewRevisions[key] = nil
    }

    func storePreview(_ preview: CGImage, key: MachineSessionKey, ref: String) {
        if chatMediaPreviewCache == nil { chatMediaPreviewCache = ChatMediaPreviewCache() }
        chatMediaPreviewCache?.store(preview, machineID: key.machineID, sessionID: key.sessionID, ref: ref)
        chatMediaPreviewRevisions[key, default: 0] &+= 1
    }

    private func ensurePreviewOrFetch(
        session: ChatMediaSession, ref: String, priority: Bool, requiresOpen: Bool = false,
        retryingFailure: Bool = false
    ) {
        let key = session.key
        guard let item = currentEntry(session, ref), item.phase == .idle,
              priority || item.item.byteLength <= 1_048_576 else { return }
        if chatMediaPreviewCache?.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref) != nil {
            touchOnDisk(session: session, ref: ref)
            return
        }
        guard session.diskLookups.insert(ref).inserted else { return }
        let cache = chatMediaCache
        Task { [weak self] in
            let loaded: ChatMediaDiskCache.LoadedPreview?
            if let cache, let machineKey = session.machineKey {
                loaded = await cache.loadPreview(machineKey: machineKey, sessionId: key.sessionID,
                                                 binding: session.binding, ref: ref)
            } else { loaded = nil }
            guard let self, session.diskLookups.remove(ref) != nil,
                  var entry = self.currentEntry(session, ref), entry.phase == .idle, entry.item == item.item else { return }
            let open = session.openRef == ref
            guard !requiresOpen || open else { return }
            guard priority || open || (self.chatMediaEager && session.visible.contains(ref)
                && entry.item.byteLength <= 1_048_576) else { return }
            if let loaded {
                entry.width = loaded.width; entry.height = loaded.height; entry.mediaType = loaded.mediaType
                session.entries[ref] = entry
                self.storePreview(loaded.preview, key: key, ref: ref)
                self.publishSnapshot(for: key)
            } else if let route = self.chatMediaRoutes[session.endpoint] {
                route.client.requestFetch(
                    sessionId: key.sessionID, ref: ref, priority: priority || open, order: session.order.firstIndex(of: ref) ?? 0
                )
            } else if retryingFailure {
                entry.phase = .failed
                session.entries[ref] = entry
                self.publishSnapshot(for: key)
            }
        }
    }

    private func scheduleVisibleChatMedia(for session: ChatMediaSession) {
        if let ref = session.openRef {
            ensurePreviewOrFetch(session: session, ref: ref, priority: true, requiresOpen: true)
        }
        if chatMediaEager {
            for ref in session.visible { ensurePreviewOrFetch(session: session, ref: ref, priority: false) }
        }
    }

    private func insertUnique(_ session: ChatMediaSession, refs: [String], at index: Int) -> [String] {
        var existing = Set(session.order)
        let fresh = refs.filter { existing.insert($0).inserted }
        guard !fresh.isEmpty else { return [] }
        session.order.insert(contentsOf: fresh, at: max(0, min(index, session.order.count)))
        return fresh
    }

    private func finishLoad(_ session: ChatMediaSession) {
        if case .retryingLoad(_, let timer) = session.listWork {
            timer.cancel()
            session.listWork = .idle
        }
        session.load.settled = true
        chatMediaClearedBindings[session.key] = nil
        settleAllEntries(session)
    }

    private func settleAllEntries(_ session: ChatMediaSession) {
        for ref in session.entries.keys { session.entries[ref]?.anchorSettled = true }
    }

    private func touchOnDisk(session: ChatMediaSession, ref: String) {
        guard let machineKey = session.machineKey else { return }
        let binding = session.binding, sessionID = session.key.sessionID
        scheduleDiskOp { await $0.touch(machineKey: machineKey, sessionId: sessionID, binding: binding, ref: ref) }
    }

    private func protectedDiskItems(ifCurrent current: ChatMediaSession, ref: String) -> Set<ChatMediaDiskCache.ProtectedItem>? {
        guard currentEntry(current, ref) != nil else { return nil }
        var result: Set<ChatMediaDiskCache.ProtectedItem> = []
        for (key, session) in chatMediaSessions {
            guard let k = session.machineKey else { continue }
            let b = session.binding
            for ref in session.visible { result.insert(.init(machineKey: k, sessionId: key.sessionID, binding: b, ref: ref)) }
            if let open = session.openRef { result.insert(.init(machineKey: k, sessionId: key.sessionID, binding: b, ref: open)) }
        }
        return result
    }

    func scheduleDiskOp(_ op: @escaping @Sendable (ChatMediaDiskCache) async -> Void) {
        guard let cache = chatMediaCache else { return }
        let prior = chatMediaDiskWork
        chatMediaDiskWork = Task {
            await prior?.value
            await op(cache)
        }
    }

    private func publishSnapshot(for key: MachineSessionKey) {
        guard let session = chatMediaSessions[key] else { return }
        let items = session.order.compactMap { session.entries[$0]?.view() }
        let hasMore = session.hasMore || session.olderBefore != nil
        let next: SessionChatMediaSnapshot? = (items.isEmpty && !hasMore && !session.listWork.isLoading) ? nil :
            SessionChatMediaSnapshot(
                sessionId: key.sessionID, items: items, hasMore: hasMore, hasOlderAtStart: session.hasMore,
                gapBeforeRef: session.olderBefore, loadingMore: session.listWork.isLoading,
                moreError: session.listWork.isError, requireVisibleEntry: chatMediaClearedBindings[key] == session.binding,
                presentationID: session.presentationID
            )
        if chatMediaSnapshots[key] != next { chatMediaSnapshots[key] = next }
    }

    func chatMediaMachineKey(for machineID: String, endpoint: MachineEndpoint?) -> Data? {
        if let endpoint, let k = chatMediaRoutes[endpoint]?.authorityKey, k.count == 32 { return k }
        if let endpoint, let pin = endpoint.relayPin, let k = try? RelayCrypto.unb64(pin.machinePublicKey), k.count == 32 { return k }
        guard let machine = machine(withIdentifier: machineID) else { return nil }
        if let enc = machine.durableMachinePublicKey, let k = try? RelayCrypto.unb64(enc), k.count == 32 { return k }
        for route in machine.routingRoutes {
            if let pin = route.relayPin, let k = try? RelayCrypto.unb64(pin.machinePublicKey), k.count == 32 { return k }
            if let exp = route.expectedPublicKey, let k = Data(base64Encoded: exp), k.count == 32 { return k }
        }
        return nil
    }

    func knownChatMediaMachineKeys() -> Set<Data> {
        Set(machines.flatMap { chatMediaKeys(of: $0) })
    }

    func chatMediaKeys(of machine: MachineState) -> Set<Data> {
        var keys: Set<Data> = []

        if let enc = machine.durableMachinePublicKey, let k = try? RelayCrypto.unb64(enc), k.count == 32 { keys.insert(k) }
        for route in machine.routes {
            if let pin = route.relayPin, let k = try? RelayCrypto.unb64(pin.machinePublicKey), k.count == 32 { keys.insert(k) }
            if let exp = route.expectedPublicKey, let k = Data(base64Encoded: exp), k.count == 32 { keys.insert(k) }
        }
        return keys
    }
}
