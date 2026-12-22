import Foundation

// MARK: - This Mac (#1805)

extension MachineEndpoint {
    var isThisMacProbeRoute: Bool {
        relayPin == nil && !secure && (host == "127.0.0.1" || host.lowercased() == "localhost")
    }
}

extension MachineStore {
    public func localHubMatch(_ responder: LocalHubResponder) -> LocalHubMatch {
        guard responder.canAdd, let fingerprint = responder.fingerprint else { return .unsaved }
        let localMachines = machines.filter { $0.routingRoutes.contains(where: \.isThisMacProbeRoute) }
        if let saved = localMachines.first(where: { localRoute(in: $0, port: responder.port) != nil }),
           let route = localRoute(in: saved, port: responder.port) {
            if let expected = localFingerprint(of: saved, route: route), expected != fingerprint {
                return .changed(machineID: saved.id, savedFingerprint: expected)
            }
            let active = saved.endpoint
            var admission: LocalHubMatch.Admission?
            if let hello = matchedLocalHello(responder, machine: saved) {
                admission = hello.isSessionlessHub
                    ? .hub(support: HubSupport.check(hello.ack), facts: hello.localHubStatus)
                    : .standalone
            }
            return .saved(machineID: saved.id, status: active.isThisMacProbeRoute && active.port == responder.port
                ? saved.status : .disconnected, admission: admission)
        }
        if let saved = localMachines.first(where: { machine in
            machine.routes.contains { $0.isThisMacProbeRoute && localFingerprint(of: machine, route: $0) == fingerprint }
        }) {
            return .moved(machineID: saved.id, allowsLocalConnection: saved.configurationIssue == nil
                && saved.durableMachinePublicKey != nil && saved.connectionPreference.permits(responder.endpoint))
        }
        return .unsaved
    }

    private func matchedLocalHello(_ responder: LocalHubResponder, machine: MachineState) -> EndpointHelloRecord? {
        let active = machine.endpoint
        guard machine.status == .connected, active.isThisMacProbeRoute, active.port == responder.port,
              let hello = helloAcksByEndpoint[active], connectionGenerations[active] == hello.generation,
              let epoch = hello.socketEpoch, let fence = directParentHelloFences[active],
              let key = hello.authorityKey, let fingerprint = responder.fingerprint,
              ClientIdentity.fingerprint(ofPublicKeyRaw: key) == fingerprint else { return nil }
        let current = fence.snapshot()
        guard current.0 == epoch, case .admitted(let liveKey) = current.1, liveKey == key else { return nil }
        return hello
    }

    public func localHubLevel1(_ responder: LocalHubResponder?) -> LocalHubStatus.Level1 {
        guard let responder, case .saved(let id, .connected, .hub) = localHubMatch(responder),
              let machine = machine(withIdentifier: id), let hello = matchedLocalHello(responder, machine: machine),
              HubSupport.check(hello.ack, needs: [HubConfigCapability.keepAwake]).isSupported else { return .unknown }
        return hello.localHubStatus?.keepAwake?.level1 ?? .unknown
    }

    public func localHubConfigRoute(_ responder: LocalHubResponder?) -> LocalHubConfigRoute? {
        guard let responder, let fingerprint = responder.fingerprint, LocalHubProbe.ports.contains(responder.port),
              case .saved(let id, .connected, .hub) = localHubMatch(responder),
              let machine = machine(withIdentifier: id),
              let hello = matchedLocalHello(responder, machine: machine),
              HubSupport.check(hello.ack, needs: [HubConfigCapability.settings]).isSupported,
              let key = hello.authorityKey, let epoch = hello.socketEpoch,
              localFingerprint(of: machine, route: machine.endpoint) == fingerprint else { return nil }
        return .init(endpoint: machine.endpoint, generation: hello.generation, epoch: epoch,
            lifetime: machine.pairingLifetime, key: key)
    }

    public func localHubConfig(_ responder: LocalHubResponder?) -> LocalHubConfigState {
        guard let route = localHubConfigRoute(responder), localConfig.route == route else { return .init() }
        return localConfig
    }

    /// The Mac settings page supplies the currently visible discovery match.
    public func selectLocalHubConfig(_ responder: LocalHubResponder?) {
        localConfigResponder = responder
        let route = localHubConfigRoute(responder)
        guard localConfig.route != route else { return }
        finishLocalConfigRequest()
        localConfig.select(route)
        if let route { rereadLocalConfig(route) }
    }

    public func refreshLocalHubConfig(_ responder: LocalHubResponder?) {
        let prior = localConfig.route
        selectLocalHubConfig(responder)
        guard let route = localConfig.route, route == prior, !localConfig.isBusy else { return }
        localConfig.notice = nil
        rereadLocalConfig(route)
    }

    public func editLocalHubConfig(_ change: HubConfigChange, revision: String, responder: LocalHubResponder?) {
        guard let route = localHubConfigRoute(responder), route == localConfig.route, !localConfig.isBusy,
              localConfig.permits(change, revision: revision), (1...64).contains(change.key.utf8.count) else { return }
        localConfig.notice = nil
        sendLocalConfig(.write(change: change, revision: revision, dryRun: true), on: route)
    }

    func invalidateLocalConfigIfStale() {
        guard localConfig.route != nil, localHubConfigRoute(localConfigResponder) != localConfig.route else { return }
        finishLocalConfigRequest()
        localConfig.select(nil)
    }

    func currentLocalConfigRoute(_ endpoint: MachineEndpoint, _ generation: UUID,
                                         _ epoch: UUID?) -> LocalHubConfigRoute? {
        guard let route = localHubConfigRoute(localConfigResponder), route == localConfig.route,
              route.endpoint == endpoint, route.generation == generation, route.epoch == epoch else { return nil }
        return route
    }

    func finishLocalConfigRequest() {
        localConfigSend?.cancel()
        localConfigTimeout?.cancel()
        localConfigSend = nil
        localConfigTimeout = nil
    }

    func rereadLocalConfig(_ route: LocalHubConfigRoute) {
        localConfig.snapshot = nil
        sendLocalConfig(.read, on: route)
    }

    func recoverLocalConfig(_ route: LocalHubConfigRoute, key: String?, message: String) {
        localConfig.notice = .init(key: key, message: message)
        rereadLocalConfig(route)
    }

    func sendLocalConfig(_ work: LocalHubConfigState.Work, on route: LocalHubConfigRoute) {
        guard localHubConfigRoute(localConfigResponder) == route, let connection = connections[route.endpoint] else {
            // A reread clears the snapshot before it sends; never leave that blank without a reason.
            let notice: LocalHubConfigState.Notice = if case .write(let change, _, _) = work {
                .init(key: change.key, message: "This Mac's hub connection changed, so the change was not sent. Reconnect, then refresh.")
            } else {
                .init(key: nil, message: "This Mac's hub connection changed, so settings could not be read. Reconnect, then refresh.")
            }
            localConfig.notice = localConfig.notice ?? notice
            return
        }
        let pending = localConfig.begin(work)
        localConfigSend = Task { [weak self] in
            guard !Task.isCancelled, self?.localHubConfigRoute(self?.localConfigResponder) == route else { return }
            let timestamp = Date().ISO8601Format()
            let result: RemiConnection.ChatSendResult
            switch work {
            case .read:
                result = await connection.sendHubConfig(HubConfigReadRequest(id: pending.id, timestamp: timestamp), on: route)
            case .write(let change, let revision, let dryRun):
                let request = HubConfigWriteRequest(id: pending.id, timestamp: timestamp, revision: revision,
                    dryRun: dryRun, changes: [change])
                result = await connection.sendHubConfig(request, on: route)
            }
            if result != .handedOff, !Task.isCancelled {
                self?.expireLocalConfig(pending, on: route, notInvoked: result == .notInvoked)
            }
        }
        localConfigTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            self?.expireLocalConfig(pending, on: route, notInvoked: false)
        }
    }

    private func expireLocalConfig(_ pending: LocalHubConfigState.Pending, on route: LocalHubConfigRoute, notInvoked: Bool) {
        guard localHubConfigRoute(localConfigResponder) == route,
              let work = localConfig.take(pending.id, on: route) else { return }
        finishLocalConfigRequest()
        switch work {
        case .read:
            localConfig.notice = localConfig.notice ?? .init(key: nil, message: "Could not read settings. Refresh to try again.")
        case .write(let change, _, let dryRun):
            let message = dryRun || notInvoked
                ? "The change could not be sent or validated. Review the current settings before trying again."
                : "The hub did not confirm the change. Check the current value before trying again."
            recoverLocalConfig(route, key: change.key, message: message)
        }
    }

    /// This is only called by the person's Add action. Recheck address ownership at the point of use.
    @discardableResult
    public func addThisMac(_ responder: LocalHubResponder) -> Bool {
        guard LocalHubProbe.ports.contains(responder.port), responder.canAdd, localHubMatch(responder) == .unsaved else { return false }
        addMachine(responder.endpoint)
        return true
    }

    /// An explicit port change uses the same configured profile and its existing pin and policy.
    @discardableResult
    public func connectToMovedLocalHub(_ responder: LocalHubResponder) -> Bool {
        guard LocalHubProbe.ports.contains(responder.port), case .moved(let id, true) = localHubMatch(responder),
              let index = machines.firstIndex(where: { $0.id == id }),
              let encoded = machines[index].durableMachinePublicKey,
              let key = try? RelayCrypto.unb64(encoded) else { return false }
        let route = MachineEndpoint(host: responder.endpoint.host, port: responder.port,
            expectedFingerprint: responder.fingerprint, expectedPublicKey: key.base64EncodedString())
        // Refuse before retiring anything, so a refused route leaves the profile connected as it was.
        guard machines[index].admitsRoute(route), !machines[index].routes.contains(where: { $0.id == route.id }) else { return false }
        if pairingOriginLifetime == machines[index].pairingLifetime { pairingCoordinator?.cancel() }
        recoveryCoordinator?.invalidate()
        machines[index].recoveryRevision &+= 1
        retireProfileConnections(machineIndex: index,
            reason: "This Mac's connection changed. Check the session before trying again.")
        machines[index].preferNewLocalRoute(route)
        machines[index].activate(route)
        machines[index].lastHealthyRouteID = nil
        machines[index].status = .connecting
        machines[index].recoveryProgress = nil
        machines[index].sessionConnectionIssue = nil
        running = true
        connect(route, parent: route)
        return true
    }

    private func localRoute(in machine: MachineState, port: Int) -> MachineEndpoint? {
        machine.routingRoutes.first { $0.isThisMacProbeRoute && $0.port == port }
    }

    private func localFingerprint(of machine: MachineState, route: MachineEndpoint) -> String? {
        let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }
            ?? route.expectedPublicKey.flatMap { Data(base64Encoded: $0) }
        return key.map(ClientIdentity.fingerprint(ofPublicKeyRaw:)) ?? route.expectedFingerprint
    }
}

