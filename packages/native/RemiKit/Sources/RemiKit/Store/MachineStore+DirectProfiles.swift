import Foundation

// MARK: - Secure direct profiles (#1641)

extension MachineStore {
    /// Reads the secure profile file and adds its entries before any of them is dialed. A file
    /// that is torn, foreign, duplicated or conflicting is left as it is and nothing secure is
    /// dialed or saved; `secureProfileIssue` says so. Call it at launch and again whenever the
    /// scene becomes active or protected data becomes available: a failed read is retried, an
    /// unsaved change is saved, and after another process wrote the file it is read again without
    /// restoring anything forgotten in this session.
    public func reconcileSecureProfiles(from store: SecureDirectProfileStore) {
        holdProfileReports()
        defer { releaseProfileReports() }
        guard !secureProfilesReconciled else {
            if secureSaveDirty { persistSecureProfiles() }
            return
        }
        let snapshot: SecureDirectProfileSnapshot
        do {
            snapshot = try store.load()
        } catch {
            secureProfileIssue = SecureDirectProfileStore.message(for: error)
            secureProfileRecoveryAvailable = SecureDirectProfileStore.needsPersonToResolve(error)
            return
        }
        secureProfileRecoveryAvailable = false
        // Three-way merge after another writer, field by field against this session's last save.
        let base = lastSavedSecureRecords ?? []
        let current = secureProfileRecords
        secureProfileStore = store
        secureRevision = snapshot.revision
        secureIncarnationFloor = max(secureIncarnationFloor, snapshot.incarnationFloor)
        lastSavedSecureRecords = snapshot.profiles
        secureProfileIssue = nil
        secureProfilesReconciled = true
        let fileIDs = Set(snapshot.profiles.map(\.identity.id))
        // M1: an entry this session saved and has not changed since, now missing from the file,
        // was forgotten by the other writer. It is forgotten here too, never written back.
        for mine in current where !fileIDs.contains(mine.identity.id) && base.contains(mine) {
            if let endpoint = machines.first(where: { $0.secureProfile?.id == mine.identity.id })?.endpoint {
                removeMachine(endpoint)
            }
        }
        for record in snapshot.profiles {
            let endpoint = record.endpoint
            if forgottenSecureProfiles.contains(record.identity.id) { secureSaveDirty = true; continue }
            if let index = machines.firstIndex(where: { $0.secureProfile?.id == record.identity.id }) {
                let mine = current.first { $0.identity == record.identity }
                let old = base.first { $0.identity == record.identity }
                if mine?.displayName == old?.displayName, mine?.displayName != record.displayName {
                    machines[index].usesConfiguredDisplayName = record.displayName != nil
                    machines[index].displayName = record.displayName ?? machines[index].endpoint.displayAddress
                }
                if mine?.connectionPreference == old?.connectionPreference,
                   machines[index].connectionPreference != record.connectionPreference {
                    setConnectionPreference(record.connectionPreference, for: machines[index].endpoint)
                }
                // M2: an authenticated machine key is never dropped or replaced by a merge.
                switch (mine?.machinePublicKey, record.machinePublicKey) {
                case (nil, let file?):
                    if let key = Data(base64Encoded: file) { machines[index].bindAuthenticatedPublicKey(key) }
                case (let here?, let file?) where here != file:
                    holdSecureConflict(machineIndex: index, reason: SecureDirectProfileStore.keyConflictMessage(machines[index].displayName))
                default: break
                }
                continue
            }
            // A record new to this session must not duplicate a current entry's address or key.
            if let index = machines.firstIndex(where: { machine in
                guard machine.isSecureProfile, let route = machine.routes.first else { return false }
                let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString()
                return route.pairingAddressIdentity == endpoint.pairingAddressIdentity
                    || (key != nil && key == record.machinePublicKey)
            }) {
                holdSecureConflict(machineIndex: index, reason: SecureDirectProfileStore.collisionMessage(machines[index].displayName))
                continue
            }
            guard machineIndex(containing: endpoint) == nil else { continue }
            var state = MachineState(endpoint: endpoint, displayName: record.displayName ?? endpoint.displayAddress,
                configuredDisplayName: record.displayName != nil)
            state.secureProfile = record.identity
            state.connectionPreference = record.connectionPreference
            if let encoded = record.machinePublicKey, let key = Data(base64Encoded: encoded) {
                state.bindAuthenticatedPublicKey(key)
            }
            machines.append(state)
            if running { startPermittedRoutes(machineIndex: machines.count - 1) }
        }
        if !secureConflicts.isEmpty {
            secureProfileIssue = secureConflictIssue
        } else {
            if secureSaveDirty || secureProfileRecords != snapshot.profiles {
                persistSecureProfiles()
            }
            pruneChatMediaAfterProfileLoad()
        }
    }

    private func pruneChatMediaAfterProfileLoad() {
        guard chatMediaEnabled, !chatMediaStartupPruned, secureProfilesReconciled, secureConflicts.isEmpty else { return }
        chatMediaStartupPruned = true
        scheduleDiskOp { [weak self] cache in
            await cache.pruneAtStartup { [weak self] in
                guard let self, self.secureProfilesReconciled, self.secureConflicts.isEmpty else { return nil }
                return self.knownChatMediaMachineKeys()
            }
        }
    }

    /// A conflict between this session and the file: the entry is stopped (nothing is dialed for
    /// it), no save runs, and the file is left as the other writer wrote it until the person
    /// Forgets the entry here (#1641).
    private func holdSecureConflict(machineIndex index: Int, reason: String) {
        guard let id = machines[index].secureProfile?.id else { return }
        secureConflicts.insert(id)
        secureConflictIssue = reason
        failClosed(machines[index].endpoint, machineIndex: index, reason: reason)
        machines[index].configurationIssue = reason
        secureProfileIssue = reason
    }

    /// The person's explicit recovery from an unreadable secure file: it is moved aside unchanged
    /// and Remi starts with no secure entries. Returns false when nothing was moved.
    @discardableResult
    public func setAsideUnreadableSecureProfiles(from store: SecureDirectProfileStore) -> Bool {
        guard !secureProfilesReconciled, secureProfileRecoveryAvailable else { return false }
        do {
            try store.setAsideUnreadable()
        } catch {
            secureProfileIssue = SecureDirectProfileStore.message(for: error)
            return false
        }
        secureProfileRecoveryAvailable = false
        secureProfileIssue = nil
        reconcileSecureProfiles(from: store)
        return secureProfilesReconciled
    }

    func nextSecureIncarnation() -> UInt64 {
        secureIncarnationFloor += 1
        return secureIncarnationFloor
    }

    /// What the secure file should hold now. Observe it to save changes, as the legacy profiles are.
    public var secureProfileRecords: [SecureDirectProfileRecord] {
        machines.compactMap { machine in
            guard let identity = machine.secureProfile, let route = machine.routes.first, route.secure else { return nil }
            let name = machine.usesConfiguredDisplayName && !machine.displayName.isEmpty
                && machine.displayName.utf8.count <= 256 ? machine.displayName : nil
            // The file keeps the wire's standard base64; the store's durable form is base64url.
            let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString()
            return SecureDirectProfileRecord(identity: identity, host: route.host, port: route.port, displayName: name,
                connectionPreference: machine.connectionPreference, machinePublicKey: key)
        }
    }

    /// Commits the secure records when they changed. A newer file written elsewhere is never
    /// overwritten: the store stops saving and reports the conflict.
    @discardableResult
    public func persistSecureProfiles() -> Bool {
        if !secureProfilesReconciled, secureReloadAfterConflict, let store = secureProfileStore {
            // The conflicting entry was forgotten: read the file again and save what remains.
            secureReloadAfterConflict = false
            reconcileSecureProfiles(from: store)
            return secureProfilesReconciled && !secureSaveDirty
        }
        guard secureProfilesReconciled, let store = secureProfileStore else { return false }
        guard secureConflicts.isEmpty else {
            secureSaveDirty = true
            secureProfileIssue = secureConflictIssue
            return false
        }
        let records = secureProfileRecords
        if records == lastSavedSecureRecords { secureSaveDirty = false; return true }
        do {
            let saved = try store.save(records, incarnationFloor: secureIncarnationFloor, expectedRevision: secureRevision)
            secureRevision = saved.revision
            lastSavedSecureRecords = records
            secureSaveDirty = false
            secureProfileIssue = nil
            return true
        } catch SecureDirectProfileStore.Failure.staleRevision {
            secureSaveDirty = true
            secureProfilesReconciled = false
            secureProfileIssue = SecureDirectProfileStore.saveMessage(for: SecureDirectProfileStore.Failure.staleRevision)
            return false
        } catch {
            secureSaveDirty = true
            secureProfileIssue = SecureDirectProfileStore.saveMessage(for: error)
            return false
        }
    }

    func refuseDuplicateSecureProfile(machineIndex index: Int, parent: MachineEndpoint) {
        failClosed(parent, machineIndex: index, reason: SecureDirectProfileStore.duplicateMessage)
        machines[index].configurationIssue = SecureDirectProfileStore.duplicateMessage
        latestOperationError = SecureDirectProfileStore.duplicateMessage
        if let id = machines[index].secureProfile?.id {
            secureDuplicateNotice = (SecureDirectProfileStore.duplicateMessage, [id])
        }
    }

    /// The refusal for adding `endpoint` as a secure entry when its address, after
    /// normalization (case, IPv6 spelling, IPv4-mapped form, never DNS), is already saved as a
    /// secure entry; nil when it may be added. The Add sheet checks it before submitting.
    public func secureAddressConflict(_ endpoint: MachineEndpoint) -> String? {
        guard endpoint.secure, let existing = machines.first(where: { machine in
            machine.isSecureProfile && machine.routes.contains { $0.pairingAddressIdentity == endpoint.pairingAddressIdentity }
        }) else { return nil }
        return SecureDirectProfileStore.duplicateAddressMessage(existing.displayName)
    }

    /// Owned tests run their TLS fixture on loopback with an owned CA; only they may dial it.
    var ownedLoopbackFixture: Bool {
        #if DEBUG
        ownedTestSession != nil || ownedLoopbackDialControl
        #else
        false
        #endif
    }

    /// Admits one session on a secure profile, or says why it cannot be. It enables nothing.
    public func secureDirectAdmission(machineID: String, sessionID: String) -> Result<SecureDirectAdmission, SecureDirectIneligibility> {
        guard let observed = secureObservation(machineID: machineID, sessionID: sessionID) else { return .failure(.profileChanged) }
        return SecureDirectAdmissionDecision.evaluate(observed)
    }

    /// Nil while the admission still holds on the same profile, sockets and key; the reason otherwise.
    public func revalidateSecureDirectAdmission(_ admission: SecureDirectAdmission) -> SecureDirectIneligibility? {
        switch secureDirectAdmission(machineID: admission.machineID, sessionID: admission.sessionID) {
        case .failure(let reason): return reason
        case .success(let current): return current == admission ? nil : .replaced
        }
    }

    private func secureObservation(machineID: String, sessionID: String) -> SecureDirectObservation? {
        guard let machine = machines.first(where: { $0.id == machineID }) else { return nil }
        func socket(_ endpoint: MachineEndpoint) -> SecureDirectObservation.Socket? {
            guard let generation = connectionGenerations[endpoint], let connection = connections[endpoint] else { return nil }
            let (epoch, admission) = connection.directParentHelloFence.snapshot()
            guard case .admitted(let key) = admission else {
                return .init(endpoint: endpoint, generation: generation, epoch: epoch, admittedKey: nil)
            }
            return .init(endpoint: endpoint, generation: generation, epoch: epoch, admittedKey: key)
        }
        let root = machine.endpoint
        let rootSocket = parentByConnection[root] == root && machine.status == .connected ? socket(root) : nil
        let child = routeBySession[MachineSessionKey(machineID: machine.id, sessionID: sessionID)]
        let owner = child.flatMap { directChildOwners[$0] }
        var observation = SecureDirectObservation(profile: machine.secureProfile, machineID: machine.id, sessionID: sessionID,
            lifetime: machine.pairingLifetime, configurationIssue: machine.configurationIssue != nil,
            savedKey: machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) },
            root: rootSocket, child: child.flatMap { parentByConnection[$0] == root ? socket($0) : nil },
            childParent: owner?.parent, childParentGeneration: owner?.parentGeneration, childExpectedKey: owner?.key,
            fixtureTrust: false)
        #if DEBUG
        observation.fixtureTrust = ownedTestSession != nil && !ownedSecureFixtureAdmissionControl
        observation.loopbackPermittedForOwnedFixture = ownedSecureFixtureAdmissionControl
        #endif
        return observation
    }
}

