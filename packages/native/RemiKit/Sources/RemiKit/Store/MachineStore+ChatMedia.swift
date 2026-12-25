import CoreGraphics
import Foundation

/// Chat history images state, disk/preview caching, paging, placement, and priority yielding in `MachineStore` (ADR 0054).
///
/// Key invariants:
/// - Single capability switch (`ChatMediaFeature.isEnabled`, off by default in this card).
/// - Never asks an older hub or session; respects relay (1) vs direct (2) concurrency via `ChatMediaClient`.
/// - Never reads disk on the main thread, never waits for disk writes before showing an image,
///   never pauses a fetch for cache eviction, and falls back to memory when disk is full.
/// - Answers, "No", and messages yield the next chunk read ahead of them on the wire.
/// - No harness branching; everything is driven by protocol capability and session binding.
extension MachineStore {
    struct ChatMediaRouteState {
        let lifetime: UUID
        let connection: UUID
        let socket: UUID
        let isRelay: Bool
        let hubSupported: Bool
        let authorityKey: Data?
        let client: ChatMediaClient
        var requestedRelayChildren: Set<String> = []
        var sessionBindings: [String: ChatMediaBinding] = [:]
    }

    struct ChatMediaActiveListState {
        var before: String
        let isGap: Bool
        var added: Int = 0
        var oldestAdded: String?
    }

    struct ChatMediaLiveBatchState {
        let baseLength: Int
        var refs: [String] = []
    }

    struct ChatMediaEntry {
        var item: ChatMediaItem
        var phase: ChatMediaPhase
        var width: Int
        var height: Int
        var mediaType: ChatMediaType
        var loadingSince: Double?
        var anchorSettled: Bool
        var decodeToken: Int
        var state: ChatMediaItemState

        init(item: ChatMediaItem) {
            self.item = item
            self.phase = .idle
            self.width = item.width ?? 0
            self.height = item.height ?? 0
            self.mediaType = item.mediaType
            self.loadingSince = nil
            self.anchorSettled = false
            self.decodeToken = 0
            self.state = ChatMediaItemState(
                ref: item.ref,
                item: item,
                phase: .idle,
                width: item.width ?? 0,
                height: item.height ?? 0,
                mediaType: item.mediaType,
                loadingSince: nil,
                anchorSettled: false
            )
        }

        mutating func rebuildState() {
            state = ChatMediaItemState(
                ref: item.ref,
                item: item,
                phase: phase,
                width: width,
                height: height,
                mediaType: mediaType,
                loadingSince: loadingSince,
                anchorSettled: anchorSettled
            )
        }
    }

    struct ChatMediaSessionState {
        let key: MachineSessionKey
        var endpoint: MachineEndpoint
        var binding: ChatMediaBinding?
        /// Refs in history order (oldest first, newest last).
        var order: [String] = []
        var entries: [String: ChatMediaEntry] = [:]
        /// There are older images before `order.first`. A mid-history gap uses `olderBefore`.
        var hasMore = false
        var loadingMore = false
        var moreError = false
        /// Ref before which `loadOlder` asks when a live burst left a mid-history gap.
        var olderBefore: String?
        var activeList: ChatMediaActiveListState?
        var liveBatch: ChatMediaLiveBatchState?
        var loadSettled = false
        var transcriptDoneLoadId: String?
        var mediaFinalLoadId: String?
        var requireVisibleEntry = false
        var visible: Set<String> = []
        var openRef: String?
        var connectionEpoch: Int = 1
        var openAutoFetchedEpoch: Int = 0
        var leaveTimers: [String: Task<Void, Never>] = [:]
        /// Holds verified bytes while a disk write is in flight or when disk persistence fails (full disk).
        var memoryFallback: [String: Data] = [:]
        var diskLookupInFlight: Set<String> = []
    }

    // MARK: - Feature Toggle & Configuration

    var chatMediaEnabled: Bool {
        #if DEBUG
        if let override = ownedChatMediaEnabled { return override }
        #endif
        return ChatMediaFeature.isEnabled
    }

    /// Configures the disk cache used for verified chat images (defaults to `ChatMediaDiskCache.shared`).
    public func configureChatMediaCache(_ cache: ChatMediaDiskCache?, log: ChatMediaLogSink? = nil) {
        chatMediaCache = cache
        chatMediaLog = log
    }

    /// Controls whether visible images load automatically (`true`) or only on explicit tap (`false`).
    public func setChatMediaEager(_ eager: Bool) {
        guard chatMediaEager != eager else { return }
        chatMediaEager = eager
        if eager {
            for key in Array(chatMediaSessions.keys) {
                scheduleVisibleChatMedia(for: key)
            }
        } else {
            for (key, session) in chatMediaSessions {
                guard let client = chatMediaRoutes[session.endpoint]?.client else { continue }
                for (ref, entry) in session.entries where entry.phase == .idle && session.openRef != ref {
                    client.unrequestFetch(sessionId: key.sessionID, ref: ref)
                }
            }
        }
    }

    private var activeChatMediaCache: ChatMediaDiskCache? {
        if let configured = chatMediaCache { return configured }
        let shared = ChatMediaDiskCache.shared
        chatMediaCache = shared
        return shared
    }

    // MARK: - Public Read API

    public func chatMedia(machineID: String, sessionID: String) -> SessionChatMediaSnapshot? {
        chatMediaSnapshots[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    public func chatMediaItem(machineID: String, sessionID: String, ref: String) -> ChatMediaItemState? {
        chatMediaSessions[sessionKey(machineID: machineID, sessionID: sessionID)]?.entries[ref]?.state
    }

    public func chatMediaPreview(machineID: String, sessionID: String, ref: String) -> CGImage? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        return chatMediaPreviewCache.preview(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
    }

    /// Pure placement of announced chat media against rendered transcript rows (Rules E).
    public func placeChatMedia(
        machineID: String,
        sessionID: String,
        rows: [ChatMediaPlacementRow]
    ) -> PlacedChatMedia {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let snapshot = chatMediaSnapshots[key]
        let conversationID = chatMediaSessions[key]?.binding?.harnessSessionId
            ?? machine(withIdentifier: key.machineID)?
                .sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) })?.harnessSessionId
        return ChatMediaPlacement.place(
            rows: rows,
            sessionMedia: snapshot,
            currentConversationID: conversationID
        )
    }

    /// Loads full verified bytes for sharing, saving, or full-screen display off the main actor.
    /// Uses in-memory verified bytes if disk write is in flight or failed (full disk); otherwise verifies from disk.
    public func loadChatMediaBytes(machineID: String, sessionID: String, ref: String) async -> Data? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let inMemory = chatMediaSessions[key]?.memoryFallback[ref] {
            return inMemory
        }
        guard let session = chatMediaSessions[key],
              let binding = session.binding,
              let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: session.endpoint),
              let cache = activeChatMediaCache
        else { return nil }
        return await cache.loadBytes(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
    }

    // MARK: - Public User Actions

    /// On relay, sends the metadata-only child Hello so the session reports its `chat_media` capability and binding.
    public func prepareChatMedia(machineID: String, sessionID: String) {
        guard chatMediaEnabled else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) }),
              session.source == "daemon", session.canAttach != false,
              let endpoint = composerEndpoint(for: key, machine: machine), endpoint.relayPin != nil,
              let route = chatMediaRoutes[endpoint], route.hubSupported,
              route.lifetime == machine.pairingLifetime,
              route.connection == connectionGenerations[endpoint],
              route.sessionBindings[key.sessionID] == nil,
              !route.requestedRelayChildren.contains(key.sessionID),
              let connection = connections[endpoint]
        else { return }
        chatMediaRoutes[endpoint]?.requestedRelayChildren.insert(key.sessionID)
        let socket = route.socket
        Task { [weak self] in
            let sent = await connection.attachRelayChatMedia(sessionID: key.sessionID, socket: socket)
            guard !sent, let self, self.chatMediaRoutes[endpoint]?.socket == socket else { return }
            self.chatMediaRoutes[endpoint]?.requestedRelayChildren.remove(key.sessionID)
        }
    }

    public func setChatMediaVisible(machineID: String, sessionID: String, ref: String, visible: Bool) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var session = chatMediaSessions[key] else { return }
        let existingTimer = session.leaveTimers.removeValue(forKey: ref)
        if visible {
            existingTimer?.cancel()
            session.visible.insert(ref)
            chatMediaSessions[key] = session
            touchChatMediaOnDisk(key: key, ref: ref)
            if chatMediaEager {
                requestChatMediaIfIdle(key: key, ref: ref, priority: false)
            }
        } else {
            if let existingTimer {
                session.leaveTimers[ref] = existingTimer
                chatMediaSessions[key] = session
                return
            }
            guard session.visible.contains(ref) else {
                chatMediaSessions[key] = session
                return
            }
            let delay = chatMediaLeaveGrace
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: delay) } catch { return }
                guard let self, !Task.isCancelled else { return }
                self.finishChatMediaLeave(key: key, ref: ref)
            }
            session.leaveTimers[ref] = timer
            chatMediaSessions[key] = session
        }
    }

    private func finishChatMediaLeave(key: MachineSessionKey, ref: String) {
        guard var session = chatMediaSessions[key] else { return }
        session.leaveTimers[ref] = nil
        session.visible.remove(ref)
        let keepOpen = session.openRef == ref
        let endpoint = session.endpoint
        chatMediaSessions[key] = session
        if !keepOpen {
            chatMediaRoutes[endpoint]?.client.unrequestFetch(sessionId: key.sessionID, ref: ref)
        }
        trimChatMediaDiskInBackground()
    }

    public func setChatMediaDialogOpen(machineID: String, sessionID: String, ref: String?) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var session = chatMediaSessions[key] else { return }
        let previous = session.openRef
        guard previous != ref else { return }
        session.openRef = ref
        let endpoint = session.endpoint
        if let ref {
            session.openAutoFetchedEpoch = 0
            chatMediaSessions[key] = session
            touchChatMediaOnDisk(key: key, ref: ref)
            if let entry = chatMediaSessions[key]?.entries[ref], entry.phase == .idle {
                chatMediaSessions[key]?.openAutoFetchedEpoch = session.connectionEpoch
                requestChatMediaIfIdle(key: key, ref: ref, priority: true)
            }
        } else {
            chatMediaSessions[key] = session
            trimChatMediaDiskInBackground()
        }
        if let previous, chatMediaSessions[key]?.visible.contains(previous) != true {
            chatMediaRoutes[endpoint]?.client.unrequestFetch(sessionId: key.sessionID, ref: previous)
        }
    }

    /// Explicit user action to load one image (tap to load, open in dialog, or Try again).
    /// A failed image waits for `retry: true` and never auto-retries on open.
    public func loadChatMediaNow(machineID: String, sessionID: String, ref: String, retry: Bool = false) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let session = chatMediaSessions[key], let entry = session.entries[ref] else { return }
        switch entry.phase {
        case .gone, .unsupported, .tooLarge:
            return
        case .ready:
            touchChatMediaOnDisk(key: key, ref: ref)
            return
        case .failed:
            guard retry else { return }
        case .idle, .loading:
            break
        }
        if session.openRef == ref {
            chatMediaSessions[key]?.openAutoFetchedEpoch = session.connectionEpoch
        }
        if entry.phase == .failed {
            requestChatMediaAfterDiskCheck(key: key, ref: ref, priority: true, allowFailed: true)
        } else {
            requestChatMediaIfIdle(key: key, ref: ref, priority: true)
        }
    }

    /// Asks for one page of older images before the mid-history gap or before the oldest item.
    @discardableResult
    public func loadOlderChatMedia(machineID: String, sessionID: String) -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var session = chatMediaSessions[key], !session.loadingMore else { return false }
        guard session.hasMore || session.olderBefore != nil else { return false }
        let before = session.olderBefore ?? session.order.first
        guard let before else {
            // Refused initial load before any item arrived: retry transcript load.
            guard loadTranscript(machineID: key.machineID, sessionId: key.sessionID) != nil else { return false }
            session.loadingMore = true
            session.moreError = false
            chatMediaSessions[key] = session
            publishChatMediaSnapshot(for: key)
            return true
        }
        guard let client = chatMediaRoutes[session.endpoint]?.client else { return false }
        let isGap = session.olderBefore != nil
        session.activeList = ChatMediaActiveListState(before: before, isGap: isGap)
        chatMediaSessions[key] = session
        let started = client.requestList(sessionId: key.sessionID, before: before)
        if !started {
            chatMediaSessions[key]?.activeList = nil
        }
        return started
    }

    /// User cleared messages from the chat view.
    public func clearShownChatMedia(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        for route in chatMediaRoutes.values {
            route.client.cancelSession(key.sessionID, markLeft: false)
        }
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
        guard var session = chatMediaSessions[key] else { return }
        for timer in session.leaveTimers.values { timer.cancel() }
        session.leaveTimers.removeAll()
        session.visible.removeAll()
        session.openRef = nil
        session.liveBatch = nil
        session.activeList = nil
        session.hasMore = false
        session.moreError = false
        session.loadingMore = false
        session.olderBefore = nil
        session.loadSettled = false
        session.transcriptDoneLoadId = nil
        session.mediaFinalLoadId = nil
        session.requireVisibleEntry = true
        session.memoryFallback.removeAll()
        session.diskLookupInFlight.removeAll()
        for ref in session.entries.keys {
            if var entry = session.entries[ref] {
                entry.decodeToken &+= 1
                if entry.phase == .ready || entry.phase == .loading {
                    entry.phase = .idle
                    entry.loadingSince = nil
                }
                entry.anchorSettled = false
                entry.rebuildState()
                session.entries[ref] = entry
            }
        }
        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
    }

    /// User left the session view: cancels transfers, clears previews, and marks the route closed.
    public func leaveChatMediaSession(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        for route in chatMediaRoutes.values {
            route.client.cancelSession(key.sessionID, markLeft: true)
        }
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
        guard var session = chatMediaSessions[key] else { return }
        for timer in session.leaveTimers.values { timer.cancel() }
        session.leaveTimers.removeAll()
        session.visible.removeAll()
        session.openRef = nil
        session.liveBatch = nil
        session.activeList = nil
        session.loadingMore = false
        session.memoryFallback.removeAll()
        session.diskLookupInFlight.removeAll()
        for ref in session.entries.keys {
            if var entry = session.entries[ref] {
                entry.decodeToken &+= 1
                if entry.phase == .ready || entry.phase == .loading {
                    entry.phase = .idle
                    entry.loadingSince = nil
                }
                entry.rebuildState()
                session.entries[ref] = entry
            }
        }
        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
        trimChatMediaDiskInBackground()
    }

    /// Re-enters a previously left session.
    public func enterChatMediaSession(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        for route in chatMediaRoutes.values {
            route.client.enterSession(key.sessionID)
        }
    }

    /// Startup cleanup: drops cached files left over from machines that are no longer configured.
    public func pruneOrphanedChatMediaCache() async {
        guard let cache = activeChatMediaCache else { return }
        let known = knownChatMediaMachineKeys()
        await cache.pruneUnknownMachines(knownMachineKeys: known)
    }

    /// Sign-out: cancels transfers, clears previews and memory state, and wipes the entire disk cache.
    public func signOutChatMedia() async {
        for route in chatMediaRoutes.values {
            route.client.disconnect()
        }
        chatMediaRoutes.removeAll()
        chatMediaPriorityReleases.removeAll()
        for session in chatMediaSessions.values {
            for timer in session.leaveTimers.values { timer.cancel() }
        }
        chatMediaSessions.removeAll()
        chatMediaSnapshots.removeAll()
        chatMediaPreviewCache.removeAll()
        if let cache = activeChatMediaCache {
            await cache.removeAll()
        }
    }

    /// Waits for any background disk writes/removals scheduled by chat media to complete.
    func waitForChatMediaDiskIdle() async {
        guard chatMediaPendingDiskOps > 0 else { return }
        await withCheckedContinuation { continuation in
            chatMediaDiskDrainWaiters.append(continuation)
        }
    }

    // MARK: - Priority Yielding (Answers / "No" / Messages Ahead of Next Chunk Read)

    @discardableResult
    func beginChatMediaPriority(for endpoint: MachineEndpoint) -> UUID? {
        guard let route = chatMediaRoutes[endpoint] else { return nil }
        let token = UUID()
        let release = route.client.beginPriority()
        chatMediaPriorityReleases[endpoint, default: [:]][token] = release
        return token
    }

    func endChatMediaPriority(for endpoint: MachineEndpoint, token: UUID?) {
        guard let token else { return }
        guard let release = chatMediaPriorityReleases[endpoint]?.removeValue(forKey: token) else { return }
        if chatMediaPriorityReleases[endpoint]?.isEmpty == true {
            chatMediaPriorityReleases[endpoint] = nil
        }
        release()
    }

    // MARK: - Connection & Store Lifecycle Hooks

    func admitChatMedia(
        on endpoint: MachineEndpoint,
        socket: UUID,
        isRelay: Bool,
        hub: HubSupportAck?,
        authorityKey: Data?,
        machine: MachineState
    ) {
        guard let connection = connectionGenerations[endpoint] else { return }
        loseChatMediaTransport(endpoint)
        let hubSupported = !isRelay || hub.map { HubSupport.check($0, needs: [.chatMedia]).isSupported } == true
        let logSink = chatMediaLog
        let machineID = machine.id
        let events = ChatMediaClientEvents(
            onItems: { [weak self] sessionId, update in
                self?.handleChatMediaItems(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    update: update
                )
            },
            onLoadRefused: { [weak self] sessionId, requestId, code in
                self?.handleChatMediaLoadRefused(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    requestId: requestId,
                    code: code
                )
            },
            onListState: { [weak self] sessionId, progress in
                self?.handleChatMediaListState(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    progress: progress
                )
            },
            onFetchStatus: { [weak self] sessionId, ref, phase in
                self?.handleChatMediaFetchStatus(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    ref: ref,
                    phase: phase
                )
            },
            onFetched: { [weak self] sessionId, fetched in
                self?.handleChatMediaFetched(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    fetched: fetched
                )
            },
            onSessionReset: { [weak self] sessionId, reason in
                self?.handleChatMediaSessionReset(
                    machineID: machineID,
                    endpoint: endpoint,
                    socket: socket,
                    sessionId: sessionId,
                    reason: reason
                )
            },
            onSessionReady: { [weak self] sessionId in
                let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
                self?.scheduleVisibleChatMedia(for: key)
                self?.scheduleOpenChatMedia(for: key)
            }
        )
        let client = ChatMediaClient(
            mode: isRelay ? .relay : .direct,
            send: { [weak self] message in
                guard let self else { return false }
                #if DEBUG
                if let hook = self.ownedChatMediaSend {
                    return hook(endpoint, message)
                }
                #endif
                guard let conn = self.connections[endpoint],
                      self.chatMediaRoutes[endpoint]?.socket == socket
                else { return false }
                Task { _ = await conn.sendChatMedia(message, socket: socket) }
                return true
            },
            events: events,
            log: logSink
        )
        if isRelay {
            client.hello(
                sessionId: nil,
                ack: hub ?? HubSupportAck(),
                attachState: nil,
                binding: nil,
                generation: socket
            )
        }
        chatMediaRoutes[endpoint] = ChatMediaRouteState(
            lifetime: machine.pairingLifetime,
            connection: connection,
            socket: socket,
            isRelay: isRelay,
            hubSupported: hubSupported,
            authorityKey: authorityKey,
            client: client
        )
    }

    func updateChatMediaSession(
        _ sessionID: String,
        ack: HubSupportAck?,
        binding: ChatMediaBinding?,
        attachState: String?,
        on endpoint: MachineEndpoint,
        socket: UUID,
        machineID: String
    ) {
        guard var route = chatMediaRoutes[endpoint], route.socket == socket else { return }
        route.requestedRelayChildren.remove(sessionID)
        let previousBinding = route.sessionBindings[sessionID]
        if let binding {
            route.sessionBindings[sessionID] = binding
        } else if ack == nil {
            route.sessionBindings[sessionID] = nil
        }
        chatMediaRoutes[endpoint] = route

        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        let machineKey = chatMediaMachineKey(for: machineID, endpoint: endpoint)

        // Conversation change clears older conversations on disk even for unloaded sessions.
        if let binding, let machineKey, previousBinding != binding {
            scheduleChatMediaDiskOp { cache in
                await cache.removeConversation(machineKey: machineKey, sessionId: sessionID, keeping: binding)
            }
        }

        if let ack {
            route.client.hello(
                sessionId: sessionID,
                ack: ack,
                attachState: attachState,
                binding: binding,
                generation: socket
            )
        } else {
            route.client.cancelSession(sessionID, markLeft: true)
        }

        if var session = chatMediaSessions[key] {
            session.endpoint = endpoint
            session.binding = binding
            chatMediaSessions[key] = session
        }
    }

    func receiveChatMedia(_ message: ChatMediaMessage, on endpoint: MachineEndpoint, socket: UUID) {
        guard let route = chatMediaRoutes[endpoint], route.socket == socket else { return }
        route.client.receive(message)
    }

    func loseChatMediaTransport(_ endpoint: MachineEndpoint) {
        chatMediaPriorityReleases[endpoint] = nil
        guard let route = chatMediaRoutes.removeValue(forKey: endpoint) else { return }
        route.client.disconnect()
        for (key, var session) in chatMediaSessions where session.endpoint == endpoint {
            session.connectionEpoch &+= 1
            session.loadingMore = false
            session.activeList = nil
            session.liveBatch = nil
            session.diskLookupInFlight.removeAll()
            for ref in session.entries.keys {
                if var entry = session.entries[ref], entry.phase == .loading {
                    entry.phase = .idle
                    entry.loadingSince = nil
                    entry.rebuildState()
                    session.entries[ref] = entry
                }
            }
            chatMediaSessions[key] = session
            publishChatMediaSnapshot(for: key)
        }
    }

    func noteChatMediaTranscriptLoadStarted(key: MachineSessionKey, requestID: String) {
        guard chatMediaEnabled else { return }
        prepareChatMedia(machineID: key.machineID, sessionID: key.sessionID)
        guard let endpoint = routeBySession[key] ?? chatMediaSessions[key]?.endpoint,
              let route = chatMediaRoutes[endpoint]
        else { return }
        route.client.noteTranscriptLoad(sessionId: key.sessionID, requestId: requestID)
    }

    func noteChatMediaTranscriptLoadComplete(key: MachineSessionKey, requestID: String?) {
        guard var session = chatMediaSessions[key] else { return }
        if let requestID {
            session.transcriptDoneLoadId = requestID
            if session.mediaFinalLoadId == requestID {
                finishChatMediaLoad(&session)
                chatMediaSessions[key] = session
                publishChatMediaSnapshot(for: key)
            } else {
                chatMediaSessions[key] = session
            }
        } else if session.mediaFinalLoadId != nil {
            finishChatMediaLoad(&session)
            chatMediaSessions[key] = session
            publishChatMediaSnapshot(for: key)
        }
    }

    /// Checks a session list response for conversation rotations (even for sessions not currently open).
    func noteChatMediaSessionList(_ sessions: [DiscoverableSession], endpoint: MachineEndpoint, machineID: String) {
        let machineKey = chatMediaMachineKey(for: machineID, endpoint: endpoint)
        for row in sessions where row.source == "daemon" {
            guard let harness = row.harness, !harness.isEmpty,
                  let harnessSessionId = row.harnessSessionId, !harnessSessionId.isEmpty
            else { continue }
            let binding = ChatMediaBinding(harness: harness, harnessSessionId: harnessSessionId)
            let key = MachineSessionKey(machineID: machineID, sessionID: row.sessionId)
            if let existing = chatMediaSessions[key]?.binding, existing != binding {
                if let route = chatMediaRoutes[endpoint] {
                    route.client.bind(sessionId: row.sessionId, binding: binding)
                } else {
                    handleChatMediaSessionReset(
                        machineID: machineID,
                        endpoint: endpoint,
                        socket: UUID(),
                        sessionId: row.sessionId,
                        reason: .rotated,
                        force: true
                    )
                }
            }
            if let machineKey {
                scheduleChatMediaDiskOp { cache in
                    await cache.removeConversation(machineKey: machineKey, sessionId: row.sessionId, keeping: binding)
                }
            }
        }
    }

    /// Removes all in-memory and on-disk chat media for a forgotten machine (including unloaded sessions).
    func forgetChatMediaForMachine(
        machineIDs: Set<String>,
        endpoints: [MachineEndpoint],
        machineKeys: Set<Data>
    ) {
        var keysToWipe = machineKeys
        for endpoint in endpoints {
            if let key = chatMediaRoutes[endpoint]?.authorityKey, key.count == 32 {
                keysToWipe.insert(key)
            }
            loseChatMediaTransport(endpoint)
        }
        for key in Array(chatMediaSessions.keys) where machineIDs.contains(key.machineID) {
            if let session = chatMediaSessions.removeValue(forKey: key) {
                for timer in session.leaveTimers.values { timer.cancel() }
            }
            chatMediaSnapshots[key] = nil
        }
        for id in machineIDs {
            chatMediaPreviewCache.removeMachine(machineID: id)
        }
        for machineKey in keysToWipe {
            scheduleChatMediaDiskOp { cache in
                await cache.removeMachine(machineKey: machineKey)
            }
        }
    }

    /// Removes in-memory state when a single session is killed.
    func forgetChatMediaForSession(_ key: MachineSessionKey) {
        if let session = chatMediaSessions.removeValue(forKey: key) {
            for timer in session.leaveTimers.values { timer.cancel() }
            chatMediaRoutes[session.endpoint]?.client.forgetSession(key.sessionID)
        }
        chatMediaSnapshots[key] = nil
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
    }

    // MARK: - Protocol Callbacks

    private func handleChatMediaItems(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        update: ChatMediaBatchUpdate
    ) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        var session = ensureChatMediaSession(key: key, endpoint: endpoint)
        var frameRefs: [String] = []
        frameRefs.reserveCapacity(update.items.count)

        for item in update.items {
            frameRefs.append(item.ref)
            if var existing = session.entries[item.ref] {
                existing.item = item
                existing.rebuildState()
                session.entries[item.ref] = existing
            } else {
                session.entries[item.ref] = ChatMediaEntry(item: item)
            }
        }

        switch update.kind {
        case .live:
            var batch = session.liveBatch ?? ChatMediaLiveBatchState(baseLength: session.order.count)
            let prefix = Array(session.order.prefix(batch.baseLength))
            var seen = Set(prefix)
            seen.formUnion(batch.refs)
            let fresh = frameRefs.filter { seen.insert($0).inserted }
            batch.refs = fresh + batch.refs
            session.order = prefix + batch.refs
            if update.final {
                if update.more {
                    if batch.baseLength > 0, let oldest = batch.refs.first {
                        session.olderBefore = oldest
                    } else {
                        session.hasMore = true
                    }
                }
                session.liveBatch = nil
            } else {
                session.liveBatch = batch
            }
        case .list:
            let insertAt = session.activeList.flatMap { session.order.firstIndex(of: $0.before) } ?? 0
            let added = insertUniqueChatMediaRefs(&session, refs: frameRefs, at: insertAt)
            if var list = session.activeList {
                if let oldest = added.first {
                    list.added += added.count
                    list.before = oldest
                    list.oldestAdded = oldest
                }
                if update.final {
                    session.activeList = nil
                    session.loadingMore = false
                    session.moreError = false
                    let goesOn = update.more && list.added != 0
                    if list.isGap {
                        session.olderBefore = goesOn ? list.oldestAdded : nil
                    } else {
                        session.hasMore = goesOn
                    }
                    if session.loadSettled {
                        settleAllChatMediaEntries(&session)
                    }
                } else {
                    session.activeList = list
                }
            } else if update.final {
                session.loadingMore = false
                session.moreError = false
                session.hasMore = update.more && !added.isEmpty
                if session.loadSettled {
                    settleAllChatMediaEntries(&session)
                }
            }
        case .load:
            _ = insertUniqueChatMediaRefs(&session, refs: frameRefs, at: 0)
            if update.final {
                session.hasMore = update.more
                session.moreError = false
                session.mediaFinalLoadId = update.requestId
                if let req = update.requestId, session.transcriptDoneLoadId == req {
                    finishChatMediaLoad(&session)
                }
            }
        }

        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
        scheduleVisibleChatMedia(for: key)
    }

    private func handleChatMediaLoadRefused(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        requestId: String,
        code: ChatMediaRefusalCode
    ) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        _ = requestId
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        var session = ensureChatMediaSession(key: key, endpoint: endpoint)
        session.loadingMore = false
        session.hasMore = code != .gone
        session.moreError = code != .gone
        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
    }

    private func handleChatMediaListState(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        progress: ChatMediaListProgress
    ) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard var session = chatMediaSessions[key], session.endpoint == endpoint else { return }
        session.loadingMore = progress.loading
        session.moreError = progress.error
        if progress.gone {
            if session.olderBefore == nil { session.hasMore = false }
            session.olderBefore = nil
        }
        if !progress.loading { session.activeList = nil }
        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
    }

    private func handleChatMediaFetchStatus(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        ref: String,
        phase: ChatMediaPhase
    ) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard var session = chatMediaSessions[key], session.endpoint == endpoint,
              var entry = session.entries[ref]
        else { return }

        switch phase {
        case .ready:
            return
        case .loading:
            if entry.phase == .ready { return }
            entry.phase = .loading
            entry.loadingSince = entry.loadingSince ?? ProcessInfo.processInfo.systemUptime
        case .idle:
            if entry.phase == .ready { return }
            entry.phase = .idle
            entry.loadingSince = nil
        case .gone:
            chatMediaPreviewCache.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            session.memoryFallback[ref] = nil
            entry.decodeToken &+= 1
            entry.phase = .gone
            entry.loadingSince = nil
            if let binding = session.binding,
               let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: endpoint) {
                scheduleChatMediaDiskOp { cache in
                    await cache.remove(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
                }
            }
        case .unsupported:
            chatMediaPreviewCache.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            session.memoryFallback[ref] = nil
            entry.decodeToken &+= 1
            entry.phase = .unsupported
            entry.loadingSince = nil
        case .tooLarge:
            chatMediaPreviewCache.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            session.memoryFallback[ref] = nil
            entry.decodeToken &+= 1
            entry.phase = .tooLarge
            entry.loadingSince = nil
        case .failed:
            chatMediaPreviewCache.remove(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
            session.memoryFallback[ref] = nil
            entry.decodeToken &+= 1
            entry.phase = .failed
            entry.loadingSince = nil
        }

        entry.rebuildState()
        session.entries[ref] = entry
        chatMediaSessions[key] = session
        publishChatMediaSnapshot(for: key)
    }

    private func handleChatMediaFetched(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        fetched: ChatMediaVerifiedImage
    ) {
        guard chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        guard var session = chatMediaSessions[key], session.endpoint == endpoint,
              var entry = session.entries[fetched.ref]
        else { return }

        let token = entry.decodeToken &+ 1
        entry.decodeToken = token
        entry.phase = .ready
        entry.width = fetched.width
        entry.height = fetched.height
        entry.mediaType = fetched.mediaType
        entry.loadingSince = nil
        entry.rebuildState()
        session.entries[fetched.ref] = entry
        // Keep verified bytes in memory immediately so full-disk fallback and immediate reads work without waiting for disk.
        session.memoryFallback[fetched.ref] = fetched.bytes
        chatMediaSessions[key] = session

        chatMediaPreviewCache.store(
            fetched.preview,
            machineID: key.machineID,
            sessionID: key.sessionID,
            ref: fetched.ref
        )
        publishChatMediaSnapshot(for: key)

        // Persist to disk in the background without blocking display or the next fetch.
        guard let binding = session.binding,
              let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: endpoint)
        else { return }
        let protected = currentProtectedDiskItems()
        let bytes = fetched.bytes
        let mediaType = fetched.mediaType
        let width = fetched.width
        let height = fetched.height
        let digest = fetched.digest
        let ref = fetched.ref

        scheduleChatMediaDiskOp { [weak self] cache in
            let stored = await cache.store(
                machineKey: machineKey,
                sessionId: key.sessionID,
                binding: binding,
                ref: ref,
                bytes: bytes,
                mediaType: mediaType,
                width: width,
                height: height,
                digest: digest,
                protectedItems: protected
            )
            guard stored else { return }
            await MainActor.run {
                guard let self,
                      var current = self.chatMediaSessions[key],
                      current.entries[ref]?.decodeToken == token
                else { return }
                current.memoryFallback[ref] = nil
                self.chatMediaSessions[key] = current
            }
        }
    }

    private func handleChatMediaSessionReset(
        machineID: String,
        endpoint: MachineEndpoint,
        socket: UUID,
        sessionId: String,
        reason: ChatMediaSessionResetReason,
        force: Bool = false
    ) {
        guard force || chatMediaRoutes[endpoint]?.socket == socket else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionId)
        if let session = chatMediaSessions.removeValue(forKey: key) {
            for timer in session.leaveTimers.values { timer.cancel() }
            if reason == .rotated,
               let machineKey = chatMediaMachineKey(for: machineID, endpoint: endpoint) {
                let keep = chatMediaRoutes[endpoint]?.sessionBindings[sessionId]
                scheduleChatMediaDiskOp { cache in
                    await cache.removeConversation(machineKey: machineKey, sessionId: sessionId, keeping: keep)
                }
            }
        }
        chatMediaSnapshots[key] = nil
        chatMediaPreviewCache.removeSession(machineID: key.machineID, sessionID: key.sessionID)
    }

    // MARK: - Internal Helpers

    private func ensureChatMediaSession(key: MachineSessionKey, endpoint: MachineEndpoint) -> ChatMediaSessionState {
        if var existing = chatMediaSessions[key] {
            existing.endpoint = endpoint
            if existing.binding == nil {
                existing.binding = chatMediaRoutes[endpoint]?.sessionBindings[key.sessionID]
            }
            return existing
        }
        var created = ChatMediaSessionState(key: key, endpoint: endpoint)
        created.binding = chatMediaRoutes[endpoint]?.sessionBindings[key.sessionID]
        chatMediaSessions[key] = created
        return created
    }

    private func insertUniqueChatMediaRefs(
        _ session: inout ChatMediaSessionState,
        refs: [String],
        at index: Int
    ) -> [String] {
        var existing = Set(session.order)
        let fresh = refs.filter { existing.insert($0).inserted }
        guard !fresh.isEmpty else { return [] }
        let clamped = max(0, min(index, session.order.count))
        session.order.insert(contentsOf: fresh, at: clamped)
        return fresh
    }

    private func finishChatMediaLoad(_ session: inout ChatMediaSessionState) {
        session.loadSettled = true
        session.requireVisibleEntry = false
        settleAllChatMediaEntries(&session)
    }

    private func settleAllChatMediaEntries(_ session: inout ChatMediaSessionState) {
        for ref in session.entries.keys {
            if var entry = session.entries[ref], !entry.anchorSettled {
                entry.anchorSettled = true
                entry.rebuildState()
                session.entries[ref] = entry
            }
        }
    }

    private func scheduleVisibleChatMedia(for key: MachineSessionKey) {
        guard chatMediaEager, let session = chatMediaSessions[key] else { return }
        for ref in session.visible {
            requestChatMediaIfIdle(key: key, ref: ref, priority: false)
        }
    }

    private func scheduleOpenChatMedia(for key: MachineSessionKey) {
        guard let session = chatMediaSessions[key],
              let openRef = session.openRef,
              session.openAutoFetchedEpoch != session.connectionEpoch,
              let entry = session.entries[openRef],
              entry.phase == .idle
        else { return }
        chatMediaSessions[key]?.openAutoFetchedEpoch = session.connectionEpoch
        requestChatMediaIfIdle(key: key, ref: openRef, priority: true)
    }

    private func requestChatMediaIfIdle(key: MachineSessionKey, ref: String, priority: Bool) {
        requestChatMediaAfterDiskCheck(key: key, ref: ref, priority: priority, allowFailed: false)
    }

    private func requestChatMediaAfterDiskCheck(
        key: MachineSessionKey,
        ref: String,
        priority: Bool,
        allowFailed: Bool
    ) {
        guard var session = chatMediaSessions[key],
              let entry = session.entries[ref]
        else { return }
        if entry.phase != .idle && !(allowFailed && entry.phase == .failed) { return }
        guard !session.diskLookupInFlight.contains(ref) else { return }

        let endpoint = session.endpoint
        let orderIndex = session.order.firstIndex(of: ref) ?? 0

        // Check protected disk cache off the main actor before touching the wire.
        if let binding = session.binding,
           let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: endpoint),
           let cache = activeChatMediaCache {
            session.diskLookupInFlight.insert(ref)
            let token = entry.decodeToken
            chatMediaSessions[key] = session

            Task { [weak self] in
                let loaded = await cache.load(
                    machineKey: machineKey,
                    sessionId: key.sessionID,
                    binding: binding,
                    ref: ref
                )
                await MainActor.run {
                    guard let self, var current = self.chatMediaSessions[key] else { return }
                    current.diskLookupInFlight.remove(ref)
                    guard var currentEntry = current.entries[ref],
                          currentEntry.decodeToken == token,
                          (currentEntry.phase == .idle || (allowFailed && currentEntry.phase == .failed))
                    else {
                        self.chatMediaSessions[key] = current
                        return
                    }
                    if let loaded {
                        currentEntry.phase = .ready
                        currentEntry.width = loaded.width
                        currentEntry.height = loaded.height
                        currentEntry.mediaType = loaded.mediaType
                        currentEntry.loadingSince = nil
                        currentEntry.rebuildState()
                        current.entries[ref] = currentEntry
                        self.chatMediaSessions[key] = current
                        self.chatMediaPreviewCache.store(
                            loaded.preview,
                            machineID: key.machineID,
                            sessionID: key.sessionID,
                            ref: ref
                        )
                        self.publishChatMediaSnapshot(for: key)
                        return
                    }
                    self.chatMediaSessions[key] = current
                    // Still wanted? Ask the client to fetch from the machine.
                    let stillWanted = priority || current.openRef == ref
                        || (self.chatMediaEager && current.visible.contains(ref))
                    guard stillWanted, let client = self.chatMediaRoutes[current.endpoint]?.client else { return }
                    let currentOrder = current.order.firstIndex(of: ref) ?? orderIndex
                    client.requestFetch(
                        sessionId: key.sessionID,
                        ref: ref,
                        priority: priority || current.openRef == ref,
                        order: currentOrder
                    )
                }
            }
            return
        }

        guard let client = chatMediaRoutes[endpoint]?.client else { return }
        client.requestFetch(
            sessionId: key.sessionID,
            ref: ref,
            priority: priority || session.openRef == ref,
            order: orderIndex
        )
    }

    private func touchChatMediaOnDisk(key: MachineSessionKey, ref: String) {
        guard let session = chatMediaSessions[key],
              let binding = session.binding,
              let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: session.endpoint)
        else { return }
        scheduleChatMediaDiskOp { cache in
            await cache.touch(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref)
        }
    }

    private func trimChatMediaDiskInBackground() {
        let protected = currentProtectedDiskItems()
        scheduleChatMediaDiskOp { cache in
            await cache.trim(protectedItems: protected)
        }
    }

    private func currentProtectedDiskItems() -> Set<ChatMediaDiskCache.ProtectedItem> {
        var result: Set<ChatMediaDiskCache.ProtectedItem> = []
        for (key, session) in chatMediaSessions {
            guard let binding = session.binding,
                  let machineKey = chatMediaMachineKey(for: key.machineID, endpoint: session.endpoint)
            else { continue }
            for ref in session.visible {
                result.insert(.init(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: ref))
            }
            if let openRef = session.openRef {
                result.insert(.init(machineKey: machineKey, sessionId: key.sessionID, binding: binding, ref: openRef))
            }
        }
        return result
    }

    private func scheduleChatMediaDiskOp(_ operation: @escaping @Sendable (ChatMediaDiskCache) async -> Void) {
        guard let cache = activeChatMediaCache else { return }
        chatMediaPendingDiskOps += 1
        Task { [weak self] in
            await operation(cache)
            await MainActor.run {
                guard let self else { return }
                self.chatMediaPendingDiskOps = max(0, self.chatMediaPendingDiskOps - 1)
                if self.chatMediaPendingDiskOps == 0, !self.chatMediaDiskDrainWaiters.isEmpty {
                    let waiters = self.chatMediaDiskDrainWaiters
                    self.chatMediaDiskDrainWaiters.removeAll()
                    for waiter in waiters { waiter.resume() }
                }
            }
        }
    }

    private func publishChatMediaSnapshot(for key: MachineSessionKey) {
        guard let session = chatMediaSessions[key] else {
            chatMediaSnapshots[key] = nil
            return
        }
        let items = session.order.compactMap { session.entries[$0]?.state }
        let hasMore = session.hasMore || session.olderBefore != nil
        if items.isEmpty && !hasMore && !session.loadingMore {
            chatMediaSnapshots[key] = nil
        } else {
            chatMediaSnapshots[key] = SessionChatMediaSnapshot(
                sessionId: key.sessionID,
                items: items,
                hasMore: hasMore,
                hasOlderAtStart: session.hasMore,
                gapBeforeRef: session.olderBefore,
                loadingMore: session.loadingMore,
                moreError: session.moreError,
                requireVisibleEntry: session.requireVisibleEntry
            )
        }
    }

    func chatMediaMachineKey(for machineID: String, endpoint: MachineEndpoint?) -> Data? {
        if let endpoint, let key = chatMediaRoutes[endpoint]?.authorityKey, key.count == 32 {
            return key
        }
        if let endpoint, let pin = endpoint.relayPin,
           let key = try? RelayCrypto.unb64(pin.machinePublicKey), key.count == 32 {
            return key
        }
        if let machine = machine(withIdentifier: machineID) {
            if let encoded = machine.durableMachinePublicKey,
               let key = try? RelayCrypto.unb64(encoded), key.count == 32 {
                return key
            }
            for route in machine.routingRoutes {
                if let pin = route.relayPin,
                   let key = try? RelayCrypto.unb64(pin.machinePublicKey), key.count == 32 {
                    return key
                }
                if let expected = route.expectedPublicKey,
                   let key = Data(base64Encoded: expected), key.count == 32 {
                    return key
                }
            }
        }
        return nil
    }

    func knownChatMediaMachineKeys() -> Set<Data> {
        var keys: Set<Data> = []
        for machine in machines {
            if let encoded = machine.durableMachinePublicKey,
               let key = try? RelayCrypto.unb64(encoded), key.count == 32 {
                keys.insert(key)
            }
            for route in machine.routingRoutes {
                if let pin = route.relayPin,
                   let key = try? RelayCrypto.unb64(pin.machinePublicKey), key.count == 32 {
                    keys.insert(key)
                }
                if let expected = route.expectedPublicKey,
                   let key = Data(base64Encoded: expected), key.count == 32 {
                    keys.insert(key)
                }
            }
        }
        for route in chatMediaRoutes.values {
            if let key = route.authorityKey, key.count == 32 {
                keys.insert(key)
            }
        }
        return keys
    }
}
