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
        var requestedRelayChildren: Set<String> = []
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
            var mediaFinal = false
            var settled = false
            var requireVisibleEntry = false
        }

        let key: MachineSessionKey
        let machineKey: Data?
        let endpoint: MachineEndpoint
        let socket: UUID
        let binding: ChatMediaBinding?
        let writeTicket: ChatMediaDiskCache.WriteTicket?
        private(set) var closed = false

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
        var bytesWaiters: [String: [CheckedContinuation<Data?, Never>]] = [:]

        init(key: MachineSessionKey, machineKey: Data?, endpoint: MachineEndpoint, socket: UUID,
             binding: ChatMediaBinding?, writeTicket: ChatMediaDiskCache.WriteTicket?) {
            self.key = key; self.machineKey = machineKey; self.endpoint = endpoint
            self.socket = socket; self.binding = binding; self.writeTicket = writeTicket
        }

        func matches(machineKey: Data?, endpoint: MachineEndpoint, socket: UUID, binding: ChatMediaBinding?) -> Bool {
            !closed && self.machineKey == machineKey && self.endpoint == endpoint
                && self.socket == socket && self.binding == binding
        }

        func cancelTransientWork() {
            leaveTimers.values.forEach { $0.cancel() }
            leaveTimers.removeAll()
            if case .retryingLoad(_, let timer) = listWork { timer.cancel() }
            listWork = .idle
            liveBatch = nil
            diskLookups.removeAll()
            let waiters = bytesWaiters; bytesWaiters.removeAll()
            waiters.values.flatMap { $0 }.forEach { $0.resume(returning: nil) }
            for ref in entries.keys where entries[ref]?.phase == .loading {
                entries[ref]?.phase = .idle
                entries[ref]?.loadingSince = nil
            }
        }

        func close() {
            guard !closed else { return }
            closed = true
            cancelTransientWork()
        }
    }

    // MARK: - Gate & Config

    var chatMediaEnabled: Bool {
        #if DEBUG
        if let override = ownedChatMediaEnabled { return override }
        #endif
        return ChatMediaFeature.enabled
    }

    public func configureChatMediaCache(_ cache: ChatMediaDiskCache?, log: ChatMediaLogSink? = nil) {
        chatMediaCache = cache
        chatMediaLog = log
    }

    public func setChatMediaEager(_ eager: Bool) {
        guard chatMediaEnabled, chatMediaEager != eager else { return }
        chatMediaEager = eager
        for (key, session) in chatMediaSessions where !session.closed {
            if eager {
                scheduleVisibleChatMedia(for: session)
            } else if let client = chatMediaRoutes[session.endpoint]?.client {
                for (ref, entry) in session.entries where entry.phase == .idle && session.openRef != ref {
                    client.unrequestFetch(sessionId: key.sessionID, ref: ref)
                }
            }
        }
    }

    private func diskCacheIfEnabled() -> ChatMediaDiskCache? {
        guard chatMediaEnabled else { return nil }
        if let existing = chatMediaCache { return existing }
        let shared = ChatMediaDiskCache.shared
        chatMediaCache = shared
        return shared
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
        return chatMediaPreviewCache.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
    }

    public func placeChatMedia(machineID: String, sessionID: String, rows: [ChatMediaPlacementRow]) -> PlacedChatMedia {
        guard chatMediaEnabled else { return .empty }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let conv = chatMediaSessions[key]?.binding?.harnessSessionId
            ?? machine(withIdentifier: key.machineID)?.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) })?.harnessSessionId
        return ChatMediaPlacement.place(rows: rows, sessionMedia: chatMediaSnapshots[key], currentConversationID: conv)
    }

    /// Reads verified full bytes from disk off-main-actor; on miss/damage/full-disk, fetches on demand.
    public func loadChatMediaBytes(machineID: String, sessionID: String, ref: String) async -> Data? {
        guard chatMediaEnabled else { return nil }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], !session.closed else { return nil }

        if let cache = diskCacheIfEnabled(), let machineKey = session.machineKey, let binding = session.binding {
            let fromDisk = await cache.loadBytes(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
            guard !session.closed, chatMediaSessions[key] === session else { return nil }
            if let fromDisk { return fromDisk }
        }

        guard let entry = session.entries[ref], !entry.phase.isFinalRefusal,
              let client = chatMediaRoutes[session.endpoint]?.client, client.canRequest(sessionId: key.sessionID) else { return nil }

        return await withCheckedContinuation { continuation in
            session.bytesWaiters[ref, default: []].append(continuation)
            let order = session.order.firstIndex(of: ref) ?? 0
            if !client.requestFetch(sessionId: key.sessionID, ref: ref, priority: true, order: order) {
                session.bytesWaiters.removeValue(forKey: ref)?.forEach { $0.resume(returning: nil) }
            }
        }
    }

    // MARK: - Public User Actions

    public func prepareChatMedia(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let listed = machine.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) }),
              listed.source == "daemon", listed.canAttach != false,
              let endpoint = composerEndpoint(for: key, machine: machine), endpoint.relayPin != nil,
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
        guard let session = chatMediaSessions[key], !session.closed else { return }
        let timer = session.leaveTimers.removeValue(forKey: ref)
        if visible {
            timer?.cancel()
            session.visible.insert(ref)
            if chatMediaEager {
                ensurePreviewOrFetch(session: session, ref: ref, priority: false, allowFailed: false)
            } else if chatMediaPreviewCache.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref) != nil {
                touchOnDisk(session: session, ref: ref)
            }
        } else {
            if let timer { session.leaveTimers[ref] = timer; return }
            guard session.visible.contains(ref) else { return }
            let delay = chatMediaLeaveGrace
            session.leaveTimers[ref] = Task { [weak self] in
                do { try await Task.sleep(for: delay) } catch { return }
                guard let self, !Task.isCancelled, !session.closed, self.chatMediaSessions[key] === session else { return }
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
        guard let session = chatMediaSessions[key], !session.closed, session.openRef != ref else { return }
        let previous = session.openRef
        session.openRef = ref
        if let previous, !session.visible.contains(previous) {
            chatMediaRoutes[session.endpoint]?.client.unrequestFetch(sessionId: key.sessionID, ref: previous)
        }
        if let ref { ensurePreviewOrFetch(session: session, ref: ref, priority: true, allowFailed: false) }
    }

    public func loadChatMediaNow(machineID: String, sessionID: String, ref: String, retry: Bool = false) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], !session.closed, let entry = session.entries[ref],
              !entry.phase.isFinalRefusal, entry.phase != .failed || retry else { return }
        ensurePreviewOrFetch(session: session, ref: ref, priority: true, allowFailed: retry)
    }

    @discardableResult
    public func loadOlderChatMedia(machineID: String, sessionID: String) -> Bool {
        guard chatMediaEnabled else { return false }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], !session.closed, !session.listWork.isLoading,
              session.hasMore || session.olderBefore != nil else { return false }

        guard let before = session.olderBefore ?? session.order.first else {
            guard let requestID = loadTranscript(machineID: key.machineID, sessionId: key.sessionID) else {
                session.listWork = .error; publishSnapshot(for: key); return false
            }
            let timeout = chatMediaRetryTimeout
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                guard let self, !session.closed, self.chatMediaSessions[key] === session,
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
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
        guard let session = chatMediaSessions[key], !session.closed else { return }
        chatMediaRoutes[session.endpoint]?.client.cancelSession(key.sessionID, markLeft: false)
        session.cancelTransientWork()
        session.visible.removeAll(); session.openRef = nil
        session.hasMore = false; session.olderBefore = nil
        session.load = ChatMediaSession.LoadProgress(requireVisibleEntry: true)
        for ref in session.entries.keys { session.entries[ref]?.anchorSettled = false }
        publishSnapshot(for: key)
    }

    public func leaveChatMediaSession(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
        guard let session = chatMediaSessions[key], !session.closed else { return }
        chatMediaRoutes[session.endpoint]?.client.cancelSession(key.sessionID, markLeft: true)
        session.cancelTransientWork()
        session.visible.removeAll(); session.openRef = nil
        publishSnapshot(for: key)
    }

    public func enterChatMediaSession(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let endpoint = chatMediaSessions[key]?.endpoint ?? routeBySession[key] else { return }
        chatMediaRoutes[endpoint]?.client.enterSession(key.sessionID)
    }

    public func pruneOrphanedChatMediaCache(knownMachineKeys: Set<Data>? = nil) async {
        guard chatMediaEnabled, let cache = diskCacheIfEnabled() else { return }
        chatMediaStartupPruned = true
        await cache.pruneUnknownMachines(knownMachineKeys: knownMachineKeys ?? knownChatMediaMachineKeys())
    }

    func pruneChatMediaAfterProfileLoad() {
        guard chatMediaEnabled, !chatMediaStartupPruned, secureProfilesReconciled, secureConflicts.isEmpty else { return }
        chatMediaStartupPruned = true
        let known = knownChatMediaMachineKeys()
        scheduleDiskOp { await $0.pruneUnknownMachines(knownMachineKeys: known) }
    }

    public func signOutChatMedia() async {
        for (endpoint, route) in chatMediaRoutes {
            connections[endpoint]?.chatMediaGate.setOnDrained(nil)
            route.client.disconnect()
        }
        chatMediaRoutes.removeAll()
        chatMediaSessions.values.forEach { $0.close() }
        chatMediaSessions.removeAll()
        chatMediaSnapshots.removeAll()
        chatMediaPreviewRevisions.removeAll()
        chatMediaPreviewCache.removeAll()
        if let cache = chatMediaCache ?? (chatMediaEnabled ? diskCacheIfEnabled() : nil) {
            cache.invalidateAll()
            await cache.removeAll()
        }
    }

    func waitForChatMediaDiskIdle() async {
        guard chatMediaPendingDiskOps > 0 else { return }
        await withCheckedContinuation { chatMediaDiskDrainWaiters.append($0) }
    }

    // MARK: - Priority Gate

    func beginChatMediaPriority(for endpoint: MachineEndpoint) -> Bool {
        guard chatMediaEnabled, let connection = connections[endpoint] else { return false }
        connection.chatMediaGate.beginPriority()
        return true
    }

    func endChatMediaPriority(for endpoint: MachineEndpoint, active: Bool) {
        guard active else { return }
        connections[endpoint]?.chatMediaGate.endPriority()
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
            onSessionReset: { [weak self] sid, reason in self?.handleSessionReset(machineID, endpoint, socket, sid, reason) },
            onSessionReady: { [weak self] sid in
                let key = MachineSessionKey(machineID: machineID, sessionID: sid)
                guard let session = self?.chatMediaSessions[key], !session.closed else { return }
                self?.scheduleVisibleChatMedia(for: session)
                if let openRef = session.openRef {
                    self?.ensurePreviewOrFetch(session: session, ref: openRef, priority: true, allowFailed: false)
                }
            }
        )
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
            isPriorityActive: { [weak self] in self?.connections[endpoint]?.chatMediaGate.isPriorityActive == true },
            events: events, log: chatMediaLog
        )
        connections[endpoint]?.chatMediaGate.setOnDrained { [weak self] in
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
            isRelay: isRelay, hubSupported: hubSupported, authorityKey: authorityKey, client: client
        )
    }

    func updateChatMediaSession(_ sessionID: String, ack: HubSupportAck?, binding: ChatMediaBinding?,
                                attachState: String?, on endpoint: MachineEndpoint, socket: UUID, machineID: String) {
        guard chatMediaEnabled, let route = chatMediaRoutes[endpoint], route.socket == socket else { return }
        chatMediaRoutes[endpoint]?.requestedRelayChildren.remove(sessionID)
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        let machineKey = chatMediaMachineKey(for: machineID, endpoint: endpoint)
        if let existing = chatMediaSessions[key],
           !existing.matches(machineKey: machineKey, endpoint: endpoint, socket: socket, binding: binding) {
            let rotated = existing.binding != nil && existing.binding != binding
            replaceSession(key: key, old: existing, removeOldConversation: rotated,
                           newMachineKey: machineKey, newEndpoint: endpoint, newSocket: socket, newBinding: binding,
                           preserveItems: !rotated && existing.machineKey == machineKey && existing.binding == binding)
        }
        if let ack {
            route.client.hello(sessionId: sessionID, ack: ack, attachState: attachState, binding: binding, generation: socket)
        } else {
            route.client.cancelSession(sessionID, markLeft: true)
        }
    }

    func handleChatMediaSessionRotated(_ message: SessionRotatedMessage, on endpoint: MachineEndpoint, machineID: String) {
        guard chatMediaEnabled else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: message.sessionId)
        let existing = chatMediaSessions[key]
        let listedHarness = machine(withIdentifier: machineID)?.sessions.first(where: { WireGuards.same($0.sessionId, message.sessionId) })?.harness
        let oldBinding = existing?.binding ?? chatMediaRoutes[endpoint]?.client.binding(for: message.sessionId)
            ?? message.oldClaudeSessionId.flatMap { id in listedHarness.map { ChatMediaBinding(harness: $0, harnessSessionId: id) } }
        let newBinding = (oldBinding?.harness ?? listedHarness).map { ChatMediaBinding(harness: $0, harnessSessionId: message.newClaudeSessionId) }
        dropSession(key: key, removeConversation: oldBinding.flatMap { b in chatMediaMachineKey(for: machineID, endpoint: endpoint).map { ($0, b) } })
        chatMediaRoutes[endpoint]?.client.bind(sessionId: message.sessionId, binding: newBinding)
    }

    func receiveChatMedia(_ message: ChatMediaMessage, on endpoint: MachineEndpoint, socket: UUID) {
        guard chatMediaEnabled, let route = chatMediaRoutes[endpoint], route.socket == socket else { return }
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
        connections[endpoint]?.chatMediaGate.setOnDrained(nil)
        guard let route = chatMediaRoutes.removeValue(forKey: endpoint) else { return }
        route.client.disconnect()
        for (key, session) in chatMediaSessions where session.endpoint == endpoint {
            session.close()
            publishSnapshot(for: key, allowClosed: true)
        }
    }

    func noteChatMediaTranscriptLoadStarted(key: MachineSessionKey, requestID: String) {
        guard chatMediaEnabled else { return }
        prepareChatMedia(machineID: key.machineID, sessionID: key.sessionID)
        guard let endpoint = routeBySession[key] ?? chatMediaSessions[key]?.endpoint,
              let route = chatMediaRoutes[endpoint] else { return }
        let session = ensureSession(key: key, endpoint: endpoint, socket: route.socket)
        session.load.requestId = requestID; session.load.transcriptDone = false; session.load.mediaFinal = false
        route.client.noteTranscriptLoad(sessionId: key.sessionID, requestId: requestID)
    }

    func noteChatMediaTranscriptLoadFinished(key: MachineSessionKey, requestID: String?, completed: Bool) {
        guard chatMediaEnabled else { return }
        if !completed {
            if let session = chatMediaSessions[key],
               case .retryingLoad(let pendingID, let timer) = session.listWork,
               requestID == nil || pendingID == requestID {
                timer.cancel(); session.listWork = .error; publishSnapshot(for: key)
            }
            return
        }
        let session: ChatMediaSession
        if let existing = chatMediaSessions[key], !existing.closed { session = existing }
        else if let endpoint = routeBySession[key], let route = chatMediaRoutes[endpoint] {
            session = ensureSession(key: key, endpoint: endpoint, socket: route.socket)
        } else { return }
        if let requestID {
            if session.load.requestId == nil {
                session.load.requestId = requestID
                chatMediaRoutes[session.endpoint]?.client.noteTranscriptLoad(sessionId: key.sessionID, requestId: requestID)
            }
            guard session.load.requestId == requestID else { return }
        }
        session.load.transcriptDone = true
        if session.load.mediaFinal { finishLoad(session); publishSnapshot(for: key) }
    }

    func noteChatMediaSessionList(_ sessions: [DiscoverableSession], endpoint: MachineEndpoint, machineID: String) {
        guard chatMediaEnabled else { return }
        for row in sessions where row.source == "daemon" {
            guard let harness = row.harness, !harness.isEmpty,
                  let harnessSessionId = row.harnessSessionId, !harnessSessionId.isEmpty else { continue }
            let binding = ChatMediaBinding(harness: harness, harnessSessionId: harnessSessionId)
            let key = MachineSessionKey(machineID: machineID, sessionID: row.sessionId)
            guard let existing = chatMediaSessions[key], let oldBinding = existing.binding, oldBinding != binding else { continue }
            dropSession(key: key, removeConversation: existing.machineKey.map { ($0, oldBinding) })
            chatMediaRoutes[endpoint]?.client.bind(sessionId: row.sessionId, binding: binding)
        }
    }

    func forgetChatMediaForMachine(machineIDs: Set<String>, endpoints: [MachineEndpoint], machineKeys: Set<Data>) {
        var keys = machineKeys
        for endpoint in endpoints {
            if let k = chatMediaRoutes[endpoint]?.authorityKey, k.count == 32 { keys.insert(k) }
            if chatMediaEnabled { loseChatMediaTransport(endpoint) }
        }
        for key in Array(chatMediaSessions.keys) where machineIDs.contains(key.machineID) {
            chatMediaSessions.removeValue(forKey: key)?.close()
            chatMediaSnapshots[key] = nil; chatMediaPreviewRevisions[key] = nil
        }
        machineIDs.forEach { chatMediaPreviewCache.removeMachine(machineID: $0) }
        guard let cache = chatMediaCache ?? (chatMediaEnabled ? diskCacheIfEnabled() : nil) else { return }
        for machineKey in keys {
            cache.invalidateMachine(machineKey: machineKey)
            scheduleDiskOp { await $0.removeMachine(machineKey: machineKey) }
        }
    }

    func forgetChatMediaForSession(_ key: MachineSessionKey) {
        guard chatMediaEnabled else { return }
        if let session = chatMediaSessions[key] { chatMediaRoutes[session.endpoint]?.client.forgetSession(key.sessionID) }
        dropSession(key: key, removeConversation: nil)
    }

    // MARK: - Protocol Callbacks

    private func handleItems(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                             _ sessionId: String, _ update: ChatMediaBatchUpdate) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        let session = ensureSession(key: key, endpoint: endpoint, socket: socket)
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
                if case .retryingLoad(_, let timer) = session.listWork { timer.cancel(); session.listWork = .idle }
                if let reqID = update.requestId {
                    if session.load.requestId == nil { session.load.requestId = reqID }
                    if session.load.requestId == reqID {
                        session.load.mediaFinal = true
                        if session.load.transcriptDone { finishLoad(session) }
                    }
                }
            }
        }
        publishSnapshot(for: key)
        scheduleVisibleChatMedia(for: session)
    }

    private func handleLoadRefused(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                   _ sessionId: String, _ requestId: String, _ code: ChatMediaRefusalCode) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        let session = ensureSession(key: key, endpoint: endpoint, socket: socket)
        if case .retryingLoad(_, let timer) = session.listWork { timer.cancel() }
        session.hasMore = code != .gone
        session.listWork = code == .gone ? .idle : .error
        _ = requestId
        publishSnapshot(for: key)
    }

    private func handleListProgress(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                    _ sessionId: String, _ progress: ChatMediaListProgress) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard let session = chatMediaSessions[key], !session.closed, session.endpoint == endpoint else { return }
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
        guard let session = chatMediaSessions[key], !session.closed, session.endpoint == endpoint,
              var entry = session.entries[ref] else { return }
        switch phase {
        case .loading:
            entry.phase = .loading
            entry.loadingSince = entry.loadingSince ?? ProcessInfo.processInfo.systemUptime
        case .idle:
            entry.phase = .idle; entry.loadingSince = nil
        case .gone, .unsupported, .tooLarge, .failed:
            chatMediaPreviewCache.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            entry.phase = phase; entry.loadingSince = nil
            session.bytesWaiters.removeValue(forKey: ref)?.forEach { $0.resume(returning: nil) }
            if phase == .gone, let machineKey = session.machineKey, let binding = session.binding, let cache = diskCacheIfEnabled() {
                cache.invalidateRef(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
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
        guard let session = chatMediaSessions[key], !session.closed, session.endpoint == endpoint,
              session.binding == fetched.binding, var entry = session.entries[fetched.ref] else { return }
        entry.width = fetched.width; entry.height = fetched.height; entry.mediaType = fetched.mediaType
        entry.phase = .idle; entry.loadingSince = nil
        session.entries[fetched.ref] = entry
        chatMediaPreviewCache.store(fetched.preview, machineID: key.machineID, sessionID: key.sessionID, ref: fetched.ref)
        chatMediaPreviewRevisions[key] = (chatMediaPreviewRevisions[key] ?? 0) &+ 1
        publishSnapshot(for: key)
        session.bytesWaiters.removeValue(forKey: fetched.ref)?.forEach { $0.resume(returning: fetched.bytes) }
        guard let machineKey = session.machineKey, let binding = session.binding, let ticket = session.writeTicket else { return }
        let protected = currentProtectedDiskItems()
        scheduleDiskOp { cache in
            _ = await cache.store(
                machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: fetched.ref,
                bytes: fetched.bytes, mediaType: fetched.mediaType, digest: fetched.digest,
                ticket: ticket, protectedItems: protected
            )
        }
    }

    private func handleSessionReset(_ machineID: String, _ endpoint: MachineEndpoint, _ socket: UUID,
                                    _ sessionId: String, _ reason: ChatMediaSessionResetReason) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        let removeConv: (Data, ChatMediaBinding)? = (reason == .rotated)
            ? chatMediaSessions[key].flatMap { s in s.machineKey.flatMap { k in s.binding.map { (k, $0) } } } : nil
        dropSession(key: key, removeConversation: removeConv)
    }

    // MARK: - Helpers

    private func ensureSession(key: MachineSessionKey, endpoint: MachineEndpoint, socket: UUID) -> ChatMediaSession {
        let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: endpoint)
        let binding = chatMediaRoutes[endpoint]?.client.binding(for: key.sessionID)
        if let existing = chatMediaSessions[key],
           existing.matches(machineKey: machineKey, endpoint: endpoint, socket: socket, binding: binding) {
            return existing
        }
        let old = chatMediaSessions[key]
        let rotated = old?.binding != nil && old?.binding != binding
        return replaceSession(
            key: key, old: old, removeOldConversation: rotated,
            newMachineKey: machineKey, newEndpoint: endpoint, newSocket: socket, newBinding: binding,
            preserveItems: !rotated && old?.machineKey == machineKey && (old?.binding == nil || old?.binding == binding)
        )
    }

    @discardableResult
    private func replaceSession(
        key: MachineSessionKey, old: ChatMediaSession?, removeOldConversation: Bool,
        newMachineKey: Data?, newEndpoint: MachineEndpoint, newSocket: UUID,
        newBinding: ChatMediaBinding?, preserveItems: Bool
    ) -> ChatMediaSession {
        if let old {
            if removeOldConversation, let k = old.machineKey, let b = old.binding, let cache = diskCacheIfEnabled() {
                cache.invalidateConversation(machineKey: k, sessionId: key.sessionID, binding: b)
                scheduleDiskOp { await $0.removeConversation(machineKey: k, sessionId: key.sessionID, binding: b) }
            }
            if !preserveItems { chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID) }
            old.close()
        }
        let ticket = (newMachineKey != nil && newBinding != nil)
            ? diskCacheIfEnabled()?.issueTicket(machineKey: newMachineKey!, sessionId: key.sessionID, binding: newBinding!) : nil
        let fresh = ChatMediaSession(key: key, machineKey: newMachineKey, endpoint: newEndpoint,
                                     socket: newSocket, binding: newBinding, writeTicket: ticket)
        if let old, preserveItems {
            fresh.order = old.order; fresh.entries = old.entries; fresh.hasMore = old.hasMore
            fresh.olderBefore = old.olderBefore; fresh.load = old.load
            fresh.visible = old.visible; fresh.openRef = old.openRef
        }
        chatMediaSessions[key] = fresh
        publishSnapshot(for: key)
        return fresh
    }

    private func dropSession(key: MachineSessionKey, removeConversation: (Data, ChatMediaBinding)?) {
        if let (machineKey, binding) = removeConversation, let cache = diskCacheIfEnabled() {
            cache.invalidateConversation(machineKey: machineKey, sessionId: key.sessionID, binding: binding)
            scheduleDiskOp { await $0.removeConversation(machineKey: machineKey, sessionId: key.sessionID, binding: binding) }
        }
        chatMediaSessions.removeValue(forKey: key)?.close()
        chatMediaSnapshots[key] = nil
        chatMediaPreviewRevisions[key] = nil
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
    }

    private func ensurePreviewOrFetch(session: ChatMediaSession, ref: String, priority: Bool, allowFailed: Bool) {
        let key = session.key
        guard !session.closed, let entry = session.entries[ref], !entry.phase.isFinalRefusal,
              entry.phase != .loading, entry.phase != .failed || allowFailed else { return }
        if chatMediaPreviewCache.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref) != nil {
            touchOnDisk(session: session, ref: ref); return
        }
        guard !session.diskLookups.contains(ref) else { return }
        if let cache = diskCacheIfEnabled(), let machineKey = session.machineKey, let binding = session.binding {
            session.diskLookups.insert(ref)
            Task { [weak self] in
                let loaded = await cache.loadPreview(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
                await MainActor.run {
                    guard let self, !session.closed, self.chatMediaSessions[key] === session else { return }
                    session.diskLookups.remove(ref)
                    if let loaded {
                        self.chatMediaPreviewCache.store(loaded.preview, machineID: key.machineID, sessionID: key.sessionID, ref: ref)
                        if var cur = session.entries[ref] {
                            cur.width = loaded.width; cur.height = loaded.height; cur.mediaType = loaded.mediaType
                            cur.phase = .idle; cur.loadingSince = nil
                            session.entries[ref] = cur
                        }
                        self.chatMediaPreviewRevisions[key] = (self.chatMediaPreviewRevisions[key] ?? 0) &+ 1
                        self.publishSnapshot(for: key)
                        return
                    }
                    let wanted = priority || session.openRef == ref || (self.chatMediaEager && session.visible.contains(ref))
                    guard wanted, let client = self.chatMediaRoutes[session.endpoint]?.client else { return }
                    client.requestFetch(sessionId: key.sessionID, ref: ref,
                                        priority: priority || session.openRef == ref, order: session.order.firstIndex(of: ref) ?? 0)
                }
            }
            return
        }
        chatMediaRoutes[session.endpoint]?.client.requestFetch(
            sessionId: key.sessionID, ref: ref, priority: priority || session.openRef == ref, order: session.order.firstIndex(of: ref) ?? 0
        )
    }

    private func scheduleVisibleChatMedia(for session: ChatMediaSession) {
        guard chatMediaEager, !session.closed else { return }
        for ref in session.visible { ensurePreviewOrFetch(session: session, ref: ref, priority: false, allowFailed: false) }
    }

    private func insertUnique(_ session: ChatMediaSession, refs: [String], at index: Int) -> [String] {
        var existing = Set(session.order)
        let fresh = refs.filter { existing.insert($0).inserted }
        guard !fresh.isEmpty else { return [] }
        session.order.insert(contentsOf: fresh, at: max(0, min(index, session.order.count)))
        return fresh
    }

    private func finishLoad(_ session: ChatMediaSession) {
        session.load.settled = true; session.load.requireVisibleEntry = false; settleAllEntries(session)
    }

    private func settleAllEntries(_ session: ChatMediaSession) {
        for ref in session.entries.keys { session.entries[ref]?.anchorSettled = true }
    }

    private func touchOnDisk(session: ChatMediaSession, ref: String) {
        guard let machineKey = session.machineKey, let binding = session.binding else { return }
        scheduleDiskOp { await $0.touch(machineKey: machineKey, sessionId: session.key.sessionID, binding: binding, ref: ref) }
    }

    private func currentProtectedDiskItems() -> Set<ChatMediaDiskCache.ProtectedItem> {
        var result: Set<ChatMediaDiskCache.ProtectedItem> = []
        for (key, session) in chatMediaSessions where !session.closed {
            guard let k = session.machineKey, let b = session.binding else { continue }
            for ref in session.visible { result.insert(.init(machineKey: k, sessionId: key.sessionID, binding: b, ref: ref)) }
            if let open = session.openRef { result.insert(.init(machineKey: k, sessionId: key.sessionID, binding: b, ref: open)) }
        }
        return result
    }

    private func scheduleDiskOp(_ op: @escaping @Sendable (ChatMediaDiskCache) async -> Void) {
        guard let cache = chatMediaCache ?? diskCacheIfEnabled() else { return }
        chatMediaPendingDiskOps += 1
        Task { [weak self] in
            await op(cache)
            await MainActor.run {
                guard let self else { return }
                self.chatMediaPendingDiskOps = max(0, self.chatMediaPendingDiskOps - 1)
                if self.chatMediaPendingDiskOps == 0, !self.chatMediaDiskDrainWaiters.isEmpty {
                    let waiters = self.chatMediaDiskDrainWaiters; self.chatMediaDiskDrainWaiters.removeAll()
                    waiters.forEach { $0.resume() }
                }
            }
        }
    }

    private func publishSnapshot(for key: MachineSessionKey, allowClosed: Bool = false) {
        guard let session = chatMediaSessions[key], allowClosed || !session.closed else {
            if chatMediaSnapshots[key] != nil { chatMediaSnapshots[key] = nil }
            return
        }
        let items = session.order.compactMap { session.entries[$0]?.view() }
        let hasMore = session.hasMore || session.olderBefore != nil
        let next: SessionChatMediaSnapshot? = (items.isEmpty && !hasMore && !session.listWork.isLoading) ? nil :
            SessionChatMediaSnapshot(
                sessionId: key.sessionID, items: items, hasMore: hasMore, hasOlderAtStart: session.hasMore,
                gapBeforeRef: session.olderBefore, loadingMore: session.listWork.isLoading,
                moreError: session.listWork.isError, requireVisibleEntry: session.load.requireVisibleEntry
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
        var keys: Set<Data> = []
        for machine in machines {
            if let enc = machine.durableMachinePublicKey, let k = try? RelayCrypto.unb64(enc), k.count == 32 { keys.insert(k) }
            for route in machine.routingRoutes {
                if let pin = route.relayPin, let k = try? RelayCrypto.unb64(pin.machinePublicKey), k.count == 32 { keys.insert(k) }
                if let exp = route.expectedPublicKey, let k = Data(base64Encoded: exp), k.count == 32 { keys.insert(k) }
            }
        }
        for route in chatMediaRoutes.values { if let k = route.authorityKey, k.count == 32 { keys.insert(k) } }
        return keys
    }
}
