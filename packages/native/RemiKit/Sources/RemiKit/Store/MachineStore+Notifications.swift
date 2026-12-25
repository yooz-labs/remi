import Foundation
import RemiPush

extension MachineStore {
    /// Routes that may hold a push registration: direct, Secure Direct (`wss://`) and
    /// relay routes, but not a relay pairing still waiting for its first READY.
    /// Unlike `persistableEndpoints`, this is not a save list (#1641).
    public var notificationEligibleEndpoints: [MachineEndpoint] {
        machines.flatMap(\.routingRoutes).filter { !pendingRelayIDs.contains($0.id) }
    }

    /// The route's authenticated admission epoch, or nil before its first admission. A new
    /// value means a socket completed admission again (`.connected` after `hello_ack`), even
    /// on the same `RemiConnection`, so a host may have become push capable.
    public func notificationAdmissionEpoch(for endpoint: MachineEndpoint) -> Int? {
        notificationAdmissions[endpoint]
    }

    func noteNotificationAdmission(_ endpoint: MachineEndpoint, generation: UUID) {
        guard admittedSockets[endpoint] != generation else { return }
        admittedSockets[endpoint] = generation
        notificationAdmissionCounter += 1
        notificationAdmissions[endpoint] = notificationAdmissionCounter
    }

    /// Waits until no push registration for this machine is in flight. The caller then
    /// starts its own attempt before its next suspension point.
    private func waitForNotificationAttempt(host: String) async {
        while notificationAttempts[host] != nil {
            await withCheckedContinuation { notificationAttemptWaiters[host, default: []].append($0) }
        }
    }

    func commitPushReady(_ endpoint: MachineEndpoint, connection: UUID,
                                 explicit: Bool, ledgerGeneration: Int64?) throws {
        guard connectionGenerations[endpoint] == connection else { throw RemiPushError.changed }
        guard let pushStore, let pin = endpoint.relayPin else { return }
        try identity.validateForSigning()
        let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
        if explicit {
            guard pushTrustIntents.contains(endpoint), let ledgerGeneration else { throw RemiPushError.changed }
            try commitRelayPushTrust(pin, ledgerGeneration: ledgerGeneration)
            pushTrustIntents.remove(endpoint)
        } else if let trust = try pushStore.machine(room: room) {
            guard trust.authority == identity.pushAuthority, trust.machinePublicKey == machine,
                  Data(trust.relayURL.utf8) == Data(pin.relayURL.utf8) else { throw RemiPushError.changed }
        }
        // A public UserDefaults hint with absent SQLite trust remains only a hint.
    }

    /// Installs full relay push trust for a pin whose socket has authenticated the
    /// pinned machine key. Callers own that proof (READY, or a connected socket).
    private func commitRelayPushTrust(_ pin: RelayMachinePin, ledgerGeneration: Int64) throws {
        guard let pushStore else { throw RemiPushError.unavailable }
        try identity.validateForSigning()
        guard try pushStore.generation() == ledgerGeneration else { throw RemiPushError.changed }
        let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
        var generation = ledgerGeneration
        if try pushStore.authority() != identity.pushAuthority {
            let lease = try pushStore.acquireIdentityMutation(); defer { lease.release() }
            guard try pushStore.generation() == generation else { throw RemiPushError.changed }
            try identity.validateForSigning()
            generation = try lease.invalidate()
            try lease.install(identity.pushAuthority, generation: generation)
        }
        guard var origin = URLComponents(string: pin.relayURL), origin.scheme == "wss" else { throw RemiPushError.invalid }
        origin.scheme = "https"; origin.path = ""
        if origin.port == 443 { origin.port = nil }
        guard let audience = origin.string else { throw RemiPushError.invalid }
        try pushStore.commitMachine(room: room, machinePublicKey: machine, origin: audience,
            relayURL: pin.relayURL, authority: identity.pushAuthority, generation: generation)
    }

    /// The one push subscription entry point for a paired route. A direct or Secure
    /// Direct route bootstraps through `notification_host_request` on its
    /// authenticated socket and registers on a one-shot relay channel; a relay route
    /// registers on its active, pin-verified socket and never replaces it.
    ///
    /// The automatic refresh passes `waitForInFlight: false` and skips a machine whose
    /// registration is in flight; an explicit Enable, Retry or Continue waits for it and
    /// then runs, so its `continue` is never dropped or raced.
    ///
    /// Returns the token-and-preferences generation (`notificationInputsGeneration`) this request
    /// registered with, read when it started after any wait, or nil when it did not run.
    @discardableResult
    public func ensurePushSubscription(for endpoint: MachineEndpoint, continueAfterInactivity: Bool = false,
                                       waitForInFlight: Bool = false) async -> Int? {
        await subscribe(endpoint, continueAfterInactivity: continueAfterInactivity,
                        waitForInFlight: waitForInFlight, announce: false)
    }

    @discardableResult
    private func subscribe(_ endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                           waitForInFlight: Bool, announce: Bool, intent: NotificationEnableIntent? = nil) async -> Int? {
        guard let intent = intent ?? notificationEnableIntent(for: endpoint) else { return nil }
        if waitForInFlight { await waitForNotificationAttempt(host: intent.host) }
        // A Revoke or Forget that ran while this request waited supersedes it.
        guard notificationEnableIntentHolds(intent, for: endpoint) else { return nil }
        // Read after the wait: inputs that changed while it queued are the ones it carries.
        let inputs = notificationInputsGeneration
        let fence: @MainActor () -> Bool = { [weak self] in
            self?.notificationEnableIntentHolds(intent, for: endpoint) == true
        }
        if endpoint.relayPin == nil {
            await registerPairedNotifications(on: endpoint, continueAfterInactivity: continueAfterInactivity,
                                              enableFence: fence)
        } else {
            await registerRelaySubscription(on: endpoint, continueAfterInactivity: continueAfterInactivity,
                                            announce: announce, enableFence: fence)
        }
        return inputs
    }

    /// A subscription request's machine, pairing and Enable epoch, captured when it is made.
    struct NotificationEnableIntent {
        let host: String
        let pairing: UUID
        let epoch: UUID
    }

    private func notificationEnableIntent(for endpoint: MachineEndpoint) -> NotificationEnableIntent? {
        guard let index = machineIndex(containing: endpoint) else { return nil }
        let host = machines[index].id
        let epoch = notificationEnableEpochs[host] ?? UUID()
        notificationEnableEpochs[host] = epoch
        return .init(host: host, pairing: machines[index].pairingLifetime, epoch: epoch)
    }

    private func notificationEnableIntentHolds(_ intent: NotificationEnableIntent, for endpoint: MachineEndpoint) -> Bool {
        guard !Task.isCancelled, notificationEnableEpochs[intent.host] == intent.epoch,
              let index = machineIndex(containing: endpoint) else { return false }
        return machines[index].id == intent.host && machines[index].pairingLifetime == intent.pairing
    }

    /// Supersedes every subscription request made for this machine so far.
    func supersedeNotificationEnables(host: String) {
        notificationEnableEpochs[host] = UUID()
    }

    /// A token, preference, READY or admission trigger for an enabled relay route. It
    /// runs under the machine's attempt, after any registration already in flight.
    func refreshRelayRegistration(on endpoint: MachineEndpoint, generation: UUID) async {
        guard endpoint.relayPin != nil, pushEnabled.contains(endpoint.id),
              let index = machineIndex(containing: endpoint) else { return }
        let host = machines[index].id
        let alreadyQueued = queuedRelayRefreshes[host] != nil
        queuedRelayRefreshes[host] = (endpoint, generation)
        guard !alreadyQueued else { return }
        await waitForNotificationAttempt(host: host)
        guard let queued = queuedRelayRefreshes.removeValue(forKey: host),
              machineIndex(containing: queued.endpoint).map({ machines[$0].id }) == host else { return }
        var finished: (@MainActor () -> Void)?
        if let admit = automaticRelayRefreshAdmission {
            guard let admitted = admit(queued.endpoint) else { return }
            finished = admitted
        }
        let attempt = UUID()
        notificationAttempts[host] = attempt
        defer { if notificationAttempts[host] == attempt { notificationAttempts[host] = nil } }
        // Automatic: the per-machine state carries the result, never a banner.
        await registerRelayToken(on: queued.endpoint, generation: queued.generation, announce: false)
        finished?()
    }

    private func registerRelaySubscription(on endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                                           announce: Bool, enableFence: @MainActor () -> Bool) async {
        guard let index = machineIndex(containing: endpoint), let pushStore, let pin = endpoint.relayPin,
              machines[index].endpoint == endpoint, machines[index].status == .connected,
              !pendingRelayIDs.contains(endpoint.id), connections[endpoint] != nil,
              let generation = connectionGenerations[endpoint], tokenRegistration != nil else { return }
        let host = machines[index].id, pairing = machines[index].pairingLifetime
        guard notificationAttempts[host] == nil, enableFence() else { return }
        let attempt = UUID()
        notificationAttempts[host] = attempt; pairedNotificationStates[host] = .registering
        defer {
            if notificationAttempts[host] == attempt {
                notificationAttempts[host] = nil
                if pairedNotificationStates[host] == .registering,
                   machines.contains(where: { $0.id == host && $0.pairingLifetime == pairing }) {
                    pairedNotificationStates[host] = .failed
                }
            }
        }
        do {
            let room = RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey))
            if try pushStore.machine(room: room) == nil {
                // Revoke forgot this machine's push trust. The socket is still the
                // authenticated pinned machine, so trust is reinstalled here without
                // reconnecting, under the same fences as the READY commit.
                let ledgerGeneration = try pushStore.generation()
                guard connectionGenerations[endpoint] == generation, connections[endpoint] != nil,
                      !pendingRelayIDs.contains(endpoint.id), enableFence() else { throw RemiPushError.changed }
                try commitRelayPushTrust(pin, ledgerGeneration: ledgerGeneration)
            }
        } catch {
            pairedNotificationStates[host] = .failed
            return
        }
        // Checked again right before registering, under the attempt this request holds.
        guard enableFence() else { return }
        if continueAfterInactivity { pushRenewalIntents.insert(endpoint) }
        pushEnabled.insert(endpoint.id)
        // The per-machine state carries the result; only an explicit Enable announces it.
        await registerRelayToken(on: endpoint, generation: generation, announce: announce)
    }

    /// An explicit relay Enable. On an authenticated, connected socket it registers there.
    /// Otherwise it reconnects and records the Enable for that socket: trust is committed
    /// only once the socket reaches authenticated `.connected` (after `hello_ack`), never
    /// at READY, so a relay that drops while the app waits for APNs cannot install trust
    /// before the application Hello.
    public func enableRelayNotifications(on endpoint: MachineEndpoint) async {
        guard pushStore != nil, let pin = endpoint.relayPin, !pendingRelayIDs.contains(endpoint.id),
              let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
              !suspendedRelayRooms.contains(room) else {
            relayNotificationNotice = "Finish pairing before enabling relay notifications."; return
        }
        let continueAfterInactivity = pairedNotificationState(for: endpoint) == .renewalRequired
        guard let enableIntent = notificationEnableIntent(for: endpoint) else { return }
        if let generation = connectionGenerations[endpoint], connections[endpoint] != nil,
           admittedSockets[endpoint] == generation,
           machines.contains(where: { $0.endpoint == endpoint && $0.status == .connected }) {
            await subscribe(endpoint, continueAfterInactivity: continueAfterInactivity,
                            waitForInFlight: true, announce: true, intent: enableIntent)
            return
        }
        let intent = UUID()
        pendingRelayEnables[endpoint] = nil
        connectionGenerations[endpoint] = intent
        let foreground = connections.removeValue(forKey: endpoint)
        parentByConnection[endpoint] = nil
        await foreground?.stop()
        guard connectionGenerations[endpoint] == intent, machines.contains(where: { $0.endpoint == endpoint }) else { return }
        relayNotificationNotice = "Authenticating the relay before enabling notifications."
        connect(endpoint, parent: endpoint)
        if let generation = connectionGenerations[endpoint], generation != intent {
            pendingRelayEnables[endpoint] = (generation, continueAfterInactivity, enableIntent)
        }
    }

    /// Runs a recorded explicit Enable once its own socket completed authenticated admission.
    func resumePendingRelayEnable(_ endpoint: MachineEndpoint, generation: UUID) {
        guard let pending = pendingRelayEnables[endpoint], pending.generation == generation else { return }
        pendingRelayEnables[endpoint] = nil
        Task { [weak self] in
            await self?.subscribe(endpoint, continueAfterInactivity: pending.continueAfterInactivity,
                                  waitForInFlight: true, announce: true, intent: pending.intent)
        }
    }

    public func pairedNotificationState(for endpoint: MachineEndpoint) -> PairedNotificationState? {
        guard let index = machineIndex(containing: endpoint) else { return nil }
        return pairedNotificationStates[machines[index].id]
    }

    /// The machine (host) a route belongs to, as the notification backoff keys it.
    func notificationHostID(for endpoint: MachineEndpoint) -> String? {
        machineIndex(containing: endpoint).map { machines[$0].id }
    }

    /// Whether a registration is in flight for the route's machine. The automatic refresh
    /// skips such a machine without counting an attempt.
    func notificationAttemptInFlight(for endpoint: MachineEndpoint) -> Bool {
        guard let host = notificationHostID(for: endpoint) else { return false }
        return notificationAttempts[host] != nil
    }

    /// Current direct authentication bootstraps a separate notification-only route (#1680).
    public func registerPairedNotifications(on endpoint: MachineEndpoint, continueAfterInactivity: Bool = false) async {
        await registerPairedNotifications(on: endpoint, continueAfterInactivity: continueAfterInactivity, enableFence: { true })
    }

    private func registerPairedNotifications(on endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                                             enableFence: @escaping @MainActor () -> Bool) async {
        guard let index = machineIndex(containing: endpoint), let pushStore,
              machines[index].endpoint == endpoint, endpoint.relayPin == nil,
              machines[index].status == .connected,
              let connection = connections[endpoint], let generation = connectionGenerations[endpoint],
              let tokenRegistration else { return }
        let host = machines[index].id, pairing = machines[index].pairingLifetime
        guard notificationAttempts[host] == nil else { return }
        #if DEBUG
        ownedPairedNotificationAttemptCount += 1
        #endif
        guard machines[index].capabilities.contains("notifications") else {
            pairedNotificationStates[host] = .unsupported; return
        }
        let attempt = UUID()
        // The token and preferences this attempt carries. A change while it runs makes its
        // failure stale: it must not publish `.failed` over the state the new inputs start from.
        let inputs = notificationInputsGeneration
        let prior = pairedNotificationStates[host].flatMap { $0 == .registering ? nil : $0 }
        notificationAttempts[host] = attempt; pairedNotificationStates[host] = .registering
        defer {
            if notificationAttempts[host] == attempt {
                notificationAttempts[host] = nil
                if pairedNotificationStates[host] == .registering,
                   machines.contains(where: { $0.id == host && $0.pairingLifetime == pairing }) {
                    pairedNotificationStates[host] = notificationInputsGeneration == inputs ? .failed : prior
                }
            }
        }
        let epochStore = registrationEpoch, epoch = registrationEpoch.capture(), identity = identity
        let ledgerGeneration = try? pushStore.generation()
        let validate: @Sendable () throws -> Void = {
            try identity.validateForSigning()
            guard !Task.isCancelled, epochStore.matches(epoch), let ledgerGeneration,
                  try pushStore.generation() == ledgerGeneration else { throw RemiPushError.changed }
        }
        func current() -> Bool {
            guard let found = machineIndex(containing: endpoint) else { return false }
            return notificationAttempts[host] == attempt && connectionGenerations[endpoint] == generation && connections[endpoint] === connection &&
                machines[found].id == host && machines[found].pairingLifetime == pairing && running && enableFence()
        }
        do {
            #if DEBUG
            if let observe = ownedBeforePairedNotificationExchange { await observe() }
            #endif
            try validate()
            let (key, validateConnection, status) = try await exchangeNotificationHost(connection,
                continueAfterInactivity: continueAfterInactivity, validate: validate, current: current)
            guard status.success else {
                // The token or preferences changed while the host answered: a stale refusal
                // leaves the result to the deferred restore instead of publishing it.
                guard notificationInputsGeneration == inputs else { throw RemiPushError.changed }
                pairedNotificationStates[host] = status.error == "HOST_SETUP_REQUIRED" ? .hostSetupRequired :
                    status.error == "UNSUPPORTED" ? .unsupported : .failed
                return
            }
            if status.state == "renewal_required" { pairedNotificationStates[host] = .renewalRequired; return }
            guard let route = status.relayUrl, let ledgerGeneration else { throw RemiPushError.invalid }
            let pin = try RelayMachinePin(relayURL: route, machinePublicKey: RelayCrypto.b64(key))
            let room = RelayCrypto.room(key)
            var origin = URLComponents(string: route)
            origin?.scheme = "https"
            guard let audience = origin?.string else { throw RemiPushError.invalid }
            try validate()
            guard current() else { throw RemiPushError.changed }
            try pushStore.commitNotificationMachine(room: room, machinePublicKey: key, origin: audience,
                relayURL: route, authority: identity.pushAuthority, generation: ledgerGeneration)
            guard let trust = try pushStore.machine(room: room) else { throw RemiPushError.changed }
            let registered = try await PairedNotificationRegistration.register(pin: pin, identity: identity,
                pushStore: pushStore, token: tokenRegistration.token, environment: tokenRegistration.environment,
                renewExpired: continueAfterInactivity, pushPreferences: notificationPreferences, validate: {
                    try validate()
                    try validateConnection()
                    guard try pushStore.machine(room: room) == trust else { throw RemiPushError.changed }
                }, ownedSession: notificationOwnedSession)
            try validate()
            guard current() else { throw RemiPushError.changed }
            pairedNotificationStates[host] = .pushRegistration(success: registered.success, error: registered.error)
        } catch {
            // A stale attempt leaves the result to the deferred restore above.
            if current(), notificationInputsGeneration == inputs { pairedNotificationStates[host] = .failed }
        }
    }

    /// The `notification_host_request` round trip on the authenticated direct socket, ending
    /// with the live handshake key the response is bound to.
    private func exchangeNotificationHost(_ connection: RemiConnection, continueAfterInactivity: Bool,
                                          validate: @escaping @Sendable () throws -> Void,
                                          current: () -> Bool) async throws
        -> (Data, @Sendable () throws -> Void, NotificationHostResponse) {
        #if DEBUG
        if let respond = ownedPairedNotificationHostResponse {
            let bytes = await respond()
            guard current() else { throw RemiPushError.changed }
            return (Data(repeating: 0x07, count: 32), {}, try NotificationHostResponse.decode(bytes))
        }
        #endif
        let (key, validateConnection) = try await connection.notificationHostPermit()
        guard current() else { throw RemiPushError.changed }
        let request = NotificationHostRequest(action: continueAfterInactivity ? "continue" : "enable")
        let response = try await connection.exchange(request, id: request.id, expected: .notificationHost,
            until: .now.advanced(by: .seconds(12)), validate: { try validate(); try validateConnection() })
        try validate()
        try validateConnection()
        guard current(), try await connection.notificationHostKey() == key,
              case .notificationHost(let status) = response else { throw RemiPushError.changed }
        return (key, validateConnection, status)
    }

    private var notificationOwnedSession: URLSession? {
        #if DEBUG
        ownedTestSession
        #else
        nil
        #endif
    }

    /// Local trust is removed before awaiting host acknowledgement or accepting late callbacks.
    /// Only an explicit Revoke announces an unconfirmed revocation; the automatic one that
    /// follows a withdrawn OS permission keeps it in the machine's state.
    @discardableResult public func revokePairedNotifications(on endpoint: MachineEndpoint,
                                                             announce: Bool = true) async -> Bool {
        guard let index = machineIndex(containing: endpoint), let pushStore else { return false }
        let host = machines[index].id
        let identity = identity
        registrationEpoch.replace()
        supersedeNotificationEnables(host: host)
        notificationAttempts[host] = nil
        pushEnabled.remove(endpoint.id); pushTrustIntents.remove(endpoint); pushRenewalIntents.remove(endpoint)
        pendingRelayEnables[endpoint] = nil; queuedRelayRefreshes[host] = nil
        do {
            let rooms = notificationRooms(for: machines[index])
            for trust in try pushStore.notificationMachines() where rooms.contains(trust.room) {
                try pushStore.forgetMachine(room: trust.room)
            }
            pairedNotificationStates[host] = .disabled
            let connection = connections[endpoint]
            if endpoint.relayPin != nil {
                let request = RelayPushRequest(type: "secure_push_unregister_request", id: UUID().uuidString.lowercased(),
                    timestamp: Date().ISO8601Format(), token: nil, environment: nil, pushPublicKey: nil, keyVersion: nil)
                let response = try await connection?.exchange(request, id: request.id,
                    expected: .push(type: "secure_push_unregister_response", keyVersion: nil),
                    until: .now.advanced(by: .seconds(12)), validate: { try identity.validateForSigning() })
                guard case .push(let result) = response, result.success else { throw RemiPushError.unavailable }
                return true
            }
            let key = try await connection?.notificationHostKey()
            guard let key else { throw RemiPushError.unavailable }
            try pushStore.forgetMachine(room: RelayCrypto.room(key))
            let request = NotificationHostRequest(action: "revoke")
            let response = try await connection?.exchange(request, id: request.id, expected: .notificationHost,
                until: .now.advanced(by: .seconds(12)), validate: { try identity.validateForSigning() })
            guard case .notificationHost(let result) = response, result.success, result.state == "revoked" else {
                throw RemiPushError.unavailable
            }
            return true
        } catch {
            if announce {
                relayNotificationNotice = "Notifications are disabled here. Reconnect to confirm revocation on the host."
            }
            return false
        }
    }

    /// A restored profile's display ID is an endpoint until discovery arrives.
    /// Revocation instead derives rooms from validated durable key material (#1680).
    func notificationRooms(for machine: MachineState) -> Set<Data> {
        var keys: [Data] = []
        if let saved = machine.durableMachinePublicKey, let key = try? RelayCrypto.unb64(saved) { keys.append(key) }
        for route in machine.routingRoutes {
            if let saved = route.expectedPublicKey, let key = Data(base64Encoded: saved), key.base64EncodedString() == saved { keys.append(key) }
            if let pin = route.relayPin, let key = try? RelayCrypto.unb64(pin.machinePublicKey) { keys.append(key) }
        }
        return Set(keys.compactMap { key in
            guard (try? MachineIdentityVerifier.machineID(forPublicKey: key)) != nil else { return nil }
            return RelayCrypto.room(key)
        })
    }

    /// Persisted preference is only registration intent. Existing completed
    /// SQLite authority must already match the current durable private identity.
    @discardableResult public func restoreRelayNotificationIntent(on endpoint: MachineEndpoint) -> Bool {
        guard let pushStore, let pin = endpoint.relayPin else { return false }
        do {
            try identity.validateForSigning()
            let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
            guard let trust = try pushStore.machine(room: room), trust.authority == identity.pushAuthority,
                  trust.machinePublicKey == machine, Data(trust.relayURL.utf8) == Data(pin.relayURL.utf8) else { return false }
            pushEnabled.insert(endpoint.id)
            return true
        } catch { return false }
    }

    /// A preference update invalidates older in-flight registrations and uses only
    /// currently enabled relay channels. Direct hosts are refreshed by the owner.
    /// Returns whether the preferences changed; an unchanged snapshot does nothing.
    @discardableResult
    public func updateNotificationPreferences(_ preferences: NativeNotificationPreferences) -> Bool {
        guard notificationPreferences != preferences else { return false }
        notificationPreferences = preferences
        notificationInputsGeneration += 1
        registrationEpoch.replace()
        refreshEnabledRelayRegistrations()
        return true
    }

    /// OS delegates provide the token; environment is resolved from actual runtime
    /// entitlements before this call. No bundle-name or configuration inference.
    /// Returns whether the token or its environment changed; a repeated token does nothing.
    @discardableResult
    public func updateRelayPushToken(_ token: Data, environment: String) -> Bool {
        guard !token.isEmpty, token.count <= 256, ["sandbox", "production"].contains(environment) else { return false }
        let registration = (token: RelayCrypto.hex(token), environment: environment)
        guard tokenRegistration?.token != registration.token || tokenRegistration?.environment != environment else { return false }
        tokenRegistration = registration
        notificationInputsGeneration += 1
        registrationEpoch.replace()
        refreshEnabledRelayRegistrations()
        return true
    }

    private func refreshEnabledRelayRegistrations() {
        for endpoint in machines.map(\.endpoint) where pushEnabled.contains(endpoint.id) {
            if let generation = connectionGenerations[endpoint] {
                Task { await refreshRelayRegistration(on: endpoint, generation: generation) }
            }
        }
    }

    /// Sends one `secure_push_register_request`. Callers hold the machine's attempt. Only an
    /// explicit Enable announces the result in `relayNotificationNotice`.
    private func registerRelayToken(on endpoint: MachineEndpoint, generation: UUID, announce: Bool) async {
        guard connectionGenerations[endpoint] == generation, pushEnabled.contains(endpoint.id),
              let tokenRegistration, let pushStore, let pin = endpoint.relayPin, let connection = connections[endpoint] else { return }
        let epoch = registrationEpoch.capture()
        // An explicit Continue's `renewExpired` is consumed only by a request that reached
        // the channel. One refused at pre-send validation (a newer token or preference)
        // leaves it for the queued follow-up; Revoke clears it.
        let sent = RelaySendDispatch()
        defer { if sent.dispatched { pushRenewalIntents.remove(endpoint) } }
        do {
            let room = RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey))
            guard let trust = try pushStore.machine(room: room), trust.authority == identity.pushAuthority,
                  let recipient = try pushStore.recipient(createIfMissing: true) else { throw RemiPushError.unavailable }
            let ledgerGeneration = try pushStore.generation(), identity = identity
            let epochStore = registrationEpoch
            let validate: @Sendable () throws -> Void = {
                try identity.validateForSigning()
                guard epochStore.matches(epoch), try pushStore.generation() == ledgerGeneration,
                      try pushStore.machine(room: room) == trust, try pushStore.recipient() == recipient else { throw RemiPushError.changed }
            }
            try validate()
            var request = RelayPushRequest(type: "secure_push_register_request", id: UUID().uuidString.lowercased(),
                timestamp: Date().ISO8601Format(), token: tokenRegistration.token, environment: tokenRegistration.environment,
                pushPublicKey: RelayCrypto.b64(recipient.publicKey), keyVersion: recipient.keyVersion)
            request.renewExpired = pushRenewalIntents.contains(endpoint)
            request.pushPrefs = notificationPreferences
            #if DEBUG
            if let observe = ownedBeforeRelayRegisterExchange { await observe(request) }
            #endif
            let response = try await connection.exchange(request, id: request.id,
                expected: .push(type: "secure_push_register_response", keyVersion: recipient.keyVersion),
                until: .now.advanced(by: .seconds(10)), validate: {
                    do { try validate(); sent.record(true) } catch { sent.record(false); throw error }
                })
            guard connectionGenerations[endpoint] == generation else { return }
            try validate()
            guard case .push(let result) = response else { throw RemiPushError.unavailable }
            let state = PairedNotificationState.pushRegistration(success: result.success, error: result.error)
            if let index = machineIndex(containing: endpoint) { pairedNotificationStates[machines[index].id] = state }
            guard result.success else {
                if announce {
                    relayNotificationNotice = state == .hostSetupRequired ? state.guidance
                        : "Relay notifications could not be registered. Enable them again to retry."
                }
                return
            }
            if announce { relayNotificationNotice = "Relay notifications enabled." }
        } catch {
            guard connectionGenerations[endpoint] == generation else { return }
            if announce { relayNotificationNotice = "Relay notifications could not be registered. Enable them again to retry." }
            // A newer token, preference or revoke owns the state once the epoch moves.
            if registrationEpoch.matches(epoch), let index = machineIndex(containing: endpoint) {
                pairedNotificationStates[machines[index].id] = .failed
            }
        }
    }

    public func openRelayNotification(carrier: Data) {
        presentationEpoch.replace()
        do {
            guard let pushStore else { throw RemiPushError.unavailable }
            let opened = try pushStore.open(carrier: carrier)
            guard opened.kind != .dismiss else { throw RemiPushError.changed }
            verifiedRelayNotification = opened; relayNotificationNotice = nil
        } catch { verifiedRelayNotification = nil; relayNotificationNotice = "This relay notification is no longer available. Open the current session." }
    }
    /// Navigation uses a reverified capsule and an existing paired machine; it grants no operation.
    public var notificationSessionDestination: MachineSessionKey? {
        guard let session = verifiedRelayNotification?.sessionID, let machine = notificationMachine else { return nil }
        return sessionKey(machineID: machine.id, sessionID: session)
    }
    /// The machine of an opened usage warning.
    public var notificationUsageMachineID: String? {
        guard verifiedRelayNotification?.isUsageWarning == true else { return nil }
        return notificationMachine?.id
    }
    private var notificationMachine: MachineState? {
        guard let opened = verifiedRelayNotification, let pushStore,
              (try? pushStore.recheck(opened)) != nil else { return nil }
        return machines.first { state in
            if let encoded = state.durableMachinePublicKey,
               (try? RelayCrypto.unb64(encoded)) == opened.machine.machinePublicKey { return true }
            return state.routingRoutes.contains { route in
                if let key = route.expectedPublicKey, Data(base64Encoded: key) == opened.machine.machinePublicKey { return true }
                return route.relayPin?.machinePublicKey == RelayCrypto.b64(opened.machine.machinePublicKey)
            }
        }
    }
    /// A question focus comes from the same current capsule as the destination.
    public func notificationQuestionID(for destination: MachineSessionKey) -> String? {
        guard notificationSessionDestination == destination else { return nil }
        return verifiedRelayNotification?.questionID
    }
    public var relayNotificationChoices: [VerifiedPushOption] {
        verifiedRelayNotification.map(NativeAnswerProof.choices) ?? []
    }
    public func closeRelayNotification() { presentationEpoch.replace(); verifiedRelayNotification = nil }

    /// This entry uses the foreground presentation chosen by the person.
    public func answerRelayNotification(choice: String) async {
        guard let original = verifiedRelayNotification else { return }
        _ = await answerRelayNotification(original: original, choice: choice, action: nil)
    }

    /// Background actions enter only through the same facade's opaque verified
    /// original-content context, without creating or replacing an app card.
    public func answerRelayNotification(action: VerifiedPushActionContext) async -> RelayNotificationAnswerOutcome {
        guard let pushStore else { return .refused }
        do { try pushStore.recheckAction(action) }
        catch { return .refused }
        return await answerRelayNotification(original: action.notification, choice: action.action.value, action: action)
    }

    /// One owner per current device authority/room. It suspends and awaits the
    /// foreground channel before a single bounded resume attempt and never retries.
    private func answerRelayNotification(original: VerifiedPushNotification, choice: String,
                                         action: VerifiedPushActionContext?) async -> RelayNotificationAnswerOutcome {
        // Reserve two seconds of the 25-second total for the bounded BYE and
        // URLSession cancellation/actor retirement, not only BYE emission.
        let began = ContinuousClock.now, settlement = began.advanced(by: .seconds(23))
        guard let pushStore else { return .refused }
        guard original.machine.notificationOnly || MachineConnectionPolicyFence.shared.permitsRelay(room: original.machine.room) else {
            if action == nil { relayNotificationNotice = "This machine is locked to a direct layer. Open the session to answer there." }
            return .refused
        }
        guard !relayNotificationBusy, !suspendedRelayRooms.contains(original.machine.room) else { return .busy }
        let brokerKey = RelayChannelBroker.key(device: identity.publicKeyRaw, room: original.machine.room)
        guard let lease = RelayChannelBroker.shared.claim(key: brokerKey) else {
            if action == nil { relayNotificationNotice = "Another relay answer is still settling." }
            return .busy
        }
        suspendedRelayRooms.insert(original.machine.room); relayNotificationBusy = true
        let matching = machines.first { state in
            guard let pin = state.endpoint.relayPin, let key = try? RelayCrypto.unb64(pin.machinePublicKey) else { return false }
            return RelayCrypto.room(key) == original.machine.room
        }?.endpoint
        let restoreForeground = running && matching.flatMap { connections[$0] } != nil
        let identity = identity, lifetime = answerEpoch.capture(), lifetimeStore = answerEpoch
        let presentation = presentationEpoch.capture(), presentationStore = presentationEpoch
        let validate: @Sendable () throws -> Void = {
            guard original.machine.notificationOnly || MachineConnectionPolicyFence.shared.permitsRelay(room: original.machine.room) else { throw RemiPushError.changed }
            guard lifetimeStore.matches(lifetime), action != nil || presentationStore.matches(presentation), !Task.isCancelled else { throw RemiPushError.changed }
            try identity.validateForSigning(); try pushStore.recheck(original)
            if let action { try pushStore.recheckAction(action) }
            let reopened = try pushStore.open(carrier: original.originalCarrier)
            guard reopened.machine == original.machine, reopened.contentDigest == original.contentDigest,
                  reopened.revision == original.revision else { throw RemiPushError.changed }
        }
        #if DEBUG
        let ownedBeforeNativeSignature = self.ownedBeforeNativeSignature
        #endif
        let restrict: @Sendable () throws -> Void = {
            #if DEBUG
            try ownedBeforeNativeSignature?()
            #endif
            try validate()
        }
        let answerIdentity = identity.restrictingSignatures(restrict)
        if let matching {
            connectionGenerations.removeValue(forKey: matching)
            let foreground = connections.removeValue(forKey: matching); parentByConnection[matching] = nil
            // The broker also retains a prior lifecycle-stop retirement that is
            // no longer present in this Store's dictionary.
            _ = foreground
        }
        await lease.retired.value
        var oneShot: RemiConnection?
        var emitted = false
        var outcome = RelayNotificationAnswerOutcome.refused
        do {
            try validate()
            guard ContinuousClock.now < settlement else { throw RelayFailure.expired }
            let pin = try RelayMachinePin(relayURL: original.machine.relayURL,
                machinePublicKey: RelayCrypto.b64(original.machine.machinePublicKey))
            guard let url = pin.clientURL else { throw RelayFailure.malformed }
            let connection = RemiConnection(configuration: .init(url: url, clientVersion: clientVersion,
                clientId: clientId, relayPin: pin), identity: answerIdentity,
                readyHandler: { try validate() }, stateHandler: { _ in }, eventHandler: { _ in })
            oneShot = connection
            try await connection.configureOneShot()
            #if DEBUG
            if let ownedTestSession { try await connection.useOwnedTestSession(ownedTestSession) }
            if let ownedBeforeNativeH2 { try await connection.beforeOwnedH2(ownedBeforeNativeH2) }
            #endif
            try validate()
            await connection.start()
            try validate()
            try await connection.waitForRelayReady(until: settlement)
            try validate()
            let now = UInt64(Date().timeIntervalSince1970)
            let reopened = try pushStore.open(carrier: original.originalCarrier)
            let proof = try NativeAnswerProof.make(reopened, choice: choice, identity: answerIdentity, now: now)
            #if DEBUG
            try await ownedBeforeNativeSend?(proof)
            try validate()
            #endif
            // Exactly one immutable proof/ID/nonce. A missing result is uncertainty.
            emitted = true
            let result = try await connection.exchange(proof, id: proof.id,
                expected: .answer(session: proof.sessionId, question: proof.questionId), until: settlement,
                validate: { try validate(); guard UInt64(Date().timeIntervalSince1970) < proof.expiresAt else { throw RelayFailure.expired } })
            guard case .answer(let response) = result else { throw RelayFailure.malformed }
            // A signed terminal capsule may arrive before its authenticated,
            // tuple-correlated receipt. That receipt remains valid after the transition.
            outcome = RelayNotificationAnswerOutcome.fromWire(response.outcome)
            lastRelayAnswerOutcome = outcome.rawValue
            if action == nil, presentationStore.matches(presentation) {
                relayNotificationNotice = response.outcome == "delivered" ? "Answer delivered." :
                    response.outcome == "uncertain" ? "Delivery is uncertain. Check the current session before answering again." :
                    "The answer was not applied (\(response.outcome))."
                if response.outcome == "delivered" { verifiedRelayNotification = nil }
            }
        } catch {
            outcome = emitted ? .uncertain : .refused
            lastRelayAnswerOutcome = outcome.rawValue
            if action == nil, presentationStore.matches(presentation) {
                relayNotificationNotice = emitted ? "Delivery is uncertain. Check the current session before answering again." : "The notification could not be answered. Open the current session."
            }
        }
        await oneShot?.stop()
        RelayChannelBroker.shared.release(lease)
        suspendedRelayRooms.remove(original.machine.room); relayNotificationBusy = false
        if restoreForeground, running, answerEpoch.matches(lifetime), let matching,
           machines.contains(where: { $0.endpoint == matching }) { connect(matching, parent: matching) }
        return outcome
    }

    public func clearRelayNotificationNotice() {
        relayNotificationNotice = nil
    }


    public func answer(
        machineID: String,
        sessionId: String,
        questionId: String,
        answer: String,
        claudeSessionId: String? = nil,
        selections: [AnswerSelection]? = nil,
        cancel: Bool? = nil,
        message: String? = nil
    ) {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        guard let connection = connection(for: key) else { return }
        let response = AnswerMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId,
            questionId: questionId,
            answer: answer,
            claudeSessionId: claudeSessionId,
            selections: selections,
            cancel: cancel,
            message: message
        )
        if let route = routeBySession[key], route.relayPin != nil {
            guard pendingAnswers.count < 64 else {
                latestOperationError = "Too many answers are awaiting confirmation. Wait before answering."
                return
            }
            guard !pendingAnswers.values.contains(where: { $0.key == key && $0.questionId == questionId }) else { return }
            pendingAnswers[response.id] = PendingAnswer(machineID: key.machineID, message: response)
            answerTimeoutTasks[response.id] = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                self?.finishAnswer(response.id, outcome: "uncertain")
            }
        }
        let priority = beginChatMediaPriority(on: connection)
        Task {
            defer { priority?.endPriority() }
            do { try await connection.send(response) }
            catch { self.finishAnswer(response.id, outcome: "uncertain") }
        }
    }

    public func localQuestionNotification(for destination: RemiNavigationDestination) -> LocalQuestionNotificationPlan? {
        guard let questionID = destination.questionID,
              let machine = machine(withIdentifier: destination.machineID),
              machine.status == .connected, machine.endpoint.relayPin == nil,
              let route = routeBySession[sessionKey(machineID: machine.id, sessionID: destination.sessionID)], route.relayPin == nil,
              parentByConnection[route] == machine.endpoint,
              let generation = connectionGenerations[route],
              let current = machine.question(sessionID: destination.sessionID, questionID: questionID),
              current.question.agentId == destination.agentID else { return nil }
        return LocalQuestionNotificationPlan(machineID: machine.id, message: current, generation: generation)
    }

    public func answerLocalNotification(_ plan: LocalQuestionNotificationPlan,
                                        identifier: String) async -> LocalNotificationAnswerOutcome {
        let destination = plan.destination
        guard let questionID = destination.questionID,
              !Task.isCancelled,
              let machine = machine(withIdentifier: destination.machineID),
              machine.status == .connected, machine.endpoint.relayPin == nil,
              let route = routeBySession[sessionKey(machineID: machine.id, sessionID: destination.sessionID)], route.relayPin == nil,
              parentByConnection[route] == machine.endpoint,
              let generation = connectionGenerations[route], let connection = connections[route],
              let current = machine.question(sessionID: destination.sessionID, questionID: questionID),
              let value = plan.answerValue(identifier: identifier, current: current,
                    machineID: machine.id, generation: generation) else { return .refused }
        guard localNotificationAnswers.count < 8, !localNotificationAnswers.contains(destination) else { return .busy }
        localNotificationAnswers.insert(destination)
        defer { localNotificationAnswers.remove(destination) }
        let response = AnswerMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            sessionId: current.sessionId, questionId: current.question.id, answer: value,
            claudeSessionId: current.claudeSessionId, selections: nil, cancel: nil, message: nil)
        let permit = RelayRegistrationEpoch(), allowed = permit.capture()
        let lifetimeStore = answerEpoch, lifetime = answerEpoch.capture()
        let validate: @Sendable () throws -> Void = {
            guard permit.matches(allowed), lifetimeStore.matches(lifetime), !Task.isCancelled else {
                throw CancellationError()
            }
        }
        let priority = beginChatMediaPriority(on: connection)
        defer { priority?.endPriority() }
        return await withTaskCancellationHandler {
            var attempted = false
            do {
                try Task.checkCancellation()
                #if DEBUG
                try await ownedBeforeLocalAnswerSend?()
                #endif
                try validate()
                attempted = true
                let result = try await connection.exchange(response, id: response.id,
                    expected: .answer(session: response.sessionId, question: response.questionId),
                    until: ContinuousClock.now.advanced(by: .seconds(15)), validate: validate)
                guard case .answer(let receipt) = result else { return .uncertain }
                switch receipt.outcome {
                case "delivered": return .delivered
                case "stale", "stale-binding", "session-not-found": return .stale
                case "busy": return .busy
                default: return .uncertain
                }
            } catch { return attempted ? .uncertain : .refused }
        } onCancel: { permit.replace() }
    }


    func finishAnswer(_ requestID: String, outcome: String) {
        guard pendingAnswers.removeValue(forKey: requestID) != nil else { return }
        answerTimeoutTasks.removeValue(forKey: requestID)?.cancel()
        switch outcome {
        case "delivered": latestOperationNotice = "Answer delivered."
        case "stale", "stale-binding", "session-not-found":
            latestOperationError = "The question is no longer available. Refresh before answering."
        default:
            latestOperationError = "Answer delivery is uncertain. Check the session before trying again."
        }
    }

    static func resolvingQuestion(
        in states: [MachineState],
        sessionId: String,
        questionId: String
    ) -> [MachineState] {
        states.map { state in
            var state = state
            while let questionIndex = state.questionIndex(sessionID: sessionId, questionID: questionId) {
                state.questions.remove(at: questionIndex)
            }
            return state
        }
    }

    func resolveQuestion(
        _ resolution: QuestionResolvedMessage,
        machineIndex: Int,
        machineID: String
    ) {
        guard let questionIndex = machines[machineIndex].questionIndex(
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        ) else { return }
        let message = machines[machineIndex].questions[questionIndex]
        while let questionIndex = machines[machineIndex].questionIndex(
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        ) {
            machines[machineIndex].questions.remove(at: questionIndex)
        }
        let id = Self.resolvedQuestionID(
            machineID: machineID,
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        )
        recentlyResolvedQuestions.removeAll { $0.id == id }
        recentlyResolvedQuestions.append(ResolvedQuestionRecord(
            id: id,
            machineID: machineID,
            message: message,
            resolvedBy: resolution.resolvedBy,
            reason: resolution.reason
        ))
        resolvedQuestionRemovalTasks.removeValue(forKey: id)?.cancel()
        resolvedQuestionRemovalTasks[id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self?.recentlyResolvedQuestions.removeAll { $0.id == id }
                self?.resolvedQuestionRemovalTasks[id] = nil
            }
        }
    }

    static func resolvedQuestionID(
        machineID: String,
        sessionID: String,
        questionID: String
    ) -> String {
        "\(machineID)|\(sessionID)|\(questionID)"
    }

    static func reconcilingQuestionSnapshot(
        in state: MachineState,
        sessionId: String,
        liveQuestionIDs: Set<String>
    ) -> MachineState {
        var state = state
        state.questions.removeAll {
            $0.sessionId == sessionId && !liveQuestionIDs.contains($0.question.id)
        }
        return state
    }

}

/// An answer awaiting its receipt, with the machine it was sent to.
struct PendingAnswer {
    let machineID: String
    let message: AnswerMessage
    var id: String { message.id }
    var sessionId: String { message.sessionId }
    var questionId: String { message.questionId }
    var key: MachineSessionKey { MachineSessionKey(machineID: machineID, sessionID: message.sessionId) }
}

